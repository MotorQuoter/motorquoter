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

test('YN19LKJ checklist (superseded by batch 269 3): the floored wing seeds ITS OWN words, not the generic line', () => {
  const c = CASES.YN19LKJ; const { flags, rows } = shape(c);
  reconcileFlagMoneyWording(flags, rows, c.pv);
  const quiet = console.log; console.log = () => {};
  try {
    const out = seedChecklistFromFlags('1. Ask for the bonnet open.', flags, {});
    assert.equal(out.split(/\n/)[1], `2. ${ATTRIB('Front wing')}`);
    assert.doesNotMatch(out, /Show Front wing close-up/);
  } finally { console.log = quiet; }
});

// ── batch 267 3: "Radiator pack" repeated after "radiator and condenser" (BATCH 266 item 2) ──────────────────────────────
// YN19LKJ items 3 and 4 verbatim (preview row 8ef67953…), and its stored RADIATOR_PACK / beam flags.
const FOCUS_ITEMS = [
  '1. Attempt engine start.',
  '2. Open the bonnet (confirm whether it releases and latches) and show the slam panel, the headlamp mounting panel and the top of the inner wing behind the damaged front corner.',
  '3. Show the radiator and condenser from above and through the gap over the bumper. Check for a bent core, pushed-back pack or coolant staining.',
  '4. Show the chassis leg and crash beam behind the damaged front corner from below, plus the undertray, for deformation.',
].join('\n');
const seed = (text, flags) => { const q = console.log; console.log = () => {}; try { return seedChecklistFromFlags(text, flags, {}); } finally { console.log = q; } };

test('YN19LKJ: the generic "Radiator pack" line is not added after item 3 "radiator and condenser"; the beam keeps its own line', () => {
  const flags = [
    { zone: 'front', reason: 'not clear from the listing photographs — condition unconfirmed; ask for it on the WhatsApp inspection before bidding', weight: 'medium', panelId: 'RADIATOR_PACK', partName: 'Radiator pack', _amalgNotVisible: true },
    { zone: 'front', reason: 'The bumper reinforcement cannot be seen behind the bumper. It is not in the repair total. Check it on inspection.', weight: 'medium', panelId: 'FRONT_BUMPER_REINFORCEMENT', partName: 'Bumper reinforcement', _amalgNotVisible: true },
  ];
  const out = seed(FOCUS_ITEMS, flags);
  assert.doesNotMatch(out, /Radiator pack close-up/);
  assert.match(out, /^5\. The bumper reinforcement cannot be seen behind the bumper\. It is not in the repair total\. Check it on inspection\.$/m, 'own-words beam line kept (and numbered 5, not 6)');
});

test('without the synonym (no radiator words), the generic radiator line is still added', () => {
  const out = seed('1. Attempt engine start.', [{ weight: 'medium', panelId: 'RADIATOR_PACK', partName: 'Radiator pack', _amalgNotVisible: true }]);
  assert.match(out, /^2\. Show Radiator pack close-up — not clear from the listing photographs; condition unconfirmed\.$/m);
});

test('own-words seeds are never removed by a synonym (synonym present, panel name absent): aperture radiator line, disputed battery line', () => {
  // the name phrase-match (parts.mjs Rule 3 fallback, pre-existing) is not involved: neither "radiator pack" nor "ev battery zone" is in the text
  const text = ['1. Show the radiator and condenser faces.', '2. Show the high-voltage battery casing from below.'].join('\n');
  const out = seed(text, [
    { weight: 'medium', panelId: 'RADIATOR_PACK', partName: 'Radiator pack', _amalgAperture: true, reason: 'Front bumper displaced on this corner; the radiator pack behind it cannot be reliably assessed from the photographs.' },
    { weight: 'medium', panelId: 'EV_BATTERY_ZONE', partName: 'EV battery zone', _amalgDisagree: true },
  ]);
  assert.match(out, /^3\. Front bumper displaced on this corner; the radiator pack behind it cannot be reliably assessed/m, 'aperture own words kept');
  assert.match(out, /^4\. Photos disagree on the EV battery zone/m, 'disputed line kept');
});

