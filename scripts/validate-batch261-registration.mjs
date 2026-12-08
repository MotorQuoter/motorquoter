// batch 261 1 (Vincent, 8 Dec 12:41: "Yes") — the Registration box on /salvage.
// Copart now shows the VRN as an image: the pasted page has "VRN:" with nothing after it. The old extractors
// read the next line ("V5"; server "V5AVAILABLE:"). The buyer types the reg; a paste that carries one pre-fills.
// £0: no network (fetch stubbed to throw), no Stripe, no model.
//   node --loader ./scripts/lib/alias-loader.mjs scripts/validate-batch261-registration.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';

globalThis.fetch = async (url) => { throw new Error(`validate-batch261-registration: unexpected network call ${url}`); };

const { normaliseVrm, vrmProblem, prefillVrm, extractVrnFromPaste, VRM_MISSING_MESSAGE, VRM_MALFORMED_MESSAGE } = await import('@/lib/registration.mjs');
const { normaliseLot } = await import('@/lib/normaliseLot.js');

const AMZ = JSON.parse(readFileSync('fixtures/AMZ3790/fixture.json', 'utf8')).vehicleDetails;
const withReg = AMZ.rawCopartPaste;
assert.ok(withReg.includes('VRN:\nAMZ3790\n\nV5 available:\nNo'), 'fixture shape');
// Copart's page text today (lot 68949586): "VRN:" then the V5 line — two spellings of the empty value.
const blankA = withReg.replace('VRN:\nAMZ3790\n', 'VRN:\n');
const blankB = withReg.replace('VRN:\nAMZ3790\n\n', 'VRN: \n');
const runVrm = (box, paste) => normaliseLot({ ...AMZ, vrm: box, rawCopartPaste: paste, damageDescription: paste }).vrm;

test('a. Copart paste with an empty VRN: + box filled -> the run uses the box value', () => {
  for (const paste of [blankA, blankB]) {
    assert.equal(extractVrnFromPaste(paste), null, 'the empty VRN line never reads the V5 line');
    assert.equal(prefillVrm('YN19LKJ', paste), 'YN19LKJ');
    assert.equal(runVrm('YN19LKJ', paste), 'YN19LKJ');
    assert.equal(runVrm('', paste), null, 'no box value and no reg on the page -> no reg (was "V5AVAILABLE:")');
    assert.equal(prefillVrm('', paste), '', 'nothing to pre-fill (was "V5")');
  }
});

test('b. paste with a VRM + box empty -> pre-filled and used', () => {
  assert.equal(prefillVrm('', withReg), 'AMZ3790');
  assert.equal(runVrm(prefillVrm('', withReg), withReg), 'AMZ3790');
  assert.equal(extractVrnFromPaste('Lot number: 1\nVRN: ab12 cde\nV5 available: No'), 'AB12CDE', 'same-line value');
  assert.equal(prefillVrm('YN19LKJ', withReg), 'YN19LKJ', 'the box keeps what the buyer typed');
  assert.equal(runVrm('YN19LKJ', withReg), 'YN19LKJ', 'the box wins over the paste');
});

test('c. box "ab19 cde" -> "AB19CDE"', () => {
  assert.equal(normaliseVrm('ab19 cde'), 'AB19CDE');
  assert.equal(normaliseVrm('  ab19\tcde '), 'AB19CDE');
  assert.equal(vrmProblem('ab19 cde'), null);
  assert.equal(runVrm(normaliseVrm('ab19 cde'), blankA), 'AB19CDE');
});

test('d. box empty -> blocked with the message; malformed -> plain message', () => {
  assert.equal(vrmProblem(''), VRM_MISSING_MESSAGE);
  assert.equal(vrmProblem('   '), VRM_MISSING_MESSAGE);
  assert.equal(vrmProblem(undefined), VRM_MISSING_MESSAGE);
  for (const bad of ['V5 available', 'AB-12', '1234', 'ABCDE', 'A', 'AB12CDEFG']) assert.equal(vrmProblem(bad), VRM_MALFORMED_MESSAGE, bad);
  for (const ok of ['AB12CDE', 'YN19LKJ', 'AMZ3790', 'ABZ 1234', 'A1', 'P123ABC']) assert.equal(vrmProblem(ok), null, ok);
});

