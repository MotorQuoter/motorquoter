// batch 260 (Vincent, 24 Nov 17:16: "y") — fixes for the cloud ultrareview findings + two bonnet-wording rulings.
// £0: no network (fetch stubbed to throw), no Stripe, no model; the state machine runs on injected effects.
//   node --loader ./scripts/lib/alias-loader.mjs scripts/validate-batch260.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

process.env.ANTHROPIC_API_KEY = 'stub';
globalThis.fetch = async (url) => { throw new Error(`validate-batch260: unexpected network call ${url}`); };

// ── 1. a refunded 409 never polls ──
const { shouldPoll } = await import('@/lib/assessPoll.mjs');
const { REFUNDED_SESSION_MESSAGE } = await import('@/lib/salvageRefund.mjs');
test('1. 409 split: "in progress" polls; a refunded 409 goes straight to the refunded message (no Retry)', () => {
  assert.equal(shouldPoll({ httpStatus: 409, body: { error: 'Assessment already in progress' } }), true);
  assert.equal(shouldPoll({ httpStatus: 409, body: null }), true, 'a 409 with no JSON body still polls');
  assert.equal(shouldPoll({ httpStatus: 409, body: { refunded: true, error: REFUNDED_SESSION_MESSAGE } }), false);
  assert.equal(shouldPoll({ networkError: true }), true);
  for (const s of [200, 402, 410, 500, 503]) assert.equal(shouldPoll({ httpStatus: s, body: {} }), false, String(s));
  const page = readFileSync('app/salvage/success/page.js', 'utf8');
  assert.ok(page.includes('if (!fromPoll && shouldPoll({ httpStatus: res.status, body: data })) return pollForResult();'));
  // the next line sends a non-ok reply to failWith, which sets `refunded` from the body — the Retry button reads it
  assert.ok(page.includes("if (!res.ok) return failWith(data, `Assessment failed (${res.status})`);"));
  assert.ok(page.includes("setRefunded(data?.refunded === true || data?.refundStatus === 'refunded');"));
});

// ── 2. the settle lock: refund and report can never both happen ──
const LC = await import('@/lib/runLifecycle.mjs');
const { statusReply } = await import('@/lib/assessStatus.mjs');
const NOW = Date.parse('2026-11-24T18:00:00Z');
const ago = (s) => new Date(NOW - s * 1000).toISOString();
const quiet = () => {};
// A fake row + the route's two effects, with the route's own filters: claim only 'processing' rows with no report; mark only the
// row this settle locked (status 'failed' + its own token). `onRefund` runs INSIDE the Stripe refund call (the race window).
function world(row, { onRefund = null, createThrows = false } = {}) {
  const log = { refunds: 0 };
  const stripe = { refunds: {
    list: async () => ({ data: [] }),
    create: async (p) => { log.refunds++; if (onRefund) await onRefund(row); if (createThrows) throw new Error('stripe down'); return { id: 're_1', ...p }; },
  } };
  const claimDead = async (next, patch = {}) => {
    if (row.status !== 'processing' || row.assessment != null) return false;
    row.status = next; row.vehicle_details = { ...row.vehicle_details, ...patch }; return true;
  };
  const markRow = async (fields, token) => {
    if (row.status !== 'failed' || row.vehicle_details?._settling?.token !== token) throw new Error('settle lock no longer held');
    const m = { ...row.vehicle_details, ...fields }; for (const k of Object.keys(m)) if (m[k] === null) delete m[k]; row.vehicle_details = m;
  };
  return { stripe, claimDead, markRow, reread: async () => row, alert: async () => {}, log };
}
// The run path's two refusals, as the route orders them: a 'processing' row → 409 / settle; a held settle lock → 409.
const runPathRefuses = (row, now) => row.status === 'processing' || (!row.assessment && LC.isSettling(row, now));
const deadPaid = () => ({ status: 'processing', assessment: null, created_at: ago(2000), rerun_count: 0, prior_assessment: null,
  vehicle_details: { _runProgress: { startedAt: ago(901), phase: 'call1' } } });
