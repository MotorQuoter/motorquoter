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
// RERUN_RESTORED_MESSAGE above the report while it is there. A new re-run clears it (withoutRerunFailed, rerun/route.js).

export const RERUN_SNAPSHOT_VERSION = 1;
export const RERUN_FAILED_MARKER = '_rerunFailed';
// Buyer wording — BATCH 270 brief (verbatim).
export const RERUN_RESTORED_MESSAGE = 'Your re-run did not complete. Your original report is shown below and your free re-run has been given back.';

/** vehicle_details without the failed-re-run marker (a new re-run starts clean). */
export function withoutRerunFailed(vd) {
  if (!vd || typeof vd !== 'object' || !(RERUN_FAILED_MARKER in vd)) return vd;
  const { [RERUN_FAILED_MARKER]: _drop, ...rest } = vd;
  return rest;
}

/** The snapshot of a DELIVERED row, written into prior_assessment when a re-run starts. */
export function buildRerunSnapshot(row) {
  return {
    _rerunSnapshot: RERUN_SNAPSHOT_VERSION,
    assessment: row?.assessment ?? null,
    vehicle_details: withoutRerunFailed(row?.vehicle_details ?? null),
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

/** The delivered report held in prior_assessment, whichever shape it is in. */
export function priorReport(prior) {
  return readRerunSnapshot(prior)?.assessment ?? null;
}
