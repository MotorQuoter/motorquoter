// batch 271 — EXECUTES the real routes on in-memory Supabase / Stripe / storage (scripts/lib/route-stubs.mjs); every fetch throws,
// no model key, no Stripe key.
//   1  no re-run once the photos are past their window (BATCH 270 flag 2)
//   node --loader ./scripts/lib/alias-loader.mjs scripts/validate-batch271.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';

register('./lib/route-stubs-loader.mjs', import.meta.url);
process.env.ANTHROPIC_API_KEY = '';
process.env.STRIPE_SECRET_KEY = 'sk_test_stub';
delete process.env.BREVO_API_KEY;
const netCalls = [];
globalThis.fetch = async (url) => { netCalls.push(String(url?.url ?? url)); throw new Error(`validate-batch271: unexpected network call ${url}`); };

const { POST: rerunPOST } = await import(pathToFileURL(resolve('app/api/salvage/rerun/route.js')).href);
const { POST: rerunSubmitPOST } = await import(pathToFileURL(resolve('app/api/salvage/rerun-submit/route.js')).href);
const { GET } = await import(pathToFileURL(resolve('app/api/salvage/assess/route.js')).href);
const { PHOTO_RETENTION_HOURS, PHOTO_WINDOW_NOTE, isPastPhotoWindow, photoWindowEndsAt } = await import('../lib/photoWindow.mjs');
const { statusReply } = await import('../lib/assessStatus.mjs');

