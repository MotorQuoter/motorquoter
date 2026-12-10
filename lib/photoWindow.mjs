// batch 271 1 (Vincent, 10 Dec 13:59 — BATCH 270 flag 2): THE ONE OWNER of the salvage photo window. BROWSER-SAFE, no imports.
// Vincent's rule (batch 39-42): an assessment's photos live PHOTO_RETENTION_HOURS from the row's created_at, then the daily
// sweep (lib/imageRetention.mjs sweepExpiredImages, app/api/cron/sweep-images) clears them and stamps images_purged_at.
// A re-run needs that window: past it, /api/salvage/rerun refuses (nothing written) and the page hides the Re-run button.
export const PHOTO_RETENTION_HOURS = 24;

// The page's retention note (Vincent approved as written, batch 42) — one owner: the page renders it, and the re-run refusal
// answers with it.
export const PHOTO_WINDOW_NOTE = `Your photos and this report are kept for ${PHOTO_RETENTION_HOURS} hours — a re-run is free within that window. After ${PHOTO_RETENTION_HOURS} hours the photos are cleared and a new assessment is a new purchase.`;

/** The ISO time a row's photo window closes (created_at + PHOTO_RETENTION_HOURS); null when created_at is unreadable. */
export function photoWindowEndsAt(row) {
  const t = Date.parse(row?.created_at ?? '');
  return Number.isFinite(t) ? new Date(t + PHOTO_RETENTION_HOURS * 3600 * 1000).toISOString() : null;
}

/** true once the photos are gone (images_purged_at) or the window has passed by the purge's own rule (created_at age). */
export function isPastPhotoWindow(row, now = Date.now()) {
  if (row?.images_purged_at) return true;
  const end = Date.parse(photoWindowEndsAt(row) ?? '');
  return Number.isFinite(end) && now >= end;
}
