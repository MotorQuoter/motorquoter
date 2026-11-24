// batch 202 — the auction's notes about the vehicle, shown to the buyer AS WRITTEN (Vincent, 1 Oct 2026).
//
// ONE owner. The notes come from ONE of two places, never merged:
//   'box'   — the optional "Additional notes" box on the input form (vd.copartNotes), any auction source. It wins
//             whenever it holds anything after trimming.
//   'paste' — Copart lots only, box empty: the upper-case lines below the VAT line of the pasted Copart page.
//             Copart's notes land wherever the page copy drops them (after "View Notes", before it, after "Reports
//             and services" — batch 200), so position is not used: page text is mixed case and the notes are not.
//   'none'  — neither.
// Computed ONCE at assessment time and stamped (assessment._copartNotes); screen and PDF read the stamp. A stored
// report without the stamp shows no notes (ruled: old reports are not back-filled).
// batch 242 (rulings R2/R3, Vincent 30 Oct 2026): the notes are read by ONE separate model call (lib/notesReader.mjs)
// that sees the notes and nothing else. They never go into the photo prompts or the assessment prompt. Every line the
// reader calls a concern goes into Red Flags and the checklist, quoted word for word (if the reader fails, one line says the
// notes could not be checked instead — batch 242 Part 3). A declared mechanical fault is
// never costed: no floor, no figure. Visible damage named in a note is costed only when the photos confirm it
// (lib/notesConfirm.mjs). The two code-owned lines (pyro fuses, stolen-recovered) are unchanged and do not depend on
// the reader.
import { belowVatLine } from './normaliseLot.js';
import { PANEL, PANEL_DISPLAY, SRS_ROW_PANEL_ID, SRS_ROW_NAME } from './panelEnum.mjs';
import { notesMileageFigures } from './mileageCheck.mjs';   // batch 248 B2

// Copart page text that gets glued onto the front of the first note (batch 198 §1, batch 201 §6).
const GLUED_PREFIXES = ['Additional information:', 'View Notes', 'Reports and services', 'Vehicle report',
  'Virtual vehicle viewing', 'Book viewing', 'dditional Information'];

// A lot is Copart unless the form said otherwise — the same default the normaliser and the route use
// (lib/normaliseLot.js `rawVd.auctionSource || 'copart'`, assess/route.js `enrichedVd.auctionSource || 'copart'`).
export const isCopartSource = (auctionSource) => (auctionSource || 'copart') === 'copart';

