// batch 259 (Vincent, 24 Nov: "y to all" on the batch 258 findings). £0: global fetch is stubbed (no network); synthetic
// inputs only.
//   1. the note's AIRBAG panel counts the charged SRS row (lib/copartNotes.mjs NOTE_PANEL_CHARGED_AS, the one mapping).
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