const SID = '11111111-2222-3333-4444-555555555555';
const OLD = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000000';
const NEW = 'aaaaaaaa-bbbb-4ccc-8ddd-111111111111';
const HOUR = 3600e3;
const ago = (h) => new Date(Date.now() - h * HOUR).toISOString();
const ORIGINAL = { 'Visible Damage Summary': 'Original delivered report.' };
const quiet = async (fn) => { const e = console.error, w = console.warn, l = console.log; const logs = []; console.error = console.warn = console.log = (...a) => logs.push(a.join(' ')); try { return { out: await fn(), logs }; } finally { console.error = e; console.warn = w; console.log = l; } };
const post = (fn, body) => quiet(() => fn(new Request('https://x.test/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })));
const PAID = { session_id: 'cs_test_271' };
const PROMO = { promo_token: 'tok-271' };
const qs = (cred) => `salvage_id=${SID}&${cred.session_id ? `session_id=${cred.session_id}` : `promo_token=${cred.promo_token}`}`;
const get = (cred) => quiet(() => GET(new Request(`https://x.test/api/salvage/assess?${qs(cred)}`)));
const stripeSession = { payment_status: 'paid', metadata: { salvage_id: SID }, payment_intent: 'pi_271', amount_total: 899 };
const delivered = ({ promo = false, createdHoursAgo = 2, purged = null } = {}) => ({
  id: SID, status: 'assessed', assessment: structuredClone(ORIGINAL), prior_assessment: null, rerun_count: 0,
  stripe_session_id: promo ? null : 'cs_test_271', payment_kind: promo ? 'promo' : 'paid', created_at: ago(createdHoursAgo),
  vehicle_details: { vrm: 'RR271', ...(promo ? { promoToken: 'tok-271' } : {}) }, image_paths: [`${OLD}/0.jpg`], market: 'GB', images_purged_at: purged,
});
const stub = (row, extra = {}) => { globalThis.__routeStub = { row, stripeSession, refunds: [], storage: new Set([`${NEW}/0.jpg`]), writes: [], stripeCalls: [], storageCalls: [], ...extra }; return globalThis.__routeStub; };

// ── 1: the photo window ──────────────────────────────────────────────────────────────────────────────────────────────────
test('1 the window has one owner: the purge default, the cron and the page note all read PHOTO_RETENTION_HOURS', () => {
  assert.equal(PHOTO_RETENTION_HOURS, 24);
  assert.equal(PHOTO_WINDOW_NOTE, 'Your photos and this report are kept for 24 hours — a re-run is free within that window. After 24 hours the photos are cleared and a new assessment is a new purchase.');
  const ret = readFileSync('lib/imageRetention.mjs', 'utf8');
  assert.match(ret, /const \{ olderThanHours = PHOTO_RETENTION_HOURS, purgeAll/);
  assert.match(readFileSync('app/api/cron/sweep-images/route.js', 'utf8'), /sweepExpiredImages\(supabase, \{ olderThanHours: PHOTO_RETENTION_HOURS \}\)/);
  assert.match(readFileSync('app/salvage/success/page.js', 'utf8'), /\{PHOTO_WINDOW_NOTE \/\*/);
  assert.equal(photoWindowEndsAt({ created_at: '2026-12-10T10:00:00.000Z' }), '2026-12-11T10:00:00.000Z');
  assert.equal(isPastPhotoWindow({ created_at: ago(23.9) }), false);
  assert.equal(isPastPhotoWindow({ created_at: ago(24.1) }), true);
  assert.equal(isPastPhotoWindow({ created_at: ago(1), images_purged_at: ago(0.5) }), true);
  assert.equal(isPastPhotoWindow({}), false, 'no created_at and no purge stamp: not refused (never block on a missing fact)');
});

for (const [label, row] of [['created 25 h ago (not yet swept)', () => delivered({ createdHoursAgo: 25 })], ['photos purged (images_purged_at set)', () => delivered({ createdHoursAgo: 3, purged: ago(1) })]]) {
  test(`1 re-run past the window — ${label} → 410 with the page's words; NOTHING written (count, snapshot, status untouched)`, async () => {
    const st = stub(row()); const before = structuredClone(st.row);
    const { out: res } = await post(rerunPOST, { salvage_id: SID, ...PAID });
    assert.equal(res.init?.status, 410); assert.equal(res.body.error, PHOTO_WINDOW_NOTE); assert.equal(res.body.expired, true);
    assert.equal(st.writes.length, 0); assert.deepEqual(st.row, before);
  });
}

test('1 re-run inside the window → as today (count used, snapshot written, pending)', async () => {
  const st = stub(delivered({ createdHoursAgo: 23 }));
  const { out: res } = await post(rerunPOST, { salvage_id: SID, ...PAID });
  assert.equal(res.body.success, true);
  assert.equal(st.row.rerun_count, 1); assert.equal(st.row.status, 'pending'); assert.equal(st.row.assessment, null);
  assert.equal(st.row.prior_assessment._rerunSnapshot, 1);
});

test('1 every delivered reply carries photosExpired (assess GET paid + promo, status route); the page hides Re-run on it', async () => {
  for (const [h, want] of [[2, false], [30, true]]) {
    stub(delivered({ createdHoursAgo: h }));
    const { out: paid } = await get(PAID);
    assert.equal(paid.body.photosExpired, want, `paid GET ${h}h`);
    stub(delivered({ promo: true, createdHoursAgo: h }));
    const { out: promo } = await get(PROMO);
    assert.equal(promo.body.photosExpired, want, `promo GET ${h}h`);
    assert.equal(statusReply(delivered({ createdHoursAgo: h })).body.photosExpired, want, `status ${h}h`);
  }
  const page = readFileSync('app/salvage/success/page.js', 'utf8');
  assert.match(page, /setPhotosExpired\(data\.photosExpired === true\);/);
  assert.match(page, /\{rerunCount !== null && rerunCount < 1 && !photosExpired \? \(\s*<button className="btn-rerun"/);
  assert.match(page, /if \(res\.status === 410\) \{ setPhotosExpired\(true\); return; \}/, 'a refused re-run keeps the report, drops the button');
  assert.match(page, /className="btn-new" onClick=\{\(\) => router\.push\('\/salvage'\)\}/, 'New Assessment stays');
});

// ── 2: an abandoned re-run puts the report back instead of running ────────────────────────────────────────────────────────
const { RERUN_ABANDONED_MESSAGE, RERUN_SUBMITTED_MARKER, RERUN_FAILED_MARKER, isAbandonedRerun } = await import('../lib/rerunSnapshot.mjs');
const { nextPollAction } = await import('../lib/assessPoll.mjs');
const claimWrites = (st) => st.writes.filter((w) => w.patch?.status === 'processing');
const refundCreates = (st) => st.stripeCalls.filter((c) => c[0] === 'refunds.create').length;

// start a re-run the way the page does (rerun POST), and stop there — the buyer never submits the form
async function startOnly({ promo = false } = {}) {
  const st = stub(delivered({ promo }), { refundCreate: 'ok' });
  const before = structuredClone(st.row);
  const { out } = await post(rerunPOST, { salvage_id: SID, ...(promo ? PROMO : PAID) });
  assert.equal(out.body.success, true);
  st.writes.length = 0; st.stripeCalls.length = 0; netCalls.length = 0;
  return { st, before, cred: promo ? PROMO : PAID };
}
function assertPutBack(st, before) {
  const after = structuredClone(st.row);
  assert.equal(after.vehicle_details[RERUN_FAILED_MARKER]?.cause, 'rerun-abandoned');
  delete after.vehicle_details[RERUN_FAILED_MARKER];
  assert.deepEqual(after, before, 'the delivered row, whole (re-run given back)');
  assert.deepEqual(claimWrites(st), [], 'no claim written');
  assert.equal(refundCreates(st), 0, 'no refund');
  assert.deepEqual(netCalls, [], 'no model / network call');
}

test('2 abandoned PAID re-run, success page reloaded → report put back, re-run given back, the "not started" note; no claim, no model, no refund', async () => {
  const { st, before, cred } = await startOnly();
  assert.equal(isAbandonedRerun(st.row), true);
  const { out: res, logs } = await get(cred);
  assert.equal(res.init?.status ?? 200, 200);
  assert.equal(res.body.restored, true);
  assert.equal(res.body.notice, 'Your re-run was not started. Your original report is shown below and your free re-run is still available.');
  assert.equal(res.body.notice, RERUN_ABANDONED_MESSAGE);
  assert.deepEqual(res.body.assessment, ORIGINAL); assert.equal(res.body.rerunCount, 0); assert.equal(res.body.photosExpired, false);
  assert.ok(logs.some((l) => l.includes('[RERUN ABANDONED]')));
  assertPutBack(st, before);
  assert.deepEqual(st.stripeCalls.map((c) => c[0]), ['checkout.sessions.retrieve'], 'only the payment check every paid GET makes');
  const { out: again } = await get(cred);
  assert.deepEqual(again.body.assessment, ORIGINAL, 'a second reload shows the report');
  assert.equal(statusReply(st.row).body.status, 'complete');
});

test('2 abandoned PROMO re-run → put back before the promo claim, 0 Stripe calls', async () => {
  const { st, before, cred } = await startOnly({ promo: true });
  const { out: res } = await get(cred);
  assert.equal(res.body.restored, true); assert.equal(res.body.notice, RERUN_ABANDONED_MESSAGE);
  assertPutBack(st, before);
  assert.equal(st.stripeCalls.length, 0);
});

test('2 status poll on an abandoned re-run → "rerun-abandoned" (not processing / failed) → the page asks the GET once', async () => {
  const { st } = await startOnly();
  const r = statusReply(st.row);
  assert.deepEqual(r.body, { status: 'rerun-abandoned' });
  assert.equal(nextPollAction(r.body), 'reassess');
  assert.equal(st.writes.length, 0, 'the status decision writes nothing');
  assert.match(readFileSync('app/api/salvage/status/route.js', 'utf8'), /images_purged_at, prior_assessment'\)/, 'the status route reads the snapshot');
});

test('2 SUBMITTED re-run → runs as today: marker stamped by rerun-submit, the claim is written, it goes on to fetch the photos', async () => {
  const { st, cred } = await startOnly();
  const { out: sub } = await post(rerunSubmitPOST, { salvage_id: SID, ...cred, vehicleDetails: { vrm: 'RR271' }, imagePaths: [`${NEW}/0.jpg`], market: 'GB' });
  assert.equal(sub.body.salvage_id, SID);
  assert.ok(Number.isFinite(Date.parse(st.row.vehicle_details[RERUN_SUBMITTED_MARKER])), 'rerun-submit stamped the marker in its one write');
  assert.equal(isAbandonedRerun(st.row), false);
  st.storage.clear();   // the stub's normal stop: the photos are not there → batch 270 photos-failed restore
  const { out: res } = await get(cred);
  assert.equal(claimWrites(st).length, 1, 'the run was claimed (processing)');
  assert.ok(st.storageCalls.some((c) => c[0] === 'download'), 'and went on to fetch the photos');
  assert.equal(res.body.restored, true); assert.equal(st.row.vehicle_details[RERUN_FAILED_MARKER].cause, 'photos-failed');
});

test('2 a refused rerun-submit (photos not uploaded) leaves the re-run unsubmitted → a reload puts the report back', async () => {
  const { st, before, cred } = await startOnly();
  const { out: sub } = await post(rerunSubmitPOST, { salvage_id: SID, ...cred, imagePaths: [`${NEW}/7.jpg`] });
  assert.equal(sub.init?.status, 400);
  const { out: res } = await get(cred);
  assert.equal(res.body.restored, true); assertPutBack(st, before);
});

test('2 a FIRST run (no snapshot, pending) is unchanged: it is claimed and runs', async () => {
  const st = stub({ ...delivered(), status: 'pending', assessment: null, rerun_count: 0, prior_assessment: null, image_paths: [`${NEW}/0.jpg`] });
  st.storage.clear();
  await get(PAID);
  assert.equal(claimWrites(st).length, 1); assert.equal(isAbandonedRerun({ ...st.row, status: 'pending' }), false);
});

test('2 an OLDER row (bare prior_assessment, pending, no marker) is not judged abandoned: it is claimed and runs, as before batch 271', async () => {
  const st = stub({ ...delivered(), status: 'pending', assessment: null, rerun_count: 1, prior_assessment: structuredClone(ORIGINAL), image_paths: [`${OLD}/0.jpg`] });
  st.storage.clear();
  const { out: res } = await get(PAID);
  assert.equal(claimWrites(st).length, 1, 'claimed — a new assessment starts (no marker / no snapshot to judge by)');
  assert.equal(res.body.restored, true, 'and if it then fails, batch 270 restores the bare report');
});

test('2 a new re-run clears the submitted marker with the other re-run markers (row and snapshot)', async () => {
  const st = stub({ ...delivered(), vehicle_details: { vrm: 'RR271', [RERUN_SUBMITTED_MARKER]: ago(1), [RERUN_FAILED_MARKER]: { at: ago(1), cause: 'error' } } });
  const { out } = await post(rerunPOST, { salvage_id: SID, ...PAID });
  assert.equal(out.body.success, true);
  assert.equal(st.row.vehicle_details[RERUN_SUBMITTED_MARKER], undefined); assert.equal(st.row.vehicle_details[RERUN_FAILED_MARKER], undefined);
  assert.equal(st.row.prior_assessment.vehicle_details[RERUN_SUBMITTED_MARKER], undefined);
  assert.equal(isAbandonedRerun(st.row), true, 'until rerun-submit stamps it again');
});

test('2 page: the note follows the cause (abandoned vs failed)', () => {
  const page = readFileSync('app/salvage/success/page.js', 'utf8');
  assert.match(page, /setRerunNotice\(data\.restored === true \|\| data\.vehicleDetails\?\.\[RERUN_FAILED_MARKER\] \? \(data\.notice \|\| rerunNoteFor\(data\.vehicleDetails\?\.\[RERUN_FAILED_MARKER\]\)\) : ''\);/);
});
