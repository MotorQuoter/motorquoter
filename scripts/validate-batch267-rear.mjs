// batch 267 4 — rear structure "not clear" on a front hit with clean rear photos (BATCH 266 item 3, REAR ONLY).
// The YN19LKJ shape is the stored one (preview row 8ef67953…, 10 Dec): _suppressActive true, _struckZones ["front"], the rear
// outer panels' _pvVotes, and the two not-visible structure flags. £0: pure functions.
//   node --loader ./scripts/lib/alias-loader.mjs scripts/validate-batch267-rear.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildBuyerFlags, rearStructureSeenClear, seedChecklistFromFlags } from '../lib/parts.mjs';

const NV = 'not clear from the listing photographs — condition unconfirmed; ask for it on the WhatsApp inspection before bidding';
const focus = () => ({
  _suppressActive: true,
  _struckZones: ['front'],
  _pvVotes: {
    BOOT_LID:       { clean: 2, views: 3, branch: 'passed-clear', damaged: 0, resolving: 2, notVisible: 0, severeVotes: 0 },
    REAR_LAMP:      { clean: 2, views: 2, branch: 'passed-clear', damaged: 0, resolving: 2, notVisible: 0, severeVotes: 0 },
    REAR_BUMPER:    { clean: 2, views: 2, branch: 'passed-clear', damaged: 0, resolving: 2, notVisible: 0, severeVotes: 0 },
    REAR_QUARTER:   { clean: 2, views: 5, branch: 'passed-clear', damaged: 0, resolving: 2, notVisible: 0, severeVotes: 0 },
    REAR_STRUCTURE: { clean: 0, views: 1, branch: 'not-visible', damaged: 0, resolving: 0, notVisible: 0, severeVotes: 0 },
  },
  _flaggedParts: [
    { zone: 'rear',     panelId: 'REAR_STRUCTURE',  partName: 'Rear structure',  weight: 'medium', reason: NV, _amalgNotVisible: true },
    { zone: 'interior', panelId: 'SIDE_STRUCTURE',  partName: 'Side structure',  weight: 'medium', reason: NV, _amalgNotVisible: true },
  ],
  _preGateParts: [],
});
const quiet = (fn) => { const q = console.log; console.log = () => {}; try { return fn(); } finally { console.log = q; } };
const ids = (a) => quiet(() => buildBuyerFlags(a)).map((f) => f.panelId);

test('YN19LKJ: the rear-structure ask is dropped (rear outer panels read clean, rear not struck); SIDE_STRUCTURE unchanged', () => {
  const a = focus();
  assert.equal(rearStructureSeenClear(a), true);
  assert.deepEqual(ids(a), ['SIDE_STRUCTURE']);
});

test('YN19LKJ checklist: no "Rear structure" line; the side-structure line stays', () => {
  const a = focus();
  const out = quiet(() => seedChecklistFromFlags('1. Attempt engine start.', buildBuyerFlags(a), {}));
  assert.doesNotMatch(out, /Rear structure/);
  assert.match(out, /^2\. Show Side structure close-up — not clear from the listing photographs; condition unconfirmed\.$/m);
});

const keeps = {
  'no rear photos (no rear outer panel read)': (a) => { for (const k of ['BOOT_LID', 'REAR_LAMP', 'REAR_BUMPER', 'REAR_QUARTER']) delete a._pvVotes[k]; },
  'only na reads of the rear (views but no resolving read)': (a) => { for (const k of ['BOOT_LID', 'REAR_LAMP', 'REAR_BUMPER', 'REAR_QUARTER']) Object.assign(a._pvVotes[k], { clean: 0, resolving: 0 }); },
  'a damaged rear read (rear bumper 1 of 2 damaged)': (a) => Object.assign(a._pvVotes.REAR_BUMPER, { damaged: 1, clean: 1 }),
  'a missing rear read (iv:missing on the rear lamp)': (a) => Object.assign(a._pvVotes.REAR_LAMP, { notVisible: 1, resolving: 3 }),
  'a second rear-quarter instance read damaged': (a) => { a._pvVotes['REAR_QUARTER#2'] = { clean: 0, views: 1, damaged: 1, resolving: 1, notVisible: 0 }; },
  'the rear is a struck zone': (a) => { a._struckZones = ['front', 'rear']; },
  'the rear structure itself has a damaged vote': (a) => Object.assign(a._pvVotes.REAR_STRUCTURE, { damaged: 1, resolving: 1 }),
  'the rear structure itself has a missing vote': (a) => Object.assign(a._pvVotes.REAR_STRUCTURE, { notVisible: 1, resolving: 1 }),
  'suppression not active (multi-zone hit)': (a) => { a._suppressActive = false; },
  'a high-weight rear-structure flag': (a) => { a._flaggedParts[0].weight = 'high'; },
};
for (const [why, mutate] of Object.entries(keeps)) {
  test(`keeps the rear-structure flag: ${why}`, () => {
    const a = focus(); mutate(a);
    assert.ok(ids(a).includes('REAR_STRUCTURE'), JSON.stringify(ids(a)));
  });
}

test('FRONT_STRUCTURE / SIDE_STRUCTURE / ROOF / EV zone are never dropped by this rule, even with a clean rear', () => {
  const a = focus();
  a._struckZones = ['rear'];   // make their own zone unstruck where it matters; the rear rule is off (rear struck)
  a._flaggedParts = [
    { zone: 'front',    panelId: 'FRONT_STRUCTURE', partName: 'Front structure', weight: 'medium', reason: NV, _amalgNotVisible: true },
    { zone: 'interior', panelId: 'SIDE_STRUCTURE',  partName: 'Side structure',  weight: 'medium', reason: NV, _amalgNotVisible: true },
    { zone: 'roof',     panelId: 'ROOF',            partName: 'Roof',            weight: 'medium', reason: NV, _amalgNotVisible: true },
    { zone: 'underside', panelId: 'EV_BATTERY_ZONE', partName: 'EV battery zone', weight: 'medium', reason: NV, _amalgNotVisible: true },
  ];
  assert.deepEqual(ids(a).sort(), ['EV_BATTERY_ZONE', 'FRONT_STRUCTURE', 'ROOF', 'SIDE_STRUCTURE']);
  const b = focus();
  b._flaggedParts = [{ zone: 'front', panelId: 'FRONT_STRUCTURE', partName: 'Front structure', weight: 'medium', reason: NV, _amalgNotVisible: true }];
  b._struckZones = ['rear'];
  assert.deepEqual(ids(b), ['FRONT_STRUCTURE'], 'a clean-rear lot does not drop the FRONT structure either');
});
