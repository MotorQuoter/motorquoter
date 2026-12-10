// batch 270 (Vincent, 10 Dec 13:32 — "y" to Cowork's recommendation on BATCH 269's flag): a failed re-run gives the buyer
// back their original report, whole. Browser-safe, no I/O — the one owner of the re-run SNAPSHOT shape.
//
// The snapshot lives in the existing `prior_assessment` column (jsonb — TASK-0 3, no schema change). /api/salvage/rerun
// writes it in the SAME update that blanks `assessment`; it carries every field a delivered report is rendered from
// (TASK-0 1): the report, the details it was built on, its photo list, its market, the delivered status, and the row's
// previous prior_assessment (so a restore puts the row back exactly as it was).
//
// Older rows carry a bare report in prior_assessment (batch 103 shape). readRerunSnapshot reads both: a bare report restores
// the report only (the details / photos / market of the re-run stay — that is all an old row kept).
//
// A restore (lib/runLifecycle.mjs restoreDeliveredReport) stamps vehicle_details._rerunFailed { at, cause }; the page shows
// RERUN_RESTORED_MESSAGE above the report while it is there. A new re-run clears it (withoutRerunMarkers, rerun/route.js).
//
// batch 271 2 (BATCH 270 flag 3): rerun-submit stamps vehicle_details._rerunSubmittedAt in its one write. A re-run that was
// started (count used, snapshot kept, report blanked, 'pending') but whose photos were never submitted is ABANDONED
// (isAbandonedRerun): the assess GET puts the report back (cause 'rerun-abandoned') instead of running a new assessment on
// the original photos. The note for that case is RERUN_ABANDONED_MESSAGE (rerunNoteFor picks by cause).

export const RERUN_SNAPSHOT_VERSION = 1;
export const RERUN_FAILED_MARKER = '_rerunFailed';
// Buyer wording — BATCH 270 brief (verbatim).
export const RERUN_RESTORED_MESSAGE = 'Your re-run did not complete. Your original report is shown below and your free re-run has been given back.';
// batch 271 2 — BATCH 271 brief (Cowork's preferred, accurate wording).
export const RERUN_ABANDONED_MESSAGE = 'Your re-run was not started. Your original report is shown below and your free re-run is still available.';
export const RERUN_SUBMITTED_MARKER = '_rerunSubmittedAt';
export const RERUN_ABANDONED_CAUSE = 'rerun-abandoned';

/** The note shown above a restored report, from its _rerunFailed marker (or a reply's cause). */
export function rerunNoteFor(marker) {
  return marker?.cause === RERUN_ABANDONED_CAUSE ? RERUN_ABANDONED_MESSAGE : RERUN_RESTORED_MESSAGE;
}

/** vehicle_details without the re-run markers — _rerunFailed (batch 270) and _rerunSubmittedAt (batch 271 2). A new re-run
 *  starts clean. Returns the same object when neither is present. */
export function withoutRerunMarkers(vd) {
  if (!vd || typeof vd !== 'object' || !(RERUN_FAILED_MARKER in vd || RERUN_SUBMITTED_MARKER in vd)) return vd;
  const { [RERUN_FAILED_MARKER]: _f, [RERUN_SUBMITTED_MARKER]: _s, ...rest } = vd;
  return rest;
}
/** true when vehicle_details carries either re-run marker. */
export function hasRerunMarkers(vd) {
  return !!vd && typeof vd === 'object' && (RERUN_FAILED_MARKER in vd || RERUN_SUBMITTED_MARKER in vd);
}

/** The snapshot of a DELIVERED row, written into prior_assessment when a re-run starts. */
export function buildRerunSnapshot(row) {
  return {
    _rerunSnapshot: RERUN_SNAPSHOT_VERSION,
    assessment: row?.assessment ?? null,
    vehicle_details: withoutRerunMarkers(row?.vehicle_details ?? null),
    image_paths: row?.image_paths ?? null,
    market: row?.market ?? null,
    status: row?.status ?? null,
    prior_assessment: row?.prior_assessment ?? null,
  };
}

const isSnapshot = (v) => !!v && typeof v === 'object' && v._rerunSnapshot === RERUN_SNAPSHOT_VERSION;

/**
 * What a re-run can be restored to, from a row's prior_assessment. null = nothing to restore.
 *   snapshot → { legacy:false, assessment, vehicle_details, image_paths, market, status, prior_assessment }
 *   bare report (older rows) → { legacy:true, assessment }
 */
export function readRerunSnapshot(prior) {
  if (prior == null || typeof prior !== 'object') return null;
  if (isSnapshot(prior)) {
    if (prior.assessment == null) return null;
    return { legacy: false, assessment: prior.assessment, vehicle_details: prior.vehicle_details ?? null, image_paths: prior.image_paths ?? null,
      market: prior.market ?? null, status: prior.status ?? null, prior_assessment: prior.prior_assessment ?? null };
  }
  return { legacy: true, assessment: prior };
}

/**
 * batch 271 2 — a re-run that was started but never submitted: 'pending', no report, a batch 270 SNAPSHOT kept, and no
 * _rerunSubmittedAt. Only the snapshot shape counts — an older row's bare prior_assessment is not judged (it runs as before).
 */
export function isAbandonedRerun(row) {
  if (!row || row.status !== 'pending' || row.assessment != null) return false;
  const snap = readRerunSnapshot(row.prior_assessment);
  return !!snap && !snap.legacy && !(row.vehicle_details && RERUN_SUBMITTED_MARKER in row.vehicle_details);
}

/** The delivered report held in prior_assessment, whichever shape it is in. */
export function priorReport(prior) {
  return readRerunSnapshot(prior)?.assessment ?? null;
}
