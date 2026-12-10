// batch 252 A1/A3/B — THE ONE OWNER OF "IS THIS RUN DEAD, AND WHAT HAPPENS THEN".
//
// A1 (Vincent, 19 Nov): the assess route's maxDuration is 800 s (Pro + fluid). A run is only judged dead once it CANNOT
// still be alive: STALE_RUN_SECS after the run's own start stamp (`vehicle_details._runProgress.startedAt`, written in
// the same update that claims status 'processing' on the paid path). 900 = 800 + 100 s margin. The start stamp is written
// before the image fetch and the pipeline, and Vercel's kill counts from the request's start (earlier still), so at
// startedAt + 900 the function has been gone for at least 100 s.
// A row with no start stamp (a legacy row, or a promo row whose separate stamp write failed) falls back to created_at,
// which is EARLIER than the run start by the whole checkout/upload time, so it gets a far wider window.
//
// A3: `_runProgress` = { sha, startedAt, phase, ms } in vehicle_details, written at phase boundaries. A stamp write
// never fails the run (the route swallows and logs it). `assessment` stays null until the final save.
//
// B (commercial ruling, Vincent 19 Nov: "yes"): a PAID run found dead (status 'processing', assessment null, past the
// window) is refunded once, idempotently, through refundSalvageCharge (the helper the 529 abort and the failed-save path
// share; it reads the intent's refunds first and never refunds twice). A promo / free run is reset to promo_redeemed so
// the same session runs again — the use it consumed is restored by that reset, never by a counter decrement (that would
// hand back a second use). Never refunded: a run that completed (assessment present), a run that could still be alive
// (inside the window), a re-run of a report already delivered (rerun_count >= 1 or prior_assessment present — the buyer
// got what they paid for), or a row another request has already settled (the status flip is the lock).
import { refundSalvageCharge } from './salvageRefund.mjs';
import { readRerunSnapshot, rerunNoteFor, RERUN_FAILED_MARKER } from './rerunSnapshot.mjs';   // batch 270; batch 271 2: note by cause
import { forBuyer } from './runFacts.mjs';
import { isPastPhotoWindow } from './photoWindow.mjs';   // batch 271 1

export const RUN_MAX_SECS = 800;          // = export const maxDuration in app/api/salvage/assess/route.js (validator pins both)
export const STALE_RUN_SECS = 900;        // from _runProgress.startedAt: RUN_MAX_SECS + 100 s margin
export const STALE_FALLBACK_SECS = 1800;  // from created_at (no start stamp): checkout + upload time on top of the run

// Buyer wording — Vincent, batch 252 B1 (verbatim).
export const RUN_DIED_REFUNDED_MESSAGE = 'Your assessment did not complete, so we have refunded your payment in full. You can run it again from the salvage page.';
export const RUN_DIED_FREE_MESSAGE = 'Your assessment did not complete. Your free report has not been used - you can run it again.';
export function runDiedRefundFailedMessage(reference) {
  return `Your assessment did not complete. We could not refund your payment automatically — please contact support@motorquoter.app and we will refund you straight away.${reference ? ` (Reference: ${reference}).` : ''}`;
}
// A dead free RE-RUN of a delivered paid report: nothing to refund (the report was delivered); the old wording stands.
export const RUN_TIMED_OUT_MESSAGE = 'Assessment timed out — please try again';
// batch 269 2 (Vincent, 10 Dec — BATCH 267 flag 2): a free re-run of a delivered report whose photos could not be loaded.
export const RERUN_PHOTOS_FAILED_MESSAGE = "We couldn't load the photos for this re-run. Your original report is unchanged.";

