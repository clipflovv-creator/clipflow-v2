import type { Adapter } from './types';
import { youtube } from './youtube';   // replaced by youtube.stub.ts in the store build
import { instagram } from './instagram';
import { twitter } from './twitter';
import { twitch } from './twitch';
import { facebook } from './facebook';

const ADAPTERS: Adapter[] = [youtube, instagram, twitter, twitch, facebook].filter((a): a is Adapter => !!a);

export function findAdapter(rawUrl: string): { adapter: Adapter; url: URL } {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new Error('That is not a valid link');
  }
  const adapter = ADAPTERS.find((a) => a.match(url));
  if (!adapter) {
    const yt = /(^|\.)youtube\.com$|^youtu\.be$/.test(url.hostname);
    throw new Error(yt && __BUILD__ === 'store'
      ? 'YouTube is only available in the full ClipFlow extension'
      : 'This site is not supported yet');
  }
  return { adapter, url };
}
