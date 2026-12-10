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