// batch 260 2 (ultrareview: refund + report race). A paid dead run is settled under a LOCK written in the SAME update that
// flips 'processing' -> 'failed': vehicle_details._settling = { at, token }. The run path refuses a row while the lock is held
// (isSettling - the route's guard sits before the batch 140 refund check), so no second request can start a run in the gap
// between the flip and the Stripe refund. The final mark is filtered on the lock's token (and status 'failed'), so it can never
// write over a newer run. The lock is released only by that final mark, once the refund attempt has finished. It expires after
// SETTLE_LOCK_SECS = STALE_RUN_SECS: a settle runs inside one request (maxDuration RUN_MAX_SECS), so at expiry the settling
// request is gone; after that the batch 140 Stripe check is the record (refunded -> refused; not -> may run).
export const SETTLE_LOCK_SECS = STALE_RUN_SECS;
// batch 260 4: the ops alert kind for a failed dead-run refund — per salvage id (see settleDeadRun).
export const refundFailedAlertKind = (salvageId) => `run-died-refund-failed:${salvageId ?? 'unknown'}`;
/** true while a dead run's settle lock is held (not expired). */
export function isSettling(row, now = Date.now()) {
  const at = Date.parse(row?.vehicle_details?._settling?.at ?? '');
  return Number.isFinite(at) && (now - at) / 1000 <= SETTLE_LOCK_SECS;
}
const newToken = () => (globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);

// batch 260 3 (ultrareview: stale refund_failed marker). The dead-run markers belong to the run that died. The claim that
// starts a NEW run clears them (this is their one owner), so a live run is never reported as "failed, could not refund" and a
// delivered report never carries an old run's marker.
export const RUN_MARKERS = Object.freeze(['_refunded', '_runDied', '_settling']);
export function clearRunMarkers(vd) {
  const out = { ...(vd || {}) };
  for (const k of RUN_MARKERS) delete out[k];
  return out;
}

/** The run-start stamp, written with status 'processing'. */
export function runStartStamp(sha, now = Date.now()) {
  return { sha: sha || 'n/a', startedAt: new Date(now).toISOString(), phase: 'start', ms: 0 };
}

/** { ageSec, basis, windowSec } for a row { created_at, vehicle_details: { _runProgress } }. */
export function runAge(row, now = Date.now()) {
  const started = Date.parse(row?.vehicle_details?._runProgress?.startedAt ?? '');
  if (Number.isFinite(started)) return { ageSec: (now - started) / 1000, basis: 'startedAt', windowSec: STALE_RUN_SECS };
  const created = Date.parse(row?.created_at ?? '');
  if (Number.isFinite(created)) return { ageSec: (now - created) / 1000, basis: 'created_at', windowSec: STALE_FALLBACK_SECS };
  return { ageSec: Infinity, basis: 'none', windowSec: STALE_FALLBACK_SECS };
}

/** true only when the row is a run that cannot still be alive. */
export function isRunDead(row, now = Date.now()) {
  if (row?.status !== 'processing' || row?.assessment != null) return false;
  const { ageSec, windowSec } = runAge(row, now);
  return ageSec > windowSec;
}

/** A re-run of a report the buyer already received (rerun/route.js sets rerun_count and keeps prior_assessment). */
export function isDeliveredRerun(row) {
  return (row?.rerun_count ?? 0) >= 1 || row?.prior_assessment != null;
}

/**
 * Settle a dead run. Caller has already checked isRunDead(row). Injected effects (no Supabase / Stripe import here):
 *   claimDead(nextStatus, vdPatch, cols) → Promise<boolean>  atomic flip 'processing' → nextStatus where assessment is null,
 *                                             merging vdPatch into vehicle_details IN THE SAME UPDATE; true = this request
 *                                             won (exactly one request settles a dead run). `cols` (batch 269 2) = extra
 *                                             columns in the same update — only `rerun_count` is ever passed.
 *   markRow(fields, token) → Promise          merge fields into vehicle_details (a null value removes the key) ONLY where
 *                                             status is 'failed' and _settling.token === token; throws when no row matched
 *                                             (logged, never thrown out of here)
 *   claimRestore(patch, fromStatus) → Promise<boolean>  batch 270 2: the guarded restore write (restoreDeliveredReport below);
 *                                             when given, a re-run of a delivered report is put back whole for every cause
 *   reread()              → Promise<row>      the row after losing the flip
 *   stripe                                    Stripe client (paid only)
 *   alert(kind, subject, body)                ops page on a refund failure
 *   cause                                     'run-died' (default: a dead run found by isRunDead) or 'photos-failed'
 *                                             (batch 267 1b: the assess GET's photo fetch failed right after its own claim —
 *                                             the run is settled at once, never left 'processing'). Only the log tag, the
 *                                             Stripe refund reason and the marker's reason differ; the flips, the lock,
 *                                             the refund owner, the alert and the buyer words are the same.
 * Returns { http, body } for the route to send.
 */
