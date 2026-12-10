// batch 270 — a failed re-run gives the buyer back their original report, whole. EXECUTES the real routes on in-memory
// Supabase / Stripe / storage (scripts/lib/route-stubs.mjs): POST /api/salvage/rerun (snapshot written) → POST
// /api/salvage/rerun-submit → GET /api/salvage/assess failing at each exit → the row deep-equals the delivered row except
// rerun_count given back and vehicle_details._rerunFailed; reply restored:true; 0 refunds; a reload GET returns the original.
// The 529 / failed-save / generic-throw exits need the pipeline to run: it runs on the EN23NJX model cassette (replay, £0) and
// its One Auto fixture (the replay seam) — no model, supplier or Stripe call; any other fetch throws.
//   node --loader ./scripts/lib/alias-loader.mjs scripts/validate-batch270.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { readFileSync, readdirSync } from 'node:fs';

register('./lib/route-stubs-loader.mjs', import.meta.url);
process.env.ANTHROPIC_API_KEY = '';
process.env.STRIPE_SECRET_KEY = 'sk_test_stub';
delete process.env.BREVO_API_KEY;
const netCalls = [];
const noNet = async (url) => { netCalls.push(String(url?.url ?? url)); throw new Error(`validate-batch270: unexpected network call ${url}`); };
globalThis.fetch = noNet;

const { installCassette } = await import('./lib/modelCassette.mjs');
const { __setOneAutoReplayProvider } = await import('../lib/oneautoCache.js');
const { POST: rerunPOST } = await import(pathToFileURL(resolve('app/api/salvage/rerun/route.js')).href);
const { POST: rerunSubmitPOST } = await import(pathToFileURL(resolve('app/api/salvage/rerun-submit/route.js')).href);
const { GET } = await import(pathToFileURL(resolve('app/api/salvage/assess/route.js')).href);
const { RERUN_RESTORED_MESSAGE, RERUN_FAILED_MARKER, readRerunSnapshot, buildRerunSnapshot } = await import('../lib/rerunSnapshot.mjs');
const { statusReply } = await import('../lib/assessStatus.mjs');

// ── the cassette lot ────────────────────────────────────────────────────────────────────────────────────────────────────
const LOT = 'EN23NJX';
const FIX = JSON.parse(readFileSync(`fixtures/${LOT}/fixture.json`, 'utf8'));
const PAID = FIX.paidFixtures || {};
const ONEAUTO = { BREGO_GB: PAID.bregoValuation, BREGO_ROI: PAID.bregoValuation, CAZANA_GB: PAID.cazanaValuation ?? null,
  SALVAGEGUIDE: PAID.salvageGuide, SALVAGEHISTORY: PAID.salvageHistory, MARKETDEMAND: null, PRICEGUIDE: null, HPICHECK: null };
__setOneAutoReplayProvider((callType) => ONEAUTO[callType] ?? null);
const IMG_FILES = readdirSync(`fixtures/${LOT}/images`).filter((f) => /\.(jpe?g|png)$/i.test(f)).sort();

const SID = '11111111-2222-3333-4444-555555555555';
const OLD = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000000';   // the delivered report's upload folder
const NEW = 'aaaaaaaa-bbbb-4ccc-8ddd-111111111111';   // the re-run's upload folder
const newPaths = IMG_FILES.map((_, i) => `${NEW}/${i}.jpg`);
const newBytes = new Map(IMG_FILES.map((f, i) => [`${NEW}/${i}.jpg`, readFileSync(`fixtures/${LOT}/images/${f}`)]));

