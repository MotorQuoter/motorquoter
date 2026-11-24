// batch 259 (Vincent, 24 Nov: "y to all" on the batch 258 findings). £0: global fetch is stubbed (no network); synthetic
// inputs only.
//   1. the note's AIRBAG panel counts the charged SRS row (lib/copartNotes.mjs NOTE_PANEL_CHARGED_AS, the one mapping).
//   2. an "unable to open" note no photo shows open → "The <target> could not be opened…" (+ "itself is costed in the repair breakdown" if charged).
//   3. the mileage slot label is "Mileage" on every branch.
//   4. a beam that reaches the flags through the not-visible floor reads BEAM_NOT_SEEN_REASON (flag, checklist, card).
//   5. the Fable notes-opened answer is stored on the row (_notesOpened); nothing buyer-facing reads it.
//   node --loader ./scripts/lib/alias-loader.mjs scripts/validate-batch259.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

process.env.ANTHROPIC_API_KEY = 'stub';
globalThis.fetch = async (url) => { throw new Error(`validate-batch259: unexpected network call ${url}`); };

const { notesConcernLines, NOTE_PANEL_CHARGED_AS } = await import('@/lib/copartNotes.mjs');
const { chargedCounts, COUNT_PANELS } = await import('@/lib/notesConfirm.mjs');
const { isChargedRow } = await import('@/lib/ledgerEdits.mjs');
const { SRS_ROW_PANEL_ID, SRS_ROW_NAME } = await import('@/lib/panelEnum.mjs');

const SRS_ROW = { panelId: SRS_ROW_PANEL_ID, name: SRS_ROW_NAME, action: 'replace', oem: null, used: 500, _tableMandated: true, _gOwned: true, _srsFloor: true };
const WS_ROW = { panelId: 'WINDSCREEN', name: 'Windscreen', action: 'replace', oem: 300, used: 165, _tableMandated: true };
const AIRBAG_NOTE = { line: 'AIRBAGS DEPLOYED', kind: 'concern', panels: ['AIRBAG'] };
const WS_NOTE = { line: 'WINDSCREEN DAMAGED', kind: 'concern', panels: ['WINDSCREEN'] };
const lines = (ledger, notes) => notesConcernLines({ lines: notes }, 'box', chargedCounts(ledger, isChargedRow), COUNT_PANELS);

test('1a. SRS charged → the airbag note names the SRS kit, same shape as the windscreen line', () => {
  const [ab, ws] = lines([WS_ROW, SRS_ROW], [AIRBAG_NOTE, WS_NOTE]);
  assert.equal(ab, 'The auction notes say: "AIRBAGS DEPLOYED". Auction notes can understate the problem — check before bidding. Costed in the repair breakdown: SRS airbag kit (deployed).');
  assert.equal(ws, 'The auction notes say: "WINDSCREEN DAMAGED". Auction notes can understate the problem — check before bidding. Costed in the repair breakdown: windscreen.');
});

test('1b. SRS not charged → "Not costed." stands', () => {
  const NOT = 'The auction notes say: "AIRBAGS DEPLOYED". Not costed. Auction notes can understate the problem — check before bidding.';
  assert.equal(lines([WS_ROW], [AIRBAG_NOTE])[0], NOT);
});

test('1c. one owner: the mapping lives in lib/copartNotes.mjs only; the route builds the SRS row from the panelEnum constants', () => {
  assert.deepEqual(NOTE_PANEL_CHARGED_AS.AIRBAG, { panelId: 'SRS_AIRBAG', label: 'SRS airbag kit (deployed)' });
  const route = readFileSync('app/api/salvage/assess/route.js', 'utf8');
  assert.ok(route.includes('panelId: SRS_ROW_PANEL_ID, // injection-only sentinel'));
  assert.ok(route.includes('name:    SRS_ROW_NAME,'));
  assert.ok(!route.includes("'SRS airbag kit (deployed)'"), 'the row name has one owner');
  for (const f of ['lib/notesConfirm.mjs', 'app/api/salvage/assess/route.js']) assert.ok(!readFileSync(f, 'utf8').includes('NOTE_PANEL_CHARGED_AS'), `${f}: no second special case`);
});

