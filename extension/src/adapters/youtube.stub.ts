// Store build: YouTube downloading is not allowed on the Chrome Web Store.
import type { Adapter } from './types';

export const youtube: Adapter | null = null;

export async function fetchCaptionCues(): Promise<never> {
  throw new Error('YouTube is only available in the full ClipFlow extension');
}
