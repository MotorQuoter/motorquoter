// batch 267 1a (Vincent, 10 Dec: "Do all" — BATCH 265 flag): a run never starts on photos that are not there.
// checkout and promo-checkout refuse — BEFORE any row, Stripe session, promo use or free-report token — when an
// imagePaths entry is not an upload path or is not in bucket `lot-images`. Before this, checkout only counted the
// paths, so a row whose photos were never stored was charged, claimed 'processing', and stranded by the 410 in the
// assess GET (route.js photo fetch).
//
// The only path shape the app writes: `${assessmentId}/${i}.jpg`, assessmentId a UUID — upload-urls/route.js:32
// (signed browser uploads) and extract-zip/route.js:152 (server-side zip). Anything else is refused.
// One storage `list` per folder (normally one folder per lot), not one round trip per photo.

export const PHOTO_BUCKET = 'lot-images';
export const PHOTOS_NOT_UPLOADED_MESSAGE = "Some of your photos didn't finish uploading. Please add them again and retry.";

const UPLOAD_PATH_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(\d{1,3})\.jpg$/i;

/** { folder, name } for an upload path, or null for any other string. */
export function parseUploadPath(p) {
  const m = typeof p === 'string' ? UPLOAD_PATH_RE.exec(p) : null;
  return m ? { folder: m[1], name: `${m[2]}.jpg` } : null;
}

/**
 * Check every path is an upload path and is stored. Returns
 *   { ok: true }                                   all present
 *   { ok: false, badShape: [...], missing: [...] } refuse with PHOTOS_NOT_UPLOADED_MESSAGE
 *   { ok: true, checkFailed: '<error>' }           storage could not be listed — the run is ALLOWED and the caller logs it
 *                                                  (a paying customer is never blocked by a failed check; if a photo
 *                                                  really is missing, the assess GET now settles the run at once —
 *                                                  refund / free report restored — batch 267 1b).
 */
export async function checkUploadedPhotos(supabase, paths) {
  const badShape = [];
  const byFolder = new Map();
  for (const p of paths || []) {
    const parsed = parseUploadPath(p);
    if (!parsed) { badShape.push(String(p)); continue; }
    if (!byFolder.has(parsed.folder)) byFolder.set(parsed.folder, []);
    byFolder.get(parsed.folder).push({ path: p, name: parsed.name });
  }
  if (badShape.length) return { ok: false, badShape, missing: [] };

  const missing = [];
  for (const [folder, wanted] of byFolder) {
    let listed;
    try {
      const { data, error } = await supabase.storage.from(PHOTO_BUCKET).list(folder, { limit: 1000 });
      if (error) return { ok: true, checkFailed: error.message || String(error) };
      listed = new Set((data || []).map((o) => o?.name));
    } catch (err) {
      return { ok: true, checkFailed: err?.message || String(err) };
    }
    for (const w of wanted) if (!listed.has(w.name)) missing.push(w.path);
  }
  return missing.length ? { ok: false, badShape: [], missing } : { ok: true };
}
