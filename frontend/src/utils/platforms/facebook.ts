/**
 * ============================================================================
 * FACEBOOK PLATFORM HANDLER (Frontend)
 * ============================================================================
 */

export function isFacebookUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  const u = url.toLowerCase();
  return u.includes('facebook.com') || u.includes('fb.watch');
}

export function isFacebookReel(url: string | null | undefined): boolean {
  if (!url) return false;
  const u = url.toLowerCase();
  return u.includes('/reel/') || u.includes('/reels/') || u.includes('/share/r/');
}
