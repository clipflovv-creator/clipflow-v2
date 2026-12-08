// ffmpeg.wasm, loaded from files bundled in the extension (see build.mjs) — no install, no CDN.
// Runs in the offscreen document. Jobs are serialized: one wasm instance.
import { FFmpeg } from '@ffmpeg/ffmpeg';

// ffmpeg.wasm keeps inputs + output in wasm memory; past this we refuse rather than crash.
export const FFMPEG_MAX_BYTES = 1.8 * 1024 ** 3;

let instance: Promise<FFmpeg> | null = null;

/** Where key ffmpeg lines go; the job runner points this at the website console for the current job. */
let ffLog: (m: string) => void = (m) => console.log(m);
export function setFfmpegLog(fn: (m: string) => void) { ffLog = fn; }

function getFFmpeg(): Promise<FFmpeg> {
  if (!instance) {
    instance = (async () => {
      // load() has no timeout and very occasionally never settles (worker stalls during start-up),
      // so each attempt gets a deadline and a fresh worker.
      let lastErr: unknown;
      for (let attempt = 1; attempt <= 3; attempt++) {
        const ff = new FFmpeg();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const t0 = performance.now();
        try {
          await Promise.race([
            ff.load({
              classWorkerURL: chrome.runtime.getURL('ffmpeg/worker.js'),
              coreURL: chrome.runtime.getURL('ffmpeg/ffmpeg-core.js'),
              wasmURL: chrome.runtime.getURL('ffmpeg/ffmpeg-core.wasm'),
            }),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('ffmpeg.wasm did not start in 20s')), 20_000); }),
          ]);
          ffLog(`[ffmpeg] loaded in ${Math.round(performance.now() - t0)}ms (attempt ${attempt})`);
          ff.on('log', ({ message }) => console.debug('[ffmpeg]', message));
          return ff;
        } catch (err) {
          lastErr = err;
          ffLog(`[ffmpeg] load attempt ${attempt} failed: ${(err as Error)?.message}`);
          ff.terminate();
        } finally {
          clearTimeout(timer);
        }
      }
      throw lastErr;
    })().catch((err) => { instance = null; throw err; });
  }
  return instance;
}

let queue: Promise<unknown> = Promise.resolve();

const MIME: Record<string, string> = {
  mp4: 'video/mp4', m4a: 'audio/mp4', mp3: 'audio/mpeg', wav: 'audio/wav', png: 'image/png', jpg: 'image/jpeg',
};

type Pass = string[] | ((ff: FFmpeg) => Promise<string[]>);

async function run(inputs: Array<[string, Uint8Array]>, args: string[] | Pass[], output: string, onProgress?: (p: number) => void): Promise<Blob> {
  // A job is one ffmpeg pass (args) or several; a pass may be computed from earlier results (e.g. via ffprobe).
  // Each pass but the last writes its own output name.
  const passes: Pass[] = typeof args[0] === 'string' ? [args as string[]] : (args as Pass[]);
  const job = queue.then(async () => {
    ffLog('[ffmpeg] loading engine...');
    const ff = await getFFmpeg();
    const recentLogs: string[] = [];
    const onLog = ({ message }: { message: string }) => {
      if (message && !message.startsWith('frame=')) {
        recentLogs.push(message);
        if (recentLogs.length > 15) recentLogs.shift();
      }
    };
    const progress = ({ progress }: { progress: number }) => onProgress?.(Math.min(100, Math.max(0, progress * 100)));
    ff.on('log', onLog);
    ff.on('progress', progress);
    const t0 = performance.now();
    try {
      ffLog(`[ffmpeg] engine ready, reading ${inputs.length} input(s)`);
      for (const [name, bytes] of inputs) {
        ffLog(`[ffmpeg] writing ${name} (${(bytes.byteLength / 1048576).toFixed(1)} MB)`);
        // writeFile transfers the buffer to the worker; pass a copy so the caller's array stays usable.
        await ff.writeFile(name, bytes.slice());
      }
      for (let i = 0; i < passes.length; i++) {
        const p = passes[i];
        const argsI = typeof p === 'function' ? await p(ff) : p;
        const pass = i === passes.length - 1 ? [...argsI, output] : argsI;
        ffLog(`[ffmpeg] exec ${pass.join(' ')}`);
        const code = await ff.exec(pass);
        if (code !== 0) {
          const detail = recentLogs.slice(-4).join(' | ');
          ffLog(`[ffmpeg] failed (code ${code}): ${detail}`);
          if (/\.(?:mp3|m4a|wav)$/i.test(output) && /does not contain any stream|Output file is empty|matches no streams/i.test(recentLogs.join(' '))) {
            throw new Error('This video has no audio track.');
          }
          throw new Error(`ffmpeg exited with code ${code}${detail ? ` (${detail})` : ''}`);
        }
      }
      const data = (await ff.readFile(output)) as Uint8Array;
      ffLog(`[ffmpeg] done in ${Math.round(performance.now() - t0)}ms → ${(data.byteLength / 1048576).toFixed(1)} MB`);
      return new Blob([data as BlobPart], { type: MIME[output.split('.').pop()!] ?? 'application/octet-stream' });
    } finally {
      ff.off('log', onLog);
      ff.off('progress', progress);
      for (const name of [...inputs.map(([n]) => n), output, 'mux.mp4', 'probe.txt']) await ff.deleteFile(name).catch(() => {});
    }
  });
  queue = job.catch(() => {});
  return job;
}