const settle = (row, w, extra = {}) => LC.settleDeadRun({ row, promo: false, salvageId: 's1', paymentIntentId: 'pi_1', chargeAmount: 1499,
  stripe: w.stripe, claimDead: w.claimDead, markRow: w.markRow, reread: w.reread, alert: w.alert, log: quiet, now: NOW, token: 'tok-A', ...extra });

test('2a. the lock is written IN the flip; while the refund is in flight a second request is refused and the poll keeps waiting', async () => {
  const seen = [];
  const row = deadPaid();
  const w = world(row, { onRefund: (r) => { seen.push({ status: r.status, settling: LC.isSettling(r, NOW), refused: runPathRefuses(r, NOW), poll: statusReply(r, NOW).body }); } });
  const out = await settle(row, w);
  assert.deepEqual(seen, [{ status: 'failed', settling: true, refused: true, poll: { status: 'processing', phase: 'settling' } }]);
  assert.equal(out.body.refundStatus, 'refunded');
  assert.equal(row.vehicle_details._settling, undefined, 'released by the final mark');
  assert.equal(row.vehicle_details._refunded.status, 'refunded');
  assert.equal(runPathRefuses(row, NOW), false, 'after release the run path goes on to the batch 140 Stripe check (which refuses a refunded charge)');
});

test('2b. a newer run in the window can never be overwritten by the settle mark (and no run can start in that window at all)', async () => {
  const row = deadPaid();
  // Simulate the forbidden interleaving by hand: something rewrites the row mid-refund (a newer run's claim). The mark must miss.
  const w = world(row, { onRefund: (r) => { r.status = 'processing'; r.vehicle_details = { _runProgress: { startedAt: new Date(NOW).toISOString(), phase: 'start' } }; } });
  await settle(row, w);
  assert.deepEqual(row.vehicle_details, { _runProgress: { startedAt: new Date(NOW).toISOString(), phase: 'start' } }, 'the newer run\'s row is untouched');
  assert.equal(row.status, 'processing');
});

test('2c. a lost flip does nothing; a promo or delivered re-run writes its marker in the flip (no later write)', async () => {
  const row = deadPaid(); row.status = 'failed'; row.vehicle_details._settling = { at: new Date(NOW).toISOString(), token: 'tok-other' };
  const w = world(row);
  const out = await settle(row, w);
  assert.equal(w.log.refunds, 0); assert.equal(out.http, 409);
  const pr = { ...deadPaid(), vehicle_details: { promoToken: 't', _runProgress: { startedAt: ago(1000), phase: 'per-view' } } };
  const wp = world(pr); let marks = 0; const markRow = async () => { marks++; };
  await LC.settleDeadRun({ row: pr, promo: true, salvageId: 's2', claimDead: wp.claimDead, markRow, reread: wp.reread, log: quiet, now: NOW });
  assert.equal(pr.status, 'promo_redeemed'); assert.equal(pr.vehicle_details._runDied.kind, 'promo'); assert.equal(marks, 0);
  const rr = { ...deadPaid(), rerun_count: 1 }; const wr = world(rr);
  await LC.settleDeadRun({ row: rr, promo: false, salvageId: 's3', paymentIntentId: 'pi_3', chargeAmount: 1499, stripe: wr.stripe, claimDead: wr.claimDead, markRow, reread: wr.reread, log: quiet, now: NOW });
  assert.equal(rr.vehicle_details._runDied.kind, 'rerun'); assert.equal(wr.log.refunds, 0); assert.equal(marks, 0);
});

test('2d. a failed refund also releases the lock (the row may run again); an orphaned lock expires after SETTLE_LOCK_SECS', async () => {
  const row = deadPaid(); const w = world(row, { createThrows: true });
  const out = await settle(row, w);
  assert.equal(out.body.refundStatus, 'refund_failed'); assert.equal(row.vehicle_details._settling, undefined);
  assert.equal(LC.SETTLE_LOCK_SECS, LC.STALE_RUN_SECS);
  const orphan = { status: 'failed', assessment: null, vehicle_details: { _settling: { at: ago(LC.SETTLE_LOCK_SECS + 1), token: 'x' } } };
  assert.equal(LC.isSettling(orphan, NOW), false);
  assert.equal(LC.isSettling({ ...orphan, vehicle_details: { _settling: { at: ago(LC.SETTLE_LOCK_SECS - 1), token: 'x' } } }, NOW), true);
});

