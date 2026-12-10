// batch 269 — EXECUTES the real handlers on in-memory Supabase/Stripe/storage (scripts/lib/route-stubs.mjs); fetch throws, no model key.
//   1  rerun-submit: the re-run's photos get the lib/photoPaths.mjs check before its only write (BATCH 267 flag 3)
//   2  a re-run of a delivered report whose photos fail after the claim: its own words, the free re-run is kept, the stored
//      report (prior_assessment) is untouched, no Stripe refund; the dead-run re-run branch is unchanged (BATCH 267 flag 2)
//   node --loader ./scripts/lib/alias-loader.mjs scripts/validate-batch269.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

register('./lib/route-stubs-loader.mjs', import.meta.url);
process.env.ANTHROPIC_API_KEY = '';
process.env.STRIPE_SECRET_KEY = 'sk_test_stub';
delete process.env.BREVO_API_KEY;
const netCalls = [];
globalThis.fetch = async (url) => { netCalls.push(String(url)); throw new Error(`validate-batch269: unexpected network call ${url}`); };

const { POST: rerunSubmitPOST } = await import(pathToFileURL(resolve('app/api/salvage/rerun-submit/route.js')).href);
const { PHOTOS_NOT_UPLOADED_MESSAGE } = await import('../lib/photoPaths.mjs');