test('every generic branch honours the synonym (not-visible, gate, high, low, default)', () => {
  const text = '1. Show the high-voltage battery casing from below.';
  for (const f of [{ _amalgNotVisible: true }, { _gateGenerated: true }, { weight: 'high' }, { weight: 'low' }, { weight: 'medium' }]) {
    const out = seed(text, [{ panelId: 'EV_BATTERY_ZONE', partName: 'EV battery zone', ...f }]);
    assert.doesNotMatch(out, /EV battery zone close-up/, JSON.stringify(f));
  }
});

// ── batch 269 3: a two-instance panel — the checklist carries BOTH lines ─────────────────────────────────────────────────
// YN19LKJ: the floored second wing (flag order as stored: floored first, then the §4 note on the costed wing); DMZ4614 rear door.
const S4_WING = 'Costed on the photographs. The front bumper is damaged on this side, so check the wing on inspection and strike the line if it is sound.';
const seedAll = (text, flags) => { const q = console.log; console.log = () => {}; try { return seedChecklistFromFlags(text, flags, {}); } finally { console.log = q; } };

test('YN19LKJ: floored wing seeds its own words AND the costed wing keeps its §4 line (not phrase-dropped)', () => {
  const c = CASES.YN19LKJ; const { flags, rows } = shape(c);
  flags.push({ panelId: 'FRONT_WING', partName: 'Front wing', weight: 'medium', reason: S4_WING, _bumperOffWhy: 'aperture', _bumperOffLimit: true });
  reconcileFlagMoneyWording(flags, rows, c.pv);
  assert.equal(flags[0]._flooredOtherInstance, true); assert.equal(flags[1]._flooredOtherInstance, undefined);
  const out = seedAll(FOCUS_ITEMS, flags);
  const added = out.split('\n').slice(4);
  assert.deepEqual(added, [`5. ${ATTRIB('Front wing')}`, `6. ${S4_WING}`]);
});

test('YN19LKJ: order does not matter — §4 first, then the floored line', () => {
  const c = CASES.YN19LKJ; const { flags, rows } = shape(c);
  flags.unshift({ panelId: 'FRONT_WING', partName: 'Front wing', weight: 'medium', reason: S4_WING, _bumperOffLimit: true });
  reconcileFlagMoneyWording(flags, rows, c.pv);
  const added = seedAll(FOCUS_ITEMS, flags).split('\n').slice(4);
  assert.deepEqual(added, [`5. ${S4_WING}`, `6. ${ATTRIB('Front wing')}`]);
});

test('DMZ4614: the floored second rear door seeds its own words', () => {
  const c = CASES.DMZ4614; const { flags, rows } = shape(c);
  reconcileFlagMoneyWording(flags, rows, c.pv);
  const added = seedAll('1. Attempt engine start.', flags).split('\n').slice(1);
  assert.deepEqual(added, [`2. ${ATTRIB('Rear door')}`]);
});

test('the model already names the panel → the name match still applies to the model text (only same-pass seeded lines are ignored)', () => {
  const c = CASES.YN19LKJ; const { flags, rows } = shape(c);
  flags.push({ panelId: 'FRONT_WING', partName: 'Front wing', weight: 'medium', reason: S4_WING, _bumperOffLimit: true });
  reconcileFlagMoneyWording(flags, rows, c.pv);
  const out = seedAll('1. Show the front wing above the arch.', flags);
  assert.equal(out, '1. Show the front wing above the arch.', 'both dropped by the existing phrase-match on the MODEL line');
});

test('single-instance panel unchanged: EA17HDN floored quarter (reworded as costed) still seeds the generic line, then a second same-panel flag is phrase-dropped', () => {
  const c = CASES.EA17HDN; const { flags, rows } = shape(c);
  flags.push({ panelId: 'REAR_QUARTER', partName: 'Rear quarter panel', weight: 'medium', reason: 'Costed on the photographs. The rear bumper is damaged on this side, so check the quarter on inspection and strike the line if it is sound.', _bumperOffLimit: true });
  reconcileFlagMoneyWording(flags, rows, c.pv);
  assert.equal(flags[0]._flooredOtherInstance, undefined);
  const added = seedAll('1. Attempt engine start.', flags).split('\n').slice(1);
  assert.deepEqual(added, ['2. Show Rear quarter panel close-up — condition could not be confirmed from the listing photographs.']);
});