const quiet = async (fn) => { const e = console.error, w = console.warn, l = console.log; const logs = []; console.error = console.warn = console.log = (...a) => logs.push(a.join(' ')); try { return { out: await fn(), logs }; } finally { console.error = e; console.warn = w; console.log = l; } };
const post = (fn, body) => quiet(() => fn(new Request('https://x.test/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })));
const PAID_CRED = { session_id: 'cs_test_270' };
const PROMO_CRED = { promo_token: 'tok-270' };
const qs = (cred) => `salvage_id=${SID}&${cred.session_id ? `session_id=${cred.session_id}` : `promo_token=${cred.promo_token}`}`;
const get = (cred) => quiet(() => GET(new Request(`https://x.test/api/salvage/assess?${qs(cred)}`)));
const stripeSession = { payment_status: 'paid', metadata: { salvage_id: SID }, payment_intent: 'pi_270', amount_total: 899 };
const refundCreates = (st) => st.stripeCalls.filter((c) => c[0] === 'refunds.create').length;

const ORIGINAL = { 'Estimated Repair Range': '£1,000 – £1,200', 'Visible Damage Summary': 'Original delivered report.', _runFacts: { sha: 'orig' } };
// a DELIVERED row (status 'assessed'), as the assess GET's final save leaves it
const delivered = ({ promo = false, prior = null } = {}) => ({
  id: SID, status: 'assessed', assessment: structuredClone(ORIGINAL), prior_assessment: prior, rerun_count: 0,
  stripe_session_id: promo ? null : 'cs_test_270', payment_kind: promo ? 'promo' : 'paid', created_at: new Date().toISOString(),
  vehicle_details: { ...FIX.vehicleDetails, vrm: 'EN23NJX', bregoValuation: { trade: 1 }, _runProgress: { sha: 'x', startedAt: '2026-12-10T10:00:00.000Z', phase: 'saved', ms: 1 },
    ...(promo ? { promoToken: 'tok-270' } : {}) },
  image_paths: [`${OLD}/0.jpg`, `${OLD}/1.jpg`], market: 'GB', images_purged_at: null, edit_layer: { stamp: 'abc', strikes: [] },
});

// start the re-run the way the page does: rerun → rerun-submit (new photos, the lot's details)
async function startRerun({ promo = false, prior = null, extra = {} } = {}) {
  const row = delivered({ promo, prior });
  globalThis.__routeStub = { row, stripeSession, refunds: [], storage: new Set([...newPaths]), storageBytes: newBytes, writes: [], stripeCalls: [], storageCalls: [], ...extra };
  const before = structuredClone(row);
  const cred = promo ? PROMO_CRED : PAID_CRED;
  const { out: r1 } = await post(rerunPOST, { salvage_id: SID, ...cred });
  assert.equal(r1.body.success, true, 'rerun accepted');
  const { out: r2 } = await post(rerunSubmitPOST, { salvage_id: SID, ...cred, vehicleDetails: { ...FIX.vehicleDetails, vrm: 'EN23NJX' }, imagePaths: newPaths, market: 'GB' });
  assert.equal(r2.body.salvage_id, SID, 'rerun-submit accepted');
  return { before, cred };
}

// the row after a failed re-run must be the delivered row, except rerun_count (given back = the same 0) and _rerunFailed
function assertRestored(before, cause) {
  const st = globalThis.__routeStub;
  const after = structuredClone(st.row);
  const marker = after.vehicle_details?.[RERUN_FAILED_MARKER];
  assert.equal(marker?.cause, cause, `_rerunFailed.cause = ${cause}`);
  assert.ok(Number.isFinite(Date.parse(marker.at)));
  delete after.vehicle_details[RERUN_FAILED_MARKER];
  assert.deepEqual(after, before, 'row deep-equals the delivered row (rerun_count given back, _rerunFailed aside)');
  assert.equal(refundCreates(st), 0, 'no refund');
}
function assertRestoredReply(res, cause) {
  assert.equal(res.init?.status ?? 200, 200);
  assert.equal(res.body.restored, true);
  assert.equal(res.body.notice, RERUN_RESTORED_MESSAGE);
  assert.equal(res.body.notice, 'Your re-run did not complete. Your original report is shown below and your free re-run has been given back.');
  assert.deepEqual(res.body.assessment, { 'Estimated Repair Range': '£1,000 – £1,200', 'Visible Damage Summary': 'Original delivered report.' }, 'the original report (forBuyer)');
  assert.equal(res.body.rerunCount, 0);
  assert.equal(res.body.vehicleDetails[RERUN_FAILED_MARKER].cause, cause);
}
async function assertReloadShowsOriginal(cred) {
  const st = globalThis.__routeStub;
  const writesBefore = st.writes.length;
  const { out: res } = await get(cred);
  assert.equal(res.init?.status ?? 200, 200);
  assert.equal(res.body.assessment['Visible Damage Summary'], 'Original delivered report.', 'reload returns the original');
  assert.equal(res.body.rerunCount, 0, 'the Re-run button is offered (rerunCount 0)');
  assert.ok(res.body.vehicleDetails[RERUN_FAILED_MARKER], 'the note rides the reload');
  assert.deepEqual(st.writes.slice(writesBefore).filter((w) => w.matched), [], 'a reload changes nothing (no new run attempt; the promo reload claim is filtered out by status)');
  const s = statusReply(st.row);
  assert.equal(s.body.status, 'complete'); assert.equal(s.body.rerunCount, 0);
}

const CASSETTE = resolve(`fixtures/${LOT}/model-cassette.json`);
const withCassette = async (fn) => { const cas = installCassette({ mode: 'replay', cassettePath: CASSETTE, log: () => {} }); try { return await fn(); } finally { const st = cas.uninstall(); assert.equal(st.missed, 0, 'cassette misses'); } };
// a model endpoint that answers every call with `status` (529 → the with529Retry backoff runs on a zero-delay clock)
const withModelStatus = async (status, fn) => {
  const realST = globalThis.setTimeout;
  globalThis.setTimeout = (cb, _ms, ...a) => realST(cb, 0, ...a);
  globalThis.fetch = async (url) => /anthropic\.com/.test(String(url?.url ?? url))
    ? new Response(JSON.stringify({ type: 'error', error: { type: status === 529 ? 'overloaded_error' : 'api_error', message: 'stub' } }), { status, headers: { 'content-type': 'application/json' } })
    : noNet(url);
  try { return await fn(); } finally { globalThis.fetch = noNet; globalThis.setTimeout = realST; }
};

test('1 re-run start: prior_assessment carries the whole delivered state (snapshot), in the same update that blanks the report', async () => {
  const { before } = await startRerun();
  const st = globalThis.__routeStub;
  const w = st.writes.find((x) => x.patch && 'prior_assessment' in x.patch);
  assert.deepEqual(Object.keys(w.patch).sort(), ['assessment', 'prior_assessment', 'rerun_count', 'status']);
  assert.equal(w.patch.assessment, null);
  assert.deepEqual(w.patch.prior_assessment, buildRerunSnapshot(before));
  const snap = readRerunSnapshot(st.row.prior_assessment);
  assert.deepEqual({ a: snap.assessment, vd: snap.vehicle_details, ip: snap.image_paths, m: snap.market, s: snap.status, p: snap.prior_assessment },
    { a: before.assessment, vd: before.vehicle_details, ip: before.image_paths, m: 'GB', s: 'assessed', p: null });
  assert.equal(st.row.rerun_count, 1); assert.deepEqual(st.row.image_paths, newPaths, 'rerun-submit replaced the photos');
});

test('2 photos-failed: a re-run photo is gone after the claim → row restored whole, restored:true, no refund; reload shows the original', async () => {
  const { before, cred } = await startRerun();
  globalThis.__routeStub.storage.delete(newPaths[3]);
  const { out: res } = await get(cred);
  assertRestoredReply(res, 'photos-failed'); assertRestored(before, 'photos-failed');
  await assertReloadShowsOriginal(cred);
});

test('2 dead-run: a re-run found dead (hard kill) → restored whole, no refund (was "Assessment timed out", report hidden)', async () => {
  const { before, cred } = await startRerun();
  const st = globalThis.__routeStub; const old = new Date(Date.now() - 3600e3).toISOString();
  Object.assign(st.row, { status: 'processing', vehicle_details: { ...st.row.vehicle_details, _runProgress: { startedAt: old, phase: 'opus' } } });
  const { out: res } = await get(cred);
  assertRestoredReply(res, 'run-died'); assertRestored(before, 'run-died');
  await assertReloadShowsOriginal(cred);
});

test('2 529: the model is overloaded on a re-run → restored whole, NO refund (today: refunded + report hidden)', async () => {
  const { before, cred } = await startRerun({ extra: { refundCreate: 'ok' } });
  const { out: res, logs } = await withModelStatus(529, () => get(cred));
  assert.ok(logs.some((l) => l.includes('[529 EXHAUSTED]')), 'the 529 exit was reached');
  assertRestoredReply(res, 'overloaded'); assertRestored(before, 'overloaded');
  await assertReloadShowsOriginal(cred);
});

test('2 failed save: the re-run report cannot be stored → restored whole, NO refund (today: refunded + report hidden)', async () => {
  const { before, cred } = await startRerun({ extra: { refundCreate: 'ok', failUpdate: (p) => p?.status === 'assessed' && !('rerun_count' in p) } });
  const { out: res, logs } = await withCassette(() => get(cred));
  assert.ok(logs.some((l) => l.includes('[ASSESSMENT SAVE FAILED]')), 'the failed-save exit was reached');
  assertRestoredReply(res, 'save-failed'); assertRestored(before, 'save-failed');
  globalThis.__routeStub.failUpdate = null;
  await assertReloadShowsOriginal(cred);
});

test('2 generic throw: the pipeline throws on a re-run → restored whole, no refund (today: "failed", report hidden)', async () => {
  const { before, cred } = await startRerun();
  const { out: res, logs } = await withModelStatus(400, () => get(cred));
  assert.ok(logs.some((l) => l.startsWith('Salvage assess error:')), 'the generic catch was reached');
  assertRestoredReply(res, 'error'); assertRestored(before, 'error');
  await assertReloadShowsOriginal(cred);
});

test('2 expired photos: a re-run after the 24-hour purge (410, before the claim) → restored whole', async () => {
  const { before, cred } = await startRerun();
  const st = globalThis.__routeStub; st.row.images_purged_at = '2026-12-10T03:00:00.000Z'; before.images_purged_at = st.row.images_purged_at;
  const { out: res } = await get(cred);
  assertRestoredReply(res, 'photos-expired'); assertRestored(before, 'photos-expired');
  await assertReloadShowsOriginal(cred);
});

test('2 promo-delivered re-run (photos-failed and generic throw) → restored whole, status back to assessed, 0 Stripe calls', async () => {
  for (const [cause, run] of [['photos-failed', (c) => { globalThis.__routeStub.storage.delete(newPaths[0]); return get(c); }], ['error', (c) => withModelStatus(400, () => get(c))]]) {
    const { before, cred } = await startRerun({ promo: true });
    const { out: res } = await run(cred);
    assertRestoredReply(res, cause); assertRestored(before, cause);
    assert.equal(globalThis.__routeStub.stripeCalls.length, 0);
    await assertReloadShowsOriginal(cred);
  }
});

test('2 old-format row (bare prior_assessment, mid-re-run): the report and the re-run come back; details / photos stay as the re-run left them', async () => {
  const row = { ...delivered(), status: 'pending', assessment: null, prior_assessment: structuredClone(ORIGINAL), rerun_count: 1, image_paths: [...newPaths],
    vehicle_details: { ...FIX.vehicleDetails, vrm: 'EN23NJX', _runDied: { at: 'x', kind: 'rerun' } } };
  globalThis.__routeStub = { row, stripeSession, refunds: [], storage: new Set([newPaths[0]]), storageBytes: newBytes, writes: [], stripeCalls: [], storageCalls: [] };
  const { out: res } = await get(PAID_CRED);
  assertRestoredReply(res, 'photos-failed');
  const r = globalThis.__routeStub.row;
  assert.deepEqual(r.assessment, ORIGINAL); assert.equal(r.status, 'assessed'); assert.equal(r.rerun_count, 0);
  assert.deepEqual(r.image_paths, newPaths); assert.deepEqual(r.prior_assessment, ORIGINAL);
  assert.equal(r.vehicle_details._runDied, undefined, 'old run markers cleared'); assert.equal(r.vehicle_details[RERUN_FAILED_MARKER].cause, 'photos-failed');
  assert.equal(refundCreates(globalThis.__routeStub), 0);
  await assertReloadShowsOriginal(PAID_CRED);
});

test('2 another request already settled the row → 409 "in progress", nothing written by this one, no refund', async () => {
  const { cred } = await startRerun({ extra: { refundCreate: 'ok' } });
  const st = globalThis.__routeStub; st.storage.delete(newPaths[1]);
  st.failUpdate = (p) => 'prior_assessment' in p || (p?.status === 'assessed' && 'rerun_count' in p);   // the restore write loses
  const { out: res } = await get(cred);
  assert.equal(res.init?.status, 409); assert.equal(refundCreates(st), 0);
  assert.equal(st.row.assessment, null);
});

test('2 a FIRST run (not a re-run) failing is unchanged: photos-failed → refunded; 529 → refunded', async () => {
  for (const kind of ['photos', '529']) {
    const row = { ...delivered(), status: 'pending_payment', assessment: null, prior_assessment: null, image_paths: [...newPaths] };
    globalThis.__routeStub = { row, stripeSession, refunds: [], refundCreate: 'ok', storage: new Set(kind === 'photos' ? [] : newPaths), storageBytes: newBytes, writes: [], stripeCalls: [], storageCalls: [] };
    const { out: res } = kind === 'photos' ? await get(PAID_CRED) : await withModelStatus(529, () => get(PAID_CRED));
    assert.notEqual(res.body.restored, true);
    assert.equal(refundCreates(globalThis.__routeStub), 1, `${kind}: refunded as before`);
    assert.equal(globalThis.__routeStub.row.assessment, null);
  }
});

test('3 page: a 200 restore reply goes to showReport (the report, not the error screen); the note sits above the report; Re-run offered at count 0', () => {
  const page = readFileSync('app/salvage/success/page.js', 'utf8');
  assert.match(page, /import \{ rerunNoteFor, RERUN_FAILED_MARKER \} from '@\/lib\/rerunSnapshot\.mjs';/);   // batch 271 2: the note by cause
  assert.match(page, /if \(!res\.ok\) return failWith\(data, `Assessment failed \(\$\{res\.status\}\)`\);\s*try \{ showReport\(data\); \}/, 'a 200 reply is shown as a report');
  assert.match(page, /setRerunNotice\(data\.restored === true \|\| data\.vehicleDetails\?\.\[RERUN_FAILED_MARKER\] \? \(data\.notice \|\| rerunNoteFor\(data\.vehicleDetails\?\.\[RERUN_FAILED_MARKER\]\)\) : ''\);/);   // batch 271 2
  assert.match(page, /\{status === 'success' && assessment && \(\s*<>\s*\{rerunNotice && \([\s\S]{0,400}\{rerunNotice\}[\s\S]{0,80}\)\}\s*<div className="result-header">/, 'note above the report header');
  assert.match(page, /rerunCount !== null && rerunCount < 1 && !photosExpired \? \(\s*<button className="btn-rerun" onClick=\{handleRerun\}>/, 'Re-run button at count 0 (batch 271 1: and inside the photo window)');
});

test('4 a new re-run after a restore clears the note (row and snapshot), and the restored row can re-run (count 0)', async () => {
  const { cred } = await startRerun();
  globalThis.__routeStub.storage.delete(newPaths[2]);
  await get(cred);
  const st = globalThis.__routeStub;
  assert.ok(st.row.vehicle_details[RERUN_FAILED_MARKER]);
  const { out: r1 } = await post(rerunPOST, { salvage_id: SID, ...cred });
  assert.equal(r1.body.success, true);
  assert.equal(st.row.vehicle_details[RERUN_FAILED_MARKER], undefined, 'row cleared');
  assert.equal(readRerunSnapshot(st.row.prior_assessment).vehicle_details[RERUN_FAILED_MARKER], undefined, 'snapshot clean');
  assert.equal(st.row.rerun_count, 1);
});

test('no network / model / supplier call anywhere in this file', () => { assert.deepEqual(netCalls, []); });