export async function settleDeadRun({ row, promo, salvageId, paymentIntentId, chargeAmount, stripe, claimDead, claimRestore, markRow, reread, alert, log = console.error, now = Date.now(), token = newToken(), cause = 'run-died' } = {}) {
  const phase = row?.vehicle_details?._runProgress?.phase ?? 'unknown';
  const at = new Date(now).toISOString();
  const age = runAge(row, now);
  const died = cause === 'run-died';
  const markerReason = died ? 'run died' : cause;
  const tag = died
    ? `[RUN DIED] salvageId=${salvageId} phase=${phase} age=${Math.round(age.ageSec)}s basis=${age.basis}`
    : `[RUN SETTLED] cause=${cause} salvageId=${salvageId} phase=${phase}`;

  // batch 270 2: a re-run of a DELIVERED report — for ANY cause (dead run, photos failed) — puts the delivered row back whole
  // (restoreDeliveredReport, the one owner). No refund. Checked before every other branch. Only a re-run whose delivered
  // state was never kept (no snapshot and no bare prior_assessment) falls through to the branches below, unchanged.
  if (claimRestore && isDeliveredRerun(row)) {
    const restored = await restoreDeliveredReport({ row, cause, claimRestore, now, log, salvageId });
    if (restored) return restored;
  }

  // batch 269 2 (Vincent, 10 Dec — BATCH 267 flag 2): a free re-run of a DELIVERED report (paid or promo) whose photos failed
  // to load. No refund — the report was delivered. The re-run was consumed by /api/salvage/rerun (rerun_count + 1, before the
  // run); it is given back IN THE SAME FLIP (rerun_count − 1, never below 0), so the buyer keeps the free re-run. The flip
  // writes status, vehicle_details and rerun_count only, filtered on status 'processing' AND assessment IS NULL — it never
  // writes `assessment` or `prior_assessment`, so the delivered report (kept in prior_assessment by rerun/route.js) is
  // untouched. Checked BEFORE the promo branch so a promo-delivered re-run is not told its free report "has not been used".
  // A promo row goes back to 'promo_redeemed' (the state its claim accepts), a paid row to 'failed'.
  // The dead-run re-run (cause 'run-died') keeps its words, status and branch order below — unchanged.
  if (!died && isDeliveredRerun(row)) {
    const keepRerun = { rerun_count: Math.max(0, (row?.rerun_count ?? 0) - 1) };
    const won = await claimDead(promo ? 'promo_redeemed' : 'failed', { _runDied: { at, phase, kind: 'rerun', cause } }, keepRerun);
    if (!won) return loserReply(await safe(reread), log, tag);
    log(`${tag} free re-run of a delivered report — photos not loaded; no refund (report delivered); re-run given back (rerun_count ${row?.rerun_count ?? 0} → ${keepRerun.rerun_count})`);
    return { http: 500, body: { error: RERUN_PHOTOS_FAILED_MESSAGE, runDied: true, refundStatus: 'no_charge' } };
  }

  // batch 260 2: no money moves on these two branches, so their marker is written IN the flip — no later write can land on a
  // newer run.
  if (promo) {
    const won = await claimDead('promo_redeemed', { _runDied: { at, phase, kind: 'promo', ...(died ? {} : { cause }) } });
    if (!won) return loserReply(await safe(reread), log, tag);
    log(`${tag} promo/free — reset to promo_redeemed; the same session runs again (use restored)`);
    return { http: 500, body: { error: RUN_DIED_FREE_MESSAGE, runDied: true, refundStatus: 'no_charge' } };
  }

  if (isDeliveredRerun(row)) {
    const won = await claimDead('failed', { _runDied: { at, phase, kind: 'rerun', ...(died ? {} : { cause }) } });
    if (!won) return loserReply(await safe(reread), log, tag);
    log(`${tag} free re-run of a delivered report — no refund (the paid report was delivered); reset to failed`);
    return { http: 500, body: { error: RUN_TIMED_OUT_MESSAGE, runDied: true, refundStatus: 'no_charge' } };
  }

  // batch 260 2: the paid refund branch takes the settle lock in the flip; it is released only by the final, token-filtered mark.
  const won = await claimDead('failed', { _settling: { at, token } });
  if (!won) return loserReply(await safe(reread), log, tag);

  const refund = await refundSalvageCharge(stripe, { paymentIntentId, chargeAmount, salvageId, reason: cause });
  if (refund.status === 'refunded') {
    log(`${tag} refunded refundId=${refund.refundId} idempotent=${refund.idempotent} paymentIntentId=${paymentIntentId} amount=${chargeAmount}`);
    await safeMark(markRow, { _refunded: { at, reason: markerReason, phase, refundId: refund.refundId ?? null, status: 'refunded' }, _settling: null }, log, tag, token);
    return { http: 500, body: { error: RUN_DIED_REFUNDED_MESSAGE, refunded: true, refundStatus: 'refunded', runDied: true } };
  }
  log(`${tag} REFUND FAILED paymentIntentId=${paymentIntentId ?? 'none'} amount=${chargeAmount ?? 'none'} error=${JSON.stringify(refund.error)}`);
  await safeMark(markRow, { _refunded: { at, reason: markerReason, phase, refundId: null, status: 'refund_failed', error: String(refund.error ?? '') }, _settling: null }, log, tag, token);
  try {
    // batch 260 4: one alert per customer — the salvage id is in the kind, so the 60-minute throttle (keyed on kind) never swallows
    // a second customer's hand-refund in the same hour.
    await alert?.(refundFailedAlertKind(salvageId), died ? 'MotorQuoter: a dead paid assessment could not be refunded' : 'MotorQuoter: a paid assessment could not be refunded',
      `salvage ${salvageId}, payment intent ${paymentIntentId ?? 'not captured'}, amount ${chargeAmount ?? '?'}: ${died ? `the run died in phase ${phase}` : `the run stopped (${cause})`} and the automatic refund failed (${refund.error}). Refund it by hand.`);
  } catch (err) { log(`${tag} alert failed: ${err?.message || err}`); }
  return { http: 500, body: { error: runDiedRefundFailedMessage(paymentIntentId || salvageId), refunded: false, refundStatus: 'refund_failed', runDied: true } };
}

