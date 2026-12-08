// batch 261 1 — the one owner of the salvage form's registration.
//
// Copart now shows the VRN as an image; the page text has nothing after the label ("VRN:" then
// "V5 available: No"). The old extractors then took the NEXT line: the form's regex read "V5", the
// server parse read "V5AVAILABLE:". The buyer now types the reg into the Registration box; the paste
// only pre-fills that box when it really carries a reg. Both the form (app/salvage/page.js) and the
// server parse (lib/normaliseLot.js parseCopart) read the paste through extractVrnFromPaste here.

// Same rule as the free MOT lookup (app/page.js: trim, strip spaces, upper-case).
export function normaliseVrm(value) {
  return String(value ?? '').replace(/\s+/g, '').toUpperCase();
}

// A UK / NI registration: letters and digits only, 2-8 characters, at least one of each.
function looksLikeVrm(v) {
  return /^[A-Z0-9]{2,8}$/.test(v) && /[A-Z]/.test(v) && /\d/.test(v);
}

export const VRM_MISSING_MESSAGE = 'Enter the registration to continue. Type the reg as shown on the auction page.';
export const VRM_MALFORMED_MESSAGE = "That doesn't look like a registration. Type the reg as shown on the auction page, e.g. AB12CDE.";

// null when the box value can be submitted, otherwise the plain message the buyer sees.
export function vrmProblem(value) {
  const v = normaliseVrm(value);
  if (!v) return VRM_MISSING_MESSAGE;
  if (!looksLikeVrm(v)) return VRM_MALFORMED_MESSAGE;
  return null;
}

// The reg on a pasted listing, or null. The value is the rest of the "VRN:" line, or - when that is
// empty - the next non-blank line. A next line that is another label ("V5 available: No") is not a
// reg: Copart's empty VRN line must give null, never the following field.
export function extractVrnFromPaste(text) {
  const m = String(text ?? '').match(/VRN:[ \t]*([^\n]*)(?:\r?\n)((?:[ \t]*\r?\n)*)([^\n]*)/i)
    || String(text ?? '').match(/VRN:[ \t]*([^\n]*)/i);
  if (!m) return null;
  const sameLine = m[1].trim();
  const candidate = sameLine || (m[3] ?? '').trim();
  if (!candidate || candidate.includes(':')) return null;
  const v = normaliseVrm(candidate);
  return looksLikeVrm(v) ? v : null;
}

// The box value after a paste: the box keeps what the buyer typed; an empty box takes the paste's reg.
export function prefillVrm(boxValue, pasteText) {
  const box = normaliseVrm(boxValue);
  if (box) return box;
  return extractVrnFromPaste(pasteText) || '';
}
