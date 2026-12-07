// Twitch GQL + Usher, ported from backend/src/services/twitch/twitch-stream-resolver.service.ts.
// Runs with the user's own Twitch login (auth-token cookie) so sub-only VODs work when they're subscribed.
import { fetchJson, fetchText } from '../../lib/net';
import { parseMaster, type Variant } from '../../lib/hls';

const CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const PLAYBACK_TOKEN_HASH = '0828119ded1c13477966434e15800ff57ddacf13ba1911c129dc2200705b0712';
const CLIP_TOKEN_HASH = '36b89d2507fce29e5ca551df756d27c1cfe079e2609642b4390aa4c35796eb11';

async function authToken(): Promise<string | null> {
  const r = await chrome.runtime.sendMessage({ target: 'bg', type: 'getCookie', url: 'https://www.twitch.tv', name: 'auth-token' }).catch(() => null);
  return r?.value ?? null;
}

export async function gql<T = any>(body: object): Promise<T> {
  const token = await authToken();
  const headers: Record<string, string> = { 'Client-ID': CLIENT_ID, 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `OAuth ${token}`;
  const data = await fetchJson('https://gql.twitch.tv/gql', { method: 'POST', headers, body: JSON.stringify(body) });
  if (data?.errors?.length) throw new Error(`Twitch: ${data.errors[0].message}`);
  return data.data;
}

const esc = (s: string) => s.replace(/[^\w-]/g, '');

export async function clipInfo(slug: string) {
  const [meta, tok] = await Promise.all([
    gql<any>({ query: `query { clip(slug: "${esc(slug)}") { title durationSeconds thumbnailURL broadcaster { displayName } } }` }),
    gql<any>({ operationName: 'VideoAccessToken_Clip', variables: { slug }, extensions: { persistedQuery: { version: 1, sha256Hash: CLIP_TOKEN_HASH } } }),
  ]);
  const clip = tok?.clip;
  if (!meta?.clip || !clip?.videoQualities?.length) throw new Error('Clip not found');
  const q = new URLSearchParams({ sig: clip.playbackAccessToken.signature, token: clip.playbackAccessToken.value });
  const qualities = (clip.videoQualities as Array<{ quality: string; frameRate: number; sourceURL: string }>)
    .map((v) => ({ height: parseInt(v.quality, 10), fps: Math.round(v.frameRate), url: `${v.sourceURL}?${q}` }))
    .sort((a, b) => b.height - a.height);
  return { meta: meta.clip, qualities };
}

export async function vodMeta(id: string) {
  const d = await gql<any>({ query: `query { video(id: "${esc(id)}") { title lengthSeconds previewThumbnailURL(width: 640, height: 360) owner { displayName } } }` });
  if (!d?.video) throw new Error('VOD not found or deleted');
  return d.video;
}

export async function liveMeta(login: string) {
  // videos(type: ARCHIVE) → the broadcast being recorded right now (status RECORDING) = full DVR from the
  // stream's start, without the stitched ads of the live playlist. Missing if the streamer disabled VODs.
  const d = await gql<any>({ query: `query { user(login: "${esc(login)}") { displayName stream { id title createdAt previewImageURL(width: 640, height: 360) } videos(first: 1, type: ARCHIVE, sort: TIME) { edges { node { id status } } } } }` });
  if (!d?.user) throw new Error('Channel not found');
  if (!d.user.stream) throw new Error(`${d.user.displayName} is offline`);
  const latest = d.user.videos?.edges?.[0]?.node;
  return { ...d.user, dvrVodId: latest?.status === 'RECORDING' ? (latest.id as string) : null };
}

async function playbackToken(target: string, isVod: boolean) {
  const d = await gql<any>({
    operationName: 'PlaybackAccessToken',
    extensions: { persistedQuery: { version: 1, sha256Hash: PLAYBACK_TOKEN_HASH } },
    // 'embed' (like the old backend): fewer stitched ads on live than 'site'.
    variables: { isLive: !isVod, login: isVod ? '' : target, isVod, vodID: isVod ? target : '', playerType: 'embed' },
  });
  const t = isVod ? d?.videoPlaybackAccessToken : d?.streamPlaybackAccessToken;
  if (!t?.value) throw new Error('Twitch refused a playback token');
  return { token: t.value as string, sig: t.signature as string };
}

/** Master playlist variants for a VOD id or a live channel login. */
export async function variants(target: string, isVod: boolean): Promise<Variant[]> {
  const { token, sig } = await playbackToken(target, isVod);
  const params = new URLSearchParams({
    sig, token, allow_source: 'true', allow_audio_only: 'true', allow_spectre: 'false', platform: 'web',
    player_backend: 'mediaplayer', playlist_include_framerate: 'true', supported_codecs: 'avc1',
    p: String(Math.floor(Math.random() * 999999)),
  });
  const url = isVod
    ? `https://usher.ttvnw.net/vod/${esc(target)}.m3u8?${params}`
    : `https://usher.ttvnw.net/api/channel/hls/${esc(target).toLowerCase()}.m3u8?${params}`;
  let text: string;
  try {
    text = await fetchText(url);
  } catch (err: any) {
    if (isVod && String(err?.message).includes('403')) {
      throw new Error('This VOD is subscriber-only. Log in to Twitch in this browser with a subscribed account.');
    }
    throw err;
  }
  return parseMaster(text, url);
}

// ── Hidden DVR (TwitchRecover method) ───────────────────────────────────────────────────────────
// When the current broadcast's VOD isn't public (hidden / sub-only / published later), the recording still
// exists on Twitch's VOD CDN at a path derived from login + stream id + stream start:
//   https://<cdn>/<sha1(login_streamId_startUnix)[0:20]>_<login>_<streamId>_<startUnix>/<quality>/index-dvr.m3u8
// If Twitch moves VODs to new CDN hosts, add them to VOD_CDNS.
const VOD_CDNS = [
  'd2nvs31859zcd8.cloudfront.net', 'd2aba1wr3818hz.cloudfront.net', 'dqrpb9wgowsf5.cloudfront.net', 'ds0h3roq6wcgc.cloudfront.net',
  'd2e2de1etea730.cloudfront.net', 'dgeft87wbj63p.cloudfront.net', 'd1m7jfoe9zdc1j.cloudfront.net', 'd3vd9lfkzbru3h.cloudfront.net',
  'd1ymi26ma8va5x.cloudfront.net', 'd2vjef5jvl6bfs.cloudfront.net', 'd3fi1amfgojobc.cloudfront.net', 'd1mhjrowxxagfy.cloudfront.net',
  'ddacn6pr5v0tl.cloudfront.net', 'd3aqoihi2n8ty8.cloudfront.net', 'd6tizftlrpuof.cloudfront.net', 'd2um2qdswy1tb0.cloudfront.net',
  'd1xhnb4ptk05mw.cloudfront.net', 'd6d4ismr40iw.cloudfront.net', 'vod-secure.twitch.tv', 'vod-metro.twitch.tv', 'vod-pop-secure.twitch.tv',
];
const DVR_QUALITIES: Array<{ path: string; name: string; height?: number }> = [
  { path: 'chunked', name: 'source' }, { path: '1080p60', name: '1080p60', height: 1080 }, { path: '720p60', name: '720p60', height: 720 },
  { path: '720p30', name: '720p', height: 720 }, { path: '480p30', name: '480p', height: 480 }, { path: '360p30', name: '360p', height: 360 },
  { path: '160p30', name: '160p', height: 160 }, { path: 'audio_only', name: 'audio_only' },
];

async function sha1Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const ok = (u: string) => fetch(u).then((r) => r.ok, () => false);

/** Finds the in-progress recording of a live stream even when its VOD is hidden. Null if none. */
export async function hiddenDvrVariants(login: string, streamId: string, createdAt: string, sourceHeight?: number): Promise<Variant[] | null> {
  const start = Math.floor(Date.parse(createdAt) / 1000);
  for (const ts of [start, start + 1, start - 1]) {
    const base = `${login.toLowerCase()}_${streamId}_${ts}`;
    const dir = `${(await sha1Hex(base)).slice(0, 20)}_${base}`;
    const hits = await Promise.all(VOD_CDNS.map(async (d) => ((await ok(`https://${d}/${dir}/chunked/index-dvr.m3u8`)) ? d : null)));
    const host = hits.find(Boolean);
    if (!host) continue;
    const found = await Promise.all(DVR_QUALITIES.map(async (q): Promise<Variant | null> => {
      const url = `https://${host}/${dir}/${q.path}/index-dvr.m3u8`;
      return (await ok(url)) ? { url, name: q.name, height: q.height ?? (q.path === 'chunked' ? sourceHeight : undefined) } : null;
    }));
    const variants = found.filter((v): v is Variant => !!v);
    console.log(`[ClipFlow ext] Twitch hidden DVR found on ${host}: ${variants.map((v) => v.name).join(', ')}`);
    return variants;
  }
  return null;
}
