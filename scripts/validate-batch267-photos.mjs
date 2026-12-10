// batch 267 1 — a paid or free run never starts on photos that are not there (BATCH 265 flag, Vincent 10 Dec "Do all").
// EXECUTES the real handlers on in-memory Supabase/Stripe/storage (scripts/lib/route-stubs.mjs); fetch throws, no model key.
//   (a) checkout / promo-checkout refuse a missing or foreign photo path BEFORE any row, promo use, token consume or Stripe
//       session (lib/photoPaths.mjs);
//   (b) the assess GET's photo fetch failing AFTER its claim settles the run at once through settleDeadRun (cause
//       'photos-failed'): paid → one refund, row 'failed' + _refunded; promo → promo_redeemed, no Stripe; refund throws →
//       refund_failed words + the per-salvage ops alert. Never left 'processing', never a model call.
//   node --loader ./scripts/lib/alias-loader.mjs scripts/validate-batch267-photos.mjs
//   ROUTE_UNDER_TEST=<copy of an older assess route.js inside the repo> → runs the assess cases against that copy
import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

register('./lib/route-stubs-loader.mjs', import.meta.url);
process.env.ANTHROPIC_API_KEY = '';
process.env.STRIPE_SECRET_KEY = 'sk_test_stub';
delete process.env.BREVO_API_KEY;   // the ops alert records its throttle row, then stops before any email
const netCalls = [];
globalThis.fetch = async (url) => { netCalls.push(String(url)); throw new Error(`validate-batch267-photos: unexpected network call ${url}`); };

const routePath = resolve(process.env.ROUTE_UNDER_TEST || 'app/api/salvage/assess/route.js');
const { GET } = await import(pathToFileURL(routePath).href);
const { POST: checkoutPOST } = await import(pathToFileURL(resolve('app/api/salvage/checkout/route.js')).href);
const { POST: promoPOST } = await import(pathToFileURL(resolve('app/api/salvage/promo-checkout/route.js')).href);
const { RUN_DIED_REFUNDED_MESSAGE, RUN_DIED_FREE_MESSAGE, refundFailedAlertKind } = await import('../lib/runLifecycle.mjs');
const { PHOTOS_NOT_UPLOADED_MESSAGE } = await import('../lib/photoPaths.mjs');
const { shouldPoll } = await import('../lib/assessPoll.mjs');
console.log(`route under test: ${routePath}`);

