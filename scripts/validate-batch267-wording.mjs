// batch 267 2 — the false "included in the repair total" on a second, uncosted panel instance (BATCH 266 item 1).
// Shapes are the stored ones: YN19LKJ (preview row 8ef67953…, 10 Dec), DMZ4614 and EA17HDN (cassette replays at a1a8332).
// The floored flag starts with the probe's own words (ATTRIB_MINOR_COSMETIC_WORDING, route.js) — the words the money pass
// used to rewrite. £0: pure functions, no DB, no network.
//   node --loader ./scripts/lib/alias-loader.mjs scripts/validate-batch267-wording.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcileFlagMoneyWording, multiInstancePanel, seedChecklistFromFlags } from '../lib/parts.mjs';

// route.js:1453 — copied, not imported (importing the route pulls the whole assess module)
const ATTRIB = (p) => `The photos may show slight damage to the ${p} — not included in the repair total; check it on inspection.`;
const FALSE_CLAIM = /It has been included in the repair total/;
const v = (views, damaged, severeVotes) => ({ views, damaged, severeVotes });

const CASES = {
  // _pvVotes "FRONT_WING#1":{"views":3,"damaged":3,"severeVotes":3}, "FRONT_WING#2":{"views":1,"damaged":1,"severeVotes":0};
  // one ledger row {"name":"Front wing","action":"repair","_repairNoPart":true,"panelId":"FRONT_WING"}
  YN19LKJ: { panelId: 'FRONT_WING', part: 'Front wing', pv: { 'FRONT_WING#1': v(3, 3, 3), 'FRONT_WING#2': v(1, 1, 0), FRONT_BUMPER: v(4, 4, 2) } },
  // REAR_DOOR#1 {"views":3,"damaged":3,"severeVotes":1}, REAR_DOOR#2 {"views":1,"damaged":1,"severeVotes":0}; one "Rear door | repair" row
  DMZ4614: { panelId: 'REAR_DOOR', part: 'Rear door', pv: { 'REAR_DOOR#1': v(3, 3, 1), 'REAR_DOOR#2': v(1, 1, 0) } },
  // REAR_QUARTER (bare key) {"views":4,"damaged":4}; one "Rear quarter panel | repair" row — the floored panel IS the costed one
  EA17HDN: { panelId: 'REAR_QUARTER', part: 'Rear quarter panel', pv: { REAR_QUARTER: v(4, 4, 0) } },
};
const shape = (c) => ({
  flags: [{ panelId: c.panelId, partName: c.part, weight: 'medium', reason: ATTRIB(c.part), _attribFloored: true }],
  rows: [{ name: c.part, action: 'repair', oem: null, used: null, _repairNoPart: true, panelId: c.panelId }],
});

for (const lot of ['YN19LKJ', 'DMZ4614']) {
  test(`${lot}: the floored second instance keeps "not included in the repair total"`, () => {
    const c = CASES[lot]; const { flags, rows } = shape(c);
    assert.equal(multiInstancePanel(c.pv, c.panelId), true);
    const changed = reconcileFlagMoneyWording(flags, rows, c.pv);
    assert.equal(changed.length, 0, 'nothing rewritten');
    assert.equal(flags[0].reason, ATTRIB(c.part));
    assert.doesNotMatch(flags[0].reason, FALSE_CLAIM);
    assert.equal(flags[0]._costedWording, undefined);
  });
  test(`${lot}: before batch 267 (no pvVotes passed) the same flag got the false claim — the defect is real`, () => {
    const c = CASES[lot]; const { flags, rows } = shape(c);
    reconcileFlagMoneyWording(flags, rows);
    assert.match(flags[0].reason, FALSE_CLAIM);
    assert.match(flags[0].reason, /^check it on inspection\./, 'the stored text on the Focus row / DMZ4614 replay');
  });
}

test('EA17HDN: single-instance floored panel unchanged — still reworded as costed (true there)', () => {
  const c = CASES.EA17HDN; const { flags, rows } = shape(c);
  assert.equal(multiInstancePanel(c.pv, c.panelId), false);
  const changed = reconcileFlagMoneyWording(flags, rows, c.pv);
  assert.equal(changed.length, 1);
  assert.equal(flags[0].reason, 'check it on inspection. It has been included in the repair total on the visible evidence — strike the line on the ledger if the inspection shows it sound.');
});

test('a multi-instance panel WITHOUT _attribFloored is still reconciled (only the probe-floored instance is exempt)', () => {
  const c = CASES.YN19LKJ; const { flags, rows } = shape(c);
  delete flags[0]._attribFloored;
  assert.equal(reconcileFlagMoneyWording(flags, rows, c.pv).length, 1);
});

test('multiInstancePanel: exact panel id only (FRONT_WING#1/#2 are not FRONT_WING_X), one instance is not multi', () => {
  assert.equal(multiInstancePanel({ 'FRONT_WING#1': {}, 'FRONT_WING#2': {} }, 'FRONT_WING'), true);
  assert.equal(multiInstancePanel({ 'FRONT_WING#1': {} }, 'FRONT_WING'), false);
  assert.equal(multiInstancePanel({ 'FRONT_WING_X#1': {}, 'FRONT_WING_X#2': {} }, 'FRONT_WING'), false);
  assert.equal(multiInstancePanel(null, 'FRONT_WING'), false);
});

test('YN19LKJ checklist: the floored wing still seeds the generic line (the seeder does not read the reason) — item 16 unchanged by item 2', () => {
  const c = CASES.YN19LKJ; const { flags, rows } = shape(c);
  reconcileFlagMoneyWording(flags, rows, c.pv);
  const quiet = console.log; console.log = () => {};
  try {
    const out = seedChecklistFromFlags('1. Ask for the bonnet open.', flags, {});
    assert.match(out, /^2\. Show Front wing close-up — condition could not be confirmed from the listing photographs\.$/m);
  } finally { console.log = quiet; }
});