// ── 2. "unable to open" with no photo showing the panel open ──
const { stampCopartNotes } = await import('@/lib/copartNotes.mjs');
const BONNET_NOTE = { line: 'UNABLE TO OPEN BONNET', kind: 'concern', panels: [] };
const BONNET_ROW = { panelId: 'BONNET', name: 'Bonnet', action: 'replace', oem: 300, used: 165, _tableMandated: true };
const BOOT_ROW = { panelId: 'BOOT_LID', name: 'Boot lid', action: 'replace', oem: 300, used: 165, _tableMandated: true };
const openLines = (ledger, notes, opened = new Set(), source = 'box') =>
  notesConcernLines({ lines: notes }, source, chargedCounts(ledger, isChargedRow), COUNT_PANELS, opened);

test('2a. target charged → both sentences', () => {
  assert.equal(openLines([BONNET_ROW], [BONNET_NOTE])[0],
    'The auction notes say: "UNABLE TO OPEN BONNET". The bonnet could not be opened, so nothing under it has been seen. The bonnet itself is costed in the repair breakdown.');
  assert.equal(openLines([BOOT_ROW], [{ line: 'TAILGATE WONT OPEN', kind: 'concern', panels: [] }], new Set(), 'paste')[0],
    'Copart\'s notes say: "TAILGATE WONT OPEN". The boot could not be opened, so nothing under it has been seen. The boot itself is costed in the repair breakdown.');
});

test('2b. target not charged → the first sentence only (another panel being charged does not count)', () => {
  assert.equal(openLines([WS_ROW, BOOT_ROW], [BONNET_NOTE])[0],
    'The auction notes say: "UNABLE TO OPEN BONNET". The bonnet could not be opened, so nothing under it has been seen.');
});

test('2c. opened-yes → the batch 248-250 line, unchanged', () => {
  assert.equal(openLines([BONNET_ROW], [BONNET_NOTE], new Set(['bonnet']))[0],
    'The auction notes say: "UNABLE TO OPEN BONNET". A listing photo shows the bonnet open, so this note may be out of date.');
});

test('2d. one text on Red Flags (screen + PDF read it) and the checklist', () => {
  const out = { 'Red Flags': '', 'WhatsApp Inspection Checklist': '' };
  stampCopartNotes(out, { additionalNotes: 'UNABLE TO OPEN BONNET' }, { notesRead: { lines: [BONNET_NOTE] },
    chargedCounts: chargedCounts([BONNET_ROW], isChargedRow), countPanels: COUNT_PANELS, openedPanels: new Set() });
  const L = 'The auction notes say: "UNABLE TO OPEN BONNET". The bonnet could not be opened, so nothing under it has been seen. The bonnet itself is costed in the repair breakdown.';
  assert.ok(out['Red Flags'].split('\n').includes(`- ${L}`), out['Red Flags']);
  assert.ok(out['WhatsApp Inspection Checklist'].split('\n').includes(`1. ${L}`), out['WhatsApp Inspection Checklist']);
  assert.ok(!/Not costed/.test(out['Red Flags']));
});