test('2e. route: the flip writes its patch in the same update; the mark is filtered on status failed + the lock token; the run path refuses a held lock before the batch 140 check', () => {
  const route = readFileSync('app/api/salvage/assess/route.js', 'utf8');
  assert.ok(route.includes(".update({ status: next, vehicle_details: { ...(row.vehicle_details || {}), ...patch }, ...extra })\n          .eq('id', salvageId).eq('status', 'processing').is('assessment', null).select('id');"));   // batch 269 2: + ...extra (rerun_count only)
  assert.ok(route.includes(".eq('id', salvageId).eq('status', 'failed').eq('vehicle_details->_settling->>token', String(token)).select('id');"));
  const g = route.indexOf('if (!check?.assessment && isSettling(check)) {');
  assert.ok(g > route.indexOf('if (isRunDead(check)) {') && g < route.indexOf('const refundCheck = await chargeRefunded('));
});

// ── 3. a stale refund_failed marker never speaks for a later run ──
test('3a. the claim that starts a new run clears every dead-run marker; the live run is reported as processing; the saved report carries none', () => {
  const failed = { status: 'failed', assessment: null, vehicle_details: { promoToken: undefined, odometer: 524,
    _refunded: { status: 'refund_failed', at: ago(2000) }, _runDied: { kind: 'rerun' }, _settling: { at: ago(5), token: 'old' },
    _runProgress: { startedAt: ago(2000), phase: 'call1' } } };
  // the route's paid claim: session.vehicle_details = { ...clearRunMarkers(vd), _runProgress: runStartStamp(sha) }
  const vd = { ...LC.clearRunMarkers(failed.vehicle_details), _runProgress: LC.runStartStamp('sha', NOW) };
  for (const k of ['_refunded', '_runDied', '_settling']) assert.ok(!(k in vd), k);
  assert.equal(vd.odometer, 524, 'other fields kept');
  const live = { ...failed, status: 'processing', vehicle_details: vd };
  assert.deepEqual(statusReply(live, NOW).body, { status: 'processing', phase: 'start' });
  // the final save writes vehicle_details derived from the claim's copy (enrichedVd ← normaliseLot(session.vehicle_details))
  const saved = { ...live, status: 'assessed', assessment: { ok: 1 } };
  assert.equal(statusReply(saved, NOW).body.status, 'complete');
  assert.ok(!('_refunded' in saved.vehicle_details));
});

test('3b. statusReply judges processing before any marker, even if one were still present', () => {
  const r = { status: 'processing', assessment: null, vehicle_details: { _refunded: { status: 'refund_failed' }, _runProgress: { startedAt: ago(10), phase: 'per-view' } } };
  assert.deepEqual(statusReply(r, NOW).body, { status: 'processing', phase: 'per-view' });
  const dead = { ...r, vehicle_details: { ...r.vehicle_details, _runProgress: { startedAt: ago(901), phase: 'per-view' } } };
  assert.deepEqual(statusReply(dead, NOW).body, { status: 'dead' });
  // a row that is not processing still reads its marker
  assert.equal(statusReply({ ...r, status: 'failed' }, NOW).body.refundStatus, 'refund_failed');
});

test('3c. route: the run-start vehicle_details go through clearRunMarkers', () => {
  const route = readFileSync('app/api/salvage/assess/route.js', 'utf8');
  assert.ok(route.includes(': { ...clearRunMarkers(session.vehicle_details), _runProgress: runStartStamp(_sha) };') && route.includes('? clearRunMarkers(session.vehicle_details)'));
});