const SID = '11111111-2222-3333-4444-555555555555';
const UP = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';   // an upload folder (upload-urls: `${assessmentId}/${i}.jpg`)
const quiet = async (fn) => { const e = console.error, w = console.warn, l = console.log; const logs = []; console.error = console.warn = console.log = (...a) => logs.push(a.join(' ')); try { return { out: await fn(), logs }; } finally { console.error = e; console.warn = w; console.log = l; } };
const get = (qs) => quiet(() => GET(new Request(`https://x.test/api/salvage/assess?${qs}`)));
const post = (fn, body) => quiet(() => fn(new Request('https://x.test/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })));
const final = (st) => st.row;
const stub = (extra) => ({ writes: [], stripeCalls: [], storageCalls: [], ...extra });

// ── (b) assess GET: photo fetch fails after the claim ─────────────────────────────────────────────────────────────────
const paidRow = () => ({ id: SID, status: 'pending_payment', assessment: null, stripe_session_id: null, rerun_count: 0, prior_assessment: null,
  vehicle_details: { vrm: 'RFTEST267' }, image_paths: [`${UP}/0.jpg`, `${UP}/1.jpg`], market: 'GB' });
const paidSession = { payment_status: 'paid', metadata: { salvage_id: SID }, payment_intent: 'pi_267', amount_total: 899 };

test('paid: a photo missing after the claim → ONE refund (reason photos-failed), row failed + _refunded refunded, refund words, no model call', async () => {
  netCalls.length = 0;
  globalThis.__routeStub = stub({ row: paidRow(), stripeSession: paidSession, refunds: [], refundCreate: 'ok', storage: new Set([`${UP}/0.jpg`]) });
  const { out: res, logs } = await get(`salvage_id=${SID}&session_id=cs_test_267`);
  const st = globalThis.__routeStub;
  const creates = st.stripeCalls.filter((c) => c[0] === 'refunds.create');
  assert.equal(creates.length, 1, 'exactly one refund created');
  assert.equal(creates[0][1].payment_intent, 'pi_267'); assert.equal(creates[0][1].amount, 899);
  assert.equal(creates[0][1].metadata.reason, 'photos-failed');
  const row = final(st);
  assert.equal(row.status, 'failed', 'never left processing');
  assert.deepEqual({ status: row.vehicle_details._refunded?.status, reason: row.vehicle_details._refunded?.reason, refundId: row.vehicle_details._refunded?.refundId },
    { status: 'refunded', reason: 'photos-failed', refundId: 're_stub_1' });
  assert.equal(row.vehicle_details._settling, undefined, 'settle lock released');
  assert.equal(res.init?.status, 500);
  assert.equal(res.body.error, RUN_DIED_REFUNDED_MESSAGE); assert.equal(res.body.refunded, true); assert.equal(res.body.refundStatus, 'refunded');
  assert.equal(netCalls.length, 0, `no model / network call: ${netCalls}`);
  assert.ok(logs.some((l) => l.includes('[RUN SETTLED] cause=photos-failed') && l.includes('refunded refundId=re_stub_1')), 'settle log line');
  // the page: a 500 never polls; refunded → setRefunded(true) → no Retry (success/page.js:220, :700-706)
  assert.equal(shouldPoll({ httpStatus: 500, body: res.body }), false);
});

test('paid: the refund throws → refund_failed words, row failed + _refunded refund_failed, the ops alert keyed on THIS salvage id', async () => {
  globalThis.__routeStub = stub({ row: paidRow(), stripeSession: paidSession, refunds: [], storage: new Set() });
  const { out: res } = await get(`salvage_id=${SID}&session_id=cs_test_267`);
  const st = globalThis.__routeStub;
  assert.equal(st.stripeCalls.filter((c) => c[0] === 'refunds.create').length, 1);
  assert.equal(final(st).status, 'failed');
  assert.equal(final(st).vehicle_details._refunded?.status, 'refund_failed');
  assert.equal(final(st).vehicle_details._refunded?.reason, 'photos-failed');
  assert.equal(res.body.refundStatus, 'refund_failed'); assert.equal(res.body.refunded, false);
  assert.match(res.body.error, /could not refund your payment automatically/); assert.match(res.body.error, /pi_267/);
  const alert = st.writes.find((w) => w.table === 'ops_alert_state' && w.op === 'upsert');
  assert.equal(alert?.patch?.id, refundFailedAlertKind(SID), 'per-salvage alert kind');
  assert.equal(alert.patch.id, `run-died-refund-failed:${SID}`);
});

test('promo: a photo missing after the claim → reset to promo_redeemed (+ _runDied cause photos-failed), free words, NO Stripe call', async () => {
  netCalls.length = 0;
  const row = { id: SID, status: 'promo_redeemed', assessment: null, rerun_count: 0, prior_assessment: null,
    vehicle_details: { promoToken: 'tok-267', vrm: 'RFTEST267' }, image_paths: [`${UP}/0.jpg`], market: 'GB' };
  globalThis.__routeStub = stub({ row, storage: new Set() });
  const { out: res } = await get(`salvage_id=${SID}&promo_token=tok-267`);
  const st = globalThis.__routeStub;
  assert.equal(st.stripeCalls.length, 0, 'no Stripe call');
  assert.equal(final(st).status, 'promo_redeemed');
  assert.equal(final(st).vehicle_details._runDied?.kind, 'promo');
  assert.equal(final(st).vehicle_details._runDied?.cause, 'photos-failed');
  assert.equal(final(st).vehicle_details.promoToken, 'tok-267', 'the token survives — the same session runs again');
  assert.equal(res.body.error, RUN_DIED_FREE_MESSAGE); assert.equal(res.body.refundStatus, 'no_charge');
  assert.notEqual(res.body.refunded, true, 'a free reply is not refunded → the page offers Retry (success/page.js:707-710)');
  assert.equal(netCalls.length, 0);
});

test('dead-run settle unchanged: a dead paid row is still refunded with reason run-died / marker "run died"', async () => {
  const old = new Date(Date.now() - 3600e3).toISOString();
  const row = { id: SID, status: 'processing', assessment: null, rerun_count: 0, prior_assessment: null, created_at: old,
    vehicle_details: { vrm: 'RFTEST267', _runProgress: { startedAt: old, phase: 'start' } }, image_paths: [`${UP}/0.jpg`] };
  globalThis.__routeStub = stub({ row, stripeSession: paidSession, refunds: [], refundCreate: 'ok' });
  const { logs } = await get(`salvage_id=${SID}&session_id=cs_test_267`);
  const st = globalThis.__routeStub;
  assert.equal(st.stripeCalls.find((c) => c[0] === 'refunds.create')[1].metadata.reason, 'run-died');
  assert.equal(final(st).vehicle_details._refunded.reason, 'run died');
  assert.ok(logs.some((l) => l.startsWith('[RUN DIED] salvageId=')), 'dead-run log tag unchanged');
});

// ── (a) checkout / promo-checkout ─────────────────────────────────────────────────────────────────────────────────────
const vd = { typeApproval: 'M1', vrm: 'RFTEST267' };

test('checkout: a photo not in lot-images → 400 buyer words, ONE storage list, no insert, no Stripe call', async () => {
  globalThis.__routeStub = stub({ row: null, storage: new Set([`${UP}/0.jpg`]) });
  const { out: res } = await post(checkoutPOST, { vehicleDetails: vd, imagePaths: [`${UP}/0.jpg`, `${UP}/1.jpg`], market: 'GB' });
  const st = globalThis.__routeStub;
  assert.equal(res.init?.status, 400); assert.equal(res.body.error, PHOTOS_NOT_UPLOADED_MESSAGE);
  assert.equal(st.writes.length, 0, 'no row inserted'); assert.equal(st.stripeCalls.length, 0, 'no Stripe session');
  assert.deepEqual(st.storageCalls, [['list', 'lot-images', UP]], 'one list call for the lot, not one per photo');
});

test('checkout: a path outside the upload pattern → 400, no storage call, no insert, no Stripe', async () => {
  for (const bad of ['refund-test-265/missing.jpg', `${UP}/0.png`, `../${UP}/0.jpg`, `${UP}/sub/0.jpg`, 42]) {
    globalThis.__routeStub = stub({ row: null, storage: new Set([`${UP}/0.jpg`]) });
    const { out: res } = await post(checkoutPOST, { vehicleDetails: vd, imagePaths: [`${UP}/0.jpg`, bad], market: 'GB' });
    const st = globalThis.__routeStub;
    assert.equal(res.init?.status, 400, `refused: ${bad}`); assert.equal(res.body.error, PHOTOS_NOT_UPLOADED_MESSAGE);
    assert.equal(st.storageCalls.length + st.writes.length + st.stripeCalls.length, 0, `nothing touched for ${bad}`);
  }
});

test('checkout: every photo stored → passes the check (row inserted, Stripe session created)', async () => {
  globalThis.__routeStub = stub({ row: null, storage: new Set([`${UP}/0.jpg`, `${UP}/1.jpg`]) });
  const { out: res } = await post(checkoutPOST, { vehicleDetails: vd, imagePaths: [`${UP}/0.jpg`, `${UP}/1.jpg`], market: 'GB' });
  const st = globalThis.__routeStub;
  assert.equal(res.body.url, 'https://stripe.test/checkout');
  assert.equal(st.writes.filter((w) => w.op === 'insert').length, 1);
  assert.equal(st.stripeCalls.filter((c) => c[0] === 'checkout.sessions.create').length, 1);
});

test('checkout: storage cannot be listed → the run is ALLOWED (logged); the assess GET settles it if a photo really is missing', async () => {
  globalThis.__routeStub = stub({ row: null, storage: new Set(), storageListError: 'storage down' });
  const { out: res, logs } = await post(checkoutPOST, { vehicleDetails: vd, imagePaths: [`${UP}/0.jpg`], market: 'GB' });
  assert.equal(res.body.url, 'https://stripe.test/checkout');
  assert.ok(logs.some((l) => l.includes('[CHECKOUT][PHOTOS] storage check failed — run allowed: storage down')));
});

test('promo-checkout: a photo not in lot-images → 400 BEFORE any promo use / token consume / insert, no Stripe', async () => {
  for (const cred of [{ promoCode: 'TESTFREE' }, { free_report_token: 'frt-267' }]) {
    globalThis.__routeStub = stub({ row: null, storage: new Set() });
    const { out: res } = await post(promoPOST, { vehicleDetails: vd, imagePaths: [`${UP}/0.jpg`], market: 'GB', ...cred });
    const st = globalThis.__routeStub;
    assert.equal(res.init?.status, 400, JSON.stringify(cred)); assert.equal(res.body.error, PHOTOS_NOT_UPLOADED_MESSAGE);
    assert.equal(st.writes.length, 0, `no DB touch at all for ${JSON.stringify(cred)}: ${JSON.stringify(st.writes)}`);
    assert.equal(st.stripeCalls.length, 0);
  }
});