// The box text, line by line: trimmed, empty lines dropped, otherwise exactly as the buyer typed or pasted it.
export function boxLines(text) {
  return String(text ?? '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
}

// The Copart fallback: every line below the VAT line, glued page text stripped from its front, kept only when it has a
// capital letter and no lower-case letter. Verbatim, in Copart's order (a cut-off capture stays cut off).
export function copartPasteNoteLines(rawCopartPaste) {
  const out = [];
  for (const raw of belowVatLine(rawCopartPaste || '').split(/\r?\n/)) {
    let l = raw.trim(), prev;
    do { prev = l; for (const p of GLUED_PREFIXES) if (l.startsWith(p)) l = l.slice(p.length).trim(); } while (l !== prev);
    if (l && /[A-Z]/.test(l) && !/[a-z]/.test(l)) out.push(l);
  }
  return out;
}

// { source, lines } for a vehicle-details object.
export function copartNotes(vd) {
  const box = boxLines(vd?.copartNotes);
  if (box.length) return { source: 'box', lines: box };
  if (isCopartSource(vd?.auctionSource)) {
    const paste = copartPasteNoteLines(vd?.rawCopartPaste);
    if (paste.length) return { source: 'paste', lines: paste };
  }
  return { source: 'none', lines: [] };
}

// ── The two code-owned lines (batch 200 §B.4 wording, Vincent 1 Oct). The wording follows the notes SOURCE (batch 203,
// Vincent 1 Oct): Copart wording only when the notes came from the Copart page (source 'paste'); neutral wording ("the
// notes" / "the auction house") whenever the buyer put them in the box — on every auction source, Copart included — so
// the buyer's words are never put in Copart's mouth. Each goes into Red Flags AND the checklist, word for word.
const PYRO = {
  copart: 'Copart declare the high-voltage pyro fuses have been bypassed for inspection. Safety item — the high-voltage system must be checked and reinstated by a qualified EV technician before the car is driven or charged.',
  neutral: 'The notes say the high-voltage pyro fuses have been bypassed for inspection. Safety item — the high-voltage system must be checked and reinstated by a qualified EV technician before the car is driven or charged.',
};
const STOLEN = {
  copart: 'Copart record this vehicle as stolen and recovered. Before bidding, ask Copart to confirm the registration number (VRM) and chassis number (VIN) are correct for this vehicle. You need both to apply for the V5C, and a replacement VIN plate or sticker can only be made once you are sure of them — buyers have had problems with a wrong VRM or VIN on stolen-recovered cars.',
  neutral: 'The notes record this vehicle as stolen and recovered. Before bidding, ask the auction house to confirm the registration number (VRM) and chassis number (VIN) are correct for this vehicle. You need both to apply for the V5C, and a replacement VIN plate or sticker can only be made once you are sure of them — buyers have had problems with a wrong VRM or VIN on stolen-recovered cars.',
};
export const CODE_LINE_WORDING = { PYRO, STOLEN };

// Triggers: the phrase anywhere in any line, any case (a buyer typing into the box may not use capitals).
// Pyro first (safety), then stolen-recovered. `source` is copartNotes().source; the auction source is not read here
// (batch 203 dropped that parameter — a box on a Copart lot is still the buyer's words).
export function copartNotesCodeLines(lines, source) {
  const text = (lines || []).join('\n').toUpperCase();
  const k = source === 'paste' ? 'copart' : 'neutral';
  const out = [];
  if (text.includes('PYRO FUSE')) out.push(PYRO[k]);
  if (text.includes('STOLEN RECOVERED')) out.push(STOLEN[k]);
  return out;
}

// Keys from the notes ("NUMBER OF KEYS 1", "NUMBER OF KEYS WITH VEHICLE 1", "2ND SET OF KEYS AVAILABLE").
export function keysFromNotes(lines) {
  const text = (lines || []).join('\n').toUpperCase();
  const kc = text.match(/NUMBER OF KEYS(?: WITH VEHICLE)? (\d+)/);
  return { count: kc ? Number(kc[1]) : null, secondSet: text.includes('2ND SET OF KEYS AVAILABLE') };
}

// Vehicle details "Keys" value: the listing's Has key value plus what the notes say about keys.
export function keysDetailText(hasKey, keys) {
  const bits = [];
  if (keys?.count != null) bits.push(`${keys.count} key${keys.count === 1 ? '' : 's'}`);
  if (keys?.secondSet) bits.push('second set available');
  return [hasKey, bits.join(', ')].filter(v => v && String(v).trim()).join(' - ') || null;
}

// Re-run (rerun-submit): the re-run form is not prefilled, so an empty / whitespace-only box KEEPS the stored notes;
// new non-empty text replaces them (Vincent, 1 Oct, ruling (b)).
export function carryForwardNotes(storedNotes, incomingNotes) {
  return String(incomingNotes ?? '').trim() ? incomingNotes : (storedNotes ?? null);
}

// Buyer-facing words around the box — ONE owner, screen and PDF.
export const NOTES_HEADING = 'Notes — as written';
export const NOTES_SOURCE_LINE = { box: 'From the notes you added.', paste: 'From the Copart page you pasted.' };
export const NOTES_NOT_COSTED = 'These notes are not costed unless they appear in the repair breakdown.';

// ── batch 242 B — a concern line, word for word (fixed wording, Vincent 30 Oct). `source` is copartNotes().source:
// Copart's name only when the notes came from the Copart page; the box is the buyer's words on any auction source.
export const NOTES_CONCERN_TAIL = 'Auction notes can understate the problem — check before bidding.';
export function notesConcernLead(line, source) {
  return source === 'paste' ? `Copart's notes say: "${line}".` : `The auction notes say: "${line}".`;
}
// `costed` = [{ panelId, count }] for the panels this line names that are charged in the final ledger; count is null for
// a single-instance panel (no number shown) and the number of charged rows for a multi-instance one. Never a side.
export function notesConcernText(line, source, costed = []) {
  const lead = notesConcernLead(line, source);
  if (!costed.length) return `${lead} Not costed. ${NOTES_CONCERN_TAIL}`;
  // batch 242 Part 3 (Vincent, 30 Oct): "Costed in the repair breakdown: front door × 1, rear door × 1." — label
  // lower-case, a count only on a multi-instance panel ("bonnet", not "bonnet × 1").
  const names = costed.map(c => {
    const label = c.label || String(PANEL_DISPLAY[c.panelId] || c.panelId).toLowerCase();
    return c.count != null ? `${label} × ${c.count}` : label;
  });
  return `${lead} ${NOTES_CONCERN_TAIL} Costed in the repair breakdown: ${names.join(', ')}.`;
}

// ── batch 248 B1 (Vincent, 18 Nov) — "unable to open" notes: access, not damage; say so when a photo shows it open ──
// The note is matched to bonnet / boot by CODE on the note text (never by a model): an open-negation ("UNABLE TO OPEN",
// "CANNOT OPEN", "WILL NOT OPEN", "BONNET WON'T OPEN" …) plus the panel word. The photo side (`openedPanels`) comes from batch 250's
// Fable notes-confirm question (lib/notesConfirm.mjs askOpened), fired only on such a note; fails closed (248 C2's Haiku check is not used).
// batch 260 6 (ultrareview): the open-negation must GOVERN the panel word, inside one clause — "UNABLE TO OPEN [THE] BONNET" or
// "BONNET WILL NOT [BE] OPEN[ED]". Clauses break at a comma, semicolon or full stop. "DRIVERS DOOR WILL NOT OPEN, BONNET DAMAGED"
// is not an open-note (the bonnet line stays a normal concern line, costed wording intact); "UNABLE TO OPEN BOOT, BONNET DAMAGED"
// is about the boot. The first clause (then the first panel) that matches wins.
const OPEN_NEG = String.raw`(?:UNABLE TO|CANNOT|CAN'?T|COULD NOT|COULDN'?T|WILL NOT|WONT|WON'T|DOES NOT|DOESN'?T|NOT ABLE TO)`;
const OPEN_VERB = String.raw`(?:BE\s+)?OPEN(?:ED)?`;
const OPEN_PANEL_WORDS = [['bonnet', String.raw`(?:BONNET|HOOD)`], ['boot', String.raw`(?:BOOT(?:\s*LID)?|BOOTLID|TAILGATE|TRUNK)`]];
const OPEN_TARGETS = OPEN_PANEL_WORDS.map(([t, w]) => [t, new RegExp(
  String.raw`\b${OPEN_NEG}\s+${OPEN_VERB}\s+(?:THE\s+)?${w}\b|\b${w}\s+${OPEN_NEG}\s+${OPEN_VERB}\b`, 'i')]);
/** 'bonnet' | 'boot' | null — which panel an "unable to open" note is about, read from the note text. */
export function openNoteTarget(line) {
  for (const clause of String(line ?? '').split(/[,;.\n]/)) {
    for (const [t, rx] of OPEN_TARGETS) if (rx.test(clause)) return t;
  }
  return null;
}
// Vincent's wording, verbatim ("bonnet" / "boot").
export function notesOpenedText(line, source, target) {
  return `${notesConcernLead(line, source)} A listing photo shows the ${target} open, so this note may be out of date.`;
}

// batch 259 2 (Vincent, 24 Nov, wording approved): an "unable to open" note whose panel NO listing photo shows open (the Fable
// opened-question said no, failed, or did not run). Replaces the generic concern line for that note. The second sentence only
// when the target panel is itself a charged row (`chargedCounts`, built with isChargedRow — rule 7).
// batch 260 11 (Vincent, 24 Nov): "The <target> could not be opened, …" (the 259 sentence named Copart; the notes box
// can be any auction's words).
export const OPEN_TARGET_PANELS = Object.freeze({ bonnet: [PANEL.BONNET], boot: [PANEL.BOOT_LID, PANEL.TAILGATE_GLAZED] });
export function notesNotOpenedText(line, source, target, chargedCounts = new Map()) {
  const charged = (OPEN_TARGET_PANELS[target] || []).some(p => (chargedCounts.get(p) || 0) > 0);
  return `${notesConcernLead(line, source)} The ${target} could not be opened, so nothing under it has been seen.${charged ? ` The ${target} itself is costed in the repair breakdown.` : ''}`;
}

// batch 242 Part 3 (Vincent, 30 Oct): when the reader fails, ONE line instead of every note line.
export const NOTES_FALLBACK_LINE = 'The auction notes could not be checked automatically — read them in full below before bidding.';

// batch 259 1 (Vincent, 24 Nov): a reader panel whose money sits on a ledger row keyed differently. The note's AIRBAG is the
// deployment marker (never costed); the money is the code-injected SRS row. THE one mapping: the count is read from that
// row's panelId and the line names that row. No other file special-cases it.
export const NOTE_PANEL_CHARGED_AS = Object.freeze({
  [PANEL.AIRBAG]: { panelId: SRS_ROW_PANEL_ID, label: SRS_ROW_NAME },
});
const chargedKeyOf = (p) => NOTE_PANEL_CHARGED_AS[p]?.panelId || p;

// The concern lines for a lot. `notesRead` is the reader's result ({ lines: [{ line, kind, panels }] }); spec lines are
// dropped. `chargedCounts` maps panelId → number of CHARGED rows in the final ledger; the route builds it with
// isChargedRow (lib/ledgerEdits.mjs, the one check — CLAUDE.md rule 7), so this client-imported file stays free of the
// ledger code. `countPanels` is the set of multi-instance panels, whose wording carries the count.
// batch 248 B1/C2: `openedPanels` (lib/notesConfirm.mjs askOpened — see above) — an "unable to open" note whose panel a listing photo shows open gets
// notesOpenedText instead; batch 259 2: otherwise notesNotOpenedText (never the generic concern line).
export function notesConcernLines(notesRead, source, chargedCounts = new Map(), countPanels = new Set(), openedPanels = new Set()) {
  if (notesRead?.fallback) return notesRead.lines?.length ? [NOTES_FALLBACK_LINE] : [];
  return (notesRead?.lines || []).filter(l => l.kind !== 'spec').map(l => {
    const target = openNoteTarget(l.line);
    if (target && openedPanels.has(target)) return notesOpenedText(l.line, source, target);
    if (target) return notesNotOpenedText(l.line, source, target, chargedCounts);   // batch 259 2
    return notesConcernText(l.line, source,
    (l.panels || []).filter(p => (chargedCounts.get(chargedKeyOf(p)) || 0) > 0)
      .map(p => ({ panelId: p, label: NOTE_PANEL_CHARGED_AS[p]?.label || null,
        count: countPanels.has(p) ? chargedCounts.get(chargedKeyOf(p)) : null })));
  });
}

// The assessment-time step. Stamps assessment._copartNotes = { source, lines }; puts the code lines, then the reader's
// concern lines (batch 242), at the top of Red Flags (below a Cat A/B stop line, which always stays first) and appends
// them to the checklist. Never reads or writes the ledger: `chargedCounts` words a concern line. Idempotent: a line
// already present is not added twice. With no `notesRead` (the reader did not run) only the code lines are stamped.
// batch 248 B2 (Vincent, 18 Nov): `notesMileage` is lib/mileageCheck.mjs notesMileageCheck's result — one entry per note line
// whose mileage figure disagrees with the listing / dash. Its code-owned line goes in after the concern lines. A note line that
// states a mileage figure is code-owned whether it agrees or not: the reader's concern line for it is never printed (agreement
// → no line at all; disagreement → the mileage line only), so the buyer never reads the same note twice.
export function stampCopartNotes(assessment, vd, { catABStopLine = null, notesRead = null, chargedCounts = new Map(), countPanels = new Set(), notesMileage = [], openedPanels = new Set() } = {}) {
  const notes = copartNotes(vd);
  assessment._copartNotes = notes;
  const codeLines = copartNotesCodeLines(notes.lines, notes.source);
  const mileageOwned = new Set(notesMileageFigures(notes.lines).map(f => f.line));
  const readForConcerns = notesRead && !notesRead.fallback
    ? { ...notesRead, lines: (notesRead.lines || []).filter(l => !mileageOwned.has(l.line)) } : notesRead;
  const concernLines = notesRead ? notesConcernLines(readForConcerns, notes.source, chargedCounts, countPanels, openedPanels) : [];
  const mileageLines = (notesMileage || []).map(e => e.text).filter(Boolean);
  const allLines = [...codeLines, ...concernLines, ...mileageLines];
  if (allLines.length) {
    const rf = (assessment['Red Flags'] || '').split('\n').filter(l => l.trim());
    const fresh = allLines.filter(c => !rf.some(l => l.includes(c))).map(c => `- ${c}`);
    const stopIdx = catABStopLine ? rf.findIndex(l => l.includes(catABStopLine)) : -1;
    assessment['Red Flags'] = (stopIdx >= 0
      ? [...rf.slice(0, stopIdx + 1), ...fresh, ...rf.slice(stopIdx + 1)]
      : [...fresh, ...rf]).join('\n');
    let text = (assessment['WhatsApp Inspection Checklist'] || '').trim();
    let next = (text.match(/^\d+[.)]/mg) || []).length + 1;
    for (const c of allLines) {
      if (text.includes(c)) continue;
      text += `${text ? '\n' : ''}${next}. ${c}`;
      next++;
    }
    assessment['WhatsApp Inspection Checklist'] = text;
  }
  return { ...notes, codeLines, concernLines, mileageLines };
}