// ── 4. every failed dead-run refund reaches ops ──
test('4. two customers whose refund fails in the same hour both page (the 60-min throttle is keyed on kind)', async () => {
  const sent = [], lastByKind = new Map();
  const throttledAlert = async (kind, subject, body) => {   // sendOpsAlert's rule: one send per kind per 60 minutes
    const last = lastByKind.get(kind);
    if (last != null && NOW - last < 60 * 60 * 1000) return { skipped: true };
    lastByKind.set(kind, NOW); sent.push({ kind, body });
  };
  for (const id of ['sal-A', 'sal-B']) {
    const row = deadPaid(); const w = world(row, { createThrows: true });
    await LC.settleDeadRun({ row, promo: false, salvageId: id, paymentIntentId: `pi_${id}`, chargeAmount: 1499, stripe: w.stripe,
      claimDead: w.claimDead, markRow: w.markRow, reread: w.reread, alert: throttledAlert, log: quiet, now: NOW, token: `t-${id}` });
  }
  assert.deepEqual(sent.map(s => s.kind), ['run-died-refund-failed:sal-A', 'run-died-refund-failed:sal-B']);
  assert.ok(sent[1].body.includes('salvage sal-B') && sent[1].body.includes('pi_sal-B'));
  assert.equal(LC.refundFailedAlertKind('x'), 'run-died-refund-failed:x');
});

// ── 5. the promo start stamp is written in the claim ──
test('5a. a promo re-run carrying an old start stamp: the claim writes the new stamp in the same update, so the row is never judged dead', () => {
  const old = { status: 'promo_redeemed', assessment: null, created_at: ago(5000),
    vehicle_details: { promoToken: 't', _runProgress: { startedAt: ago(4000), phase: 'saved' }, _runDied: { kind: 'promo' } } };
  // before: the claim flipped status only — the very next read saw 'processing' + a 4000 s-old stamp → dead.
  const before = { ...old, status: 'processing' };
  assert.equal(LC.isRunDead(before, NOW), true, 'the defect, reproduced on the old claim shape');
  // after: the route's promo claim = update({ status: 'processing', vehicle_details: { ...clearRunMarkers(vd), _runProgress: runStartStamp(sha) } })
  const after = { ...old, status: 'processing', vehicle_details: { ...LC.clearRunMarkers(old.vehicle_details), _runProgress: LC.runStartStamp('sha', NOW) } };
  assert.equal(LC.isRunDead(after, NOW), false);
  assert.deepEqual(statusReply(after, NOW).body, { status: 'processing', phase: 'start' });
  assert.ok(!('_runDied' in after.vehicle_details));
  assert.equal(after.vehicle_details.promoToken, 't', 'the token the assess GET binds is kept');
});

test('5b. route: the promo claim carries the stamp; no separate promo stamp write remains', () => {
  const route = readFileSync('app/api/salvage/assess/route.js', 'utf8');
  assert.ok(route.includes('const _promoVd = { ...clearRunMarkers(tokenCheck.vehicle_details), _runProgress: runStartStamp(_sha) };'));
  assert.ok(route.includes(".update({ status: 'processing', vehicle_details: _promoVd })\n        .eq('id', salvageId)\n        .in('status', ['promo_redeemed', 'pending'])"));
  assert.ok(!route.includes('start stamp write failed'));
  assert.ok(!route.includes(".update({ status: 'processing' })"), 'no promo claim without its stamp');
  assert.ok(route.indexOf('const { data: tokenCheck }') < route.indexOf('const _promoVd ='));
});