// ── 3. the mileage slot is labelled "Mileage" on every branch ──
const { buildMileageCorroborationSlot } = await import('@/lib/mileageCorroboration.mjs');
test('3. label "Mileage" on every branch; verdicts and detail unchanged', () => {
  const cases = [
    [{ photoMileageFlag: 'Dash 40,000 vs listing 4,000' }, 4000, 'copart_listed', 'discrepancy', 'Dash 40,000 vs listing 4,000'],
    [{ _notesMileage: [{ reason: 'The notes give 20,735 miles.' }] }, 524, 'copart_listed', 'unconfirmed', 'The notes give 20,735 miles.'],
    [{}, 30000, 'age_estimate', 'unconfirmed', '30,000 miles — ESTIMATED from vehicle age only; no listing, photo or DVSA mileage was available'],
    [{ _mileageSourceCount: 2 }, 30000, 'copart_listed', 'confirmed', '30,000 miles from the Copart listing field — cross-checked against 1 other source with no discrepancy'],
    [{ _mileageSourceCount: 1, _noMotUnder3: true, _photoOdometerAgrees: true }, 524, 'copart_listed', 'unconfirmed',
      '524 miles — the listing and the dashboard photo agree; no MOT record exists yet (car under 3 years), so nothing independent corroborates it.'],
    [{ _mileageSourceCount: 1 }, 524, 'copart_listed', 'unconfirmed', '524 miles from the Copart listing field — this is the only mileage source available for this lot; nothing independent corroborates it'],
  ];
  for (const [vd, m, src, verdict, detail] of cases) {
    const s = buildMileageCorroborationSlot(vd, m, src);
    assert.equal(s.label, 'Mileage'); assert.equal(s.verdict, verdict); assert.equal(s.detail, detail);
  }
  assert.ok(!readFileSync('lib/mileageCorroboration.mjs', 'utf8').includes("label: 'Mileage corroborated"));
});

// ── 4. a never-seen beam reads the beam's own not-seen line ──
const { seedChecklistFromFlags, BEAM_NOT_SEEN_REASON, beamNotSeenText } = await import('@/lib/parts.mjs');
const { buildDamageCards } = await import('@/lib/damageCards.mjs');
test('4. beam via the not-visible floor → BEAM_NOT_SEEN_REASON on the flag, checklist and card; other panels unchanged', () => {
  assert.equal(beamNotSeenText('FRONT_BUMPER_REINFORCEMENT'), BEAM_NOT_SEEN_REASON);
  assert.equal(beamNotSeenText('SLAM_PANEL'), null);
  const route = readFileSync('app/api/salvage/assess/route.js', 'utf8');
  assert.ok(route.includes("reason: beamNotSeenText(panelId) ?? AMALG_REASON_NOT_VISIBLE, _amalgNotVisible: true });"));
  const beam = { panelId: 'FRONT_BUMPER_REINFORCEMENT', partName: 'Bumper reinforcement', zone: 'front', weight: 'medium', reason: BEAM_NOT_SEEN_REASON, _amalgNotVisible: true };
  const slam = { panelId: 'SLAM_PANEL', partName: 'Slam panel', zone: 'front', weight: 'medium', reason: 'not clear from the listing photographs — condition unconfirmed; ask for it on the WhatsApp inspection before bidding', _amalgNotVisible: true };
  const cl = seedChecklistFromFlags('1. x', [beam, slam], {});
  assert.ok(cl.split('\n').includes(`2. ${BEAM_NOT_SEEN_REASON}`), cl);
  assert.ok(cl.split('\n').includes('3. Show Slam panel close-up — not clear from the listing photographs; condition unconfirmed.'), cl);
  const card = buildDamageCards({ gatedParts: [], flaggedParts: [beam] }).find(c => c.part === 'Bumper reinforcement');
  assert.equal(card?.note, BEAM_NOT_SEEN_REASON);
});

// ── 5. the opened answer is stored ──
test('5. route stores _notesOpened [{target, answer, photo, shows}] from the same answers that feed openedPanels', () => {
  const route = readFileSync('app/api/salvage/assess/route.js', 'utf8');
  assert.ok(route.includes('assessment._notesOpened = _opened.map(o => ({ target: o.target, answer: o.verdict, photo: o.photo, shows: o.shows }));'));
  assert.ok(route.includes('openedPanels: new Set(_opened.filter(o => o.open).map(o => o.target)) });'));
  assert.equal((route.match(/await notesOpenedPromise/g) || []).length, 1, 'awaited once');
  for (const f of ['app/salvage/success/page.js', 'app/api/salvage/pdf/route.js']) assert.ok(!readFileSync(f, 'utf8').includes('_notesOpened'), `${f}: not buyer-facing`);
});