const SID = '11111111-2222-3333-4444-555555555555';
const UP = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const quiet = async (fn) => { const e = console.error, w = console.warn, l = console.log; const logs = []; console.error = console.warn = console.log = (...a) => logs.push(a.join(' ')); try { return { out: await fn(), logs }; } finally { console.error = e; console.warn = w; console.log = l; } };
const post = (fn, body) => quiet(() => fn(new Request('https://x.test/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })));
const stub = (extra) => ({ writes: [], stripeCalls: [], storageCalls: [], ...extra });
const ORIGINAL = { 'Repair Range': '£1,000 – £1,200', _runFacts: { sha: 'orig' } };

// a delivered paid report after /api/salvage/rerun (rerun.js:51-52): count consumed, report moved to prior_assessment, status pending
const rerunRow = (extra = {}) => ({ id: SID, status: 'pending', assessment: null, prior_assessment: structuredClone(ORIGINAL), rerun_count: 1,
  stripe_session_id: 'cs_test_269', vehicle_details: { vrm: 'RR269' }, image_paths: [`${UP}/0.jpg`], market: 'GB', ...extra });

test('1 rerun-submit: a photo not in lot-images → 400 buyer words, NOTHING written (paths, details, status, re-run count kept)', async () => {
  globalThis.__routeStub = stub({ row: rerunRow(), storage: new Set([`${UP}/0.jpg`]) });
  const before = structuredClone(globalThis.__routeStub.row);
  const { out: res } = await post(rerunSubmitPOST, { salvage_id: SID, session_id: 'cs_test_269', vehicleDetails: { vrm: 'RR269' }, imagePaths: [`${UP}/0.jpg`, `${UP}/1.jpg`], market: 'GB' });
  const st = globalThis.__routeStub;
  assert.equal(res.init?.status, 400); assert.equal(res.body.error, PHOTOS_NOT_UPLOADED_MESSAGE);
  assert.equal(st.writes.length, 0, 'no write');
  assert.deepEqual(st.row, before, 'row unchanged');
  assert.deepEqual(st.storageCalls, [['list', 'lot-images', UP]], 'one list call');
});

test('1 rerun-submit: a foreign path → 400, no storage call, nothing written', async () => {
  globalThis.__routeStub = stub({ row: rerunRow(), storage: new Set() });
  const { out: res } = await post(rerunSubmitPOST, { salvage_id: SID, session_id: 'cs_test_269', imagePaths: ['refund-test-265/missing.jpg'] });
  const st = globalThis.__routeStub;
  assert.equal(res.init?.status, 400); assert.equal(st.writes.length + st.storageCalls.length, 0);
});

test('1 rerun-submit: all photos stored → the re-run is written as before (image_paths replaced, status pending)', async () => {
  globalThis.__routeStub = stub({ row: rerunRow(), storage: new Set([`${UP}/0.jpg`, `${UP}/1.jpg`]) });
  const { out: res } = await post(rerunSubmitPOST, { salvage_id: SID, session_id: 'cs_test_269', vehicleDetails: { vrm: 'RR269' }, imagePaths: [`${UP}/0.jpg`, `${UP}/1.jpg`], market: 'GB' });
  const st = globalThis.__routeStub;
  assert.equal(res.body.salvage_id, SID);
  assert.equal(st.writes.length, 1); assert.deepEqual(st.row.image_paths, [`${UP}/0.jpg`, `${UP}/1.jpg`]);
});

test('1 rerun-submit: storage cannot be listed → allowed and logged (same as checkout)', async () => {
  globalThis.__routeStub = stub({ row: rerunRow(), storage: new Set(), storageListError: 'storage down' });
  const { out: res, logs } = await post(rerunSubmitPOST, { salvage_id: SID, session_id: 'cs_test_269', imagePaths: [`${UP}/0.jpg`] });
  assert.equal(res.body.salvage_id, SID);
  assert.ok(logs.some((l) => l.includes('[RERUN-SUBMIT][PHOTOS] storage check failed — run allowed: storage down')));
});

test('1 rerun-submit: an unauthorised caller never reaches the storage check', async () => {
  globalThis.__routeStub = stub({ row: rerunRow(), storage: new Set() });
  const { out: res } = await post(rerunSubmitPOST, { salvage_id: SID, session_id: 'cs_wrong', imagePaths: [`${UP}/0.jpg`] });
  assert.equal(res.init?.status, 403); assert.equal(globalThis.__routeStub.storageCalls.length, 0);
});


// ── 2: a re-run of a delivered report whose photos fail after the claim ───────────────────────────────────────────────
const { GET } = await import(pathToFileURL(resolve(process.env.ROUTE_UNDER_TEST || 'app/api/salvage/assess/route.js')).href);
const { RERUN_PHOTOS_FAILED_MESSAGE, RUN_TIMED_OUT_MESSAGE, RUN_DIED_FREE_MESSAGE } = await import('../lib/runLifecycle.mjs');
const get = (qs) => quiet(() => GET(new Request(`https://x.test/api/salvage/assess?${qs}`)));
const paid = { payment_status: 'paid', metadata: { salvage_id: SID }, payment_intent: 'pi_269', amount_total: 899 };
const settleWrite = (st) => st.writes.filter((w) => w.op === 'update' && w.patch?.status && w.patch.status !== 'processing').at(-1);

test('2 [batch 270: a re-run with NO kept report — one with a kept report is restored whole, validate-batch270] paid re-run, photos fail after the claim → new words, re-run given back (1 → 0), prior_assessment untouched, no refund, never processing', async () => {
  netCalls.length = 0;
  globalThis.__routeStub = stub({ row: rerunRow({ prior_assessment: null }), stripeSession: paid, refunds: [], storage: new Set() });
  const { out: res, logs } = await get(`salvage_id=${SID}&session_id=cs_test_269`);
  const st = globalThis.__routeStub;
  assert.equal(res.init?.status, 500);
  assert.equal(res.body.error, RERUN_PHOTOS_FAILED_MESSAGE);
  assert.equal(res.body.error, "We couldn't load the photos for this re-run. Your original report is unchanged.");
  assert.equal(res.body.refundStatus, 'no_charge'); assert.notEqual(res.body.refunded, true);
  assert.equal(st.row.status, 'failed'); assert.equal(st.row.rerun_count, 0, 'the free re-run is kept');
  assert.equal(st.row.prior_assessment, null, 'nothing kept, nothing written');
  assert.equal(st.row.assessment, null);
  assert.deepEqual({ kind: st.row.vehicle_details._runDied?.kind, cause: st.row.vehicle_details._runDied?.cause }, { kind: 'rerun', cause: 'photos-failed' });
  const w = settleWrite(st);
  assert.deepEqual(Object.keys(w.patch).sort(), ['rerun_count', 'status', 'vehicle_details'], 'the flip never names assessment / prior_assessment');
  assert.deepEqual(w.filters.filter((f) => f[1] !== 'id'), [['eq', 'status', 'processing'], ['is', 'assessment', null]]);
  assert.equal(st.stripeCalls.filter((c) => c[0] === 'refunds.create').length, 0, 'no refund');
  assert.deepEqual(st.stripeCalls.map((c) => c[0]), ['checkout.sessions.retrieve', 'refunds.list'], 'only the payment check every paid GET makes');
  assert.equal(netCalls.length, 0, 'no model / network call');
  assert.ok(logs.some((l) => l.includes('[RUN SETTLED] cause=photos-failed') && l.includes('rerun_count 1 → 0')));
});

test('2 [no kept report] promo-delivered re-run, photos fail → re-run words (not "free report has not been used"), promo_redeemed, count kept, NO Stripe call', async () => {
  const row = rerunRow({ prior_assessment: null, stripe_session_id: null, vehicle_details: { vrm: 'RR269', promoToken: 'tok-269' } });
  globalThis.__routeStub = stub({ row, storage: new Set() });
  const { out: res } = await get(`salvage_id=${SID}&promo_token=tok-269`);
  const st = globalThis.__routeStub;
  assert.equal(res.body.error, RERUN_PHOTOS_FAILED_MESSAGE);
  assert.equal(st.row.status, 'promo_redeemed'); assert.equal(st.row.rerun_count, 0);
  assert.equal(st.row.prior_assessment, null);
  assert.equal(st.stripeCalls.length, 0);
});

test('2 [no kept report] dead-run re-run (cause run-died) UNCHANGED: "Assessment timed out", failed, re-run stays used, no cause on the marker', async () => {
  const old = new Date(Date.now() - 3600e3).toISOString();
  const row = rerunRow({ prior_assessment: null, status: 'processing', created_at: old, vehicle_details: { vrm: 'RR269', _runProgress: { startedAt: old, phase: 'opus' } } });
  globalThis.__routeStub = stub({ row, stripeSession: paid, refunds: [] });
  const { out: res } = await get(`salvage_id=${SID}&session_id=cs_test_269`);
  const st = globalThis.__routeStub;
  assert.equal(res.body.error, RUN_TIMED_OUT_MESSAGE);
  assert.equal(st.row.status, 'failed'); assert.equal(st.row.rerun_count, 1, 'dead-run re-run: count unchanged');
  assert.deepEqual(st.row.vehicle_details._runDied, { at: st.row.vehicle_details._runDied.at, phase: 'opus', kind: 'rerun' });
  assert.ok(!('rerun_count' in settleWrite(st).patch));
  assert.equal(st.row.prior_assessment, null);
});

test('2 [no kept report] dead-run promo-delivered re-run UNCHANGED: promo branch first (promo_redeemed + the free words), as before batch 269', async () => {
  const old = new Date(Date.now() - 3600e3).toISOString();
  const row = rerunRow({ prior_assessment: null, status: 'processing', stripe_session_id: null, created_at: old, vehicle_details: { vrm: 'RR269', promoToken: 'tok-269', _runProgress: { startedAt: old, phase: 'opus' } } });
  globalThis.__routeStub = stub({ row, storage: new Set() });
  const { out: res } = await get(`salvage_id=${SID}&promo_token=tok-269`);
  assert.equal(res.body.error, RUN_DIED_FREE_MESSAGE);
  assert.equal(globalThis.__routeStub.row.status, 'promo_redeemed'); assert.equal(globalThis.__routeStub.row.rerun_count, 1);
});

test('2 a FIRST run (not a re-run) whose photos fail is still refunded (batch 267 1b unchanged)', async () => {
  const row = rerunRow({ rerun_count: 0, prior_assessment: null });
  globalThis.__routeStub = stub({ row, stripeSession: paid, refunds: [], refundCreate: 'ok', storage: new Set() });
  const { out: res } = await get(`salvage_id=${SID}&session_id=cs_test_269`);
  assert.equal(res.body.refunded, true);
  assert.equal(globalThis.__routeStub.stripeCalls.filter((c) => c[0] === 'refunds.create').length, 1);
});