export type Output = 'mp4' | 'mp3' | 'm4a' | 'wav' | 'jpg' | 'png';

export interface RenderOptions {
  video?: Uint8Array | null;  // container with video (may also carry audio)
  videoExt?: string;        // 'mp4' | 'ts' | 'webm'
  audio?: Uint8Array | null;  // separate audio stream (YouTube DASH)
  audioExt?: string;        // 'm4a' | 'webm'
  vStart?: number;          // seconds into `video` where the clip starts
  aStart?: number;          // seconds into `audio` where the clip starts
  duration?: number;
  filter?: string | null;   // editor crop / aspect chain → forces video re-encode
  exact?: boolean;          // re-encode so the clip starts exactly at vStart (instead of the previous keyframe)
  output: Output;
  audioBitrate?: string;    // mp3 / m4a, e.g. '320k'; omitted → best VBR (mp3) / 192k (m4a)
  onProgress?: (p: number) => void;
}

const fmt = (n: number) => n.toFixed(3);

/** Cut / crop / join / convert one clip. Stream copy whenever possible (fast); re-encode only for filters. */
export function render(o: RenderOptions): Promise<Blob> {
  const inputs: Array<[string, Uint8Array]> = [];
  const args: string[] = [];
  const vIn = `in_v.${o.videoExt ?? 'mp4'}`;
  const aIn = `in_a.${o.audioExt ?? 'm4a'}`;
  const isAudioOut = o.output === 'mp3' || o.output === 'm4a' || o.output === 'wav';
  const isImage = o.output === 'png' || o.output === 'jpg';

  // For audio outputs prefer the dedicated audio stream.
  const useVideo = !!o.video && !(isAudioOut && o.audio);
  if (useVideo) {
    inputs.push([vIn, o.video!]);
    if (o.vStart) args.push('-ss', fmt(o.vStart));
    args.push('-i', vIn);
  }
  if (o.audio && !isImage) {
    inputs.push([aIn, o.audio]);
    if (o.aStart ?? o.vStart) args.push('-ss', fmt((o.aStart ?? o.vStart)!));
    args.push('-i', aIn);
  }
  if (o.duration && !isImage) args.push('-t', fmt(o.duration));

  if (isImage) {
    if (o.filter) args.push('-vf', o.filter);
    args.push('-frames:v', '1', ...(o.output === 'jpg' ? ['-q:v', '2'] : []));
    return run(inputs, args, `out.${o.output}`, o.onProgress);
  }
  if (isAudioOut) {
    const br = o.audioBitrate && /^\d{2,3}k$/.test(o.audioBitrate) ? o.audioBitrate : undefined;
    const a = o.output === 'mp3' ? ['-c:a', 'libmp3lame', ...(br ? ['-b:a', br] : ['-q:a', '0'])]
      : o.output === 'wav' ? ['-c:a', 'pcm_s16le']
      : ['-c:a', 'aac', '-b:a', br ?? '192k'];
    args.push('-vn', ...a);
    return run(inputs, args, `out.${o.output}`, o.onProgress);
  }

  // Separate video + audio, no filter → lossless keyframe cut. Cutting each stream on its own makes the
  // video snap back to a keyframe while the audio starts at the exact time, so they drift apart. Instead:
  // pass 1 joins both on one timeline (aligned via each slice's start), pass 2 cuts the joined file —
  // both streams start at the same keyframe and stay in sync (clip may start ≤ one GOP early).
  if (useVideo && o.audio && !o.filter && !o.exact) {
    const vRel = o.vStart ?? 0;
    const aRel = o.aStart ?? vRel;
    const audioCopy = o.audioExt === 'webm' ? ['-c:a', 'aac', '-b:a', '192k'] : ['-c:a', 'copy'];
    if (!vRel && !aRel && !o.duration) {
      return run(inputs, ['-i', vIn, '-i', aIn, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', ...audioCopy, '-movflags', '+faststart'], 'out.mp4', o.onProgress);
    }
    const seek = Math.max(vRel, aRel);
    const mux = [
      '-itsoffset', fmt(seek - vRel), '-i', vIn,
      '-itsoffset', fmt(seek - aRel), '-i', aIn,
      '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy',
      ...audioCopy,
      'mux.mp4',
    ];
    // Find the last video keyframe at/before the requested start and cut BOTH streams there, so audio
    // starts with the picture (no silent lead-in). Packet scan only — no decoding.
    const cut = async (ff: FFmpeg) => {
      let from = seek;
      try {
        await ff.ffprobe(['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'format=start_time:packet=pts_time,flags',
          '-of', 'csv=p=0', 'mux.mp4', '-o', 'probe.txt']);
        const text = new TextDecoder().decode((await ff.readFile('probe.txt')) as Uint8Array);
        const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
        const start = Number(lines.find((l) => !l.includes(',')) ?? 0) || 0;
        const keys = lines.filter((l) => /,K/.test(l)).map((l) => Number(l.split(',')[0]) - start).filter((t) => Number.isFinite(t));
        const k = keys.filter((t) => t <= seek + 0.001).pop();
        if (k !== undefined) from = k;
        ffLog(`[ffmpeg] keyframe ${from.toFixed(2)}s for requested ${seek.toFixed(2)}s (${keys.length} keyframes)`);
      } catch (e) {
        ffLog(`[ffmpeg] keyframe probe failed (${(e as Error).message}), cutting at requested time`);
      }
      return [
        '-ss', fmt(from), '-i', 'mux.mp4',
        ...(o.duration ? ['-t', fmt(o.duration + (seek - from))] : []),
        '-map', '0', '-c', 'copy', '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart',
      ];
    };
    return run(inputs, [mux, cut], 'out.mp4', o.onProgress);
  }

  if (useVideo && o.audio) args.push('-map', '0:v:0', '-map', '1:a:0');
  if (o.filter || o.exact) {
    // Decoding seek: frame-exact start, both streams cut at the same instant.
    // yuv420p requires even width & height; guard against odd-dimension sources (e.g. 480x853 vertical videos).
    const evenScale = 'scale=trunc(iw/2)*2:trunc(ih/2)*2';
    const vf = o.filter ? `${o.filter},${evenScale}` : evenScale;
    args.push('-vf', vf, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-avoid_negative_ts', 'make_zero');
  } else {
    // Single input (Twitch / Instagram / X): one demuxer, so a keyframe cut keeps A/V in sync.
    // make_zero puts the first frame at 0 instead of relying on players honouring MP4 edit lists.
    const audioCodec = o.audioExt === 'webm' ? ['-c:a', 'aac', '-b:a', '192k'] : ['-c:a', 'copy'];
    args.push('-c:v', 'copy', ...audioCodec, '-avoid_negative_ts', 'make_zero');
    if (o.videoExt === 'ts') args.push('-bsf:a', 'aac_adtstoasc');
  }
  args.push('-movflags', '+faststart');
  return run(inputs, args, 'out.mp4', o.onProgress);
}