// ── 6. the open-negation must govern the panel word in its clause ──
const CN = await import('@/lib/copartNotes.mjs');
const NC = await import('@/lib/notesConfirm.mjs');
const { isChargedRow } = await import('@/lib/ledgerEdits.mjs');
test('6a. the brief\'s lines', () => {
  assert.equal(CN.openNoteTarget('DRIVERS DOOR WILL NOT OPEN, BONNET DAMAGED'), null);
  assert.equal(CN.openNoteTarget('UNABLE TO OPEN BONNET'), 'bonnet');
  assert.equal(CN.openNoteTarget('BONNET WILL NOT OPEN'), 'bonnet');
  assert.equal(CN.openNoteTarget('BOOT CANNOT BE OPENED'), 'boot');
  assert.equal(CN.openNoteTarget('UNABLE TO OPEN BOOT, BONNET DAMAGED'), 'boot');
  assert.equal(CN.openNoteTarget('UNABLE TO OPEN BONNET DUE TO DAMAGE, CANNOT GET POWER'), 'bonnet');
  for (const l of ['DOOR WILL NOT OPEN', 'BOOT DAMAGED', 'BONNET CREASED', 'UNABLE TO START', 'BONNET DAMAGED; DOOR CANNOT BE OPENED']) assert.equal(CN.openNoteTarget(l), null, l);
});
test('6b. "DRIVERS DOOR WILL NOT OPEN, BONNET DAMAGED" keeps its normal concern line with the costed bonnet named', () => {
  const ledger = [{ panelId: 'BONNET', name: 'Bonnet', action: 'replace', oem: 300, used: 165, _tableMandated: true }];
  const [line] = CN.notesConcernLines({ lines: [{ line: 'DRIVERS DOOR WILL NOT OPEN, BONNET DAMAGED', kind: 'concern', panels: ['BONNET'] }] },
    'box', NC.chargedCounts(ledger, isChargedRow), NC.COUNT_PANELS, new Set(['bonnet']));
  assert.equal(line, 'The auction notes say: "DRIVERS DOOR WILL NOT OPEN, BONNET DAMAGED". Auction notes can understate the problem — check before bidding. Costed in the repair breakdown: bonnet.');
});

// ── 7. a notes figure counts only when it IS the reading ──
const MC = await import('@/lib/mileageCheck.mjs');
test('7a. reading forms give the figure; any other word between gives none; no minimum value', () => {
  const fig = (l) => MC.notesMileageFigures([l]).map(x => x.miles);
  for (const [l, m] of [['MILEAGE 45,000', 45000], ['ODOMETER: 12345', 12345], ['ODO READS 524', 524], ['MILES SHOWING 8,915', 8915],
    ['ODOMETER READING 20735', 20735], ['45,000 MILES', 45000], ['ODO 12 MILES', 12], ['CLOCKED AT 98000', 98000]]) assert.deepEqual(fig(l), [m], l);
  assert.deepEqual(fig('12,000 KM'), [Math.round(12000 / 1.609344)]);
  for (const l of ['ODOMETER NOT WORKING, 1 KEY', 'MILES NOT WARRANTED, 2 KEYS', 'VIEW FULL VEHICLE MILEAGE HISTORY VIA VEHICLE REPORT', 'NUMBER OF KEYS 1']) assert.deepEqual(fig(l), [], l);
});
test('7b. "ODOMETER NOT WORKING, 1 KEY" against a 95,139 listing: no notes-mileage line, no slot override', () => {
  assert.deepEqual(MC.notesMileageCheck(['ODOMETER NOT WORKING, 1 KEY', 'MILES NOT WARRANTED, 2 KEYS'], { listing: 95139, source: 'box' }), []);
  assert.equal(MC.notesMileageCheck(['ODOMETER READING 20735'], { listing: 95139, source: 'box' }).length, 1, 'LC72NZV still caught');
});

// ── 8. a per-view panel written with extra words keeps its vote ──
const { resolvePanelToken, PANEL } = await import('@/lib/panelEnum.mjs');
test('8. per-view parse takes the resolved leading identifier (one resolver, shared with the parts table)', () => {
  for (const [raw, id] of [['FRONT_BUMPER (lower)', 'FRONT_BUMPER'], ['HEADLAMP - offside', 'HEADLAMP'], ['BONNET', 'BONNET'], ['FRONT_WING: crumpled', 'FRONT_WING']])
    assert.equal(resolvePanelToken(raw).panelId, id, raw);
  assert.equal(resolvePanelToken('front bumper').panelId, null, 'not an identifier → stays the unknown-OTHER path');
  assert.equal(resolvePanelToken('OTHER (door handle)').panelId, PANEL.OTHER);
  const route = readFileSync('app/api/salvage/assess/route.js', 'utf8');
  assert.ok(route.includes('if (_tok.panelId && knownIds.has(_tok.panelId)) {\n          return { ...cp, panelId: _tok.panelId, partName: PANEL_DISPLAY[_tok.panelId] };'));
  assert.ok(!route.includes('if (knownIds.has(rawId)) {'));
  assert.ok(route.indexOf('const _tok = resolvePanelToken(rawId);') < route.indexOf('if (_tok.panelId && knownIds.has(_tok.panelId)) {'));
});

