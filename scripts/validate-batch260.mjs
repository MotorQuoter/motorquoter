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