test('e. masked and label-shaped values are not a reg', () => {
  assert.equal(extractVrnFromPaste('VRN:\n**69***\n'), null);
  assert.equal(extractVrnFromPaste('VRN:\nV5 available:\nNo'), null);
  assert.equal(extractVrnFromPaste('no label here'), null);
  assert.equal(extractVrnFromPaste(''), null);
});

test('f. every stored paste: same reg as before, except masked values (now null, not "**69***")', () => {
  const old = (t) => { const m = t.match(/VRN:\s*([^\n]+)/i); return m ? m[1].trim().toUpperCase().replace(/\s+/g, '') : null; };
  let n = 0;
  const seen = new Set();
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = `${d}/${e.name}`;
    if (e.isDirectory()) { walk(p); continue; }
    if (!e.name.endsWith('.json')) continue;
    let j; try { j = JSON.parse(readFileSync(p, 'utf8')); } catch { continue; }
    const f = (o) => { if (o && typeof o === 'object') for (const k in o) {
      if (k === 'rawCopartPaste' && typeof o[k] === 'string') {
        if (seen.has(o[k])) continue; seen.add(o[k]); n++;
        const a = old(o[k]); const b = extractVrnFromPaste(o[k]);
        if (a && /\*/.test(a)) assert.equal(b, null, `${p}: masked`); else assert.equal(b, a, p);
      } else f(o[k]);
    } };
    f(j);
  } };
  walk('fixtures');
  assert.ok(n >= 20, `stored pastes checked: ${n}`);
});

test('g. one owner: the form and the server parse both read the paste through lib/registration.mjs', () => {
  const page = readFileSync('app/salvage/page.js', 'utf8');
  const lot = readFileSync('lib/normaliseLot.js', 'utf8');
  assert.ok(page.includes("import { normaliseVrm, vrmProblem, prefillVrm } from '@/lib/registration.mjs';"));
  assert.ok(lot.includes("import { extractVrnFromPaste } from './registration.mjs';"));
  for (const [f, s] of [['page', page], ['normaliseLot', lot]]) assert.ok(!/VRN:\\s/.test(s), `${f}: no second VRN regex`);
  // the box is required before anything is uploaded (re-runs carry the locked reg of the paid run)
  const req = page.indexOf('const regProblem = vrmProblem(details.vrm);');
  assert.ok(req > 0 && req < page.indexOf('setLoading(true);', page.indexOf('const handleSubmit')), 'checked before the upload starts');
  assert.ok(page.includes('vrm: normaliseVrm(e.target.value)'), 'the box normalises at the one owner');
});

test('h. copy: Registration box beside the paste box; the paste no longer claims the reg', () => {
  const page = readFileSync('app/salvage/page.js', 'utf8');
  assert.ok(!page.includes('VRM and lot extracted automatically'));
  assert.ok(!/VRM, lot number, and damage details are extracted automatically/.test(page));
  assert.ok(page.includes('(paste the whole page — Lot number extracted automatically)'));
  assert.equal((page.match(/Lot number and damage details are extracted automatically\./g) || []).length, 3);
  const paste = page.indexOf('onChange={e => handleDescriptionChange(e.target.value)}');
  const label = page.indexOf('<div className="field-label">Registration</div>');
  const helper = page.indexOf('>Type the reg as shown on the auction page.</div>');
  const notes = page.indexOf('<div className="field-label">Additional notes');
  assert.ok(paste > 0 && paste < label && label < helper && helper < notes, 'paste box, then Registration + helper, then notes');
  assert.ok(!page.includes('Registration / VRM (e.g. AB12CDE)'), 'the old optional field under Vehicle Details is gone (moved, not copied)');
});