// ── 10. one owner for the dead-run buyer messages ──
test('10. the lost-flip reply and the status poll read the same words and flags from diedReplyFromMarkers', async () => {
  const rows = [
    { status: 'failed', assessment: null, vehicle_details: { _refunded: { status: 'refunded' } } },
    { status: 'failed', assessment: null, vehicle_details: { _refunded: { status: 'refund_failed' } } },
    { status: 'promo_redeemed', assessment: null, vehicle_details: { _runDied: { kind: 'promo' } } },
  ];
  for (const r of rows) {
    const d = LC.diedReplyFromMarkers(r);
    const poll = statusReply(r, NOW).body;
    // the lost-flip path: a settle that loses the flip rereads this row
    const lost = await LC.settleDeadRun({ row: deadPaid(), promo: r.status === 'promo_redeemed', salvageId: 'sX', paymentIntentId: 'pi', chargeAmount: 1,
      stripe: null, claimDead: async () => false, markRow: async () => {}, reread: async () => r, log: quiet, now: NOW });
    for (const k of ['error', 'refunded', 'refundStatus']) { assert.equal(poll[k], d[k], `poll ${k}`); assert.equal(lost.body[k], d[k], `lost-flip ${k}`); }
  }
  assert.equal(LC.diedReplyFromMarkers({ status: 'processing', vehicle_details: { _refunded: { status: 'refunded' } } }), null, 'a live run is never reported settled');
  assert.equal(LC.diedReplyFromMarkers({ status: 'failed', vehicle_details: { _runDied: { kind: 'promo' } } }), null, 'promo marker counts only on promo_redeemed');
  for (const f of ['lib/assessStatus.mjs']) {
    const src = readFileSync(f, 'utf8');
    assert.ok(!/RUN_DIED_REFUNDED_MESSAGE|RUN_DIED_FREE_MESSAGE|runDiedRefundFailedMessage/.test(src), `${f} holds no copy of the messages`);
  }
});

// ── 11 / 12. the bonnet wording rulings ──
test('11. "The <target> could not be opened, so nothing under it has been seen." — on any notes source', () => {
  const none = new Map();
  assert.equal(CN.notesNotOpenedText('UNABLE TO OPEN BONNET', 'box', 'bonnet', none),
    'The auction notes say: "UNABLE TO OPEN BONNET". The bonnet could not be opened, so nothing under it has been seen.');
  assert.equal(CN.notesNotOpenedText('TAILGATE WONT OPEN', 'paste', 'boot', none),
    'Copart\'s notes say: "TAILGATE WONT OPEN". The boot could not be opened, so nothing under it has been seen.');
  assert.ok(!readFileSync('lib/copartNotes.mjs', 'utf8').includes('Copart could not open'));
});

test('12. the charged tail is " The <target> itself is costed in the repair breakdown." — the same text on Red Flags and the checklist', () => {
  const ledger = [{ panelId: 'BONNET', name: 'Bonnet', action: 'replace', oem: 300, used: 165, _tableMandated: true }];
  const L = 'The auction notes say: "UNABLE TO OPEN BONNET". The bonnet could not be opened, so nothing under it has been seen. The bonnet itself is costed in the repair breakdown.';
  assert.equal(CN.notesNotOpenedText('UNABLE TO OPEN BONNET', 'box', 'bonnet', NC.chargedCounts(ledger, isChargedRow)), L);
  const out = { 'Red Flags': '', 'WhatsApp Inspection Checklist': '' };
  CN.stampCopartNotes(out, { additionalNotes: 'UNABLE TO OPEN BONNET' }, { notesRead: { lines: [{ line: 'UNABLE TO OPEN BONNET', kind: 'concern', panels: [] }] },
    chargedCounts: NC.chargedCounts(ledger, isChargedRow), countPanels: NC.COUNT_PANELS, openedPanels: new Set() });
  assert.ok(out['Red Flags'].split('\n').includes(`- ${L}`));
  assert.ok(out['WhatsApp Inspection Checklist'].split('\n').includes(`1. ${L}`));
  assert.ok(!readFileSync('lib/copartNotes.mjs', 'utf8').includes('costed above'));
});