// batch 260 10 (ultrareview): THE ONE OWNER of "what does a settled dead run tell the buyer", read from the row's markers. Both the
// assess GET's lost-flip reply (loserReply) and the status poll (lib/assessStatus.mjs statusReply) call it, so the two can never
// give the same buyer different words or refund flags. null = no settled outcome to report (a live run, a held settle lock, or
// no marker). A 'processing' row is a live run (its markers were cleared by its claim, batch 260 3). The promo marker counts only
// while the row is 'promo_redeemed' (the state the promo settle leaves it in).
export function diedReplyFromMarkers(row) {
  if (!row || row.status === 'processing') return null;
  const vd = row.vehicle_details || {};
  if (vd._refunded?.status === 'refunded') return { error: RUN_DIED_REFUNDED_MESSAGE, refunded: true, refundStatus: 'refunded' };
  if (vd._refunded?.status === 'refund_failed') return { error: runDiedRefundFailedMessage(null), refunded: false, refundStatus: 'refund_failed' };
  if (vd._runDied?.kind === 'promo' && row.status === 'promo_redeemed') return { error: RUN_DIED_FREE_MESSAGE, refunded: false, refundStatus: 'no_charge' };
  return null;
}

// Another request settled (or a run started) between our read and our flip: report what the row now says, never act.
// batch 270 2 — THE ONE OWNER of "a failed re-run gives the buyer back their original report, whole". Called from every
// failure exit of a re-run (settleDeadRun above for a dead run / photos that would not load; the assess GET for the 529 abort,
// a failed save, the generic catch, no photos, expired photos). Puts back exactly the delivered state kept by
// /api/salvage/rerun (lib/rerunSnapshot.mjs): the report, its vehicle_details, image_paths, market, delivered status and the
// earlier prior_assessment — plus rerun_count given back (never below 0) and vehicle_details._rerunFailed { at, cause }.
// No refund, no Stripe call. An older row with a bare prior_assessment gets its report back (and the re-run back); its
// details / photos / market stay as the re-run left them (the old shape kept nothing else).
// Injected effect: claimRestore(patch, fromStatus) → Promise<boolean> — ONE guarded update of `patch`, filtered on
// status = fromStatus ('processing' unless the exit runs before the claim) AND assessment IS NULL; true = this request won.
// Returns null when there is nothing to restore (the caller keeps its own path), else { http, body }: 200 with the report and
// restored:true when this request restored it; 409 "already in progress" when another request got there first (the page
// polls the status route, which shows the restored report).
export async function restoreDeliveredReport({ row, cause = 'error', claimRestore, fromStatus = 'processing', now = Date.now(), log = console.error, salvageId = row?.id } = {}) {
  const snap = readRerunSnapshot(row?.prior_assessment);
  if (!snap || typeof claimRestore !== 'function') return null;
  const at = new Date(now).toISOString();
  const baseVd = snap.legacy ? clearRunMarkers(row?.vehicle_details) : (snap.vehicle_details || {});
  const vehicle_details = { ...baseVd, [RERUN_FAILED_MARKER]: { at, cause } };
  const rerun_count = Math.max(0, (row?.rerun_count ?? 0) - 1);
  const patch = snap.legacy
    ? { assessment: snap.assessment, status: 'assessed', rerun_count, vehicle_details }
    : { assessment: snap.assessment, status: snap.status || 'assessed', rerun_count, vehicle_details,
        image_paths: snap.image_paths, market: snap.market ?? row?.market ?? 'GB', prior_assessment: snap.prior_assessment };
  let won = false;
  try { won = await claimRestore(patch, fromStatus); } catch (err) { log(`[RERUN RESTORE] salvageId=${salvageId} write threw: ${err?.message || err}`); }
  if (!won) {
    log(`[RERUN RESTORE] salvageId=${salvageId} cause=${cause} — no row matched status=${fromStatus} with no report (another request settled it, or the write failed); no action`);
    return { http: 409, body: { error: 'Assessment already in progress' } };
  }
  log(`[RERUN RESTORED] salvageId=${salvageId} cause=${cause} shape=${snap.legacy ? 'legacy-bare-report' : 'snapshot'} — delivered report put back, no refund, rerun_count ${row?.rerun_count ?? 0} → ${rerun_count}`);
  const market = patch.market ?? row?.market ?? 'GB';
  return { http: 200, body: {
    restored: true, notice: rerunNoteFor(vehicle_details[RERUN_FAILED_MARKER]), refundStatus: 'no_charge',
    assessment: forBuyer(snap.assessment), vehicleDetails: vehicle_details, market, rerunCount: rerun_count,
    photosExpired: isPastPhotoWindow(row, now),   // batch 271 1
    bregoData: vehicle_details.bregoValuation ?? null,
  } };
}

function loserReply(row, log, tag) {
  const d = diedReplyFromMarkers(row);
  if (d) return { http: 500, body: { ...d, runDied: true } };
  log(`${tag} lost the settle race — row status=${row?.status ?? '?'}; no action`);
  return { http: 409, body: { error: 'Assessment already in progress' } };
}
async function safe(fn) { try { return await fn?.(); } catch { return null; } }
async function safeMark(markRow, fields, log, tag, token) {
  try { await markRow?.(fields, token); } catch (err) { log(`${tag} row mark failed: ${err?.message || err}`); }
}
