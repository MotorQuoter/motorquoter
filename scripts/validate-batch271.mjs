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
