// batch 263 1 — EXECUTE the assess GET handler up to and including the claim, on both branches.
// At 99a6072 every promo / free-report run died with "tokenCheck is not defined" (batch 260 5 read the token row from a
// block where it was out of scope); no validator ran this branch, so nothing caught it. This one runs it.
// £0: Supabase and Stripe are in-memory stubs (scripts/lib/route-stubs.mjs), fetch throws, no model key.
//   node --loader ./scripts/lib/alias-loader.mjs scripts/validate-batch263-claim.mjs
//   ROUTE_UNDER_TEST=<copy of an older route.js inside the repo> ... → runs the same cases against that copy
import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

register('./lib/route-stubs-loader.mjs', import.meta.url);
process.env.ANTHROPIC_API_KEY = '';
process.env.STRIPE_SECRET_KEY = 'sk_test_stub';
globalThis.fetch = async (url) => { throw new Error(`validate-batch263-claim: unexpected network call ${url}`); };

const routePath = resolve(process.env.ROUTE_UNDER_TEST || 'app/api/salvage/assess/route.js');
const { GET } = await import(pathToFileURL(routePath).href);
console.log(`route under test: ${routePath}`);

const SID = '11111111-2222-3333-4444-555555555555';
const quiet = async (fn) => { const e = console.error, w = console.warn, l = console.log; console.error = console.warn = console.log = () => {}; try { return await fn(); } finally { console.error = e; console.warn = w; console.log = l; } };
const call = (qs) => quiet(() => GET(new Request(`https://x.test/api/salvage/assess?${qs}`)));
const claimOf = (st) => st.writes.find((w) => w.op === 'update' && w.patch?.status === 'processing');

test('promo branch: matching promo_token + status promo_redeemed → the claim runs (status processing, start stamp in the SAME update)', async () => {
  const vd = { promoToken: 'tok-1', vrm: 'YN19LKJ', _runDied: { reason: 'old' } };
  globalThis.__routeStub = { row: { id: SID, status: 'promo_redeemed', assessment: null, vehicle_details: vd, image_paths: [], images: [] }, writes: [], stripeCalls: [] };
  const res = await call(`salvage_id=${SID}&promo_token=tok-1`);
  const st = globalThis.__routeStub;
  assert.notEqual(res.body?.error, 'tokenCheck is not defined', 'the 99a6072 failure');
  assert.notEqual(res.init?.status, 500, `no 500: ${JSON.stringify(res.body)}`);
  const claim = claimOf(st);
  assert.ok(claim, 'a processing claim was written');
  assert.equal(claim.matched, true, 'the claim matched the row');
  assert.deepEqual(claim.filters.find((f) => f[0] === 'in'), ['in', 'status', ['promo_redeemed', 'pending']]);
  assert.equal(claim.patch.vehicle_details.promoToken, 'tok-1', "the claim keeps the row's own vehicle_details");
  assert.ok(claim.patch.vehicle_details._runProgress?.startedAt, 'batch 260 5: the start stamp is in the claim update');
  assert.equal(claim.patch.vehicle_details._runDied, undefined, 'batch 260 3: dead-run markers cleared in the claim');
  assert.equal(st.stripeCalls.length, 0, 'the promo branch never touches Stripe');
  // it then goes on past the claim and stops at the stub's empty photo set — a normal reply, not a throw
  assert.equal(res.init?.status, 400); assert.equal(res.body?.error, 'No images found for this session');
});

test('promo branch: wrong promo_token → 403, no claim', async () => {
  globalThis.__routeStub = { row: { id: SID, status: 'promo_redeemed', assessment: null, vehicle_details: { promoToken: 'tok-1' } }, writes: [], stripeCalls: [] };
  const res = await call(`salvage_id=${SID}&promo_token=nope`);
  assert.equal(res.init?.status, 403); assert.equal(res.body?.error, 'Invalid promo token');
  assert.equal(claimOf(globalThis.__routeStub), undefined);
});

test('promo branch: a run already processing → the claim misses and the buyer gets 409 (live run), not a throw', async () => {
  globalThis.__routeStub = { row: { id: SID, status: 'processing', assessment: null, created_at: new Date().toISOString(), vehicle_details: { promoToken: 'tok-1', _runProgress: { startedAt: new Date().toISOString() } } }, writes: [], stripeCalls: [] };
  const res = await call(`salvage_id=${SID}&promo_token=tok-1`);
  assert.equal(res.init?.status, 409); assert.equal(res.body?.error, 'Assessment already in progress');
  assert.equal(claimOf(globalThis.__routeStub)?.matched, false);
});

test('paid branch: paid Stripe session bound to this salvage_id → the claim runs (status processing + stripe_session_id + start stamp)', async () => {
  globalThis.__routeStub = {
    row: { id: SID, status: 'pending', assessment: null, stripe_session_id: null, vehicle_details: { vrm: 'YN19LKJ' }, image_paths: [], images: [] },
    stripeSession: { payment_status: 'paid', metadata: { salvage_id: SID }, payment_intent: 'pi_1', amount_total: 499 },
    refunds: [], writes: [], stripeCalls: [],
  };
  const res = await call(`salvage_id=${SID}&session_id=cs_test_1`);
  const st = globalThis.__routeStub;
  assert.notEqual(res.init?.status, 500, `no 500: ${JSON.stringify(res.body)}`);
  const claim = claimOf(st);
  assert.ok(claim, 'a processing claim was written');
  assert.equal(claim.patch.stripe_session_id, 'cs_test_1');
  assert.ok(claim.patch.vehicle_details._runProgress?.startedAt, 'batch 252 A3: start stamp in the claim update');
  assert.deepEqual(st.stripeCalls.map((c) => c[0]), ['checkout.sessions.retrieve', 'refunds.list'], 'retrieve, then the batch 140 refunded check; no refund created');
  assert.equal(res.init?.status, 400); assert.equal(res.body?.error, 'No images found for this session');
});

test('paid branch: unpaid → 402; paid for another salvage → 403; refunded → 409 refunded; none claims', async () => {
  const base = (sess, refunds = []) => ({ row: { id: SID, status: 'pending', assessment: null, vehicle_details: {} }, stripeSession: sess, refunds, writes: [], stripeCalls: [] });
  globalThis.__routeStub = base({ payment_status: 'unpaid', metadata: { salvage_id: SID } });
  let res = await call(`salvage_id=${SID}&session_id=cs_test_1`);
  assert.equal(res.init?.status, 402); assert.equal(claimOf(globalThis.__routeStub), undefined);
  globalThis.__routeStub = base({ payment_status: 'paid', metadata: { salvage_id: 'other' } });
  res = await call(`salvage_id=${SID}&session_id=cs_test_1`);
  assert.equal(res.init?.status, 403); assert.equal(claimOf(globalThis.__routeStub), undefined);
  globalThis.__routeStub = base({ payment_status: 'paid', metadata: { salvage_id: SID }, payment_intent: 'pi_1', amount_total: 499 }, [{ amount: 499, status: 'succeeded' }]);
  res = await call(`salvage_id=${SID}&session_id=cs_test_1`);
  assert.equal(res.init?.status, 409); assert.equal(res.body?.refunded, true); assert.equal(claimOf(globalThis.__routeStub), undefined);
});
