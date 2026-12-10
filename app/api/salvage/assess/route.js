import { NextResponse } from 'next/server';
import Stripe from 'stripe';
import { createClient } from '@supabase/supabase-js';
import { createCanvas, loadImage } from 'canvas';
import { formatOdometerCompact } from '@/lib/odometerDisplay';
import { ASSESSMENT_ENGINE_PROMPT } from '@/config/assessmentEngine';
import { MODELS, outputBudgetFor, toolChoiceFor, supportsForcedToolChoice } from '@/config/models';   // batch 246: one owner of request shape
import { isInfraFailure, sendOpsAlert } from '@/lib/opsAlert.mjs';
import { beginRun, checkServedModel } from '@/lib/servedModel.mjs';   // batch 246: [MODEL MISMATCH]
import { feeStack as copartFeeStack } from '@/lib/copartFees';
import { feeStack as iaaFeeStack } from '@/lib/iaaFees';
import { feeRowsAtPredictedBids } from '@/lib/predictedBidFees.mjs';   // batch 138 item 1
import { settleFailedSave, refundSalvageCharge, chargeRefunded, REFUNDED_SESSION_MESSAGE } from '@/lib/salvageRefund.mjs';   // batch 138 item 3 · batch 140 W4
const FEE_STACKS = { copart: copartFeeStack, iaa: iaaFeeStack };
import { buildInvestmentBlock } from '@/lib/investmentBlock';
import { buildDamageCards } from '@/lib/damageCards';
import { scrubFlooredProse } from '@/lib/flooredProseScrub.mjs';
import { STRUCT_FLOOR_ZONE, structureFloorApplies, isStructureFloorPanel, structureFloorDecision } from '@/lib/structureFloor.mjs';   // batch 149 Y3 — one owner, shared with the edit layer
import { rebuildCeilingHammer } from '@/lib/bidCeiling.mjs';
import { buildPartsSourcing } from '@/lib/partsSourcing.mjs';
import { logEvent } from '@/lib/analytics';
import { getMileageForValuation } from '@/lib/getMileageForValuation';
import { resolvePhotoOdometerReading, DASH_LISTING_DIVERGENCE_MILES, notesMileageCheck, odometerReplyNumbers, photoOdometerMisread, lastMotDateMs } from '@/lib/mileageCheck.mjs';
import { buildMileageCorroborationSlot, countIndependentMileageSources, noMotUnderThree } from '@/lib/mileageCorroboration.mjs';
import { withOneAutoCache } from '@/lib/oneautoCache';
import {
  CORE_GROUPS, VENDOR_SUFFIX_MAP,
  buildSlot, buildGroup, assembleCoreSlots,
} from '@/lib/coreSlots';
import {
  normName, sumPartsRealistic, reconcileParts,
  applyVisibilityGate, finalizeLampInstrumentation, classifyLampMoneyRows, tier2LampDisclosureFlag,
  lampChecklistItem, appendChecklistItem,
  assembleVdsParts, assembleKcdParts, bindClaimClasses, findProseDamageUncosted, addProseDamageInspection, unbindUnchargedCostClaims, codeOwnDriverSentence, buildBuyerFlags, seedChecklistFromFlags, stripBodyIneligible, enforceBeamSeenOnly, beamNotSeenText,
  reconcileFlagMoneyWording, rewordDisputedFlags, dropNotVisibleForCharged, trimPanelOverlaps, discloseSplitVoteUncosted, nameOtherFlags,
  FRONT_SENSORS_REASON,   // batch 253 B1
} from '@/lib/parts.mjs';
import { sanitizeSideTerms } from '@/lib/sanitizeProse';
import { HEADLAMP_BANDS, HEADLAMP_BAND_DEFAULT } from '@/lib/lampBands.mjs';
import { rowKeyFor, isChargedRow } from '@/lib/ledgerEdits.mjs';   // batch 163 T2 — the one "is this panel charged?" check
import { stampCopartNotes, copartNotes, openNoteTarget } from '@/lib/copartNotes.mjs';   // batch 202 (+ 249 C)
import { readNotes } from '@/lib/notesReader.mjs';   // batch 242 A
import { askOpened } from '@/lib/notesConfirm.mjs';   // batch 249 C
import { askPanels, applyConfirmations, notesPanels, isCountPanel, COUNT_PANELS, withNoteAdditions, applyNoteMinimum, chargedCounts, settleLampAllowance } from '@/lib/notesConfirm.mjs';   // batch 242 C + Part 9
import { askOdometer, needsOdometerConfirm, odometerConfirmOutcome } from '@/lib/odometerConfirm.mjs';   // batch 254 item 3
import { scrubSideWords } from '@/lib/sideScrub.mjs';
import { normaliseLot } from '@/lib/normaliseLot';
import { PANEL, PANEL_DISPLAY, PANEL_BEHAVIOUR, PANEL_CLASS, EV_PANEL_RESOLVED_CLASS, isBevLot, resolvePanelToken, SRS_ROW_PANEL_ID, SRS_ROW_NAME } from '@/lib/panelEnum.mjs';
import { derivePriceBand, PANEL_PRICE_TABLE } from '@/lib/priceBand.mjs';
import { computeLabour, isBodyPanel, applyGradeOwnsAction, promoteFlaggedQuarter, srsDeploymentNote, SRS_FLOOR_GBP, STRUCT_FLOOR_GBP, STRUCT_FLOOR_NOTE, SEVERE_OVERRIDE_THRESHOLD, LABOUR_BASIS_CURRENT } from '@/lib/labour.mjs';
import { applyFogBumperRule, completenessFlagsFor, frontImpactIsOneCorner } from '@/lib/partsCompleteness.mjs';
import { dropCategorySentences } from '@/lib/categoryProse.mjs';   // batch 247 B2(ii)
import { categoryMarkerLine } from '@/lib/categoryMarker.mjs';     // batch 247 B2 ruling 2
import { dropV5Sentences } from '@/lib/v5Prose.mjs';                // batch 247 B3 ruling 1
import { isAbandonedRerun, RERUN_ABANDONED_CAUSE } from '@/lib/rerunSnapshot.mjs';   // batch 271 2
import { isPastPhotoWindow } from '@/lib/photoWindow.mjs';   // batch 271 1: delivered replies say whether a re-run is still possible
import { isRunDead, isSettling, settleDeadRun, runStartStamp, clearRunMarkers, isDeliveredRerun, restoreDeliveredReport } from '@/lib/runLifecycle.mjs';   // batch 252 A1/A3/B; batch 270 2
import { newRunFacts, runWithFacts, markPhase, recordCall, summariseRunFacts, forBuyer } from '@/lib/runFacts.mjs';   // batch 252 A2
// ── Body-class resolution ──────────────────────────────────────────────────────
// Keyword set from 270-session string enumeration (25 Jun 2026).
// M1/M2 → top-level class from typeApproval alone.
// N1 → sub-split from Brego vehicle_desc + Copart Body style.
// UNRESOLVED: both sources absent, or sources conflict → caller rejects/escalates.
const _PICKUP_RE     = /pick[\s-]?up/i;
const _PANEL_VAN_RE  = /\bvan\b/i;
const _COACHBUILT_RE = /luton|dropside|drop\s*side|tipper|chassis\s*cab|box\s*van|flatbed|curtain/i;
// Minibus corroboration for the N1-edge / M2-absent case. GUARDED: the bare word "minibus"
// only — NEVER a seat-count. A1 proved "[N seats]" appears on ordinary M1 cars (Kia Picanto
// "[4 seats]"), so any N-seat regex is a known trap and is deliberately absent.
const _MINIBUS_RE    = /\bminibus\b/i;

function _classifyBodyString(s) {
  if (!s || !s.trim()) return null;
  if (_MINIBUS_RE.test(s))    return 'minibus';
  if (_PICKUP_RE.test(s))     return 'pickup';
  if (_COACHBUILT_RE.test(s)) return 'coachbuilt';
  if (_PANEL_VAN_RE.test(s))  return 'panel_van';
  return null;
}

// resolveBodyClass — pure, no model call.
// Returns { bodyClass, source, conflict, conflictDetail? }
// bodyClass ∈ { 'car' | 'people_carrier' | 'minibus' | 'panel_van' | 'pickup' | 'coachbuilt' | 'UNRESOLVED' | null }
// null = typeApproval absent (pre-Part-1 session) — caller must NOT enforce N1 rules.
function resolveBodyClass(typeApproval, vehicleDesc, copartBodyStyle) {
  const ta = (typeApproval || '').toUpperCase().trim();
  if (!ta) return { bodyClass: null, source: 'typeApproval_absent', conflict: false };
  if (ta === 'M1') return { bodyClass: 'car', source: 'typeApproval', conflict: false };
  if (ta === 'M2') return { bodyClass: 'minibus', source: 'typeApproval', conflict: false };
  if (ta !== 'N1') return { bodyClass: null, source: 'typeApproval_other', conflict: false };

  const fromDesc  = _classifyBodyString(vehicleDesc);
  const fromStyle = _classifyBodyString(copartBodyStyle);

  if (fromDesc && fromStyle) {
    if (fromDesc === fromStyle) return { bodyClass: fromDesc, source: 'both', conflict: false };
    // Disagreement: do NOT pick one — force ask-user path
    return { bodyClass: 'UNRESOLVED', source: 'conflict', conflict: true, conflictDetail: `vehicle_desc→${fromDesc} copartBodyStyle→${fromStyle}` };
  }
  if (fromDesc)  return { bodyClass: fromDesc,  source: 'vehicle_desc', conflict: false };
  if (fromStyle) return { bodyClass: fromStyle, source: 'copart_body_style', conflict: false };
  return { bodyClass: 'UNRESOLVED', source: 'none', conflict: false };
}

// Coachbuilt body panels — out-of-model when bodyClass = 'coachbuilt'.
// These are the Stage-1 van/pickup body panels that map to non-cab body structure.
// Cab/front panels (BONNET, FRONT_BUMPER, FRONT_WING, etc.) are NOT listed here
// and remain in the costed set for coachbuilt vehicles.
const COACHBUILT_BODY_PANELS = new Set([
  'SLIDING_DOOR_SOLID', 'SLIDING_DOOR_GLAZED',
  'BARN_DOOR_L', 'BARN_DOOR_R',
  'LOAD_BULKHEAD', 'CREW_WINDOW', 'BODY_SIDE_GLAZING', 'TAILGATE_GLAZED',
  'BED_SIDE_L', 'BED_SIDE_R', 'BED_FLOOR', 'DROP_TAILGATE', 'CAB_REAR_PANEL',
]);

// ── Body-class panel-eligibility (allow-set) ──────────────────────────────────
// Universals every class may cost: front section, doors/sides, glass, rear bumper/
// lamp/panel, roof, wheels/tyres, all structural flags, presence checks, OTHER, EV.
// Per-class additions sit on top. The gate strips any costed/flagged panel NOT in the
// resolved class's set (cross-body misattribution — e.g. BOOT_LID costed on a pickup).
const _ELIGIBLE_UNIVERSAL = [
  PANEL.FRONT_BUMPER, PANEL.GRILLE, PANEL.BONNET, PANEL.SLAM_PANEL, PANEL.FRONT_WING,
  PANEL.HEADLAMP, PANEL.FOG_LAMP, PANEL.RADIATOR_PACK, PANEL.FRONT_DOOR, PANEL.REAR_DOOR,
  PANEL.SILL, PANEL.SIDE_SKIRT, PANEL.DOOR_MIRROR, PANEL.SIDE_GLASS, PANEL.REAR_BUMPER,
  PANEL.REAR_LAMP, PANEL.WINDSCREEN, PANEL.ROOF, PANEL.WHEEL, PANEL.TYRE, PANEL.REAR_PANEL,
  PANEL.FRONT_STRUCTURE, PANEL.REAR_STRUCTURE, PANEL.SIDE_STRUCTURE, PANEL.DISPLACED_WHEEL, PANEL.AIRBAG,
  PANEL.SPARE_WHEEL, PANEL.PARCEL_SHELF, PANEL.OTHER, PANEL.EV_BATTERY_ZONE, PANEL.EV_BATTERY_PRESENCE,
  // batch 156 TASK-0 — THE TRIM ITEMS ARE UNIVERSAL. WHEEL_ARCH_MOULDING was added as a COST panel with
  // its own price band by batch 75 (26 Aug) but was never added here, so BODY_CLASS_STRIP below deleted it
  // — row AND buyer flag — on EVERY enforced body class, not just cars (CK75ONW, an Ioniq 5, resolves
  // bodyClass=car: "[BODY_CLASS_STRIP] bodyClass=car removed=[WHEEL_ARCH_MOULDING]"). There was no rule and
  // no recorded reason: the allow-set (26 Jun) simply predates the panel. Every body class has wheel arches
  // and a rear closure, so all three trim items belong in the universal set, not in a per-class list.
  PANEL.WHEEL_ARCH_MOULDING, PANEL.WHEEL_ARCH_LINER, PANEL.REAR_LIGHT_STRIP,
  // batch 253 B1: the three named parts that used to be OTHER — every body class has a front end.
  PANEL.FRONT_BUMPER_REINFORCEMENT, PANEL.UNDERTRAY, PANEL.FRONT_SENSORS,
];
export const ELIGIBLE_PANELS = Object.freeze({   // batch 153: exported (read-only) for the labelling sheet — no behaviour change
  car: new Set([
    ..._ELIGIBLE_UNIVERSAL,
    PANEL.BOOT_LID, PANEL.REAR_QUARTER, PANEL.REAR_GLASS,
  ]),
  pickup: new Set([
    ..._ELIGIBLE_UNIVERSAL,
    PANEL.BED_SIDE_L, PANEL.BED_SIDE_R, PANEL.BED_FLOOR, PANEL.DROP_TAILGATE,
    PANEL.CAB_REAR_PANEL, PANEL.CAB_REAR_GLASS,
  ]),
  panel_van: new Set([
    ..._ELIGIBLE_UNIVERSAL,
    PANEL.SLIDING_DOOR_SOLID, PANEL.SLIDING_DOOR_GLAZED, PANEL.BARN_DOOR_L, PANEL.BARN_DOOR_R,
    PANEL.LOAD_BULKHEAD, PANEL.CREW_WINDOW, PANEL.TAILGATE_GLAZED,
  ]),
  minibus: new Set([
    ..._ELIGIBLE_UNIVERSAL,
    PANEL.BOOT_LID, PANEL.REAR_QUARTER, PANEL.REAR_GLASS, PANEL.BODY_SIDE_GLAZING,
    PANEL.SLIDING_DOOR_GLAZED, PANEL.BARN_DOOR_L, PANEL.BARN_DOOR_R, PANEL.TAILGATE_GLAZED,
  ]),
});

// batch 252 A1 (Vincent, 19 Nov): 800 s — the Pro + fluid maximum. lib/runLifecycle.mjs RUN_MAX_SECS must equal it (the
// dead-run window is RUN_MAX_SECS + 100 s from the run's start stamp); validate-batch252-run pins both.
export const maxDuration = 800;
export { STRUCT_FLOOR_ZONE, structureFloorApplies, isStructureFloorPanel };   // batch 149 Y3 — re-exported; the owner is lib/structureFloor.mjs

// batch 151 V3 — the §4 bumper limit note says only what the engine read. 'absent' = the presence read says
// the bumper is off; 'aperture' = the bumper area is open (a garnish, trim or the wing behind is gone) with no
// absent read; 'severe' = the bumper is graded SEVERE but read as fitted. Exported for the validator.
export function bumperOffWhy(absent, apertureExposed, severe) {
  return absent ? 'absent' : apertureExposed ? 'aperture' : severe ? 'severe' : null;
}
// batch 177 M1 — the switch. OFF unless MQ_M1_COST_DISPUTED=on is set (used by the replay measurement only). Do not set
// it on Vercel until Vincent rules.
export const M1_COST_DISPUTED = process.env.MQ_M1_COST_DISPUTED === 'on';
export const M1_DISPUTED_COSTED_REASON = (part) => `Photographs disagree on the ${part} — costed on the views that show damage; remove the line if it is sound on inspection.`;
// batch 177 P4 — the wording for a PRESENCE_CHECK panel read as missing, or null (not a presence check → the caller keeps
// the flag-class branch). EV_BATTERY_PRESENCE is a presence check too, but a missing HV pack is not a boot accessory: it
// keeps the HIGH flag-class branch (not ruled in batch 177 — reported for Vincent).
export function presenceMissingReason(panelId, effClass) {
  if (effClass !== PANEL_CLASS.PRESENCE_CHECK || panelId === PANEL.EV_BATTERY_PRESENCE) return null;
  if (panelId === PANEL.SPARE_WHEEL) return 'No spare wheel seen — the well may hold a tyre repair kit; confirm what is supplied.';
  return `No ${String(PANEL_DISPLAY[panelId] || panelId).toLowerCase()} seen — confirm what is supplied.`;
}
// batch 179 (Vincent, 22 Sep) — ONE wording for every branch, true in every case. "Cannot be determined" was false when
// the panel is visibly crushed (SV24YCN wing: 6 damaged views / 0 clean), and no evidence test separates the clean-labelled
// phantoms from real panels (batch 178: probe and SEVERE override confirm all 9), so the note states what IS known — the
// panel is costed on the photographs and the bumper is off — and asks for the check.
// batch 180 (Vincent, 22 Sep): except on the two FITTED limbs. 'aperture' (area open) and 'severe' (graded SEVERE) are read
// with the bumper still on (KT73YAJ, SF69YBB: labelled damaged, not missing), so they say "is damaged", never "is off".
export function bumperLimitReason(end, panelWord, why) {
  const state = why === 'aperture' || why === 'severe' ? 'damaged' : 'off';
  return `Costed on the photographs. The ${end} bumper is ${state} on this side, so check the ${panelWord} on inspection and strike the line if it is sound.`;
}

// batch 150 Z1 — the rows the wheel checklist line may call "wheel/tyre damage already identified and costed".
// batch 158 A3 — THE NET IS KEYED ON THE PANEL, NOT ON THE WORD "WHEEL".
// CK75ONW shipped: "Wheel/tyre damage already identified and costed (Wheel arch moulding)". A wheel arch
// moulding is TRIM — it is not wheel or tyre damage, and calling it that misdescribes the lot to the buyer.
// The name regex matched it because its DISPLAY NAME contains "wheel"; exactly six panel names do (WHEEL,
// TYRE, DISPLACED_WHEEL, SPARE_WHEEL, WHEEL_ARCH_MOULDING, WHEEL_ARCH_LINER) and only two belong here. So a
// row carrying a panelId is judged by its panelId — the batch 117 lesson: test the id, not the word. The
// regex survives ONLY as the fallback for a model-written row with no panelId ("alloy wheel").
export const WHEEL_NET_NAME_RE = /\b(?:wheel|tyre|tire|rim|alloy)\b/i;
const WHEEL_NET_PANELS   = new Set([PANEL.WHEEL, PANEL.TYRE]);
const WHEEL_NET_EXCLUDED = new Set([PANEL.SPARE_WHEEL, PANEL.DISPLACED_WHEEL,
  PANEL.WHEEL_ARCH_MOULDING, PANEL.WHEEL_ARCH_LINER]);
export function isWheelNetRow(p) {
  if (!p) return false;
  if (p.panelId) return WHEEL_NET_PANELS.has(p.panelId) && !WHEEL_NET_EXCLUDED.has(p.panelId);
  return WHEEL_NET_NAME_RE.test(p.name || '');
}
export function wheelNetParts(rows) {
  return (rows || []).filter(p => isWheelNetRow(p)
    && !p._structFloor && p.action !== 'inspect'
    && isChargedRow(p));   // batch 163 T2 — one owner
}

function getSupabase() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY
  );
}

// HEADLAMP_BANDS / HEADLAMP_BAND_DEFAULT — single owner is lib/lampBands.mjs (batch 114), imported above.

const ASSESSMENT_FIELDS = [
  'Visible Damage Summary',
  'Parts Breakdown',
  'Part Verdicts',
  'Key Cost Drivers',
  'Red Flags',
  'Alternative Damage Scenario',
  'Airbags',
  'Confidence Level',
  'Bidder Note',
  'Recommended Action',
  'Realistic Exit Value',
  'Exit Band Position',
  'Margin Calculation',
  'WhatsApp Inspection Checklist',
];

function parseAssessment(text) {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  const clean = text
    .replace(/\*{1,3}/g, '')
    .replace(/^\s*[-=_]{3,}\s*$/gm, '');

  const positions = [];
  for (const field of ASSESSMENT_FIELDS) {
    const patterns = [
      new RegExp('^#{1,6}\\s*' + esc(field) + '\\s*$', 'im'),
      new RegExp('^\\s*' + esc(field) + '\\s*:', 'im'),
    ];
    for (const rx of patterns) {
      const m = clean.match(rx);
      if (m !== null) {
        positions.push({ field, start: m.index, afterColon: m.index + m[0].length });
        break;
      }
    }
  }
  positions.sort((a, b) => a.start - b.start);

  const result = {};
  for (let i = 0; i < positions.length; i++) {
    const { field, afterColon } = positions[i];
    const end = i + 1 < positions.length ? positions[i + 1].start : clean.length;
    result[field] = clean.slice(afterColon, end).trim();
  }
  return result;
}

// ── batch 136 task D1 — EVERY One Auto call is recorded; a failed valuation is a FAILURE, never a silent null ───────────
// Before this batch each One Auto fetch did `r.ok ? JSON.parse(…) : null` and threw the status and body away. HV25ODX's
// Brego call left one log line (`MISS->fetch`) and nothing else; the cause is unrecoverable (batch 135). This helper
// performs one One Auto call and fills `rec` with what happened: httpStatus, errorBody (≤300 chars, anything key-like
// redacted — One Auto error bodies do not carry our key, this is belt-and-braces), durationMs, attempts, outcome.
// RETRY POLICY (Brego only, `retries: 2` → up to 3 attempts, backoff 400ms then 1200ms): retry ONLY on a network throw,
// HTTP 5xx or HTTP 429 — the transient shapes (batch 136 D1 note: "Retry only on network errors / 5xx / 429, never on
// 204"). NO retry on any other 4xx, on a 2xx with an empty / non-JSON body, or on a well-formed 2xx that carries an error
// / no result: those are answers, and a retry would only buy another paid call for the same answer.
// HTTP 204 No Content is recorded explicitly as outcome `no-data` — the supplier answered "I have nothing for this
// vehicle", distinct from an error (HV25ODX: Brego valuationfromvrm 204, not charged — Vincent's One Auto audit export).
// Other One Auto calls are recorded but not retried (the ruling names Brego).
const ONE_AUTO_BODY_MAX = 300;
const ONE_AUTO_BACKOFF_MS = [400, 1200];
export function redactOneAutoBody(text) {
  return String(text ?? '')
    .replace(/\bbearer\s+[^\s"',}]+/gi, 'Bearer [redacted]')                          // the token AFTER "Bearer" (not just the word)
    .replace(/\bsk-[A-Za-z0-9_-]{6,}/g, '[redacted]')                                 // any sk- style secret, wherever it sits
    .replace(/(x-api-key|api[_-]?key|authorization)(["'\s:=]+)(?!Bearer \[redacted\])[^\s"',}]+/gi, '$1$2[redacted]')
    .slice(0, ONE_AUTO_BODY_MAX);
}
export async function oneAutoFetch(rec, url, headers, parse, { retries = 0, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const t0 = Date.now();
  rec.attempts = 0;
  for (let attempt = 0; attempt <= retries; attempt++) {
    rec.attempts = attempt + 1;
    let transient = false;
    try {
      const r = await fetchImpl(url, { headers });
      rec.httpStatus = r.status;
      const text = await r.text();
      if (!r.ok) {
        rec.errorBody = redactOneAutoBody(text);
        rec.outcome = 'http-error';
        transient = r.status >= 500 || r.status === 429;
      } else if (r.status === 204) {
        rec.errorBody = text ? redactOneAutoBody(text) : null;
        rec.outcome = 'no-data';              // 204 No Content: the supplier has nothing for this vehicle — never retried
      } else {
        let raw;
        try { raw = text ? JSON.parse(text) : null; } catch { raw = undefined; }
        if (raw === undefined || raw === null) {
          rec.errorBody = redactOneAutoBody(text);
          rec.outcome = raw === undefined ? 'unparseable' : 'empty';   // an answer, not a transient — not retried
        } else {
          const result = parse(raw);
          if (result != null) { rec.outcome = 'ok'; rec.errorBody = null; rec.durationMs = Date.now() - t0; return result; }
          rec.errorBody = redactOneAutoBody(text);
          rec.outcome = 'no-result';          // well-formed answer with an error / nothing usable — deterministic, no retry
        }
      }
    } catch (err) {
      rec.httpStatus = rec.httpStatus ?? null;
      rec.errorBody = redactOneAutoBody(err?.message);
      rec.outcome = 'threw';
      transient = true;
    }
    if (!transient || attempt === retries) break;
    await sleep(ONE_AUTO_BACKOFF_MS[Math.min(attempt, ONE_AUTO_BACKOFF_MS.length - 1)]);
  }
  rec.durationMs = Date.now() - t0;
  return null;
}
// After withOneAutoCache resolves: fold its cache outcome into the record and log one line per call.
export function finaliseOneAutoRec(rec, meta, result) {
  rec.cache = meta.cache ?? null;                     // replay | hit | miss | stale-served | miss-null
  rec.cacheKey = meta.cacheKey ?? null;
  if (meta.cache === 'hit' || meta.cache === 'replay' || meta.cache === 'stale-served') {
    rec.outcome = meta.cache === 'hit' ? 'cache-hit' : meta.cache;   // no live call → no HTTP status to record
    rec.httpStatus = null; rec.errorBody = null; rec.attempts = 0; rec.durationMs = null;
  }
  rec.returned = result != null;
  console.log(`[ONEAUTO CALL] ${rec.label} outcome=${rec.outcome ?? 'none'} http=${rec.httpStatus ?? '-'} attempts=${rec.attempts ?? 0} ms=${rec.durationMs ?? '-'} cache=${rec.cache ?? '-'}${rec.errorBody ? ` body=${JSON.stringify(rec.errorBody)}` : ''}`);
  return rec;
}

// ── batch 137 — Cazana is the fallback valuation when Brego has none ───────────────────────────────────────────────────
// Vincent, 15 Sep: "We have 2 valuation sources switched on in OneAuto — Brego and Cazana — so if Brego fails we fall back
// on Cazana." Brego FIRST; Cazana is called ONLY when Brego returned nothing (204 / empty / failed after retries) — never
// both on a lot Brego answered. Endpoint, parameters and response fields are One Auto's DOCUMENTED shape
// (swagger.oneautoapi.com/complete.json → GET /percayso/currentvaluationfromvrm/; oneautoapi.com/service/percayso-valuation-vrm/):
//   params  vehicle_registration_mark (required) · current_mileage (integer, optional) · valuation_date (optional, unused)
//   result  retail_low/average/high_valuation (inc VAT) · trade_valuation ("market average trade valuation") ·
//           retail_valuation_independent · retail_valuation_supermarket · days_to_sell · is_current_mileage_estimated · …
// Cazana gives ONE trade figure. Mapping (Vincent ruled, 15 Sep, batch 137 TASK-0): trade_valuation stands in for Brego's
// trade_average_valuation (price band) AND is the exit-value base in place of Brego's trade_low_valuation. It is never
// relabelled a trade low — the table shows it as the trade average, and the exit line names Cazana.
export const CAZANA_VALUATION_ENDPOINT = 'percayso/currentvaluationfromvrm/';
export function valuationFromCazana(result) {
  if (!result || typeof result !== 'object') return null;
  const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) ? null : Number(v);
  const trade = num(result.trade_valuation);
  if (trade == null) return null;   // no trade figure → not a usable valuation (batch 137: never convert retail to trade)
  return {
    _source: 'Cazana',
    retail_low_valuation: num(result.retail_low_valuation),
    retail_average_valuation: num(result.retail_average_valuation),
    retail_high_valuation: num(result.retail_high_valuation),
    trade_low_valuation: null,          // Cazana has none — shown as "—", never filled
    trade_average_valuation: trade,
    trade_high_valuation: null,         // Cazana has none
    retail_valuation_independent: num(result.retail_valuation_independent),
    retail_valuation_supermarket: num(result.retail_valuation_supermarket),
    days_to_sell: num(result.days_to_sell),
    is_current_mileage_estimated: result.is_current_mileage_estimated === true,
  };
}
// The figure the exit value is computed from, and where it came from. Brego (or a stored pre-137 valuation with no
// _source): trade_low_valuation, exactly as before. Cazana: its single trade_valuation (ruled).
export function exitBaseOf(valuation) {
  if (!valuation) return null;
  if (valuation._source === 'Cazana') {
    const v = Number(valuation.trade_average_valuation);
    return Number.isFinite(v) && v > 0 ? { value: v, source: 'Cazana', field: 'trade_valuation' } : null;
  }
  const v = Number(valuation.trade_low_valuation);
  return valuation.trade_low_valuation && Number.isFinite(v) ? { value: v, source: 'Brego', field: 'trade_low_valuation' } : null;
}
// One Cazana valuation call through the SAME cache seam (own callType, mileage in the key) and the SAME recording and
// retry policy as Brego (batch 136 D1: 204 → no-data, never retried; retry only on a throw / 5xx / 429). A response with
// no trade figure is recorded as no-result and returns null.
export async function fetchCazanaValuation({ vrm, mileage, base, headers, cache = withOneAutoCache, fetchImpl = fetch, sleep } = {}) {
  const rec = { label: 'CAZANA_GB', endpoint: CAZANA_VALUATION_ENDPOINT }, meta = {};
  const miles = Number.isFinite(Number(mileage)) && mileage !== null && mileage !== '' ? String(Math.round(Number(mileage))) : undefined;
  const p = new URLSearchParams({ vehicle_registration_mark: vrm });
  if (miles) p.set('current_mileage', miles);
  const pick = (raw) => { const r = raw?.result ?? raw; return (r && !r.error && valuationFromCazana(r)) ? r : null; };
  const result = await cache('CAZANA_GB', vrm, { current_mileage: miles },
    () => oneAutoFetch(rec, `${base}/${CAZANA_VALUATION_ENDPOINT}?${p.toString()}`, headers, pick, { retries: 2, fetchImpl, sleep }), meta);
  finaliseOneAutoRec(rec, meta, result);
  return { result, rec };
}

// batch 136 task E: write the assessed session and report whether it was STORED — ok only when there was no error AND
// a row came back. `.select('id')` makes a write that matched no row visible (an update matching nothing is not an
// error in PostgREST); a network throw is caught and reported the same way.
export async function saveAssessedSession(supabase, salvageId, row) {
  try {
    const { data, error } = await supabase
      .from('salvage_sessions')
      .update(row)
      .eq('id', salvageId)
      .select('id');
    const rows = Array.isArray(data) ? data.length : 0;
    return { ok: !error && rows > 0, rows, error: error ?? null };
  } catch (err) {
    return { ok: false, rows: 0, error: { message: err?.message ?? String(err) } };
  }
}

function catLetter(s) {
  if (!s) return null;
  const t = s.trim().toLowerCase();
  let m = t.match(/^cat(?:egory)?\s+([snabcd])\b/);
  if (m) return m[1];
  m = t.match(/^([snabcd])\s+repairable/);
  if (m) return m[1];
  m = t.match(/^([snabcd])$/);
  if (m) return m[1];
  return null;
}

// Self-reference by LOT NUMBER (Vincent's ruling, 29 Aug 2026). Every salvage record carries the
// Copart lot number in salvage_auction_record_id (the documented "Salvage record id", integer); the
// engine already holds the same number as vd.lotNumber. They are equal ⟺ the record IS this listing's
// own auction event — a self-reference, not a prior. This is the ONLY self-match test. The retired
// 14-day-window + mileage(±100) + category predicate could not separate self from a genuine prior:
// across the fixture set the record sits 0–81 days BEFORE the listing's own sale date with no pattern,
// so no date window (and no mileage/category proxy) can do the job — only the lot number can.
// Generalised to N records; isSelfReferenceFirstWriteOff stays true when the WHOLE history is
// self-matches (N=1 is just a case of that), so "first write-off" still means "no PRIOR history".
// selfMatchCount / recordsExcludingSelf feed the salvage-count-excl-self CORE slot.
//
// NB salvage_auction_reference is NOT in SalvageGuide's published spec (carguide/salvagecheck/v2) —
// present in every observed record but undocumented and withdrawable, so it is read as corroboration
// only, never as the sole basis of a match. salvage_auction_record_id IS documented and is the key.
function tagSelfReference(shResult, vd) {
  if (!shResult) return;
  const records = shResult.salvage_auction_records || [];
  const lotNumber = vd.lotNumber != null ? String(vd.lotNumber).trim() : null;
  const saleMs = vd.saleDate?.ms ?? null; // the listing's own auction sale date — future-date guard
  const selfFlags = records.map((rec) => {
    // PRIMARY + ONLY test — lot-number identity.
    const recId = rec.salvage_auction_record_id != null ? String(rec.salvage_auction_record_id).trim() : null;
    if (lotNumber != null && recId != null && recId === lotNumber) {
      console.log(`[SELF-REF] id-hit: record ${recId} === lot ${lotNumber} → self-reference (excluded from prior count)`);
      return true;
    }
    // Future-date guard (ruling 4): a record dated AFTER the listing's own sale date can never be a
    // prior — a prior event is necessarily earlier. Belt-and-braces behind the id test; fires only
    // when the sale date is known and the record date is strictly later.
    if (saleMs != null && rec.salvage_auction_lot_date) {
      const recMs = new Date(rec.salvage_auction_lot_date).getTime();
      if (!isNaN(recMs) && recMs > saleMs) {
        console.log(`[SELF-REF] future-date-guard: record ${rec.salvage_auction_lot_date} is after the listing sale ${new Date(saleMs).toISOString()} → cannot be a prior (excluded)`);
        return true;
      }
    }
    // No id match and not future-dated: we cannot prove self-reference without the key and we do not
    // guess. The record STANDS AS A GENUINE PRIOR — the recoverable over-count direction (a wrongly
    // shown prior is recoverable; a hidden one is not). The retired date+mileage fallback is NOT
    // reinstated in any reduced form.
    console.log(`[SELF-REF] id-miss: record ${recId ?? 'null'} != lot ${lotNumber ?? 'null'} → genuine prior retained`);
    return false;
  });
  const selfMatchCount = selfFlags.filter(Boolean).length;
  shResult.selfMatchCount = selfMatchCount;
  shResult.recordsExcludingSelf = Math.max(0, records.length - selfMatchCount);
  shResult.isSelfReferenceFirstWriteOff = records.length > 0 && selfMatchCount === records.length;
}

// ---------------------------------------------------------------------------
// CORE slot builders — assemble assessment._slots from coreObs (model vision
// read, via recordCoreObservations) + enrichedVd / bregoData (code-owned data).
// Each builder returns ONE buildSlot() record; group builders compose them.
// This is the slot-output pattern (_exitValue/_reconciledParts) generalised to
// every CORE slot, per CC_Brief_CORE_SlotEngine_Phase1.md.
// ---------------------------------------------------------------------------

// Reads the windscreen-sticker letter from coreObs.windscreenSticker (backfilled from the
// vision dash-read after it awaits; no longer from Call-2 prose) and resolves it through
// the code-owned VENDOR_SUFFIX_MAP.
function resolveVendorSuffix(coreObs) {
  const sticker = coreObs.windscreenSticker || {};
  const visible = Boolean(sticker.visible);
  const letter = sticker.suffixLetter || 'UNREADABLE';
  if (!visible) return { status: 'absent', letter: null, mapped: null, stickerSeen: Boolean(sticker.stickerSeen) }; // no legible suffix; stickerSeen splits "no sticker" vs "present but illegible"
  if (letter === 'UNREADABLE') return { status: 'unreadable', letter: null, mapped: null }; // sticker present, letter illegible
  if (letter === 'OTHER') return { status: 'other', letter, mapped: null };
  return { status: 'mapped', letter, mapped: VENDOR_SUFFIX_MAP[letter] || null };
}

function buildVendorSuffixSlot(vendorSuffix) {
  if (vendorSuffix.status === 'absent') {
    // Two distinct miss states after the targeted re-read (:sticker retry): a sticker was seen but
    // its suffix is illegible (stickerSeen) vs no sticker seen at all. Both stay status 'absent'
    // (tier silent) — only the wording splits.
    const seen = vendorSuffix.stickerSeen === true;
    return buildSlot({
      id: 'vendor-suffix', label: 'Vendor type (windscreen sticker suffix)',
      kind: 'confirmation', verdict: 'unconfirmed',
      detail: seen
        ? 'Vendor sticker present but the suffix is not legible in the photos'
        : 'No vendor sticker visible in the listing photos',
      confidence: 'hidden', source: 'model',
      flag: { severity: 'info', whatsapp: seen
        ? 'Vendor sticker present but the suffix is not legible in the photos — photograph the upper windscreen area on the WhatsApp inspection'
        : 'No vendor sticker was visible in the listing photos — photograph the upper windscreen area to establish vendor type before bidding',
        tier: 1 },
    });
  }
  if (vendorSuffix.status === 'unreadable') {
    return buildSlot({
      id: 'vendor-suffix', label: 'Vendor type (windscreen sticker suffix)',
      kind: 'confirmation', verdict: 'unconfirmed',
      detail: 'Vendor sticker present but suffix letter not legible — vendor type unconfirmed',
      confidence: 'hidden', source: 'model',
      flag: { severity: 'info', whatsapp: 'Photograph the windscreen lot-number sticker close-up — the vendor-suffix letter was not legible in the current photo set', tier: 1 },
    });
  }
  if (vendorSuffix.status === 'other') {
    return buildSlot({
      id: 'vendor-suffix', label: 'Vendor type (windscreen sticker suffix)',
      kind: 'confirmation', verdict: 'unconfirmed',
      detail: `Sticker is legible but shows "${vendorSuffix.letter}" — outside the known X/P/C/Q vendor codes, vendor type unconfirmed`,
      confidence: 'visible', source: 'model',
    });
  }
  const { letter, mapped } = vendorSuffix;
  return buildSlot({
    id: 'vendor-suffix', label: `Vendor type (windscreen sticker suffix ${letter})`,
    kind: 'confirmation', verdict: 'confirmed',
    detail: `Sticker reads "${letter}" — ${mapped.vendorType}`,
    confidence: 'visible', source: 'model',
  });
}

function extractDoorCount(text) {
  if (!text) return null;
  const s = String(text);
  // Auction shorthand: "3DR" / "3 DR" (Copart paste form). Bounded 2-5 — door
  // counts outside that range are not real body configs and must not match.
  const dr = s.match(/\b([2-5])\s?DR\b/i);
  if (dr) return parseInt(dr[1], 10);
  // Word form: "3 door" / "3-door" / "3door".
  const word = s.match(/\b([2-5])\s*[- ]?\s*door/i);
  if (word) return parseInt(word[1], 10);
  return null; // null = unknown — callers MUST fail open (never assume a default).
}

// Targets the specific "3-door/5-door wander" the design notes flag — door-count is the only
// cross-check loose enough to be reliable (full-string fuzzy matching is not). A confident,
// non-empty model read is sufficient for "confirmed" on its own — matching how the model
// reasons in its own prose ("3-door Coupe (confirmed)", stated without reference to the
// listing). The listing comparison only steps in as an OVERRIDE, downgrading to "discrepancy"
// when both sources exist AND actively conflict on door count.
// (06 Jun fix — SR16GOT slot/prose clash: the old code REQUIRED listing corroboration before
// calling it "confirmed", imposing a stricter bar than the model applies to itself — the slot
// said "unconfirmed — none clearly visible" while the prose said "3-door Coupe (confirmed)".)
function buildBodyStyleSlot(enrichedVd, coreObs) {
  // Source: Brego vehicle_desc (code-owned, populated for all GB lots with a live valuation
  // call). Falls back to Copart listing bodyStyle (usually empty). Body-style mismatch comes
  // from the vision dash-read cross-check, not from Call-2 prose.
  const descriptor = (enrichedVd.bregoValuation?.vehicle_desc || enrichedVd.bodyStyle || '').trim();
  const mismatch   = coreObs.bodyStyleMismatch || 'unclear';

  if (!descriptor) {
    return buildSlot({
      id: 'body-style', label: 'Body style',
      kind: 'confirmation', verdict: 'unconfirmed',
      detail: 'No body style data available from valuation or listing sources',
      confidence: 'hidden', source: 'code',
    });
  }
  if (mismatch === 'mismatch') {
    return buildSlot({
      id: 'body-style', label: 'Body style',
      kind: 'confirmation', verdict: 'discrepancy',
      detail: `Data describes ${descriptor} — but the photos appear to show a different vehicle type; verify identity before bidding`,
      confidence: 'visible', source: 'code+model',
      flag: { severity: 'red', whatsapp: `Body-style mismatch — data describes ${descriptor} but the photos appear to show a different vehicle type; verify vehicle identity before bidding`, tier: 1 },
    });
  }
  return buildSlot({
    id: 'body-style', label: 'Body style',
    kind: 'confirmation', verdict: 'confirmed',
    detail: descriptor,
    confidence: mismatch === 'match' ? 'corroborated' : 'inferred',
    source: 'code',
  });
}

function buildCategorySlot(enrichedVd) {
  const cat = (enrichedVd.category || '').trim();
  if (!cat) {
    return buildSlot({
      id: 'category', label: 'Salvage category recorded',
      kind: 'confirmation', verdict: 'unconfirmed',
      detail: 'No salvage category on the listing — the exit-value band calculation cannot run without it',
      confidence: 'hidden', source: 'code',
      flag: { severity: 'caution', whatsapp: 'Salvage category is missing from the listing — confirm it directly with the auction handler before bidding', tier: 1 },
    });
  }
  return buildSlot({
    id: 'category', label: 'Salvage category recorded',
    kind: 'confirmation', verdict: 'confirmed',
    detail: `${cat} — drives the exit-value band calculation`,
    confidence: 'visible', source: 'code',
  });
}

// "Why is it here?" — the surface-deceptive / provenance-contradiction check from the design
// notes: warranty-age + low-mileage-for-age + minimal damage story is the trigger pattern: a
// vehicle that LOOKS too clean to be genuine salvage.
// (batch 87 §6 — codePathA DELETED: the age+mileage+minimal-damage "too clean" heuristic pointed the
// wrong way across the corpus — 5 genuine Cat S structural write-offs passed both numeric limbs, and
// the one non-damage lot (DL72FVX stolen/recovered) failed them. A nearly-new low-mileage car in
// Copart is the most ordinary thing in the auction. The constants and their derived flags are gone;
// Path B (non-insurer C/Q vendor suffix) carries provenance instead.)

// Code-owned provenance concern — two-tier, deterministic from category + resolved vendor suffix.
// Returns 'catU' | 'catS' | null. Requires a non-insurer suffix (C or Q) either way.
//   TIER 1 'catU' (primary): positively-recorded Cat U ("U …", e.g. "U - Used Unrecorded") — never
//     categorised by an insurer, history wholly unvouched. Null category (null-paste / no listing
//     data) is NOT Cat U and must never fire — /^u\b/ requires U as a standalone recorded token.
//   TIER 2 'catS' (secondary): Cat S — historic insurer category, non-insurer re-entry (prior
//     write-off re-entered, possibly unrepaired).
// Shared by the CORE provenance slot and the Red Flags injection so the two can never diverge.
function qcProvenanceConcern(enrichedVd, vendorSuffix) {
  const nonInsurerSuffix = vendorSuffix.status === 'mapped' && vendorSuffix.mapped?.insurerEntered === false;
  if (!nonInsurerSuffix) return null;
  const cat = (enrichedVd.category || '').trim();
  if (/^u\b/i.test(cat)) return 'catU';
  if (/^s\b/i.test(cat)) return 'catS';
  return null;
}

function buildProvenanceContradictionSlot(enrichedVd, vendorSuffix) {
  // BATCH 88 — PROVENANCE COLLAPSE + proseFlagged DELETED (batch 88 follow-up, Vincent's word). Every
  // car here is a write-off, so "the salvage story holds together" is not information. The ONE question
  // with signal is WHO ENTERED the car, and the windscreen vendor suffix is the sole admissible witness
  // (§A): non-insurer (C/Q) on Cat U/S → SPEAK (qcProvenanceConcern); everything else → SILENCE (return
  // null → caller omits via .filter(Boolean)). proseFlagged is gone — limb 1 (suffix) is dead under §A;
  // limb 2 (Copart re-entry) is owned by tagSelfReference + buildSalvageCountSlot (prose-independent,
  // fires on DL72FVX); limb 3 (damage-doesn't-explain-writeoff) reasons from the D1-banned descriptor.
  // NB the Call-2 provenanceConcern* fields are still EXTRACTED but now UNREAD: removing them from the
  // Call-2 schema would change the request body and break the £0 cassette hash, so it is a separate
  // re-capture step (batch 88 note), NOT folded in here.
  // Path B is the whole check now: qcProvenanceConcern already requires a non-insurer suffix, so any
  // hit is a red-severity concern by construction.
  const provConcern = qcProvenanceConcern(enrichedVd, vendorSuffix); // 'catU' | 'catS' | null

  if (provConcern) {
    const descriptor = [enrichedVd.year, enrichedVd.make, enrichedVd.model].filter(Boolean).join(' ') || 'This vehicle';
    const signals = [];
    if (provConcern === 'catU') signals.push('non-insurer entry with no insurance salvage category recorded (Cat U — history unvouched)');
    if (provConcern === 'catS') signals.push('non-insurer entry on a Cat S structural write-off (historic category — possible unrepaired re-entry)');
    const whatsappParts = [];
    if (provConcern === 'catU') whatsappParts.push('non-insurer vendor entry (C/Q suffix) on an uncategorised Cat U — establish why it is in salvage');
    if (provConcern === 'catS') whatsappParts.push('non-insurer vendor entry (C/Q suffix) on a Cat S write-off — possible re-entered unrepaired lot');
    return buildSlot({
      id: 'provenance-contradiction', label: '"Why is it here?" — provenance concern flagged',
      kind: 'confirmation', verdict: 'discrepancy',
      detail: `${descriptor} — ${signals.join('; ')}`,
      confidence: 'inferred', source: 'code',
      flag: {
        severity: 'red',
        whatsapp: `${whatsappParts.join('; ')}. Ask the handler directly why this vehicle was written off and press for an explanation before bidding`,
        tier: 1,
      },
    });
  }

  // SILENCE — insurer-entered (X/P), or the suffix is unmapped/unreadable/absent (the vendor-suffix
  // slot already owns the "cannot read who entered" checklist item — single-owner, batch 88 §B), or a
  // clean read. Every car here is a write-off, so "the story holds together" is not information it
  // could not work out itself. Return null → the caller omits the slot via .filter(Boolean).
  return null;
}

function buildIdentityGroup(enrichedVd, coreObs, brMileage, brAgeYears, proseFlags) {
  const vendorSuffix = resolveVendorSuffix(coreObs);
  return buildGroup({
    id: CORE_GROUPS.IDENTITY.id, label: CORE_GROUPS.IDENTITY.label,
    // .filter(Boolean): buildProvenanceContradictionSlot returns null on the silent case (batch 88);
    // the other three builders never return null (verified — else deriveAllClear/deriveFlags would
    // already crash on slot.flag), so the filter only ever drops the omitted provenance slot.
    slots: [
      buildBodyStyleSlot(enrichedVd, coreObs),
      buildCategorySlot(enrichedVd),
      buildVendorSuffixSlot(vendorSuffix),
      buildProvenanceContradictionSlot(enrichedVd, vendorSuffix),
    ].filter(Boolean),
  });
}

// buildMileageCorroborationSlot + MILEAGE_SOURCE_LABELS extracted to lib/mileageCorroboration.mjs
// (batch 106 §2 / EO-01) so the verdict logic is a pure, importable function the mileage validator
// asserts against. The caller supplies enrichedVd._mileageSourceCount (computed at the call site).

// Generalised salvage-count slot — consumes selfMatchCount/recordsExcludingSelf from the
// generalised tagSelfReference() above. 0 excl. self = clean; 1 = note worth a light WhatsApp
// question (was it repaired with paperwork?); 2+ = a repeat write-off pattern, a real red flag.
function buildSalvageCountSlot(enrichedVd, proseFlags) {
  const sh = enrichedVd.salvageHistory;
  if (!sh) {
    return buildSlot({
      id: 'salvage-count-excl-self', label: 'Prior salvage auction history',
      kind: 'confirmation', verdict: 'unconfirmed',
      detail: 'Salvage auction history lookup was unavailable for this lot',
      confidence: 'hidden', source: 'code',
    });
  }
  const found = sh.salvage_auction_record_found === true;
  let excl = sh.recordsExcludingSelf ?? 0;
  let proseOverrideApplied = false;

  // Prose corroboration override — only on the 1-prior case where code missed the self-reference.
  // Code wins upward: on 2+ priors, prose cannot reduce the count (code holds the API record count).
  const proseCorroboratesSelf = proseFlags?.salvageSelfReferenceConfirmed === true;
  // Guard: selfMatchCount===0 means code found no self-match; prose may have caught what code missed.
  // When selfMatchCount>=1 code already handled the self-reference — the remaining excl is a genuine prior.
  if (excl === 1 && !sh.isSelfReferenceFirstWriteOff && proseCorroboratesSelf && (sh.selfMatchCount ?? 0) === 0) {
    // Second line of defence, freed of its date guard (Vincent, 29 Aug — the 14-day window is retired
    // everywhere). The lot-number id test is primary; a self-reference it could not make — e.g. a
    // non-Copart lot in a different numbering — can still be rescued by the model's prose confirmation.
    // Invariant: excl===1 && selfMatchCount===0 ⟹ records.length===1, so records[0] is the single candidate.
    //
    // §1 TIGHTENING (Vincent, 29 Aug): prose may overrule ONLY when there is NO id to check. A present
    // salvage_auction_record_id is a fact — and in this branch (selfMatchCount===0) it necessarily did
    // NOT match vd.lotNumber, so it is positive evidence of a DIFFERENT auction event. Prose does not
    // get to overrule that. An ABSENT id is absence of evidence — the only case where the model's read
    // adds anything, and the only path by which this design could ever HIDE a genuine prior (the
    // direction Vincent has consistently ruled against).
    const candidate = (sh.salvage_auction_records || [])[0];
    const candId = candidate?.salvage_auction_record_id;
    const lotNo  = enrichedVd.lotNumber;
    // Refuse ONLY when BOTH ids are present and they differ — two values cannot "differ" when one is
    // absent. Inside this branch (selfMatchCount===0) two PRESENT ids necessarily differ (tagSelfReference
    // would have matched them), so the substantive guard is `lotNo != null`: `vd.lotNumber` is optional
    // (parsed from the Copart paste; absent on IAA / paste-less lots), and without a lot number on our
    // side NOTHING was compared — a present record id is then absence-of-evidence, not evidence of a
    // distinct sale. Refusing there would close exactly the non-Copart rescue path §1 exists to preserve.
    const idsPresentAndDiffer = candId != null && lotNo != null && String(candId).trim() !== String(lotNo).trim();
    if (idsPresentAndDiffer) {
      console.error(`[SALVAGE SELF-REF OVERRIDE REFUSED] Prose claims self-reference but record id ${candId} differs from lot ${lotNo} — a present, non-matching id is evidence of a distinct auction event; prose cannot overrule a fact. Genuine prior retained.`);
    } else if (candId == null) {
      console.error('[SALVAGE SELF-REF OVERRIDE] Permitted — no record id to check (absent id); prose confirmed a self-reference the lot-number test could not make. effectiveExcl 1 → 0. Review tagSelfReference() for this lot.');
      excl = 0;
      proseOverrideApplied = true;
    } else {
      console.error(`[SALVAGE SELF-REF OVERRIDE] Permitted — no lot number on our side to compare against record id ${candId}; prose is the best signal available (non-Copart / paste-less lot). effectiveExcl 1 → 0. NB if this line fires often, lot numbers are not being parsed on some source — worth knowing.`);
      excl = 0;
      proseOverrideApplied = true;
    }
  }
  if (excl >= 2 && proseCorroboratesSelf) {
    console.error('[SALVAGE SELF-REF MISMATCH] Prose claims self-reference but code found 2+ records excluding self. Code wins upward — override not applied. Investigate.');
  }
  // Reconciled count: consumed by BOTH the CORE slot below and the Salvage History Check render surfaces.
  // Set once here so the two surfaces can never diverge.
  sh.genuinePriorCount = excl;

  if (!found || excl === 0) {
    return buildSlot({
      id: 'salvage-count-excl-self', label: 'Prior salvage auction history',
      kind: 'confirmation', verdict: 'confirmed',
      detail: 'No prior salvage auction events found, excluding this listing',
      confidence: 'corroborated', source: proseOverrideApplied ? 'code+model' : 'code',
    });
  }
  if (excl === 1) {
    return buildSlot({
      id: 'salvage-count-excl-self', label: 'Prior salvage auction history',
      kind: 'confirmation', verdict: 'confirmed',
      detail: '1 prior salvage auction event found, excluding this listing — see Salvage History Check for details',
      confidence: 'corroborated', source: 'code',
      flag: { severity: 'info', whatsapp: 'This vehicle has one prior salvage auction record — ask the handler whether the prior repair has any paperwork available', tier: 1 },
    });
  }
  return buildSlot({
    id: 'salvage-count-excl-self', label: 'Prior salvage auction history',
    kind: 'confirmation', verdict: 'discrepancy',
    detail: `${excl} prior salvage auction events found, excluding this listing — repeat write-off pattern materially raises risk`,
    confidence: 'corroborated', source: 'code',
    flag: { severity: 'red', whatsapp: `This vehicle has been through salvage auction ${excl} times before this listing — ask the handler for the full repair history and treat the valuation as high-risk`, tier: 1 },
  });
}

function buildMileageGroup(enrichedVd, brMileage, brMileageSource, proseFlags) {
  return buildGroup({
    id: CORE_GROUPS.MILEAGE.id, label: CORE_GROUPS.MILEAGE.label,
    slots: [
      buildMileageCorroborationSlot(enrichedVd, brMileage, brMileageSource),
      buildSalvageCountSlot(enrichedVd, proseFlags),
    ],
  });
}


// 06 Jun fix — SR16GOT slot/prose clash: these details name the SAME 4 states the model records
// in `recordCoreObservations` and reasons about in prose, so the slot can never land on a verdict
// the model itself wouldn't also write down ("appears intact" in the slot iff "appears intact"
// in the Visible Damage Summary).
//
// 06 Jun follow-up (BL75JAU false reassurance): a shredded rear tyre, glimpsed only
// incidentally in a general shot, was recorded "appears intact" — a positive claim made on
// a view too weak to support it. Absence of visible damage in a poor/incidental view is NOT
// evidence the thing is fine. The schema descriptions below now require a genuinely
// assessable view to claim "appears intact"; anything weaker — partial, obscured, too small
// to judge — must land on "genuinely-not-visible" (the can't-confirm state). Detail/flag
// wording for that state is phrased to cover both "absent" and "seen but not clearly enough".
const WHEEL_VERDICT_DETAIL = {
  'dedicated-photo-intact': 'Dedicated close-up shows the wheel intact — no visible damage',
  'no-dedicated-shot-but-appears-intact': 'No dedicated close-up, but clearly visible and assessable in the general photos, and appears intact — confirm on inspection',
  damaged: 'Damaged — visible deformation, cracking or buckling',
  'genuinely-not-visible': 'Not clearly visible — confirm on inspection',
};
const TYRE_VERDICT_DETAIL = {
  'dedicated-photo-intact': 'Dedicated close-up shows the tyre intact — no visible damage',
  'no-dedicated-shot-but-appears-intact': 'No dedicated close-up, but clearly visible and assessable in the general photos, and appears intact — confirm on inspection',
  damaged: 'Damaged — visible cuts, bulges or abnormal wear',
  'genuinely-not-visible': 'Not clearly visible — confirm on inspection',
};
const CORNER_VERDICT_CONFIDENCE = {
  'dedicated-photo-intact': 'visible',
  'no-dedicated-shot-but-appears-intact': 'inferred',
  damaged: 'visible',
  'genuinely-not-visible': 'hidden',
};
// Flag wording is keyed off WHICH gap the model reported — "looks fine but no dedicated shot"
// reads very differently to a buyer than "we can't see this corner at all", and the verdict
// (the model's own observation, not a derived visibility flag) is what decides which is true.
// batch 107 task 4: non-positional. These used to be keyed per corner; the corner was never read
// (see buildPhysicalGroup), so naming one was a claim the engine could not support. The wording now
// asks for all four corners without asserting anything about any of them.
const CORNER_FLAG_WHATSAPP = {
  'no-dedicated-shot-but-appears-intact': () => `Get a close-up of each wheel and tyre — they look fine in the wider shots but there's no dedicated photo of any corner to confirm`,
  'genuinely-not-visible': () => `Photograph all four wheels and tyres square-on — none was clearly visible enough to confirm in the current photo set`,
};

// batch 107 task 4 — these slots used to be EIGHT per-corner slots (wheel-front-left … tyre-rear-right)
// read from a `coreObs.corners` field. That field NEVER CARRIED DATA: Call 2 did not return the key
// and nothing else ever wrote it, so both of its assignment sites set the empty array and every read
// came back empty. findCornerObs therefore always returned null, every one of the eight slots took
// its DEFAULT verdict ('genuinely-not-visible'), and four "photograph the <corner> wheel and tyre
// square-on — not clearly visible enough to confirm" flags fired on EVERY report. On AK75RDX those
// four were the lot's ONLY
// structured flags, while its own per-view votes graded the wheel damaged 2 of 10 and the ledger
// costed it. The engine was stating an observation it never made. Same family as the mileage fix:
// silence rendered as a finding.
// batch 108 B2 — the field itself is now GONE. Batch 107 removed its last reader; a repo-wide grep
// then found zero reads and two write-only assignments of `[]`, so both were deleted. Deliberately
// recorded WITHOUT line numbers: the previous version of this comment cited two that had already
// rotted by a hundred lines, and a stale reference in a load-bearing comment is worse than none.
//
// The slots are now driven by the per-view evidence that actually exists (pvVotesMap), and are
// NON-POSITIONAL: one wheel slot and one tyre slot for the car.
// ⛔ NO CORNER IS NAMED, and no corner is inferred — there is no corner read in the engine and this
// does not invent one (Vincent, 9 Sep: "we can do a wheel check without naming them OSF or NSR").
// ⛔ The vote counts are VIEW counts, never wheel counts, so no quantity is stated either — three
// photos of one kerbed wheel are three damaged votes, not three damaged wheels. Instance COUNTING is
// task 2's job via the correspondence pass; until it lands, this says only what was observed.
// The BL75JAU rule holds: all-clean incidental views are NOT evidence a wheel is sound, so a clean
// read lands on 'no-dedicated-shot-but-appears-intact' and never on the all-clear verdict.
const PHYSICAL_EVIDENCE_VERDICT = (votes) => {
  if (!votes || (votes.resolving ?? 0) === 0) return 'genuinely-not-visible';   // truly unseen — honest
  if ((votes.damaged ?? 0) > 0)               return 'damaged';                 // observed damage
  return 'no-dedicated-shot-but-appears-intact';                                // seen, nothing found
};

function buildWheelSlot(votes) {
  const verdict = PHYSICAL_EVIDENCE_VERDICT(votes);
  const flagWhatsapp = CORNER_FLAG_WHATSAPP[verdict];
  return buildSlot({
    id: 'wheel', label: 'Wheels',
    kind: 'wheel', verdict,
    detail: WHEEL_VERDICT_DETAIL[verdict] || WHEEL_VERDICT_DETAIL['genuinely-not-visible'],
    confidence: CORNER_VERDICT_CONFIDENCE[verdict] || 'hidden',
    source: 'model',
    flag: flagWhatsapp ? { severity: 'info', whatsapp: flagWhatsapp(), tier: 1 } : null,
  });
}

function buildTyreSlot(votes) {
  const verdict = PHYSICAL_EVIDENCE_VERDICT(votes);
  return buildSlot({
    id: 'tyre', label: 'Tyres',
    kind: 'tyre', verdict,
    detail: TYRE_VERDICT_DETAIL[verdict] || TYRE_VERDICT_DETAIL['genuinely-not-visible'],
    confidence: CORNER_VERDICT_CONFIDENCE[verdict] || 'hidden',
    source: 'model',
    // No flag here — the wheel slot already raises the "photograph the wheels and tyres" question;
    // duplicating it per-tyre would double the WhatsApp item for one gap.
    flag: null,
  });
}

function buildPhysicalGroup(pvVotes) {
  const votes = pvVotes || {};
  const slots = [
    buildWheelSlot(votes[PANEL.WHEEL] || null),
    buildTyreSlot(votes[PANEL.TYRE] || null),
  ];
  return buildGroup({ id: CORE_GROUPS.PHYSICAL.id, label: CORE_GROUPS.PHYSICAL.label, slots });
}

const LAMP_DETECTION_CONFIDENT_WORDING = false; // flip to true after false-positive guard passes (present-but-bumper-off lot)

// Fetch all lot images from Supabase Storage as base64 data URLs.
// Throws if any image cannot be retrieved — partial image sets are the unsafe failure mode.
async function fetchImagesFromStorage(supabase, imagePaths) {
  return Promise.all(imagePaths.map(async (path, i) => {
    const { data: blob, error } = await supabase.storage.from('lot-images').download(path);
    if (error || !blob) {
      throw new Error(`Storage fetch failed for image ${i + 1} of ${imagePaths.length}: ${error?.message || 'file not found'}`);
    }
    const buf = Buffer.from(await blob.arrayBuffer());
    return `data:image/jpeg;base64,${buf.toString('base64')}`;
  }));
}

// Resize a stored base64 image to max 1024px longest edge for Haiku odo call only.
// Haiku's ceiling is 1568 TOKENS (not pixels); a 1568px image (~2,458 tokens) exceeds
// it, triggering API-side downsampling + double-JPEG that smears digits. 1024px keeps
// every image under the token ceiling with a single clean encode.
async function resizeToHaikuSafe(img) {
  const MAX = 1024;
  let mediaType = 'image/jpeg';
  let src = img;
  const m = img.match(/^data:([^;]+);base64,(.+)$/);
  if (m) { mediaType = m[1]; src = m[2]; }
  try {
    const loaded = await loadImage(Buffer.from(src, 'base64'));
    const { width, height } = loaded;
    if (width <= MAX && height <= MAX) {
      return { type: 'image', source: { type: 'base64', media_type: mediaType, data: src } };
    }
    const scale = MAX / Math.max(width, height);
    const w = Math.round(width * scale);
    const h = Math.round(height * scale);
    const canvas = createCanvas(w, h);
    canvas.getContext('2d').drawImage(loaded, 0, 0, w, h);
    const data = canvas.toDataURL('image/jpeg', 0.82).split(',')[1];
    return { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } };
  } catch {
    return { type: 'image', source: { type: 'base64', media_type: mediaType, data: src } };
  }
}

// Retry wrapper for Anthropic 529/503 (server-side overload). Documented fix: bounded
// exponential backoff + jitter. Jitter is mandatory — un-jittered concurrent retries
// self-DoS and amplify the overload. MAX_RETRIES=3 → up to 4 attempts.
// Returns { res, exhausted, lastRequestId }. Network errors return exhausted=false so the
// caller's existing non-ok path handles them; 529-exhaustion sets exhausted=true.
const MAX_RETRIES = 3;

async function with529Retry(name, fetchThunk) {
  let attempt = 0;
  let lastRequestId = null;
  const _t = Date.now();   // batch 252 A2: call latency for _runFacts
  while (true) {
    let res;
    try { res = await fetchThunk(); } catch (_) {
      await recordCall(name, null, Date.now() - _t);
      return { res: null, exhausted: false, lastRequestId };
    }
    lastRequestId = res.headers?.get('request-id') || res.headers?.get('x-request-id') || null;
    if (res.status !== 529 && res.status !== 503) {
      if (attempt > 0) console.log(`[529 RECOVERED] call=${name} after=${attempt}`);
      await recordCall(name, res, Date.now() - _t);   // batch 252 A2: reads a clone — the caller's body is untouched
      return { res, exhausted: false, lastRequestId };
    }
    if (attempt >= MAX_RETRIES) {
      console.error(`[529 EXHAUSTED] call=${name} request_id=${lastRequestId}`);
      await recordCall(name, res, Date.now() - _t, { exhausted: true });
      return { res, exhausted: true, lastRequestId };
    }
    const backoff = 1000 * Math.pow(2, attempt) + Math.floor(Math.random() * 1000);
    console.warn(`[529 RETRY] call=${name} attempt=${attempt + 1}/${MAX_RETRIES} request_id=${lastRequestId} backoff=${backoff}ms`);
    await new Promise(r => setTimeout(r, backoff));
    attempt++;
  }
}

async function runLampDetection(images, onExhaust) {
  try {
    if (images.length > 35) console.warn(`[LAMP DETECT] image set truncated to 35 (received ${images.length})`);
    const imageBlocks = images.slice(0, 35).map(img => {
      let mediaType = 'image/jpeg';
      let data = img;
      const m = img.match(/^data:([^;]+);base64,(.+)$/);
      if (m) { mediaType = m[1]; data = m[2]; }
      return { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
    });
    const userText = `Examine ALL images carefully before forming any verdict — survey every photo to locate the front corners before deciding.

For EACH front headlamp position (both corners), determine whether a headlamp unit is physically present in the aperture or the mount is empty. A displaced bumper can expose an empty recess that looks occupied — judge whether an actual lens/reflector/lamp body is present, not just that the recess is visible. Report per corner. Describe each corner by its relation to the body damage (e.g. 'the corner with the major impact damage' / 'the undamaged corner') or as left/right as viewed — do NOT use offside/nearside. Also state the lamp TYPE if determinable (halogen / HID / LED-adaptive).

LAMP TYPE — judge the HEADLAMP, not the daytime-running light. The type is the type of the MAIN-BEAM / DIPPED-BEAM unit: the lens and the projector or reflector behind it that throws the driving light. It is NOT the daytime-running light (DRL) — the thin strip, ring, bar or "eyebrow" of light above, below or around the headlamp. Most cars built since about 2012 have an LED running light even when the headlamp itself is halogen, so an LED running strip tells you nothing about the headlamp. Say "led" only when the main/dipped unit itself is visibly LED — LED projector module(s) or rows of LED elements in the main light chamber. Say "halogen" or "hid" only when the main unit itself shows it. If the running light is the only thing you can read and the main unit's type cannot be told, the type is "indeterminate" — that is the correct answer, not a failure.

Respond with a JSON array only — no markdown, no explanation, nothing else:
[
  {
    "corner_descriptor": "brief description identifying the corner",
    "verdict": "present" | "missing" | "cannot_determine",
    "lamp_type": "halogen" | "hid" | "led" | "indeterminate",
    "evidence": "one sentence describing what you can see"
  }
]`;
    const { res, exhausted } = await with529Retry('lamp-detect', () => fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: MODELS.assessPrimary,
        ...outputBudgetFor(MODELS.assessPrimary, 1024),
        system: 'You are a vehicle damage assessor. Respond ONLY with a valid JSON array. No markdown, no explanation, no surrounding text.',
        messages: [{ role: 'user', content: [...imageBlocks, { type: 'text', text: userText }] }],
      }),
    }));
    if (exhausted) { onExhaust?.(); return null; }
    if (!res?.ok) { console.warn('[LAMP DETECT] API error:', res?.status); return null; }
    const data = await res.json();
    console.log('[TOKEN LOG] lamp-detect Input:', data.usage?.input_tokens, '| Output:', data.usage?.output_tokens, '| Stop:', data.stop_reason, '| Model:', data.model || 'unknown');
    await checkServedModel('lamp-detect', data);   // batch 246: fail loud on the wrong model
    if (data.stop_reason === 'max_tokens') { console.warn('[LAMP DETECT] max_tokens — response truncated; lamp path returning null'); return null; }
    if (data.stop_reason === 'refusal')   { console.warn('[LAMP DETECT] refusal — content policy; lamp path returning null'); return null; }
    const raw = ((data.content || []).find(b => b.type === 'text')?.text || '').trim();
    const match = raw.match(/\[[\s\S]*\]/);
    if (!match) { console.warn('[LAMP DETECT] no JSON array in response:', raw.slice(0, 200)); return null; }
    const parsed = JSON.parse(match[0]);
    return Array.isArray(parsed) ? parsed : null;
  } catch (err) {
    console.warn('[LAMP DETECT] error:', err.message);
    return null;
  }
}

// EV Step 3 — closed telltale enum the dash read may emit (array, may be empty). Parse validates
// every element against this list; unknowns are dropped with a breadcrumb. BATTERY_12V exists to
// stop the ordinary 12V charging symbol being misclassified into the EV/HV set.
const DASH_TELLTALE_ENUM = [
  'HV_BATTERY_WARNING', 'EV_SYSTEM_WARNING', 'COOLANT_TEMP', 'OIL_PRESSURE', 'AIRBAG_SRS',
  'ABS_BRAKE', 'STEERING_EPS', 'ENGINE_MIL', 'BATTERY_12V', 'TPMS', 'OTHER_TELLTALE',
];
// Code-owned grouping (NOT model-emitted): the EV/HV telltales that fire the expensive-repair flag.
const EV_HV_SET = ['HV_BATTERY_WARNING', 'EV_SYSTEM_WARNING'];
// Buyer-readable labels for the code-owned dashboard line (never show raw enum codes to buyers).
const TELLTALE_LABELS = {
  HV_BATTERY_WARNING: 'HV battery warning', EV_SYSTEM_WARNING: 'EV system fault',
  COOLANT_TEMP: 'coolant temperature', OIL_PRESSURE: 'oil pressure', AIRBAG_SRS: 'airbag/SRS',
  ABS_BRAKE: 'ABS/brake', STEERING_EPS: 'power steering', ENGINE_MIL: 'engine (MIL)',
  BATTERY_12V: '12V charging', TPMS: 'tyre pressure', OTHER_TELLTALE: 'other warning',
};
// batch 118 task 5 — Vincent ruled option D, 11 Sep: COUNT a lit red brake lamp and STATE THE LIMIT.
// The red (!) in a circle is lit by an applied parking brake on a parked car AND by a brake-system fault
// (low fluid, EBD); a photograph cannot tell which. Hiding it would hide a real fault, so the read keeps
// emitting ABS_BRAKE and the buyer is told the innocent explanation to check. Single owner; appended to
// the code-owned dashboard line whenever ABS_BRAKE is in the read. No dashes: the PDF strips them.
export const DASH_BRAKE_PARKING_NOTE = 'A red brake lamp is also lit by an applied parking brake, so check it goes out when the brake is released.';

// The code-owned dashboard line (replaces the model's VDS cluster assertion). Lifted out of the pipeline
// UNCHANGED for every state (batch 118) so the brake note is pinned on the shipped function; the only
// addition is that note, appended when ABS_BRAKE is in a warning read.
// batch 136 task F: a FAILED dashboard read never prints "No dashboard photograph in the listing." — the photograph may
// well be there; the check did not complete. Code-owned wording, APPROVED by Vincent (batch 138 item 4). No dashes.
// batch 139 W3 (Vincent: "Leave that out — the photos will show airbags out."): the Airbags-field variant is deleted — on a
// failed read the Airbags field says nothing (see the Airbags assembly below).
export const DASH_READ_FAILED_LINE = 'The dashboard check could not be completed, so the warning lights were not read. Check the dashboard on inspection.';
export function buildDashLine(dashRead) {
  if (dashRead.readFailed === true) return DASH_READ_FAILED_LINE;
  if (dashRead.cluster === 'warning') {
    const telltales = dashRead.telltales || [];
    const base = `Dashboard read: warning light(s) shown — ${telltales.map(t => TELLTALE_LABELS[t] || t).join(', ')}`;
    return telltales.includes('ABS_BRAKE') ? `${base}. ${DASH_BRAKE_PARKING_NOTE}` : base;
  }
  return dashRead.cluster === 'clean'
    ? 'Dashboard read: cluster lit, no warning lights shown.'
    : dashRead.cluster === 'unlit'
    ? 'The instrument cluster is photographed but unlit — the vehicle is a non-runner, so warning-lamp and airbag state cannot be read from it.'
    : 'No dashboard photograph in the listing.';
}
// Inherit the lamp-detect lesson: cautious wording default OFF; the flag always fires, only the
// wording strength is toggled once the false-positive guard has proven out.
const TELLTALE_CONFIDENT_WORDING = false;

async function runDashClusterRead(images, onExhaust, vehicleDesc) {
  const mismatchBlock = vehicleDesc
    ? `\nBODY-STYLE CROSS-CHECK — one field only:\nYou are given this data descriptor for this vehicle: "${vehicleDesc}". Scan ALL photos. Does any photo CLEARLY show this is a different vehicle TYPE — e.g. the descriptor says hatchback but the car is unmistakably a van, lorry, or motorbike? This is a STRICT mismatch test: default "match" or "unclear" unless the contradiction is beyond any doubt. Borderline SUV-vs-hatchback = "unclear". Fire "mismatch" ONLY on unambiguous cross-type contradiction (identity risk).`
    : '';
  const DASH_PROMPT = `You are reading instrument cluster state from salvage vehicle auction photos.

Apply this three-step decision in order:
1. Is a cluster/instrument panel visible in any photo? If no → return cluster "no-photo".
2. Is the cluster present but unlit or dark (engine not running, display off, photo too dark to judge)? If yes → return cluster "unlit". A dark cluster tells you nothing about warning state and must NOT be read as clean — but note it WAS photographed.
3. Cluster is visible AND lit/powered. Are any warning telltale icons lit? If yes → return cluster "warning". If no → return cluster "clean".

TELLTALES — a CLOSED list; emit ONLY these exact tokens in the "telltales" array:
  HV_BATTERY_WARNING  — HV/traction battery warning, turtle symbol, "check EV system"
  EV_SYSTEM_WARNING   — EV/hybrid system fault, isolation fault, charge-system warning
  COOLANT_TEMP        — coolant temperature / low coolant warning
  OIL_PRESSURE        — oil pressure / low oil warning
  AIRBAG_SRS          — airbag / SRS lamp
  ABS_BRAKE           — ABS or brake system lamp
  STEERING_EPS        — power steering / EPS lamp
  ENGINE_MIL          — check engine / MIL
  BATTERY_12V         — 12V charging-system lamp (the ordinary battery symbol) — this is NOT an EV/HV signal; use it so you never misread the 12V symbol as an EV warning
  TPMS                — tyre pressure warning
  OTHER_TELLTALE      — any lit amber/red warning not in this list, OR a warning lit but unreadable
Rules: cluster "warning" MUST have at least one telltale token; cluster "clean" MUST have an empty telltales array. Only lit AMBER or RED telltales count. A lit RED brake symbol — a "!" or "P" in a circle, or the word BRAKE — is ABS_BRAKE even on a parked car where it may only mean the parking brake is on: emit it, do not skip it (the report explains the parking-brake possibility to the buyer). A normal EV "READY" / "ready to drive" indicator is NOT a warning (it is a healthy state) — do not emit any token for it. Informational text messages (e.g. a park-assist sensor message) → OTHER_TELLTALE. Empty array when cluster is no-photo, unlit or clean.

HV MARKINGS — one boolean:
Set hvMarkings true ONLY on unambiguous high-voltage evidence anywhere in the photos: thick ORANGE HV cabling / conduit / connectors in the engine bay or underbody, or an HV / "HIGH VOLTAGE" warning label or sticker. Ordinary orange objects (trim, reflectors, wiring that is not clearly HV conduit) do NOT count. When in doubt, false.

AIRBAG FIELD — three states, image-grounded only:
- "no-photo": cluster not visible / dark / unlit (same condition family as cluster no-photo above)
- "not-lit": cluster lit AND no airbag warning telltale is illuminated
- "warning-lit": cluster lit AND airbag warning telltale is visibly illuminated
Do NOT infer airbag deployment from steering wheel damage or cabin trim — those are separate visual observations. Report only what the cluster telltale light shows.

WINDSCREEN STICKER SUFFIX — one field only:
Look for a long white PRINTED Copart lot-number sticker on the windscreen — usually near the top, but its exact position varies by vehicle type (vans and high-roof vehicles sit it higher or off-centre). It shows a multi-digit lot number followed by a single capital letter suffix (X, P, C, or Q). Read that trailing capital letter. It is a PRINTED sticker — NOT chalk marks, NOT handwritten yard annotations, NOT circled numbers on the glass.
- No white printed sticker visible → sticker: ""
- Sticker present but the suffix letter at its right end is not clearly legible → sticker: "UNREADABLE"
- Sticker present AND suffix letter clearly legible → sticker: that single letter (one of: X, P, C, Q; use "OTHER" for any other letter)
${mismatchBlock}
Return a raw JSON object only — no markdown, no explanation, no surrounding text:
{ "cluster": "no-photo" | "unlit" | "clean" | "warning", "telltales": ["<zero or more enum tokens; empty unless cluster is warning>"], "airbag": "no-photo" | "not-lit" | "warning-lit", "sticker": "<suffix letter, UNREADABLE, or empty string>", "bodyStyleMismatch": "match" | "mismatch" | "unclear", "hvMarkings": true | false }`;

  // batch 136 task F: every FLOOR return is a read that FAILED (retries exhausted, API error, truncated, refused, no JSON,
  // threw) — not a listing without a dashboard photograph. `readFailed` says so; `cluster` stays 'no-photo' so every
  // gate that reads it (EV verdict, telltale queries) behaves exactly as before — a failed read is never "clean".
  const FLOOR = { cluster: 'no-photo', telltales: [], airbag: 'no-photo', sticker: '', bodyStyleMismatch: 'unclear', hvMarkings: false, readFailed: true };
  try {
    if (images.length > 35) console.warn(`[DASH READ] image set truncated to 35 (received ${images.length})`);
    const imageBlocks = images.slice(0, 35).map(img => {
      let mediaType = 'image/jpeg';
      let data = img;
      const m = img.match(/^data:([^;]+);base64,(.+)$/);
      if (m) { mediaType = m[1]; data = m[2]; }
      return { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
    });
    const { res, exhausted } = await with529Retry('dash-read', () => fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: MODELS.assessPrimary,
        ...outputBudgetFor(MODELS.assessPrimary, 512),
        system: 'You are a vehicle assessor. Respond ONLY with a raw JSON object. No markdown, no explanation, no surrounding text.',
        messages: [{ role: 'user', content: [...imageBlocks, { type: 'text', text: DASH_PROMPT }] }],
      }),
    }));
    if (exhausted) { onExhaust?.(); return FLOOR; }
    if (!res?.ok) { console.warn('[DASH READ] API error:', res?.status); return FLOOR; }
    const apiData = await res.json();
    console.log('[TOKEN LOG] dash-read Input:', apiData.usage?.input_tokens, '| Output:', apiData.usage?.output_tokens, '| Stop:', apiData.stop_reason, '| Model:', apiData.model || 'unknown');
    await checkServedModel('dash-read', apiData);   // batch 246: fail loud on the wrong model
    if (apiData.stop_reason === 'max_tokens') { console.warn('[DASH READ] max_tokens — truncated; defaulting floor'); return FLOOR; }
    if (apiData.stop_reason === 'refusal')   { console.warn('[DASH READ] refusal — content policy; defaulting floor'); return FLOOR; }
    const raw = ((apiData.content || []).find(b => b.type === 'text')?.text || '').trim();
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) { console.warn('[DASH READ] no JSON object in response:', raw.slice(0, 200)); return FLOOR; }
    const parsed = JSON.parse(match[0]);
    const clusterOnEnum = ['no-photo', 'unlit', 'clean', 'warning'].includes(parsed.cluster);
    if (!clusterOnEnum) console.warn(`[DASH READ] off-enum cluster "${parsed.cluster}" — the read FAILED (batch 136 F)`);
    const cluster = clusterOnEnum ? parsed.cluster : 'no-photo';
    const airbag  = ['no-photo', 'not-lit', 'warning-lit'].includes(parsed.airbag) ? parsed.airbag : 'no-photo';
    // Telltale array — validate every element against the closed enum; drop unknowns (breadcrumb),
    // never pass them through. Only meaningful on cluster==='warning'; empty otherwise.
    const rawTelltales = Array.isArray(parsed.telltales) ? parsed.telltales : [];
    const telltales = cluster === 'warning'
      ? [...new Set(rawTelltales.filter(t => {
          const ok = DASH_TELLTALE_ENUM.includes(t);
          if (!ok) console.warn(`[DASH READ] dropped unknown telltale token "${t}"`);
          return ok;
        }))]
      : [];
    const hvMarkings = parsed.hvMarkings === true;
    const rawSticker = typeof parsed.sticker === 'string' ? parsed.sticker.trim().toUpperCase() : '';
    const VALID_STICKER = ['X', 'P', 'C', 'Q', 'OTHER', 'UNREADABLE', ''];
    const sticker = VALID_STICKER.includes(rawSticker) ? rawSticker : 'UNREADABLE';
    console.log(`[DASH READ] rawSticker="${rawSticker}" → sticker="${sticker}"`);
    const bodyStyleMismatch = ['match', 'mismatch', 'unclear'].includes(parsed.bodyStyleMismatch) ? parsed.bodyStyleMismatch : 'unclear';
    return { cluster, telltales, airbag, sticker, bodyStyleMismatch, hvMarkings, readFailed: !clusterOnEnum };
  } catch (err) {
    console.warn('[DASH READ] error:', err.message);
    return FLOOR;
  }
}

// Closed vendor-suffix enum for the targeted re-read (mirrors the primary dash-read's VALID_STICKER).
const STICKER_ENUM = ['X', 'P', 'C', 'Q', 'OTHER', 'UNREADABLE', ''];
// Legible-letter set for the retry adoption test. Single vocabulary owner is STICKER_ENUM; this is
// derived (STICKER_ENUM minus the two miss states) so the letter list is never copied a second time.
const STICKER_LEGIBLE = STICKER_ENUM.filter(s => s !== '' && s !== 'UNREADABLE');

// Frame-zone classification (always-run; supersedes the on-demand sticker frame-ID it replaces).
// One Haiku pass over ALL frames at 1024px (resizeToHaikuSafe — the token-ceiling fit), returning
// per-frame vehicle-aspect zones + windscreen-label visibility. Feeds the sticker retry's targeted
// read (windscreenLabel frames) and the attribution probe's frame selection (aspect zones).
// Isolated from the money pipeline; fails to { ok:false, frames:[] } so every consumer takes its
// full-set fallback (silence is a defect, never a silent skip).
// batch 118 task 2: 'flank' = a side close-up whose side cannot be told. Admitted so a close-up can say
// "this is the side of the car" without being forced to guess nearside/offside (side is the read's
// weakest call). It never names a side, so the struck-side probe (P2) deliberately does not match it.
const FRAME_ZONE_ENUM = ['front', 'rear', 'nearside', 'offside', 'flank', 'roof', 'interior', 'detail'];

// batch 222 — the frame-zone and photo-odometer Haiku reads failed SILENTLY (a log line, no alert, no abort), so a retired
// or broken model would hide until the daily canary. Each failure path now sends an ops alert through the existing
// sendOpsAlert (never throws, time-boxed, throttled per kind), then fails exactly as before.
const FRAME_ZONE_ALERT = 'MotorQuoter: frame-zone (Haiku) call failing';
const PHOTO_ODO_ALERT = 'MotorQuoter: photo-odometer (Haiku) call failing';
async function alertLightCallFailure(kind, subject, model, reason, status = null, err = null) {
  const detail = [reason, status != null ? `status ${status}` : null,
    err ? `${err.type || ''}: ${err.message || ''}` : null, `Model: ${model}`].filter(Boolean).join(' — ');
  await sendOpsAlert(kind, subject, detail);
}

export async function runFrameZoneId(images, onExhaust) {   // batch 222: exported for validate-batch222
  const emptyFail = { ok: false, frames: [] };
  const alert = (reason, status, err) => alertLightCallFailure('claude-frame-zone', FRAME_ZONE_ALERT, MODELS.assessLight, reason, status, err);
  try {
    const blocks = await Promise.all(images.slice(0, 35).map(resizeToHaikuSafe));
    const n = blocks.length;
    if (n === 0) return emptyFail;
    console.log(`[FRAME ZONE] firing over ${n} frame(s) source=haiku-1024px`);
    const prompt = `Each image is one photo of a salvage vehicle, numbered 0 to ${n - 1} in the order given.
For EACH photo, report which aspects of the vehicle it shows and whether the windscreen lot label is visible.
- zones: which aspects of the vehicle the photo shows. Use only these words: front, rear, nearside, offside, flank, roof, interior, detail. A photo may show more than one — a three-quarter shot showing the front and one side is ["front","nearside"]. Use "detail" for a close-up of one part or area that does not frame a whole aspect (a single wheel, a panel edge, a VIN plate). Use "interior" for cabin or dashboard shots.
- A "detail" close-up must ALSO say which part of the car it is a close-up of, whenever the photo shows enough to tell: ["detail","front"] for a close-up on the front end (bumper, grille, headlamp, bonnet edge), ["detail","rear"] on the rear end (rear bumper, tail lamp, boot), ["detail","nearside"] or ["detail","offside"] on a side (doors, wings, sills, mirrors, wheels, quarters) when you can tell which side, ["detail","flank"] on a side when you cannot tell which side, ["detail","roof"], ["detail","interior"]. Use "flank" only in this way, alongside "detail". Only when the close-up genuinely does not show which part of the car it is (a VIN plate, a bare bolt, an unrecognisable crop) is it ["detail"] alone.
- windscreenLabel: true only when the printed white lot-number label and/or grease-pen lot number on the windscreen glass is visible in that photo; false otherwise.
Return a raw JSON object only, no other text:
{ "frames": [ { "i": <photo index>, "zones": ["<zone words>"], "windscreenLabel": true|false } ] }`;
    const { res, exhausted } = await with529Retry('frame-zone', () => fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: MODELS.assessLight,
        max_tokens: 3072,   // headroom: a truncated (max_tokens) reply is unparseable → global full-set fallback, so buy margin over ~35×30-tok frames
        system: 'You are a vehicle photo classifier. Respond ONLY with a raw JSON object. No markdown, no explanation.',
        messages: [{ role: 'user', content: [...blocks, { type: 'text', text: prompt }] }],
      }),
    }));
    if (exhausted) { onExhaust?.(); await alert('529 exhausted', res?.status); return emptyFail; }
    if (!res?.ok) {
      console.warn('[FRAME ZONE] API error:', res?.status);
      const errBody = await res?.json().catch(() => null);   // body read only on this failing branch
      await alert(res ? 'API error' : 'request failed (network)', res?.status, errBody?.error);
      return emptyFail;
    }
    const apiData = await res.json();
    console.log('[TOKEN LOG] frame-zone Input:', apiData.usage?.input_tokens, '| Output:', apiData.usage?.output_tokens, '| Stop:', apiData.stop_reason, '| Model:', apiData.model || 'unknown');
    if (apiData.stop_reason === 'max_tokens') { console.warn('[FRAME ZONE] max_tokens — truncated; failed state'); await alert('stop_reason max_tokens — reply truncated'); return emptyFail; }
    if (apiData.stop_reason === 'refusal')   { console.warn('[FRAME ZONE] refusal — content policy; failed state'); await alert('stop_reason refusal'); return emptyFail; }
    const raw = ((apiData.content || []).find(b => b.type === 'text')?.text || '').trim();
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) { console.warn('[FRAME ZONE] no JSON object in response; failed state'); await alert('no JSON object in the reply'); return emptyFail; }
    const parsed = JSON.parse(m[0]);
    const rawFrames = Array.isArray(parsed.frames) ? parsed.frames : null;
    if (!rawFrames) { console.warn('[FRAME ZONE] no frames array; failed state'); await alert('no frames array in the reply'); return emptyFail; }
    const seen = new Set();
    const frames = [];
    for (const f of rawFrames) {
      const i = Number.isInteger(f?.i) ? f.i : null;
      if (i === null || i < 0 || i >= n || seen.has(i)) continue;        // in-range unique indices only
      seen.add(i);
      const rawZones = Array.isArray(f.zones) ? f.zones : [];
      const zones = [...new Set(rawZones
        .map(z => (typeof z === 'string' ? z.trim().toLowerCase() : ''))
        .filter(z => {
          const ok = FRAME_ZONE_ENUM.includes(z);
          if (!ok && z) console.warn(`[FRAME ZONE] dropped unknown zone "${z}" (frame ${i})`);
          return ok;
        }))];
      frames.push({ i, zones, windscreenLabel: f.windscreenLabel === true });
    }
    const zc = FRAME_ZONE_ENUM.reduce((a, z) => { a[z] = frames.filter(fr => fr.zones.includes(z)).length; return a; }, {});
    console.log(`[FRAME ZONE] ok=true frames=${frames.length}/${n} windscreenLabel=${frames.filter(fr => fr.windscreenLabel).length} zones=${JSON.stringify(zc)}`);
    return { ok: true, frames };
  } catch (err) {
    console.warn('[FRAME ZONE] error:', err.message);
    await alert('threw', null, { message: err.message });
    return emptyFail;
  }
}

// Pre-extraction pass (#62): Haiku reads the dashboard odometer before Brego valuation. batch 222: moved here unchanged
// from runAssessment (exported for validate-batch222), plus (1) an ops alert on 529-exhausted / non-2xx / a thrown error,
// and (2) the reply is read from its TEXT block, not content[0] — a model that thinks puts a thinking block first, and
// content[0].text would then be '' (a silent null mileage). Returns { photoOdometer, raw }; may set
// enrichedVd.photoMileageFlag (divergence), exactly as before.
export async function readPhotoOdometer(images, enrichedVd) {
  let photoOdometer = null;
  let raw = null;
  const alert = (reason, status, err) => alertLightCallFailure('claude-photo-odometer', PHOTO_ODO_ALERT, MODELS.assessLightDated, reason, status, err);
  try {
    const preExtractBlocks = await Promise.all(images.map(resizeToHaikuSafe));
    const { res: haikuRes, exhausted: haikuOdoExhausted } = await with529Retry('haiku-odo', () => fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: MODELS.assessLightDated,
        max_tokens: 200,
        system: 'Read the vehicle\'s dashboard/odometer from these auction photos. Respond with ONLY the total mileage as a bare integer — no words, no markdown, no explanation, no units. Example valid responses: 131828 or 87450. If no odometer is clearly readable in any photo, respond with exactly one word: null. Do not write anything else.',
        messages: [{ role: 'user', content: preExtractBlocks }],
      }),
    }));
    if (haikuOdoExhausted) {
      await alert('529 exhausted', haikuRes?.status);
    } else if (!haikuRes?.ok) {
      const errBody = await haikuRes?.json().catch(() => null);   // body read only on this failing branch
      await alert(haikuRes ? 'API error' : 'request failed (network)', haikuRes?.status, errBody?.error);
    } else {
      const haikuData = await haikuRes.json();
      // batch 246: a truncated or refused reply is not a reading — log it by name and keep the existing floor (no photo
      // odometer; the listing mileage stands). raw stays null, so nothing is parsed or stamped from a partial reply.
      const _odoBadStop = haikuData.stop_reason === 'max_tokens' || haikuData.stop_reason === 'refusal';
      if (_odoBadStop) console.warn(`[HAIKU ODO] stop ${haikuData.stop_reason} — no photo odometer read; listing mileage stands`);
      raw = _odoBadStop ? null : ((haikuData.content || []).find(b => b.type === 'text')?.text || '').trim();
      // batch 252 C2: numbers come from the reply's LAST line only (lib/mileageCheck.mjs odometerReplyNumbers) — prose above
      // it ("Looking at … the 10th image …") can no longer add a number.
      const uniq = odometerReplyNumbers(raw);
      // batch 75 §2b — CROSS-CHECK, don't discard. A cluster shot routinely shows odometer AND trip
      // AND range; the old `uniq.length === 1 ? uniq[0] : NaN` threw a legible reading away whenever a
      // second number appeared, silently falling back to the listing. Per assessmentEngine.js:24 the
      // photo is the CROSS-CHECK, not the valuation basis — so confirm or diverge, never silently drop:
      //   • exactly one number                     → use it (unchanged)
      //   • several, exactly ONE ≈ listing (±tol)   → that IS the odometer, the rest were trip/range
      //   • several, none (or >1) ≈ listing         → real divergence → §24 flag; photoOdometer stays null
      //   • none                                    → fall back to listing (unchanged)
      const listedForCheck = (() => {
        const r = enrichedVd.copartListedMileage ?? enrichedVd.odometer;
        if (r == null) return NaN;
        const m = String(r).replace(/,/g, '').match(/\d+/);
        return m ? parseInt(m[0], 10) : NaN;
      })();
      const odoDecision = resolvePhotoOdometerReading(uniq, listedForCheck);
      if (odoDecision.value !== null) {
        photoOdometer = odoDecision.value;
        if (uniq.length > 1) console.log(`[HAIKU ODO] multi-number ${JSON.stringify(uniq)} — one ≈ listing ${listedForCheck} → confirmed ${photoOdometer}`);
      } else if (odoDecision.diverged) {
        // Divergence — do NOT set photoOdometer (valuation anchors on the listing); raise the §24
        // divergence flag rather than silently discard the reading.
        enrichedVd.photoMileageFlag = `Dash photo appears to show ${uniq.map(n => n.toLocaleString()).join(' / ')} miles; listing shows ${listedForCheck.toLocaleString()} miles — photo legibility is limited, verify before bidding.`;
        console.log(`[HAIKU ODO] multi-number ${JSON.stringify(uniq)} — none/ambiguous ≈ listing ${listedForCheck} → divergence flagged, photoOdometer null`);
      }
      // else: no numbers, or multi-number with no listing to check → photoOdometer stays null.
    }
    // exhausted or non-2xx: photoOdometer stays null, downstream hierarchy takes over
  } catch (err) {
    // Haiku threw — photoOdometer stays null
    await alert('threw', null, { message: err?.message });
  }
  return { photoOdometer, raw };
}

// Targeted sticker re-read (Opus, FULL resolution) on the identified frame(s); falls back to the
// full set when frameIndices is empty (load-bearing fallback). Single-purpose: read the trailing
// vendor letter off the windscreen lot label / number. Output constrained to STICKER_ENUM.
// Returns '' on failure — the caller's resolution then preserves the primary read.
async function runStickerRead(images, frameIndices, onExhaust) {
  const all = images.slice(0, 35);
  const targeted = Array.isArray(frameIndices) && frameIndices.length
    ? frameIndices.map(i => images[i]).filter(Boolean)
    : [];
  const frameSet = targeted.length ? targeted : all;   // fallback: full set (never empty)
  try {
    const imageBlocks = frameSet.map(img => {
      let mediaType = 'image/jpeg';
      let data = img;
      const mm = img.match(/^data:([^;]+);base64,(.+)$/);
      if (mm) { mediaType = mm[1]; data = mm[2]; }
      return { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
    });
    const prompt = `These photos show one salvage vehicle. Find the printed white Copart lot-number label and/or the grease-pen lot number written on the WINDSCREEN glass. It is a multi-digit number ending in a single capital vendor letter — one of X, P, C, or Q. Read ONLY that trailing capital letter.
- No printed lot label or lot number visible on the windscreen glass → sticker: ""
- A lot label / number is visible but the trailing letter is not clearly legible → sticker: "UNREADABLE"
- The trailing letter is clearly legible → that single letter (X, P, C, or Q; use "OTHER" for any other letter)
Do NOT read chalk yard marks, circled numbers, or other handwritten annotations — only the lot number and its trailing letter.
Return a raw JSON object only, no other text: { "sticker": "<letter, UNREADABLE, or empty string>" }`;
    const { res, exhausted } = await with529Retry('sticker-read', () => fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: MODELS.assessPrimary,
        ...outputBudgetFor(MODELS.assessPrimary, 64),
        system: 'You are a vehicle assessor. Respond ONLY with a raw JSON object. No markdown, no explanation.',
        messages: [{ role: 'user', content: [...imageBlocks, { type: 'text', text: prompt }] }],
      }),
    }));
    if (exhausted) { onExhaust?.(); return ''; }
    if (!res?.ok) { console.warn('[STICKER RETRY] API error:', res?.status); return ''; }
    const apiData = await res.json();
    console.log('[TOKEN LOG] sticker-read Input:', apiData.usage?.input_tokens, '| Output:', apiData.usage?.output_tokens, '| Model:', apiData.model || 'unknown');
    await checkServedModel('sticker-read', apiData);   // batch 246: fail loud on the wrong model
    if (apiData.stop_reason === 'max_tokens') { console.warn('[STICKER RETRY] max_tokens — truncated; no sticker read'); return ''; }   // batch 246
    if (apiData.stop_reason === 'refusal')   { console.warn('[STICKER RETRY] refusal — content policy; no sticker read'); return ''; }   // batch 246
    const raw = ((apiData.content || []).find(b => b.type === 'text')?.text || '').trim();
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) { console.warn('[STICKER RETRY] no JSON object in response'); return ''; }
    const parsed = JSON.parse(m[0]);
    const rawSticker = typeof parsed.sticker === 'string' ? parsed.sticker.trim().toUpperCase() : '';
    return STICKER_ENUM.includes(rawSticker) ? rawSticker : 'UNREADABLE';
  } catch (err) {
    console.warn('[STICKER RETRY] error:', err.message);
    return '';
  }
}

// ── Attribution probe (commit 2) — per costed panel, challenge the pipeline's own claim ───────
// Fired at the application point over the surviving costed set (Option B — universal by
// construction). Opus, one call per panel; a mismatch or non-verdict FLOORS (one-way, never
// promotes). Structured alongside the other targeted reads (sticker/sill-rocker): imageBlocks map,
// with529Retry, trailing cache_control breakpoint, raw-JSON parse + closed-enum validation.

// Fixed, code-owned severity wording — single owner of the two costed grades' probe phrasing.
const PROBE_SEVERITY_WORDING = {
  SEVERE:   'seriously impact-damaged and requiring replacement',
  MODERATE: 'impact-damaged and requiring significant repair',
};

// Missing-class claim wording — single owner. Used when the ledger records the part ABSENT
// (_amalgMissing). The probe question and verdict enum invert accordingly (see runAttributionProbe).
const PROBE_MISSING_WORDING = 'missing, torn away in the impact';

// Code-owned inspection-flag wording for a probe-floored panel. Buyer-facing; no internal-
// contradiction leak. Missing-claim parts get a "recorded as missing … absence not confirmed"
// line (a "damage was recorded" flag against a missing claim is itself a self-contradiction).
// For the damaged class, SEVERE leads "Serious damage"; MODERATE drops the word.
// batch 172 P1 (Vincent, 21 Sep): the flag says what the PROBE saw. When the probe read the panel minor-cosmetic, it saw
// light marking at most — "Serious damage … could not be photographically confirmed" told the buyer the opposite.
// Every other verdict keeps its wording. No money moves (the panel was already floored).
export const ATTRIB_MINOR_COSMETIC_WORDING = (partName) =>
  `The photos may show slight damage to the ${partName} — not included in the repair total; check it on inspection.`;   // batch 183 P1 (was 182 P2 "show minor damage to", which asserted damage on 4 panels labelled clean)
export function attribFlagWording(partName, grade, isMissing, verdict = null) {
  if (verdict === 'minor-cosmetic') return ATTRIB_MINOR_COSMETIC_WORDING(partName);
  if (isMissing) {
    return `The ${partName} was recorded as missing during assessment but its absence could not be photographically confirmed — inspect this panel before bidding.`;
  }
  const lead = grade === 'SEVERE' ? 'Serious damage to the' : 'Damage to the';
  return `${lead} ${partName} was recorded during assessment but could not be photographically confirmed — inspect this panel before bidding.`;
}

// ── batch 119 — TWO READS THAT DISAGREE ARE NOT BOTH TRUSTED (Vincent, 11 Sep: "E it is.") ─────────
// The frame-zone pass (its own Haiku call) and the per-view read (Opus) look at the same photo. On
// AMZ3790 frame 20 the frame-zone read said ["detail","front"] while the per-view read named
// REAR_QUARTER SEVERE — the quarter's only damaged vote, which Q4 turned into £1,145. A per-view vote for
// an END-SPECIFIC panel, from a frame the frame-zone read places at the OTHER end ONLY, is contradicted:
// it is DEMOTED to na. Constraints, each pinned in validate-zone-demote:
//   1. na, never clean — na says "this read cannot be trusted"; clean would invent an observation.
//   2. EXCLUSIVE tags only, read strictly: the frame's aspects (bar "detail") must be ONE end and nothing
//      else. A three-quarter shot (["front","nearside"]) carries a side, and a side legitimately shows the
//      far end's corner panels (the rear quarter along the flank) — measured on the three replayable lots,
//      the looser "one end and not the other" reading would have silenced five genuine clean
//      rear-quarter reads from front three-quarter shots. ["front","rear"], wide shots, roof/interior
//      combinations → never demote.
//   3. END-SPECIFIC panels only (below). Doors, sills, skirts, mirrors, glass, wheels, tyres, roof, fog
//      lamps (front OR rear), windscreen and everything else are out of scope.
//   4. Fail open: frame-zone failed, no tag, or a bare ["detail"] → no demotion.
//   5. Every demotion is logged, always, with both reads and the tag set.
// ── batch 147 X2 — NO STRUCTURE CHARGE WHEN THE ONLY DAMAGE IN THE ZONE IS THE BUMPER ────────
// Vincent, 16 Sep: "if there are no other detections of damage other than bumper ripped off then no
// structure charge." A detached bumper on its own is not evidence the structure behind it is bent —
// bumpers snag off on light impacts. The batch 106 £500 floor fires for a zone ONLY when that zone
// carries damage BEYOND its own bumper.
//
// WHAT COUNTS as other damage: a panel of that zone that is COSTED — money in the repair total, or
// _repairNoPart (batch 116: a repaired panel is costed damage whose cost sits in panel work).
// WHAT DOES NOT COUNT: a flag-only or disagreeing panel. A flag is by definition unconfirmed, and
// charging £500 of structural work off a panel nobody has confirmed is damaged is exactly the
// over-charging this ruling removes.
// Zone membership is CODE-OWNED and explicit, never read from the per-view zone tag — that is the
// same unreliable field batch 147 X1 had to work around.
// batch 149 Y3: STRUCT_FLOOR_ZONE and structureFloorApplies MOVED to lib/structureFloor.mjs so the
// buyer's edit layer (lib/ledgerEdits.mjs) runs the SAME rule after a strike — one owner, no copy.
// Re-exported here so existing importers of this route keep working.

export const END_SPECIFIC_PANELS = {
  front: new Set([PANEL.FRONT_BUMPER_REINFORCEMENT, PANEL.UNDERTRAY, PANEL.FRONT_SENSORS,   // batch 253 B1
    PANEL.FRONT_BUMPER, PANEL.GRILLE, PANEL.BONNET, PANEL.SLAM_PANEL, PANEL.FRONT_WING, PANEL.HEADLAMP, PANEL.RADIATOR_PACK, PANEL.FRONT_STRUCTURE]),
  rear:  new Set([PANEL.REAR_BUMPER, PANEL.REAR_QUARTER, PANEL.REAR_LAMP, PANEL.BOOT_LID, PANEL.REAR_PANEL, PANEL.REAR_GLASS, PANEL.REAR_STRUCTURE]),
};
// 'front' | 'rear' when the frame shows that end ONLY (ignoring the "detail" marker), else null.
export function frameEndOnly(zones) {
  const aspects = (Array.isArray(zones) ? zones : []).filter(z => z !== 'detail');
  return aspects.length === 1 && (aspects[0] === 'front' || aspects[0] === 'rear') ? aspects[0] : null;
}
// Mutates the contradicted rows in place (vote rows and instance rows share objects) and returns the
// demotions. Runs BEFORE the correspondence pass and grouping, so no downstream consumer ever sees them.
export function demoteContradictedVotes(perViewResults, frameZones) {
  const demotions = [];
  if (!frameZones?.ok || !Array.isArray(frameZones.frames)) return demotions;           // fail open
  const tagsByView = new Map(frameZones.frames.map(f => [f.i, f.zones]));
  for (const r of perViewResults || []) {
    const tags = tagsByView.get(r.idx);
    const end = frameEndOnly(tags);
    if (!end) continue;
    const contradicted = END_SPECIFIC_PANELS[end === 'front' ? 'rear' : 'front'];
    // batch 169 (Vincent, 21 Sep; batch 168 Part 3 tightened): when the read of this photo names AT LEAST TWO
    // end-specific panels and EVERY one of them belongs to the OTHER end, it is the frame-zone tag that is
    // wrong, not the read — keep every vote. Either-end panels (WHEEL, TYRE, doors, glass … — anything not in
    // END_SPECIFIC_PANELS, the one named set) count neither for nor against. Counted as DISTINCT panels, so one
    // lamp's two instance rows are one. A lone other-end panel is ambiguous: batch 119's demotion stands.
    // CK75ONW: view 9 (6 front panels vs ["rear"]) and cassette view 8 (7 rear panels + WHEEL/TYRE vs
    // ["front"]) are kept; AMZ3790 frame 20 (REAR_QUARTER beside FRONT_DOOR) is still demoted.
    const endPanels = new Set([...(r.costedParts || []), ...(r.instanceParts || [])]
      .map((cp) => cp?.panelId).filter((pid) => END_SPECIFIC_PANELS.front.has(pid) || END_SPECIFIC_PANELS.rear.has(pid)));
    if (endPanels.size >= 2 && [...endPanels].every((pid) => contradicted.has(pid))) {
      console.log(`[ZONE DEMOTE] view ${r.idx} kept — all ${endPanels.size} end-specific panels are ${end === 'front' ? 'rear' : 'front'} [${[...endPanels].join(', ')}]; the frame-zone tag ${JSON.stringify(tags)} is wrong for this photo, not the read (batch 169)`);
      continue;
    }
    for (const cp of new Set([...(r.costedParts || []), ...(r.instanceParts || [])])) {
      if (!contradicted.has(cp?.panelId)) continue;
      if (cp.independentlyVisible == null) continue;                                     // already na
      const was = { iv: cp.independentlyVisible, sev: cp.severity ?? null };
      cp.independentlyVisible = null;                                                    // na — NEVER false
      cp.severity = null;
      cp._zoneDemoted = { was, tags, frameEnd: end };
      demotions.push({ view: r.idx, panelId: cp.panelId, was, tags });
    }
  }
  return demotions;
}

// Attribution-probe photo set. batch 250 (Vincent, 18 Nov — option 2b): the frame-zone read NO LONGER chooses probe photos.
// 249 measured it: the same photos tagged twice gave different probe sets on 12 of 16 lots and moved money (GY75CJU slam panel
// £90 phantom). Every probe now reads ALL the lot's photos — runAttributionProbe takes the first 35 in UPLOAD order
// (images.slice(0, 35)) when indices is null — and the first probe writes the image cache that the rest read.
// One branch is kept, and it reads no zone tag: a correspondence-split instance (_gOwned) is probed on its OWN member
// frames — on all photos the probe could not tell the two instances apart (the E3 both-sides blindness).
// Arity stays 3 (cp, frameZones, frontImpact) and takes no side input (batch 136 A); frameZones and frontImpact are unused.
export function selectProbeFramesForPanel(cp, _frameZones, _frontImpact) {
  if (cp._gOwned === true && Array.isArray(cp._probeViews) && cp._probeViews.length) {
    const idx = cp._probeViews.slice(0, 35);
    if (idx.length <= 2) console.log(`[ATTRIB PROBE] ${cp.panelId} thin instance set (${idx.length} frames)`);
    return { indices: idx, source: `corr-instance:[${idx.join(',')}]` };
  }
  return { indices: null, source: 'all-photos' };
}

const PROBE_VERDICT_ENUM = ['no-damage-visible', 'minor-cosmetic', 'consistent-with-claim', 'cannot-determine'];
// Missing-branch verdict vocabulary. Mapping is INVERTED vs the damaged branch: absent /
// area-destroyed CONFIRM a missing claim (keep); present-and-intact / minor-cosmetic-only
// CONTRADICT it (floor). cannot-determine is shared with the damaged enum.
const PROBE_MISSING_VERDICT_ENUM = ['absent', 'area-destroyed', 'present-and-intact', 'minor-cosmetic-only', 'cannot-determine'];

// ── batch 136 task B — "CANNOT DETERMINE" NEVER DELETES MONEY (permanent ruling, 1 Sep) ──────────────────────────────
// "Where the engine cannot reliably determine something that moves money — cost it, state the limit plainly, and let
// the buyer strike the line; never delete money to avoid the problem." Before this batch a cannot-determine verdict
// (and any off-enum answer, coerced to cannot-determine) FLOORED the panel: on HV25ODX the probe said it could not see
// the front wing and a panel 4 of 4 per-view reads called damaged left the total. ONE owner of what each verdict does:
//   confirms the claim            → 'kept'             (unchanged)
//   POSITIVELY contradicts it     → 'floored'          (unchanged — the only verdicts that may remove money)
//   cannot-determine / off-enum   → 'unconfirmed-kept' (NEW: stays costed, a buyer note says the second check could
//                                                       not confirm it, the buyer strikes the line)
// An infrastructure failure (null result → 'probe-error') was already KEPT and is unchanged.
export const PROBE_CONTRADICTS = Object.freeze({
  damaged: Object.freeze(['no-damage-visible', 'minor-cosmetic']),
  missing: Object.freeze(['present-and-intact', 'minor-cosmetic-only']),
});
export function probeVerdictAction(verdict, missing) {
  if (missing ? (verdict === 'absent' || verdict === 'area-destroyed') : verdict === 'consistent-with-claim') return 'kept';
  if ((missing ? PROBE_CONTRADICTS.missing : PROBE_CONTRADICTS.damaged).includes(verdict)) return 'floored';
  return 'unconfirmed-kept';
}
// The buyer note on an unconfirmed-kept panel. Latin-1 with a hyphen: the PDF prints flag reasons without its dash
// mapping, so an em dash would be dropped.
export function attribUnconfirmedWording(partName, isMissing) {
  return isMissing
    ? `A second photo check could not confirm that the ${partName} is missing - it is included in the repair total. Inspect it, and strike the line if it is present and sound.`
    : `A second photo check could not confirm the damage to the ${partName} - it is included in the repair total. Inspect it, and strike the line if it proves sound.`;
}

// One probe call. Returns { verdict, note } when the model reached a verdict (off-enum coerces to
// 'cannot-determine' — a reached verdict floors). Returns null ONLY on infrastructure failure
// (exhaust / !ok / max_tokens / refusal / parse throw) — the caller stamps probe-error and KEEPS.
async function runAttributionProbe(images, frameIndices, partName, claimWording, isMissing, onExhaust) {
  const all = images.slice(0, 35);
  const targeted = Array.isArray(frameIndices) && frameIndices.length
    ? frameIndices.map(i => images[i]).filter(Boolean) : [];
  const frameSet = targeted.length ? targeted : all;   // full-set fallback (never empty)
  try {
    const imageBlocks = frameSet.map(img => {
      let mediaType = 'image/jpeg';
      let data = img;
      const mm = img.match(/^data:([^;]+);base64,(.+)$/);
      if (mm) { mediaType = mm[1]; data = mm[2]; }
      return { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
    });
    if (imageBlocks.length) imageBlocks[imageBlocks.length - 1].cache_control = { type: 'ephemeral' };
    const enumList = isMissing ? PROBE_MISSING_VERDICT_ENUM : PROBE_VERDICT_ENUM;
    const prompt = isMissing
      ? `An assessment of this salvage vehicle claims: the ${partName} is ${claimWording}. Examine the photographs. State plainly whether the ${partName} is present and intact in its mounting, or whether it is absent / its mounting area is destroyed by the impact.
Return a raw JSON object only, no other text:
{ "verdict": "absent" | "area-destroyed" | "present-and-intact" | "minor-cosmetic-only" | "cannot-determine", "note": "<one sentence>" }`
      : `An assessment of this salvage vehicle claims: the ${partName} is ${claimWording}. Examine the photographs. State exactly what damage is identifiable on the ${partName} and where, or state plainly that no damage can be identified on it.
Return a raw JSON object only, no other text:
{ "verdict": "no-damage-visible" | "minor-cosmetic" | "consistent-with-claim" | "cannot-determine", "note": "<one sentence>" }`;
    const { res, exhausted } = await with529Retry('attribution-probe', () => fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: MODELS.assessPrimary,
        ...outputBudgetFor(MODELS.assessPrimary, 256),
        system: 'You are a vehicle damage assessor. Respond ONLY with a raw JSON object. No markdown, no explanation, no surrounding text.',
        messages: [{ role: 'user', content: [...imageBlocks, { type: 'text', text: prompt }] }],
      }),
    }));
    if (exhausted) { onExhaust?.(); return null; }
    if (!res?.ok) { console.warn('[ATTRIB PROBE] API error:', res?.status); return null; }
    const apiData = await res.json();
    console.log('[TOKEN LOG] attribution-probe Input:', apiData.usage?.input_tokens, '| Output:', apiData.usage?.output_tokens, '| CacheWrite:', apiData.usage?.cache_creation_input_tokens ?? 0, '| CacheRead:', apiData.usage?.cache_read_input_tokens ?? 0, '| Stop:', apiData.stop_reason, '| Model:', apiData.model || 'unknown');
    await checkServedModel('attribution-probe', apiData);   // batch 246: fail loud on the wrong model
    if (apiData.stop_reason === 'max_tokens') { console.warn('[ATTRIB PROBE] max_tokens — truncated; infra-failure (keep)'); return null; }
    if (apiData.stop_reason === 'refusal')   { console.warn('[ATTRIB PROBE] refusal — content policy; infra-failure (keep)'); return null; }
    const raw = ((apiData.content || []).find(b => b.type === 'text')?.text || '').trim();
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) { console.warn('[ATTRIB PROBE] no JSON object in response; infra-failure (keep)'); return null; }
    const parsed = JSON.parse(m[0]);
    const verdict = enumList.includes(parsed.verdict) ? parsed.verdict : 'cannot-determine';
    return { verdict, note: typeof parsed.note === 'string' ? parsed.note : '' };
  } catch (err) {
    console.warn('[ATTRIB PROBE] error:', err.message);
    return null;   // parse/other throw = infra-failure (keep)
  }
}

// Paired-flank panels: exactly TWO physical instances (left + right) on every car.
// Option G (cross-view correspondence pass) runs ONLY on these eight panels.
// WHEEL/TYRE (four instances each) are explicitly excluded — their four-corner problem
// is a separate fix to be built after G proves out on doors.
const PAIRED_FLANK_PANELS = new Set([
  PANEL.FRONT_DOOR, PANEL.REAR_DOOR, PANEL.FRONT_WING, PANEL.REAR_QUARTER,
  PANEL.SILL, PANEL.SIDE_SKIRT, PANEL.DOOR_MIRROR, PANEL.SIDE_GLASS,
]);

// batch 107 task 2 (Vincent, 9 Sep: "we just need to say e.g. 2 wheels damaged" — a COUNT, never a
// corner name). WHEEL and TYRE have FOUR instances each, which is why they were held out of G above.
// Pooling four corners into one panel makes `disagree` structurally inevitable — one damaged corner
// among three clean ones is always a mixed vote — which forces independentlyVisible=false, which the
// table inject (:4460, requires true) then refuses. Split into instances, a single damaged wheel is
// all-damaged on its own views and resolves on its own merits.
// ⛔ This set is ONLY for G's instance-correspondence pass and its S2c safety abort — which wheels
// DO inherit deliberately (Cowork, 9 Sep): a lone damaged wheel in one photo, contradicted by a view
// that positively saw a clean one, stays uncosted. The failure mode must be "nothing changes", never
// "wrong money". PAIRED_FLANK_PANELS keeps its narrower membership for the front-flank struck-side
// probe targeting, which is side-inference and must never apply to a four-corner panel.
const G_INSTANCE_PANELS = new Set([...PAIRED_FLANK_PANELS, PANEL.WHEEL, PANEL.TYRE]);

// Silence-as-clean (Defect-2 / option C) — DELIBERATELY scoped to REAR_PANEL only.
// A view that imaged a co-visible rear neighbour but emitted NO line for the target panel
// counts as an implicit-clean vote (the panel was in frame; the model looked and didn't flag
// it). This inverts the single-view-genuine→cost protection, so it is restricted to panels
// where (a) co-visibility with the neighbours below is geometrically reliable and (b) the
// false-positive mode (seam/shadow/bumper-snag) is the known failure. REAR_PANEL qualifies;
// BOOT_LID and REAR_GLASS do NOT (single-angle boot dents / glass cracks are real). The set
// contains only non-flank panels by construction, so flank panels keep their G-pass logic.
const SILENCE_AS_CLEAN_PANELS = new Set([PANEL.REAR_PANEL]);
// Explicit co-visible neighbours — a view that observed any of these had the rear panel
// (between/around them) in frame. Tighter than z:rear, which also tags REAR_QUARTER corner shots.
const PANEL_REAR_NEIGHBOURS  = new Set([PANEL.REAR_BUMPER, PANEL.REAR_LAMP, PANEL.BOOT_LID]);

// Hidden / exposed-only front-internal cost parts that get a STRAIGHT corroboration floor
// (require ≥2 damaged views to cost). This is the ORIGINAL viewsThatSaw mechanism — sound here
// because these parts are emitted in MULTIPLE views (so ≥2 views saw it but <2 confirmed damage
// = uncorroborated). It is NOT silence-as-clean (no neighbour anchor) — REAR_PANEL's mechanism
// above is separate and untouched. SLAM_PANEL only here; RADIATOR_PACK floors POST-amalgamate
// (its escape-hatch proxy isn't available during amalgamate — see the RADIATOR_PACK rule).
const HIDDEN_CORROBORATION_PANELS = new Set([PANEL.SLAM_PANEL]);

// Option G — cross-view panel-correspondence pass.
// Per-view already got the iv verdicts right; G's ONLY job is correspondence: are the
// iv:true views and the iv:false views looking at the SAME physical instance, or
// DIFFERENT physical instances? Fires only when at least one paired-flank panel has
// BOTH damaged (iv:true) and clean (iv:false) votes — otherwise it is a no-op.
// Returns Map<panelId, { instance_groups, uncertain_view_pairs, confidence, floored }>.
// floored=true → panel stays on the pooled/floor path (the safe default).
async function runCorrespondencePass(perViewResults, images, onExhaust) {
  // 1. Collect per-panel iv observations for paired-flank panels only
  const panelObsMap = new Map();
  for (const { costedParts, idx } of perViewResults) {
    for (const cp of costedParts) {
      if (!G_INSTANCE_PANELS.has(cp.panelId)) continue;                 // batch 107: + WHEEL/TYRE
      if (!panelObsMap.has(cp.panelId)) panelObsMap.set(cp.panelId, { damaged: [], clean: [] });
      const obs = panelObsMap.get(cp.panelId);
      if (cp.independentlyVisible === true)  obs.damaged.push(idx);
      if (cp.independentlyVisible === false) obs.clean.push(idx);
    }
  }
  // Only fire for panels that have BOTH damaged and clean views (the disagree condition)
  const mixedPanels = [...panelObsMap.entries()]
    .filter(([, obs]) => obs.damaged.length > 0 && obs.clean.length > 0);
  if (mixedPanels.length === 0) {
    console.log('[CORR] no mixed-vote flank panels — correspondence pass skipped');
    return new Map();
  }
  const floorAll = () => new Map(
    mixedPanels.map(([pid]) => [pid, { instance_groups: [], uncertain_view_pairs: [], floored: true }])
  );
  // 2. Build observation lines: view idx → panelId → iv verdict
  const obsLines = [];
  for (const [panelId, obs] of mixedPanels) {
    for (const idx of obs.damaged) obsLines.push(`view ${idx} → ${panelId} → iv:true`);
    for (const idx of obs.clean)   obsLines.push(`view ${idx} → ${panelId} → iv:false`);
  }
  // 3. Build image blocks — full-size, no resize (Opus path; same as lamp-detect)
  const corrImageBlocks = images.slice(0, 35).map(img => {
    let mediaType = 'image/jpeg';
    let data = img;
    const m = img.match(/^data:([^;]+);base64,(.+)$/);
    if (m) { mediaType = m[1]; data = m[2]; }
    return { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
  });
  // Shared-image cache breakpoint. These 2 reads (correspondence, sill-rocker)
  // send the IDENTICAL 35-image payload AND the identical system string, so a cache_control
  // on the last image block makes the [system + 35 images] prefix reusable across them.
  // (Batch 109: the aperture read was the third; it was deleted as an orphan, so the prefix is
  // now shared by two reads — still ≥2, so the breakpoint still pays for itself.)
  // correspondence fires first → cache WRITE (1.25×); sill-rocker fires later within
  // the 5-min window → cache READ ($0.50/M vs fresh $5/M). Read-specific prompt text sits
  // AFTER this block, uncached (negligible). Only pays off because ≥2 reads reuse the prefix.
  if (corrImageBlocks.length) corrImageBlocks[corrImageBlocks.length - 1].cache_control = { type: 'ephemeral' };
  // 4. Build question — NO side naming anywhere
  const corrN = corrImageBlocks.length;
  const corrQuestion = `These are ${corrN} photos of one vehicle, numbered view 0 through view ${corrN - 1} in the order they appear in this message.

Per-view analysis flagged these observations:
${obsLines.join('\n')}

Each of the panels above exists as SEVERAL physical instances on the car. Most are a pair — one each side (two front doors, two rear doors, two sills, two wings). WHEEL and TYRE are FOUR, one at each corner. Looking at the images: for each panel, how many PHYSICALLY DISTINCT damaged instances are there? There may be one, or up to four.

For each distinct damaged instance, list the view indices showing it. Group views showing the SAME physical instance together. Do NOT name sides — group only by same-vs-different physical instance. If you cannot tell whether two views show the same or different instances, say so for that pair — it will be treated as unresolved and floored (the safe default).

Respond with ONLY a raw JSON object — no markdown, no explanation, no surrounding text:
{
  "panels": [
    {
      "panelId": "<PANEL_ID from the observations above>",
      "distinct_damaged_instances": <number>,
      "instance_groups": [[<view indices for instance 1>], [<view indices for instance 2 if present>], [<instance 3 if present>], [<instance 4 if present>]],
      "uncertain_view_pairs": [[<a>, <b>]],
      "confidence": "low" | "med" | "high"
    }
  ]
}`;
  // 5. Opus 4.8 call — same pattern as lamp-detect / dash-read
  const { res: corrRes, exhausted: corrExhausted } = await with529Retry('correspondence', () => fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: MODELS.assessPrimary,
      ...outputBudgetFor(MODELS.assessPrimary, 1024),
      system: 'You are a vehicle damage assessor. Respond ONLY with a raw JSON object. No markdown, no explanation, no surrounding text.',
      messages: [{ role: 'user', content: [...corrImageBlocks, { type: 'text', text: corrQuestion }] }],
    }),
  }));
  if (corrExhausted) { onExhaust?.(); return floorAll(); }
  if (!corrRes?.ok)  { console.warn('[CORR] API error:', corrRes?.status, '— flooring all flank panels'); return floorAll(); }
  const corrApiData = await corrRes.json();
  console.log('[TOKEN LOG] correspondence Input:', corrApiData.usage?.input_tokens, '| Output:', corrApiData.usage?.output_tokens, '| Stop:', corrApiData.stop_reason, '| Model:', corrApiData.model || 'unknown');
  await checkServedModel('correspondence', corrApiData);   // batch 246: fail loud on the wrong model
  if (corrApiData.stop_reason === 'max_tokens') { console.warn('[CORR] max_tokens — flooring all flank panels');  return floorAll(); }
  if (corrApiData.stop_reason === 'refusal')   { console.warn('[CORR] refusal — flooring all flank panels');      return floorAll(); }
  // 6. Parse JSON from the text block
  const corrRawText = ((corrApiData.content || []).find(b => b.type === 'text')?.text || '').trim();
  console.log('[CORR] raw model output:', corrRawText.slice(0, 800));
  let corrParsed;
  try { const jm = corrRawText.match(/\{[\s\S]*\}/); corrParsed = jm ? JSON.parse(jm[0]) : null; } catch { corrParsed = null; }
  if (!corrParsed?.panels || !Array.isArray(corrParsed.panels)) {
    console.error('[CORR] parse failure — flooring all flank panels');
    return floorAll();
  }
  // 7. Build and return result map
  const corrResult = new Map();
  for (const entry of corrParsed.panels) {
    const { panelId, distinct_damaged_instances, instance_groups, uncertain_view_pairs, confidence } = entry;
    if (!G_INSTANCE_PANELS.has(panelId)) { console.warn(`[CORR] unknown panelId "${panelId}" in response — skipped`); continue; }
    if (confidence === 'low') {
      console.log(`[CORR] ${panelId} confidence=low → floored`);
      corrResult.set(panelId, { instance_groups: [], uncertain_view_pairs: [], floored: true });
      continue;
    }
    corrResult.set(panelId, {
      instance_groups:      Array.isArray(instance_groups)      ? instance_groups      : [],
      uncertain_view_pairs: Array.isArray(uncertain_view_pairs) ? uncertain_view_pairs : [],
      confidence:           confidence ?? 'low',
      floored:              false,
    });
    console.log(`[CORR] ${panelId} instances=${distinct_damaged_instances ?? '?'} confidence=${confidence} uncertain=${uncertain_view_pairs?.length ?? 0}`);
  }
  // Any mixed panel absent from model response → floor it
  for (const [panelId] of mixedPanels) {
    if (!corrResult.has(panelId)) {
      console.warn(`[CORR] ${panelId} absent from model response — floored`);
      corrResult.set(panelId, { instance_groups: [], uncertain_view_pairs: [], floored: true });
    }
  }
  return corrResult;
}

// Sill rocker-discrimination read. Fires only when SILL is in the costed set.
// Per-view votes SILL iv:true on struck-side views where a torn door bottom meets
// sill height — correct perception, wrong attribution. This asks the question the
// per-view pass never asks: is the rocker structure ITSELF deformed?
// Returns { rocker_independently_deformed: bool, confidence: 'low'|'med'|'high' }
// or null on any failure (caller treats null as uncertain → floor to inspection flag).
async function runSillRockerRead(images, onExhaust) {
  try {
    const imageBlocks = images.slice(0, 35).map(img => {
      let mediaType = 'image/jpeg';
      let data = img;
      const m = img.match(/^data:([^;]+);base64,(.+)$/);
      if (m) { mediaType = m[1]; data = m[2]; }
      return { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
    });
    // Shared-image cache breakpoint — same 35-image payload + same system as correspondence;
    // this read fires after correspondence's cache write → cache READ ($0.50/M vs fresh $5/M).
    if (imageBlocks.length) imageBlocks[imageBlocks.length - 1].cache_control = { type: 'ephemeral' };
    const question = `These photos show one vehicle with damage along one flank. Look ONLY at the SILL / ROCKER PANEL — the structural member along the bottom of the body between the front and rear wheels, BELOW the doors.

Is the rocker panel's OWN structure deformed — crushed, buckled, dented, or its lower body line displaced — INDEPENDENT of the door skins above it? If the only damage near sill height is the bottom edge of DOOR damage (a tear or crease reaching down to sill height), that is DOOR damage — answer false. Answer true ONLY if the rocker's own structure is visibly deformed separate from the doors.

Respond with ONLY a raw JSON object — no markdown, no explanation, no surrounding text:
{ "rocker_independently_deformed": true | false, "confidence": "low" | "med" | "high" }`;
    const { res, exhausted } = await with529Retry('sill-rocker', () => fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: MODELS.assessPrimary,
        ...outputBudgetFor(MODELS.assessPrimary, 256),
        system: 'You are a vehicle damage assessor. Respond ONLY with a raw JSON object. No markdown, no explanation, no surrounding text.',
        messages: [{ role: 'user', content: [...imageBlocks, { type: 'text', text: question }] }],
      }),
    }));
    if (exhausted) { onExhaust?.(); return null; }
    if (!res?.ok) { console.warn('[SILL ROCKER] API error:', res?.status); return null; }
    const data = await res.json();
    console.log('[TOKEN LOG] sill-rocker Input:', data.usage?.input_tokens, '| Output:', data.usage?.output_tokens, '| Stop:', data.stop_reason, '| Model:', data.model || 'unknown');
    await checkServedModel('sill-rocker', data);   // batch 246: fail loud on the wrong model
    if (data.stop_reason === 'max_tokens') { console.warn('[SILL ROCKER] max_tokens — returning null'); return null; }
    if (data.stop_reason === 'refusal')   { console.warn('[SILL ROCKER] refusal — content policy; returning null'); return null; }   // batch 246
    const raw = ((data.content || []).find(b => b.type === 'text')?.text || '').trim();
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) { console.warn('[SILL ROCKER] no JSON in response:', raw.slice(0, 200)); return null; }
    return JSON.parse(match[0]);
  } catch (err) {
    console.warn('[SILL ROCKER] error:', err.message);
    return null;
  }
}

// Bonnet skin-vs-displaced discrimination read. Fires only when the BONNET is disagree-floored.
// Per-view DISAGREES on a displaced-but-intact bonnet: some views read the proud edge / open
// shut-line gap as damage (iv:true), others as intact (iv:false). This asks the question per-view
// never resolves — is the hood SKIN'S OWN metal deformed, or is the bonnet merely displaced?
// Returns { skin_damaged: bool, confidence: 'low'|'med'|'high' } or null on any failure
// (caller treats null as uncertain → leave the floor untouched; never clears on a guess).
async function runBonnetSkinRead(images, onExhaust) {
  try {
    const imageBlocks = images.slice(0, 35).map(img => {
      let mediaType = 'image/jpeg';
      let data = img;
      const m = img.match(/^data:([^;]+);base64,(.+)$/);
      if (m) { mediaType = m[1]; data = m[2]; }
      return { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
    });
    // Shared-image cache breakpoint — same 35-image payload + same system as correspondence/sill.
    if (imageBlocks.length) imageBlocks[imageBlocks.length - 1].cache_control = { type: 'ephemeral' };
    const question = `These photos show one salvage vehicle. Look ONLY at the BONNET (hood) — the horizontal metal skin panel between the two front wings, forward of the windscreen.

Distinguish two DIFFERENT things:
- SKIN DAMAGE: the bonnet's OWN metal is creased, dented, buckled, folded, or punctured. This is genuine damage to the hood panel and needs the panel repaired or replaced.
- DISPLACEMENT: the bonnet sits proud, is unlatched or misaligned, or its shut-line gap to the wings/scuttle is open — but the skin itself is straight and intact. This is a refit/alignment consequence of structural or latch-area impact BEHIND the bonnet, not damage to the panel.

Answer skin_damaged:true ONLY when the hood skin's OWN metal is visibly deformed. A bonnet that is only displaced / proud / misaligned with an intact skin is skin_damaged:false. Do NOT infer skin damage from a disturbed shut line, a proud or lifted edge, or from damage on the adjacent wings, slam panel, or front structure. If you genuinely cannot tell, use low confidence.

Respond with ONLY a raw JSON object — no markdown, no explanation, no surrounding text:
{ "skin_damaged": true | false, "confidence": "low" | "med" | "high" }`;
    const { res, exhausted } = await with529Retry('bonnet-skin', () => fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: MODELS.assessPrimary,
        ...outputBudgetFor(MODELS.assessPrimary, 256),
        system: 'You are a vehicle damage assessor. Respond ONLY with a raw JSON object. No markdown, no explanation, no surrounding text.',
        messages: [{ role: 'user', content: [...imageBlocks, { type: 'text', text: question }] }],
      }),
    }));
    if (exhausted) { onExhaust?.(); return null; }
    if (!res?.ok) { console.warn('[BONNET_READ] API error:', res?.status); return null; }
    const data = await res.json();
    console.log('[TOKEN LOG] bonnet-skin Input:', data.usage?.input_tokens, '| Output:', data.usage?.output_tokens, '| Stop:', data.stop_reason, '| Model:', data.model || 'unknown');
    await checkServedModel('bonnet-skin', data);   // batch 246: fail loud on the wrong model
    if (data.stop_reason === 'max_tokens') { console.warn('[BONNET_READ] max_tokens — returning null'); return null; }
    if (data.stop_reason === 'refusal')   { console.warn('[BONNET_READ] refusal — content policy; returning null'); return null; }   // batch 246
    const raw = ((data.content || []).find(b => b.type === 'text')?.text || '').trim();
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) { console.warn('[BONNET_READ] no JSON in response:', raw.slice(0, 200)); return null; }
    return JSON.parse(match[0]);
  } catch (err) {
    console.warn('[BONNET_READ] error:', err.message);
    return null;
  }
}

// batch 143 T3: "per-view disagreement" is internal language — same fix as batch 141 item 5 on
// AMALG_REASON_NOT_VISIBLE below. Vincent's wording, keeping the one clause that actually tells the
// buyer WHAT the disagreement is (a bare "the photographs disagree" leaves him nothing to act on).
const AMALG_REASON_DISAGREE    = 'the listing photographs disagree on this part — it looks undamaged in at least one photo and damaged in another; condition unconfirmed; ask for it on the WhatsApp inspection before bidding';
// batch 106 wording rule: the engine may NEVER assert a fact about the photograph SET (the buyer can
// falsify "not in the photos" by looking — see AMZ3790 wheels). State it as the engine's READ instead.
// batch 141 item 5: "per-view read" is internal language — the buyer has no idea what a per-view read
// is. Plain words, still framed as the engine's READ (the 106 rule above) and matching the aperture
// reasons below, which already say "cannot be reliably assessed from the listing photos".
const AMALG_REASON_NOT_VISIBLE = 'not clear from the listing photographs — condition unconfirmed; ask for it on the WhatsApp inspection before bidding';
// Aperture-confusion rewording: fired post-assembly when a DISAGREE floor sits behind a
// confirmed displaced bumper. States only the situation and uncertainty — no damage verb,
// no damage claim, no "inspect in person" (buyers have no Copart access).
const AMALG_REASON_APERTURE_REAR  = 'Rear bumper displaced on this corner; the quarter panel behind it cannot be reliably assessed from the listing photos.';
const AMALG_REASON_APERTURE_WING  = 'Front bumper displaced on this corner; the wing behind it cannot be reliably assessed from the listing photos.';
const AMALG_REASON_APERTURE_LAMP  = 'Front bumper displaced on this corner; the headlamp mounting area cannot be reliably assessed from the listing photos.';
const AMALG_REASON_FLAG_CLASS     = 'structural or inspection-class component — flagged for inspection, not included in the repair cost; assess on the WhatsApp inspection before bidding';
// batch 150 Z1: every OTHER flag-only class (spare wheel, parcel shelf, displaced wheel, airbag marker) gets
// this plain reason. It is not structure, so it must not say so, and it never buys the jig floor.
const AMALG_REASON_INSPECT_CLASS  = 'inspection item — flagged for inspection, not included in the repair cost; ask for it on the WhatsApp inspection before bidding';
const AMALG_REASON_COSMETIC       = 'light cosmetic damage — refinish or trim-grade; not included in the repair cost; confirm extent on the WhatsApp inspection';
const AMALG_REASON_UNCORROBORATED = 'single-view damage — only one photo flagged this panel; the other photos that show this area did not flag it, so the damage is not corroborated; not included in the repair cost; confirm on the WhatsApp inspection before bidding';
// Ruling 2 (batch 81): a SINGLE unsupported MINOR view. Weaker evidence than a disagree — one weak
// signal, below the 2-vote cosmetic threshold — so the wording says so and is honest about the split.
// Surfaced, never priced (the buyer prices it via the batch-82 add-line). Distinct from the disagree,
// cosmetic and uncorroborated reasons so the buyer can tell how strong the signal is.
const AMALG_REASON_SINGLE_MINOR = 'one photo suggested light damage here; the other views of this area did not — a single weak signal, not confirmed and not dismissed; carries no cost. If it matters to you, confirm on the WhatsApp inspection and add your own figure.';
const AMALG_REASON_RAD_UNCORROBORATED = 'single-view damage on a part only visible when the front is open; no second view confirmed it and no central front-structure damage corroborates it; not included in the repair cost; confirm on the WhatsApp inspection before bidding';

// ── batch 160 R1 (Vincent, 19 Sep) — a corner-frame quarter/wing that a side-on photo calls straight ──
// A G-split instance is admitted to the ledger by code injection alone: the model is never shown a COSTED
// ledger line for it (ledgerPreamble filters _gOwned), so nothing but the per-view votes put it there. When
// one of that instance's OWN member views is a side-on shot of the car and graded the panel CLEAN, the
// corner close-ups are the weaker evidence — the quarter's metal above the bumper line is exactly what a
// corner frame cannot show (per-view prompt, "REAR_QUARTER is iv:na — not iv:true"). It goes to the buyer
// as an inspection item instead of a repair line.
//
// "matching that side" is satisfied BY CONSTRUCTION and needs no side field: a member view of an instance
// is a view the correspondence pass already assigned to THAT physical instance (route.js:2193/:2268). The
// engine has no side label on an instance — panel names are side-neutral by design — and 'flank' is defined
// (:1186) as a side shot whose side cannot be told, so a side test against a panel side could not be run
// even if one wanted it. Membership is the stronger statement and it is already there.
//
// DIRECTION OF ERROR: no side-on member view, or a frame-zone pass that failed (ok:false), leaves the panel
// COSTED — unchanged behaviour. The rule only ever subtracts on a positive clean read, never on silence.
// ── batch 163 T1 (Vincent, 20 Sep) — R2: two SEVERE views and no clean view outrank one probe re-read ──
// Reads the batch 160 C stamp and nothing else. The grade vocabulary is the per-view prompt's (:1980-1988):
//   iv:true    — seen and damaged; `sev` carries SEVERE / MODERATE / MINOR
//   iv:false   — seen and UNDAMAGED. This is the only value that breaks the run.
//   iv:na      — could not resolve it (out of frame, occluded, too oblique). NEUTRAL.
//   iv:missing — the part is physically ABSENT, torn away. NEUTRAL by Vincent's ruling — it is not a
//                SEVERE grade (the prompt gives it no sev), and it plainly is not a clean read either.
// A MODERATE or MINOR vote does not break the run: the rule is "≥2 SEVERE and none clean", exactly as
// measured in batch 160 §4, not "every view SEVERE".
//
// DIRECTION OF ERROR: no stamp, an empty stamp, or anything unreadable → false → the probe behaves
// exactly as it does today. The rule only ever KEEPS a panel; it never adds, removes or re-prices
// anything, and it cannot fire on a panel the probe was not already about to floor.
export function r2SevereKeep(perViewGrades) {
  if (!Array.isArray(perViewGrades) || perViewGrades.length === 0) return false;
  if (perViewGrades.some(g => g?.iv === 'false')) return false;                 // one clean read breaks it
  return perViewGrades.filter(g => g?.iv === 'true' && g?.sev === 'SEVERE').length >= 2;
}

export const R1_SIDE_ON_ZONES = new Set(['flank', 'nearside', 'offside']);
export function r1SideOnClearView(perViewGrades, frameZones) {
  if (!Array.isArray(perViewGrades) || perViewGrades.length === 0) return null;
  if (!frameZones || frameZones.ok !== true || !Array.isArray(frameZones.frames)) return null;
  const zonesOf = new Map(frameZones.frames.map(f => [f.i, Array.isArray(f.zones) ? f.zones : []]));
  for (const g of perViewGrades) {
    if (g.iv !== 'false') continue;                    // POSITIVE clean read only — iv:na is "couldn't see it" (:2022)
    const zones = zonesOf.get(g.view);
    if (zones && zones.some(z => R1_SIDE_ON_ZONES.has(z))) return { view: g.view, zones };
  }
  return null;
}
// One owner for the buyer wording (provisional — Vincent may change it before merge).
const R1_SIDE_CLEAR_WORDING = {
  [PANEL.REAR_QUARTER]: 'Rear quarter: the close-up corner photos suggest damage, but the side-on photo shows the panel straight. Check the metal above the bumper line before bidding.',
  [PANEL.FRONT_WING]:   'Front wing: the close-up corner photos suggest damage, but the side-on photo shows the panel straight. Check the metal above the bumper line before bidding.',
};
// EV-integrity Step 2 — EV_BATTERY_PRESENCE flag reasons (BEV lots only; flag-only).
// Governing principle: never assert absence. The ONLY positive inference is presence-from-
// running; the negative direction is always cannot-confirm → inspect, never "likely stripped".
const EV_BATTERY_REASON_RUNS        = "Runs and drives — strong indication the HV battery is present and live (an EV can't move under its own power without it); confirm by diagnostic on inspection.";
const EV_BATTERY_REASON_UNCONFIRMED = 'EV traction battery presence not confirmable remotely — verify the pack is fitted and reports voltage before bidding; a removed or damaged HV battery is the largest single value risk on a salvage EV.';

// EV-integrity Step 5 — cooling/HV governing verdict wording (BEV lots only). Single owner of the
// three-tier verdict strings. Tier 1 fires ONLY on ≥2-view SEVERE corroboration of EV_BATTERY_ZONE
// (positive photographic evidence — never inferred from not-running/dash/absence; Step 2 caveat).
const EV_VERDICT_TIER1_REDFLAG = 'HIGH-VOLTAGE BATTERY PACK — VISIBLE SEVERE DAMAGE: two or more photos show severe damage to the underfloor HV battery pack. On a battery-electric vehicle the traction pack alone normally exceeds any viable repair budget — this is typically cost-prohibitive to repair. Treat as parts/scrap value unless an EV specialist confirms the pack is serviceable.';
const EV_VERDICT_TIER1_FLAG = 'HV battery pack shows severe visible damage across multiple photos — pack replacement is normally cost-prohibitive; confirm serviceability with an EV specialist before bidding.';
const EV_VERDICT_MARGIN_CAVEAT = 'Note — the repair total above excludes the high-voltage battery pack, which shows visible severe damage. If the pack needs replacement the true repair cost normally exceeds any viable margin; treat the figures above as best-case, pack-serviceable-only.';
const EV_VERDICT_TIER2_HARD = 'High-voltage battery and EV-system integrity could not be confirmed and there is adverse evidence on this lot (dash warning, unconfirmed cooling circuit, or possible pack-area damage). An EV specialist diagnostic of the HV pack and cooling system is the deciding item before bidding — a damaged or isolated HV pack is the largest single value risk on a salvage EV.';
const EV_VERDICT_TIER2_SOFT = 'High-voltage battery and EV cooling integrity cannot be confirmed from the listing photos. An EV specialist diagnostic is the deciding item before bidding — a removed, damaged, or isolated HV pack is the largest single value risk on a salvage EV. Do not assume the pack is sound because the body is intact (a crash trips the HV isolator; present-but-isolated looks identical to missing).';
const EV_VERDICT_TIER3_NOTE = 'Runs and drives, clean instrument cluster, no adverse cooling or HV evidence — a strong indication the HV battery and EV systems are live and intact. Confirm with an EV diagnostic on inspection.';

// A3 SEVERE-DISCIPLINE clause, factored out ONLY so the replay harness can A/B it (Cowork §11).
// PROD-INERT: REPLAY_A3_OFF is never set in production, so this is the full clause (including its
// trailing blank line) and PER_VIEW_PROMPT below interpolates to a string byte-identical to before.
// When the harness sets REPLAY_A3_OFF=true it becomes '' (clause removed) — dev tooling only.
const A3_SEVERE_DISCIPLINE = process.env.REPLAY_A3_OFF === 'true' ? '' : `SEVERE DISCIPLINE (ALL panels — A3, Vincent 5 Aug): grade SEVERE only when the photo POSITIVELY shows
through-metal damage — a torn, split, cracked, crushed or folded panel, a broken or displaced body
line, or structural deformation. The EXTENT of a scuffed AREA does not make it SEVERE: a surface scuff,
scratch, graze, paint transfer, or light dent on a panel whose body line and metal are otherwise intact
is MINOR (refinish/repair), however large the marked area. When you cannot tell a surface scuff from
genuine deformation on a panel shown square-on, grade MODERATE — never default up to SEVERE. Do NOT
escalate to SEVERE on the basis of dirt, road film, abrasion, or paint transfer without visible metal
deformation. (This applies to every panel; the lower-flank grounding below is the stricter iv:false rule
for SILL/SIDE_SKIRT specifically.)

`;

export const PER_VIEW_PROMPT = `You are assessing damage on a salvage vehicle from a SINGLE photograph. This is one view of several; other views are assessed separately. Assess ONLY what THIS photograph shows. Do not infer, assume, or carry over anything from any other view — you have not seen them.

For each damage-relevant part you can assess in this photo, output one line in this exact format and nothing else:

PART: <PANEL_ID> | iv:<true|false|na|missing> | sev:<SEVERE|MODERATE|MINOR|-> | z:<front|rear|flank-damaged-side|roof|underside|interior>

ONE LINE PER PHYSICAL INSTANCE. Most photos show at most one of each part, so most parts get exactly one line. But some parts exist more than once on a car — two headlamps, two fog lamps, two door mirrors, several door windows, four wheels, four tyres, several airbags — and one photo can show more than one of them.
COUNT FIRST, THEN WRITE. For each identifier, count the physically distinct instances of it that are actually in THIS photograph, then write one line for EACH instance, each with its own iv and sev. When you write more than one line for the same identifier, number them with a final field | inst:1, | inst:2, and so on (up to 4). AIRBAG lines name the bag's position with | pos: instead of a number — see the AIRBAG entry below.
  Example — a front photo with one smashed headlamp and one intact headlamp gets TWO lines, not one line for the pair:
    PART: HEADLAMP | iv:true | sev:SEVERE | z:front | inst:1
    PART: HEADLAMP | iv:false | sev:- | z:front | inst:2
Counting is not inferring. An instance counts only if you can actually see it in this photo. Never add a second instance because cars are symmetrical, or because one of a pair is damaged — and never leave out a second instance that is plainly there. If you cannot tell whether what you see is one instance or two, write one line.

<PANEL_ID> must be one identifier from the closed vocabulary below, written exactly as shown (SCREAMING_SNAKE_CASE). If a part you observe does not fit any identifier, use OTHER.

CLOSED PANEL VOCABULARY:

COST panels — carry a repair price when damaged:
  FRONT_BUMPER      front bumper / bumper cover / front fascia
  GRILLE            front grille / grille insert
  BONNET            bonnet / hood
  SLAM_PANEL        slam panel / rad support / front upper tie bar
  FRONT_WING        front wing / front fender — only its own metal above the bumper line; bumper torn off or displaced and that metal not clearly deformed → iv:na
  HEADLAMP          front or rear headlamp / headlight (any position — do not invent FRONT_HEADLAMP)
  FOG_LAMP          front or rear fog lamp / driving lamp
  RADIATOR_PACK     radiator / condenser / cooling pack (costed as a unit on frontal hits)
  FRONT_DOOR        front door / front door shell
  REAR_DOOR         rear door / rear door shell (car rear door only — NOT a van sliding door; use SLIDING_DOOR_SOLID or SLIDING_DOOR_GLAZED for sliding doors)
  SILL              structural sill / rocker panel (structural, not trim)
  SIDE_SKIRT        side skirt / rocker trim / side trim strip (trim only, not structural)
  DOOR_MIRROR       door mirror / wing mirror / side mirror
  SIDE_GLASS        side glass / door glass (any door window — glass pane struck in isolation; if the whole sliding door skin is struck use SLIDING_DOOR_GLAZED instead)
  REAR_BUMPER       rear bumper / rear bumper cover / rear fascia
  REAR_QUARTER      rear quarter panel / rear quarter / rear haunch (do not invent FRONT_QUARTER) — only its own metal above the bumper line; bumper torn off or displaced and that metal not clearly deformed → iv:na
  WHEEL_ARCH_MOULDING  wheel arch moulding / wheel arch trim / arch moulding / arch trim / arch surround (the plastic trim strip around a wheel arch — NOT the metal quarter/wing panel behind it)
  WHEEL_ARCH_LINER     wheel arch liner / arch liner / inner arch liner / splash liner / wheel-well liner (the plastic or fibre liner INSIDE the wheel arch — NOT the wing or quarter panel it sits behind)
  FRONT_BUMPER_REINFORCEMENT  front bumper reinforcement / crash beam / impact bar / bumper beam, with its foam absorber and the bumper carrier (the bolt-on bar BEHIND the bumper cover — NOT the bumper cover, and NOT the crush cans or chassis legs it bolts to: those are FRONT_STRUCTURE)
  UNDERTRAY         engine undertray / splash shield / lower lip-spoiler strip under the front bumper (the plastic or fibre tray or strip — NOT the bumper cover itself)
  REAR_LIGHT_STRIP     rear light strip / tailgate garnish / boot garnish / light bar / reflector strip (the trim or lamp strip across the tailgate/boot lid between the rear lamps — NOT the boot lid or tailgate itself, and NOT a REAR_LAMP cluster)
                       TRIM BEFORE PANEL (all three trim items above): when the damage you can see at a wheel arch or across a tailgate is
                       confined to the TRIM ITSELF — a scuffed, cracked, split, hanging or missing moulding, liner or light strip on an
                       otherwise straight panel — write the TRIM item, NOT the panel behind it. FRONT_WING, REAR_QUARTER and BOOT_LID are
                       for damage to the PANEL: dented, creased, split or torn metal. If BOTH the trim and the panel behind it are damaged,
                       write BOTH lines, one for each.
  REAR_LAMP         tail lamp / tail light / rear lamp cluster
  BOOT_LID          boot lid / trunk lid / hatchback rear door (car only — for van rear closures use BARN_DOOR_L/R or TAILGATE_GLAZED; do not route van barn doors or van tailgates here)
  REAR_PANEL        rear closing panel between the rear lamps (not the same as REAR_BUMPER)
  WINDSCREEN        windscreen / front windshield
  REAR_GLASS        rear glass / rear windscreen / rear screen
  ROOF              roof panel / roof skin
  WHEEL             alloy or steel wheel — any corner; do not add a position qualifier
  TYRE              tyre / tire — any corner; do not add a position qualifier

Van/passenger body panels:
  SLIDING_DOOR_SOLID   panel van solid sliding side door / plain metal sliding door — whole door skin struck (track and runner folded in); do not use for glazed passenger-van doors
  SLIDING_DOOR_GLAZED  passenger van glazed sliding door / glazed side door with glass panel — whole door struck including glass; if only the glass pane is broken use SIDE_GLASS instead
  BARN_DOOR_L          left rear barn door (van / minibus) — split rear closure, left leaf
  BARN_DOOR_R          right rear barn door (van / minibus) — split rear closure, right leaf
  LOAD_BULKHEAD        load bulkhead / cab divider / partition panel behind cab seats
  CREW_WINDOW          crew van glazed body-side window / second-row side window bonded into body (not a door glass — use SIDE_GLASS for door glass)
  BODY_SIDE_GLAZING    people-carrier or minibus bonded body-side glazing / fixed passenger window (not a door)
  TAILGATE_GLAZED      van single top-hinged glazed tailgate / single-piece rear door with glass (not barn doors; not BOOT_LID)

Pickup-only panels:
  BED_SIDE_L       pickup load-bed left side panel / left bed wall
  BED_SIDE_R       pickup load-bed right side panel / right bed wall
  BED_FLOOR        pickup load-bed floor / bed deck
  DROP_TAILGATE    pickup drop tailgate / pickup rear bed closure (distinct from van barn door or car hatchback tailgate)
  CAB_REAR_PANEL   pickup cab rear wall / back wall of the cab (body-on-frame rear cab panel)
  CAB_REAR_GLASS   pickup double-cab rear cab window / rear cab glass behind the seats (bonded fixed glazing; NOT a door glass — use SIDE_GLASS for door glass; NOT the cab rear metal wall — use CAB_REAR_PANEL for that; NOT the load-bed)

STRUCTURAL FLAG — never costed; always flagged for inspection:
  FRONT_STRUCTURE   chassis leg / crush cans / inner wing / subframe / front upper structure / engine bay metal (the crush cans and chassis legs behind the bumper beam are FRONT_STRUCTURE, never FRONT_BUMPER_REINFORCEMENT)
  REAR_STRUCTURE    rear chassis leg / boot floor structure / rear longitudinal
  SIDE_STRUCTURE    A-pillar / B-pillar / C-pillar / inner sill reinforcement

VISIBLE FLAG — geometric evidence only:
  DISPLACED_WHEEL   wheel visibly out of position (wrong angle or pushed out of arch)
  FRONT_SENSORS     front radar unit / parking sensors / front sensor harness visibly broken, hanging or missing — flag only, never priced
  AIRBAG            deployed airbag / SRS restraint visibly deployed in the cabin (deflated or hanging bag at the steering wheel, dashboard, roof rail / A-pillar, or seat; burst SRS module cover) — DEPLOYED bag only, NOT an intact airbag or a dash warning light. Genuine non-airbag interior damage still uses OTHER.
                    AIRBAG follows the instance rule above: ONE LINE PER DEPLOYED BAG, and each line names the bag's position.
                    Before writing any AIRBAG line, look over the WHOLE cabin in this photograph and count the deployed
                    bags you can actually see — steering wheel boss, dashboard top, both roof rails, seat bolsters.
                    A deployed bag does not always hang. A PASSENGER bag usually bursts UP out of the top of the dashboard
                    and then lies COLLAPSED ACROSS THE DASH TOP — a pale, crumpled fabric sheet over a torn-open flap in the
                    dash. That is a deployed bag, not debris or packaging, and it gets its own line.
                    Then write ONE LINE FOR EACH BAG YOU COUNTED, appending that bag's POSITION as a final field:
                      | pos:<driver|passenger|curtain-left|curtain-right|unknown>
                      driver       — bag out of the STEERING WHEEL boss
                      passenger    — bag out of the DASHBOARD on the non-steering side (on a right-hand-drive car
                                     this is the LEFT of the cabin; on a left-hand-drive car, the RIGHT)
                      curtain-left / curtain-right — long bag down the ROOF RAIL above the side windows, left or right as THIS photo is viewed
                      unknown      — a deployed bag you can see but cannot place
                    WORKED EXAMPLE — one photo of a cabin with the wheel bag AND the dash bag both hanging out
                    produces exactly these TWO lines, and writing only the first would be WRONG:
                      PART: AIRBAG | iv:true | sev:SEVERE | z:interior | pos:driver
                      PART: AIRBAG | iv:true | sev:SEVERE | z:interior | pos:passenger
                    Report only what THIS photo shows. Counting is not inferring: never add a passenger bag because a
                    driver bag fired, and never add a second curtain because one is out — but never omit a second bag
                    that is plainly there either. If you can see a bag but cannot place it, use pos:unknown.

PRESENCE CHECK:
  SPARE_WHEEL       spare wheel / spare tyre (visible in boot)
  PARCEL_SHELF      parcel shelf / rear load cover

ESCAPE:
  OTHER(<one or two words>)  any damage-relevant part not listed above — write OTHER followed by one or two words naming the part in brackets, e.g. OTHER(door handle) or OTHER(seat trim). Use OTHER only for a part that is damaged or missing: never write an OTHER line with iv:false or iv:na.

EV-CONDITIONAL — use only on electric or plug-in hybrid vehicles:
  EV_BATTERY_ZONE      underfloor battery zone / battery pack area
  EV_BATTERY_PRESENCE  high-voltage battery visible / battery tray

The iv value has FOUR meanings. Read carefully:

- iv:true    — visible in this photo AND damaged.
- iv:false   — visible in this photo AND undamaged. You can see it clearly and it is fine.
- iv:na      — you CANNOT resolve this part: out of frame, occluded, too distant, too oblique,
               in shadow, or otherwise not clearly shown. When in doubt, use iv:na.
- iv:missing — the part is ABSENT: torn away, not present where it should be, or the mounting
               point is exposed with nothing attached. HIGH BAR — use ONLY when certain the part
               is gone, not merely damaged-but-present. A crumpled bumper still in place is iv:true.
               A bumper completely torn off leaving bare bodywork is iv:missing. "I don't see it
               in this shot" is iv:na, not iv:missing.

severity (on iv:true only; use - on false/na/missing):
  SEVERE   = destroyed / replace-grade — torn, shredded, crushed, structural deformation.
             ALSO SEVERE: a crease, fold or kink that runs INTO a panel's edge, return flange, swage line or
             lamp aperture — whatever its size. That damage cannot be dressed out, so the panel is replaced.
  MODERATE = clear impact damage, repair-grade
  MINOR    = cosmetic — scuff / scratch / light dent, refinish only

${A3_SEVERE_DISCIPLINE}--- LOWER-FLANK GROUNDING (SILL, SIDE_SKIRT, and the lower extent of the doors) ---
Lower rocker, sill and side-skirt panels routinely carry PRE-EXISTING kerb-rash, road film, dirt, stone-chips, light surface scuffs and shadow that are NOT fresh collision damage. Do NOT grade or cost these as damage. For SILL or SIDE_SKIRT to be iv:true, the photo must show actual DEFORMATION or IMPACT — a crease, dent, crack, gouge, or displacement consistent with the collision event. Surface scuff, scratch, dirt, road film, shadow, or kerb/abrasion rash ALONE on these lower-flank panels is iv:false (seen and undamaged) — it is NOT MINOR and NOT MODERATE. If the lower-flank condition is ambiguous between surface contamination / pre-existing kerb-rash and genuine light impact, use iv:na — do NOT default to grading it damaged. Apply the same judgement an assessor reaches in prose: scuffing that reads as pre-existing kerb/abrasion rather than fresh impact is not a costed panel. This rule is scoped to the lower-flank panels named here; it does NOT change how scuffs are graded on any other panel.
--- END LOWER-FLANK GROUNDING ---

--- BONNET: WING-EDGE & DISPLACEMENT ---
BONNET is the horizontal hood skin between the wings. Damage on the vertical fender, at or above the front wheel arch, or at the front corner where the wing meets the headlamp, is FRONT_WING — NOT BONNET. A wing or front-corner impact visible near the bonnet edge is FRONT_WING — do not file it under BONNET because it is near the bonnet.
Grade BONNET iv:true ONLY if the horizontal hood SKIN itself is creased, dented, or buckled in THIS photo. A bonnet that is unlatched, sitting proud, misaligned, or showing a disturbed shut-line gap — but whose skin is intact — is DISPLACED, not damaged: an alignment consequence of structural/latch-area impact behind it. Grade it iv:false (the refit resolves with the structural repair, not a panel replacement). Do not grade a displaced-but-intact bonnet as a damaged panel.
Damage on the bonnet's own front leading edge, or anywhere on its horizontal skin, is BONNET — even when it sits next to a missing grille, a removed upper trim or an open front. The wing rule above is about the VERTICAL fender beside the bonnet; it does not move damage off the bonnet's own panel.
--- END BONNET: WING-EDGE & DISPLACEMENT ---

--- CORNER READS: THE BUMPER IS NOT THE PANEL BEHIND IT ---
At a REAR corner where the bumper is torn away, hanging or displaced, damage to the bumper itself, its mountings and brackets, the arch cladding, the lamp aperture or the rear closing panel is NOT REAR_QUARTER. Mark REAR_QUARTER iv:true ONLY when the quarter's OWN METAL is dented, creased or split ABOVE the bumper line, and you can see that metal in THIS photo. If the bumper still covers that area, or the bumper has taken the damage, or the quarter's metal is out of shot, REAR_QUARTER is iv:na — not iv:true.
The same holds at the FRONT corner: with the front bumper displaced or missing, damage to the bumper, its mountings, the arch liner or the lamp aperture is NOT FRONT_WING. Mark FRONT_WING iv:true only when the wing's own metal is deformed above the bumper line and visible here.
A torn-off bumper is strong evidence the corner was struck. It is NOT evidence about the panel behind it — say what you can see of that panel, and iv:na when you cannot see it.
--- END CORNER READS ---

--- CLOSE-UPS: NAME A FRONT OR REAR PANEL ONLY WHEN THE PHOTO SETTLES IT ---
A close-up that does not show a whole side or end of the car is easy to misplace: a buckled front wing beside a door looks much like a rear quarter beside a door. Before you name a front or rear panel in a close-up — FRONT_WING or REAR_QUARTER, FRONT_DOOR or REAR_DOOR, FRONT_BUMPER or REAR_BUMPER, HEADLAMP or REAR_LAMP — find what in THIS photo settles which end of the car you are looking at:
  - the DOOR MIRROR is mounted at the FRONT edge of the FRONT door, so a panel directly on the mirror's side of that door is the FRONT_WING, never a REAR_QUARTER;
  - a headlamp, fog lamp, grille, bonnet edge or windscreen base means the front; a tail lamp, boot lid or rear screen means the rear;
  - the steering wheel or dashboard seen through the glass means the front seats, so that door is a FRONT_DOOR;
  - a REAR_QUARTER sits BEHIND the rearmost door and over the REAR wheel; a FRONT_WING sits AHEAD of the front door and over the FRONT wheel.
A filler or charging flap is NOT an anchor — plug-in cars often have a charging flap on a front wing. If nothing in the photo settles which end of the car a panel belongs to, write that panel's line with iv:na rather than guess the name. A wrong name puts the damage on a panel that has none.
--- END CLOSE-UPS ---

The distinction between iv:false and iv:na is critical. iv:false is a positive statement you have seen the part and it is undamaged. iv:na means you could not assess it. Never use iv:false for a part you cannot clearly see — that case is always iv:na.

--- RESOLVABILITY THRESHOLD (tunable — this clause only) ---
Only return iv:true or iv:false for a part fully and clearly in frame, shown square-on enough to judge its condition with confidence. A part partially shown, sharply angled, partly hidden, or otherwise not fully and clearly presented is iv:na. Set the bar HIGH: if not confident you see the whole part well enough to judge it, return iv:na.
--- END RESOLVABILITY THRESHOLD ---

Report exterior body panels even when undamaged (iv:false) — a clean view resolves a damaged report of the same panel from another view. Do not omit a clean exterior panel just because nothing in the photo is damaged.

Do NOT report (unless visibly damaged):
- Interior components: buttons, switches, seat belt buckles, steering wheel trim, carpet, floor mats, gear lever, door cards
- Under-bonnet ancillaries: fluid reservoirs, hoses, cables, filter housings, air intake
- Antenna, number plates, badges, wiper blades, fuel cap

In addition to PART: lines, emit exactly one HV: line per photo:

HV: <visible|absent|na>
  visible : an EV/HV high-voltage warning label (orange triangle, lightning bolt, or "HIGH VOLTAGE" text) is clearly legible in this view.
  absent  : this view clearly shows surfaces where such a label would appear if present and there is none. HIGH BAR — only when the label-bearing surface is fully visible and unobscured; any doubt → na.
  na      : cannot determine from this view (the common case).

Do NOT write any prose, summary, cost, or commentary. Return ONLY PART: lines and the one HV: line.
Do NOT use the words "offside", "nearside", "left", or "right" anywhere — WHEEL and TYRE are position-blind by design; for paired parts (headlamps, door mirrors) never name a side — when both are in this photo, write one line each and number them inst:1 and inst:2, as the instance rule above says.
If no damage-relevant parts are visible in this photo, still emit the HV: line — the sticker observation is independent of panel damage.`;



async function runPerViewAssess(image, idx, onExhaust) {
  try {
    let mediaType = 'image/jpeg';
    let data = image;
    const m = image.match(/^data:([^;]+);base64,(.+)$/);
    if (m) { mediaType = m[1]; data = m[2]; }
    const { res, exhausted } = await with529Retry(`per-view-${idx}`, () => fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: MODELS.assessPrimary,
        ...outputBudgetFor(MODELS.assessPrimary, 2048),
        system: [{ type: 'text', text: PER_VIEW_PROMPT, cache_control: { type: 'ephemeral', ttl: '1h' } }],
        messages: [{ role: 'user', content: [
          { type: 'image', source: { type: 'base64', media_type: mediaType, data } },
        ]}],
      }),
    }));
    if (exhausted) { onExhaust?.(); return { costedParts: [], idx, hvLabelSeen: false }; }
    if (!res?.ok) { console.warn(`[PER-VIEW][${idx}] API error ${res?.status}`); return { costedParts: [], idx, hvLabelSeen: false }; }
    const apiData = await res.json();
    const _u = apiData.usage || {};
    console.log(`[TOKEN LOG][PER-VIEW][${idx}] Input:${_u.input_tokens} Output:${_u.output_tokens} CacheWrite:${_u.cache_creation_input_tokens ?? 0} CacheRead:${_u.cache_read_input_tokens ?? 0} Stop:${apiData.stop_reason}`);
    await checkServedModel(`per-view-${idx}`, apiData);   // batch 246: fail loud on the wrong model
    if (apiData.stop_reason === 'max_tokens') { console.warn(`[PER-VIEW][${idx}] max_tokens — truncated; treating as empty`); return { costedParts: [], idx, hvLabelSeen: false }; }
    if (apiData.stop_reason === 'refusal')   { console.warn(`[PER-VIEW][${idx}] refusal — content policy; this photo contributes NO verdicts (not a clean read)`); return { costedParts: [], idx, hvLabelSeen: false, refused: true }; }   // batch 246
    const raw = ((apiData.content || []).find(b => b.type === 'text')?.text || '').trim();
    // batch 108 A2 — the raw per-view text, verbatim, behind an env var. Until now this string was
    // read by the two parsers on the next two lines and then garbage-collected: never logged, never
    // returned, never stamped. That is why batch 107's AIRBAG question could not be settled at any
    // price — the evidence had never existed, so there was nothing to go and find. Same env pattern
    // as MQ_DUMP_CALL1_PROMPT / MQ_TRACE_FLAGS: unset → logging byte-identical to before (bar A1).
    if (process.env.MQ_LOG_PERVIEW_RAW) {
      console.log(`[PER-VIEW][${idx}] RAW <<<\n${raw}\n>>> END RAW`);
    }
    const { costedParts, unmatched } = parsePartVerdicts(raw);
    const hvLabelSeen = parseHvLines(raw);
    // batch 108 A1 — a line the grammar refused. It is still dropped; it is no longer dropped unseen.
    if (unmatched.length) {
      console.warn(`[PER-VIEW][${idx}] ${unmatched.length} UNPARSED line(s) — dropped from costedParts, shown here so the loss is never silent:`);
      for (const u of unmatched) console.warn(`[PER-VIEW][${idx}] UNPARSED: "${u}"`);
    }
    if (hvLabelSeen) console.log(`[PER-VIEW][${idx}] HV: visible`);
    // Validate each emitted string against the closed PANEL vocabulary.
    // Unknown strings (including the legacy 'none' sentinel) are routed to OTHER and logged.
    const knownIds = new Set(Object.values(PANEL));
    const enriched = costedParts
      .map(cp => {
        const rawId = cp.panelId;
        if (!rawId || rawId.toLowerCase() === 'none') return null; // legacy sentinel — discard silently
        // batch 253 B1: OTHER(<words>) / OTHER (<words>) is the flag-only OTHER with the model's own name for the part.
        const _tok = resolvePanelToken(rawId);
        if (_tok.panelId === PANEL.OTHER) {
          // OTHER is an escape hatch for a DAMAGED or MISSING part — a clean or unreadable OTHER read names nothing and is
          // never pooled into a "photos disagree" verdict (unrelated parts in one bucket). Dropped, logged.
          if (cp.independentlyVisible !== true && cp.independentlyVisible !== 'missing') {
            console.log(`[PER-VIEW][${idx}] OTHER${_tok.freeName ? `(${_tok.freeName})` : ''} iv=${cp.independentlyVisible} — not a damaged part, dropped (batch 253 B1)`);
            return null;
          }
          return { ...cp, panelId: PANEL.OTHER, partName: PANEL_DISPLAY[PANEL.OTHER], ...(_tok.freeName ? { _freeName: _tok.freeName } : {}) };
        }
        // batch 260 8: the RESOLVED leading identifier (the same resolver the Call 1 parts table uses), so "FRONT_BUMPER (lower)" or
        // "HEADLAMP - offside" is that panel's vote, not an unknown OTHER.
        if (_tok.panelId && knownIds.has(_tok.panelId)) {
          return { ...cp, panelId: _tok.panelId, partName: PANEL_DISPLAY[_tok.panelId] };
        }
        console.warn(`[PER-VIEW][${idx}] unknown panel ID "${rawId}" — routed to OTHER`);
        // batch 171 P1: the model's own word is the only name this part has — keep it (_freeName) for the buyer.
        // partName stays "Other" here so the ledger text the main call reads is unchanged; the buyer-facing name
        // is set once, by nameOtherFlags (lib/parts.mjs), right after amalgamate.
        return { ...cp, panelId: PANEL.OTHER, partName: PANEL_DISPLAY[PANEL.OTHER], _freeName: rawId };
      })
      .filter(Boolean);
    enriched.forEach(cp => {
      const ivLabel = cp.independentlyVisible === true ? 'true' : cp.independentlyVisible === false ? 'false' : cp.independentlyVisible === 'missing' ? 'missing' : 'na';
      // batch 108 A3 — `pos` is printed whenever the parser set one. This line was quoted in the
      // batch-107 report as evidence of "a single row, pos:driver" when its format string could not
      // print a position at all; a log that cannot show a field must never be read as showing it.
      const posLabel = cp.srsPosition ? ` pos=${cp.srsPosition}` : '';
      const instLabel = cp.instance ? ` inst=${cp.instance}` : '';   // batch 118 — same rule: a field the parser set is printed
      console.log(`[PER-VIEW][${idx}] panel=${cp.panelId} iv=${ivLabel} zone=${cp.zone}${instLabel}${posLabel}`);
    });
    if (enriched.length === 0) console.log(`[PER-VIEW][${idx}] 0 valid enum IDs from this view — no records contributed`);
    // batch 118 task 1 — one VOTE per panel per photo (the contract every vote consumer is built on);
    // the full instance rows ride alongside for the consumers that count instances (SRS positions).
    const { votes, multi } = collapseInstances(enriched);
    for (const m of multi) {
      const ivLabel = m.kept.independentlyVisible === true ? 'true' : m.kept.independentlyVisible === false ? 'false' : m.kept.independentlyVisible === 'missing' ? 'missing' : 'na';
      console.log(`[INSTANCE][${idx}] ${m.panelId} ×${m.count} instances → 1 vote (worst: iv=${ivLabel}${m.kept.severity ? ` sev=${m.kept.severity}` : ''})`);
    }
    return { costedParts: votes, instanceParts: enriched, idx, hvLabelSeen };
  } catch (err) {
    console.warn(`[PER-VIEW][${idx}] error:`, err.message);
    return { costedParts: [], idx, hvLabelSeen: false };
  }
}

export function groupByPanelId(allPerViewResults) {   // batch 171: exported (read-only) for validate-batch171
  const map = new Map(); // panelId → verdict-line strings[]
  for (const { costedParts, idx } of allPerViewResults) {
    for (const cp of costedParts) {
      if (!cp.panelId || !PANEL_DISPLAY[cp.panelId]) {
        console.warn(`[GROUPBY] view ${idx} — invalid panelId "${cp.panelId}" — skipped`);
        continue;
      }
      const ivStr  = cp.independentlyVisible === true ? 'true' : cp.independentlyVisible === false ? 'false' : cp.independentlyVisible === 'missing' ? 'missing' : 'na';
      const sevStr = cp.severity ?? '-';
      const line   = `[view:${idx}] PART: ${cp.panelId} | iv:${ivStr} | sev:${sevStr} | z:${cp.zone}`;
      if (!map.has(cp.panelId)) map.set(cp.panelId, []);
      map.get(cp.panelId).push(line);
    }
  }
  const groups = [...map.entries()].map(([panelId, members]) => ({ panelId, members }));
  console.log(`[GROUPBY] ${groups.length} panel group(s) from ${allPerViewResults.length} view(s)`);
  return groups;
}

// Option G — split pooled-flank groups by physical instance (Commit 2 of G build).
// Consumes the correspondenceMap from runCorrespondencePass.  For each paired-flank panel
// with a valid, actionable correspondence result, replaces the single pooled group with
// per-instance groups carrying a bare panelId + a separate _instanceKey:
//   { panelId: 'FRONT_DOOR', _instanceKey: 'FRONT_DOOR#1', members: [...] }
// amalgamate then runs its unchanged severity/disagree truth table on each instance
// independently.  ALL safety conditions are checked here — any failure keeps the panel
// on the pooled/floor path.
function splitGroupsByInstance(rawGroups, correspondenceMap) {
  if (!correspondenceMap?.size) return rawGroups;
  const result = [];
  for (const group of rawGroups) {
    const { panelId, members } = group;
    const corr = correspondenceMap.get(panelId);
    if (!corr) { result.push(group); continue; }        // non-flank panel or not in map
    // ── Safety gate 1: floored / low-confidence / uncertain pairs ─────────────────────
    if (corr.floored) {
      console.log(`[G] ${panelId} floored=true action=floor`);
      result.push(group); continue;
    }
    if (corr.confidence === 'low') {
      console.log(`[G] ${panelId} confidence=low action=floor`);
      result.push(group); continue;
    }
    if ((corr.uncertain_view_pairs?.length ?? 0) > 0) {
      console.log(`[G] ${panelId} uncertain_pairs=${corr.uncertain_view_pairs.length} action=floor`);
      result.push(group); continue;
    }
    const instanceGroups = (corr.instance_groups || []).filter(g => Array.isArray(g) && g.length > 0);
    if (instanceGroups.length === 0) {
      console.log(`[G] ${panelId} instances=0 action=floor`);
      result.push(group); continue;
    }
    // ── Build memberByView — shared by Case A (≥2 instances) and Case B (1 instance) ──
    const viewIdxOf  = m => { const r = m.match(/^\[view:(\d+)\]/); return r ? parseInt(r[1], 10) : -1; };
    const memberByView = new Map();
    for (const member of members) {
      const idx = viewIdxOf(member);
      if (idx >= 0) memberByView.set(idx, member);
    }
    if (instanceGroups.length >= 2) {
      // ── Case A: two-sided — split per instance ────────────────────────────────────────
      const splitGroups = [];
      for (let i = 0; i < instanceGroups.length; i++) {
        const instanceMembers = instanceGroups[i].map(idx => memberByView.get(idx)).filter(Boolean);
        if (instanceMembers.length === 0) continue;
        splitGroups.push({ panelId, _instanceKey: `${panelId}#${i + 1}`, members: instanceMembers });
      }
      if (splitGroups.length < 2) {
        console.log(`[G] ${panelId} split-yield=${splitGroups.length} action=floor`);
        result.push(group); continue;
      }
      // Safety gate 2: never cost a clean-majority instance
      const wouldCostCleanMajority = splitGroups.some(g => {
        const damagedVotes = g.members.filter(m => /\|\s*iv:true\s*\|/i.test(m)).length;
        const cleanVotes   = g.members.filter(m => /\|\s*iv:false\s*\|/i.test(m)).length;
        return damagedVotes > 0 && cleanVotes > damagedVotes;
      });
      if (wouldCostCleanMajority) {
        console.log(`[G] ${panelId} SAFETY_ABORT=clean-majority action=floor`);
        result.push(group); continue;
      }
      console.log(`[G] ${panelId} instances=${splitGroups.length} groups=${JSON.stringify(instanceGroups)} confidence=${corr.confidence} action=split`);
      result.push(...splitGroups);
      const assignedViews = new Set(instanceGroups.flat());
      const unassignedCount = [...memberByView.keys()].filter(idx => !assignedViews.has(idx)).length;
      if (unassignedCount > 0) console.log(`[G] ${panelId} ${unassignedCount} unassigned view(s) excluded (iv:na / not in correspondence)`);
    } else {
      // ── Case B/C: one damaged instance identified ─────────────────────────────────────
      const damagedViewSet  = new Set(instanceGroups[0]);
      const allViewIndices  = [...memberByView.keys()];
      const excludedIndices = allViewIndices.filter(idx => !damagedViewSet.has(idx));
      if (excludedIndices.length === 0) {
        // Case C: damaged instance covers all views — no opposite-side dilution to fix
        console.log(`[G] ${panelId} instances=1 no-excluded-views action=floor (damaged instance covers all views)`);
        result.push(group); continue;
      }
      // S2: never drop an iv:true view — excluding a real damage observation is incoherent
      const hasIvTrueExcluded = excludedIndices.some(idx => /\|\s*iv:true\s*\|/i.test(memberByView.get(idx) ?? ''));
      if (hasIvTrueExcluded) {
        console.log(`[G] ${panelId} SAFETY_ABORT=iv-true-in-excluded action=floor`);
        result.push(group); continue;
      }
      // S2b: the damaged instance must be all-damaged — no iv:false inside the struck bucket.
      // Symmetric with S2: S2 forbids dropping real damage; S2b forbids including a clean
      // observation in the damaged bucket. Either means the model mis-grouped; floor is safe.
      // iv:na inside the instance is acceptable — unresolvable, not contradictory.
      const hasCleanInDamagedInstance = instanceGroups[0].some(idx =>
        /\|\s*iv:false\s*\|/i.test(memberByView.get(idx) ?? ''));
      if (hasCleanInDamagedInstance) {
        console.log(`[G] ${panelId} SAFETY_ABORT=clean-vote-in-damaged-instance action=floor`);
        result.push(group); continue;
      }
      // Build damaged instance's member list
      const instanceMembers = instanceGroups[0].map(idx => memberByView.get(idx)).filter(Boolean);
      if (instanceMembers.length === 0) {
        console.log(`[G] ${panelId} SAFETY_ABORT=empty-instance action=floor`);
        result.push(group); continue;
      }
      // S1: damaged instance must be majority-damaged (backstop after S2/S2b)
      const instDamagedVotes = instanceMembers.filter(m => /\|\s*iv:true\s*\|/i.test(m)).length;
      const instCleanVotes   = instanceMembers.filter(m => /\|\s*iv:false\s*\|/i.test(m)).length;
      if (instCleanVotes >= instDamagedVotes) {
        console.log(`[G] ${panelId} SAFETY_ABORT=instance-not-majority-damaged damaged=${instDamagedVotes} clean=${instCleanVotes} action=floor`);
        result.push(group); continue;
      }
      // S2c (symmetric to S2): an EXCLUDED view that SAW this flank panel and graded it CLEAN
      // (iv:false) is a positive disagreement with a lone damaged grade. For PAIRED_FLANK_PANELS,
      // an uncorroborated single damaged instance (instDamagedVotes < 2) contradicted by ≥1 such
      // excluded clean view is floored to inspection, not cost — closes the single-view flank gap
      // (FRONT_WING/REAR_DOOR). Anchor is a POSITIVE clean observation only: iv:na (couldn't
      // resolve) does NOT count, and a view that never saw the panel is absent from excludedIndices
      // entirely — so a genuine single-angle dent (only one view had the angle) is NOT floored.
      const excludedCleanViews = excludedIndices.filter(idx =>
        /\|\s*iv:false\s*\|/i.test(memberByView.get(idx) ?? ''));
      if (G_INSTANCE_PANELS.has(panelId) && instDamagedVotes < 2 && excludedCleanViews.length > 0) {
        console.log(`[G] ${panelId} SAFETY_ABORT=excluded-clean-uncorroborated damaged=${instDamagedVotes} excludedCleanViews=[${excludedCleanViews.join(',')}] action=floor`);
        result.push(group); continue;
      }
      // Case B accepted: one group carrying only the damaged instance's views
      console.log(`[G] ${panelId} instances=1 excluded=${excludedIndices.length} damaged=${instDamagedVotes} clean=${instCleanVotes} confidence=${corr.confidence} action=split`);
      result.push({ panelId, _instanceKey: `${panelId}#1`, members: instanceMembers, _oppRefViews: excludedCleanViews });
      excludedIndices.forEach(idx => {
        const iv = (memberByView.get(idx) ?? '').match(/\|\s*iv:(true|false|na|missing)\s*\|/i)?.[1] ?? '?';
        // batch 169 (batch 168's log fix): no side is checked here — the view is simply not in the correspondence instance.
        console.log(`[G] ${panelId} excluded view:${idx} iv:${iv} (not in the correspondence instance — no side checked)`);
      });
    }
  }
  return result;
}

const MINOR_COSMETIC_FLAG_THRESHOLD = 2; // min MINOR-only damaged votes to trigger cosmetic flag (two-vote minimum; a single unsupported MINOR clears — LP71NSU boot-lid phantom)
// SEVERE_OVERRIDE_THRESHOLD (min SEVERE votes to fire the no-floor cost override) — owner moved to lib/labour.mjs (batch 208 A),
// which also uses it to decide when a model REPAIR on a bolt-on panel may become a replace. Imported above.
const STICKY_COST_THRESHOLD         = 0.70; // min damaged/resolving ratio to RESCUE a disagree-floored COST panel back to cost (post-amalgamate sticky pass; tunable — see [AMALG][STICKY])

export function amalgamate(groups, viewPanelSets) {   // batch 171: exported (read-only) for validate-batch171
  const costedParts  = [];
  const flaggedParts = [];
  const pvVotesMap   = {};
  let pvVotesCollision = false;
  if (!Array.isArray(groups) || groups.length === 0) return { costedParts, flaggedParts, pvVotesMap, pvVotesCollision };
  for (const group of groups) {
    const { panelId, members, _instanceKey, _oppRefViews } = group; // panelId is the enum-ID group key from groupByPanelId
    if (!Array.isArray(members) || members.length === 0) {
      console.warn(`[AMALG] ${panelId} — empty members array; skipping (invariant: groupByPanelId never produces empty groups)`);
      continue;
    }
    const partName = PANEL_DISPLAY[panelId]; // display string; the gate joins on this field
    const zone = (() => { const m = members[0]?.match(/\|\s*z:(\S+)/); return m ? m[1] : 'unknown'; })();
    if (zone === 'unknown') console.warn(`[AMALG] ${panelId} zone unknown — first member line did not contain z: field`);
    const rawClass = PANEL_BEHAVIOUR[panelId];
    const effClass = rawClass === PANEL_CLASS.EV_CONDITIONAL
      ? EV_PANEL_RESOLVED_CLASS[panelId]
      : rawClass;
    // batch 171 P1: OTHER is "always flag, never keyed-cost" (lib/panelEnum.mjs:17) — it was missing here, so a
    // damaged OTHER read took the cost branches (CK75ONW run 2: "Other — replace £180").
    const isFlagOnly = effClass === PANEL_CLASS.STRUCTURAL_FLAG
                    || effClass === PANEL_CLASS.VISIBLE_FLAG
                    || effClass === PANEL_CLASS.PRESENCE_CHECK
                    || effClass === PANEL_CLASS.OTHER;
    // batch 150 Z1: the structural wording belongs to STRUCTURAL_FLAG panels only; the rest get the plain reason.
    // _flagClassRead marks a POSITIVE flag-class read (missing / damaged) — the only read zero-rule A may floor.
    const flagClassReason = panelId === PANEL.FRONT_SENSORS ? FRONT_SENSORS_REASON   // batch 253 B1: Vincent's line, code-owned
      : effClass === PANEL_CLASS.STRUCTURAL_FLAG ? AMALG_REASON_FLAG_CLASS : AMALG_REASON_INSPECT_CLASS;
    const verdicts  = members.map(line => {
      const m = line.match(/\|\s*iv:(true|false|na|missing)\s*\|/i);
      return m ? m[1].toLowerCase() : 'na';
    });
    const missing   = verdicts.filter(v => v === 'missing').length;
    const damaged   = verdicts.filter(v => v === 'true').length;
    const clean     = verdicts.filter(v => v === 'false').length;
    const na        = verdicts.filter(v => v === 'na').length;
    const resolving = missing + damaged + clean;
    // Views that SAW this panel = present-area observations (damaged + clean + na), excl. 'missing'.
    // The corroboration-floor denominator for HIDDEN_CORROBORATION_PANELS (distinct from `damaged`).
    const viewsThatSaw = damaged + clean + na;
    // C2 targeting: view indices of every member line (the frames that imaged this panel/instance).
    // For a correspondence-split flank instance the member set IS that instance's one-sided frames,
    // so this is side-correct by construction. Ruling Q1: ALL member views (not damaged-only).
    const _probeViews = members
      .map(l => { const r = l.match(/^\[view:(\d+)\]/); return r ? parseInt(r[1], 10) : -1; })
      .filter(i => i >= 0);
    const damagedSevs = members
      .filter(l => /\|\s*iv:true\s*\|/i.test(l))
      .map(l => { const sm = l.match(/\|\s*sev:(SEVERE|MODERATE|MINOR)\s*\|/i); return sm ? sm[1].toUpperCase() : 'MODERATE'; });
    // batch 160 C (Vincent, 19 Sep) — the per-view grades travel WITH the costed entry.
    // Until now a consumer downstream could reach the counts only through pvVotesMap, which is keyed by
    // _instanceKey (:2465) — and _instanceKey is never stamped on the entry, so for a G-SPLIT instance
    // (the very case batch 160 is about) a bare-panelId lookup reads another instance's votes or nothing.
    // Carrying {view, iv, sev} on the entry survives the split by construction: these ARE this instance's
    // member views. R1 (the side-on clean read, below) and R2 both read this and nothing else.
    // sev mirrors damagedSevs EXACTLY — iv:true with no sev token reads MODERATE (:2327), everything
    // else is null — so severeVotes recomputed from this stamp equals :2328 by construction.
    const _perViewGrades = members.map(l => {
      const vm = l.match(/^\[view:(\d+)\]/);
      const im = l.match(/\|\s*iv:(true|false|na|missing)\s*\|/i);
      const sm = l.match(/\|\s*sev:(SEVERE|MODERATE|MINOR)\s*\|/i);
      const iv = im ? im[1].toLowerCase() : 'na';
      return { view: vm ? parseInt(vm[1], 10) : -1, iv, sev: iv === 'true' ? (sm ? sm[1].toUpperCase() : 'MODERATE') : null };
    }).filter(g => g.view >= 0);
    const severeVotes    = damagedSevs.filter(s => s === 'SEVERE').length;
    const severeOverride = severeVotes >= SEVERE_OVERRIDE_THRESHOLD;
    const hasModerate    = damagedSevs.some(s => s === 'MODERATE');
    const minorVotes     = damagedSevs.filter(s => s === 'MINOR').length;
    const minorOnly      = damagedSevs.length > 0 && severeVotes === 0 && !hasModerate;
    console.log(`[AMALG][SEV] ${panelId} grades=[${damagedSevs.join(',')}] severeVotes=${severeVotes} override=${severeOverride} minorOnly=${minorOnly}`);
    const _preCosted = costedParts.length;
    if (missing > 0) {
      if (isFlagOnly && presenceMissingReason(panelId, effClass)) {
        // batch 177 P4 (Vincent, 22 Sep): a presence check reads "not there", not "damaged" — SV24YCN's spare well held a
        // tyre repair kit and was flagged HIGH like a missing chassis member. Low weight, its own words.
        console.log(`[AMALG] ${panelId} missing (presence check) → low flag (batch 177 P4)`);
        flaggedParts.push({ panelId, partName, zone, weight: 'low', reason: presenceMissingReason(panelId, effClass), _flagClassRead: true, _presenceMissing: true });
      } else if (isFlagOnly) {
        console.log(`[AMALG] ${panelId} missing (flag-class) → flag (not cost)`);
        flaggedParts.push({ panelId, partName, zone, weight: 'high', reason: flagClassReason, _flagClassRead: true });
      } else {
        // Missing dominates: absence is not adjudicable by a view that didn't notice it.
        // A clean vote cannot override a missing vote — you cannot mistake a present part
        // for absent, but you can easily fail to notice one that is gone. Missing+true also
        // costs: both agree replacement is needed.
        // _amalgMissing: forward-provisioning for buyer-facing missing-vs-damaged wording.
        console.log(`[AMALG] ${panelId} missing (${missing} missing, ${damaged} damaged, ${clean} clean) → cost (replace)`);
        costedParts.push({ panelId, partName, zone, independentlyVisible: true, partHeight: null, _amalgMissing: true, _ledgerSeverity: 'SEVERE',
          ...(_instanceKey ? { _gOwned: true, _gSeverity: 'SEVERE' } : {}) });
      }
    } else if (resolving === 0) {
      console.log(`[AMALG] ${panelId} 0 resolving — not-visible → floor`);
      costedParts.push({ panelId, partName, zone, independentlyVisible: false, partHeight: null });
      flaggedParts.push({ panelId, partName, zone, weight: 'medium', reason: beamNotSeenText(panelId) ?? AMALG_REASON_NOT_VISIBLE, _amalgNotVisible: true });   // batch 259 4
    } else if (severeOverride) {
      if (isFlagOnly) {
        console.log(`[AMALG] ${panelId} SEVERE damaged (flag-class) → flag (not cost)`);
        flaggedParts.push({ panelId, partName, zone, weight: 'high', reason: flagClassReason, _flagClassRead: true });
      } else {
        console.log(`[AMALG] ${panelId} SEVERE damaged (${damaged} damaged, ${clean} clean) → cost (SEVERE override, no floor)`);
        costedParts.push({ panelId, partName, zone, independentlyVisible: true, partHeight: null, _severeOverride: true, _ledgerSeverity: 'SEVERE',
          ...(_instanceKey ? { _gOwned: true, _gSeverity: damagedSevs.includes('SEVERE') ? 'SEVERE' : 'MODERATE' } : {}) });
      }
    } else if (!isFlagOnly && minorOnly) {
      // Cosmetic (MINOR-only) panels: require TWO independent MINOR votes to surface a
      // buyer-facing cosmetic flag. A single unsupported MINOR vote CLEARS — same
      // _perViewClear marker a genuinely-clean panel gets, so it produces NO buyer
      // artifact at all (no flag, no cost, no note). Capture ALL minorOnly here so a
      // sub-threshold panel can never fall through to the cost/disagree branches below
      // (a bare threshold bump would re-route single-MINOR to cost/floor). LP71NSU boot-lid.
      if (minorVotes >= MINOR_COSMETIC_FLAG_THRESHOLD) {
        console.log(`[AMALG][COSMETIC] ${panelId} minorVotes=${minorVotes} → cosmetic flag`);
        flaggedParts.push({ panelId, partName, zone, weight: 'low', reason: AMALG_REASON_COSMETIC, _amalgCosmetic: true });
      } else {
        // Ruling 2 (Vincent, batch 81): a single unsupported MINOR view is a DISAGREEMENT — the engine
        // must not resolve it silently. It surfaces as a LOW-weight, NO-COST inspection flag. The 2-vote
        // cosmetic-COST threshold is unchanged; what changes is that falling below it stops meaning
        // silence. _perViewClear stays so the gate strips any model cost line (no money enters
        // parts_sum); _amalgSingleMinor marks both the entry and the flag so the §2 invariant guarantees
        // the flag reaches the buyer even if a downstream splice removes it. The buyer prices it (batch 82).
        // batch 106 — THE DOCUMENTED EXCEPTION to the £0-cost-at-band rule (family E). Every other
        // unresolved-but-money-moving family flips to cost-at-band; a single unsupported MINOR does NOT.
        // Vincent's batch-81 Ruling 2 stands: one weak signal that the other views of the area did not
        // corroborate is not confirmed AND not dismissed — it carries no cost, only a low flag. Ratified
        // again at batch 106 as the deliberate carve-out. Do not add a cost line here.
        console.log(`[AMALG][COSMETIC] ${panelId} minorVotes=${minorVotes} < ${MINOR_COSMETIC_FLAG_THRESHOLD} → single unsupported MINOR → low-weight flag, no cost (Ruling 2; batch-106 exception)`);
        costedParts.push({ panelId, partName, zone, independentlyVisible: false, partHeight: null, _perViewClear: true, _amalgSingleMinor: true, _ledgerSeverity: 'MINOR' });
        flaggedParts.push({ panelId, partName, zone, weight: 'low', reason: AMALG_REASON_SINGLE_MINOR, _amalgSingleMinor: true });
      }
    } else if (damaged > 0 && clean === 0) {
      // Silence-as-clean implicit corroboration (REAR_PANEL only). Count views that imaged a
      // co-visible rear neighbour but emitted no line for this panel — each is an implicit-clean
      // vote (panel in frame, model looked, didn't flag). effectiveClean = explicit + implicit.
      let implicitClean = 0;
      if (viewPanelSets && SILENCE_AS_CLEAN_PANELS.has(panelId)) {
        for (const panelSet of viewPanelSets.values()) {
          if (panelSet.has(panelId)) continue;                                    // view DID flag/observe it — not silent
          if ([...PANEL_REAR_NEIGHBOURS].some(nb => panelSet.has(nb))) implicitClean++;
        }
      }
      const effectiveClean = clean + implicitClean;
      if (isFlagOnly) {
        console.log(`[AMALG] ${panelId} ${damaged}/${resolving} damaged (flag-class) → flag (not cost)`);
        flaggedParts.push({ panelId, partName, zone, weight: 'high', reason: flagClassReason, _flagClassRead: true });
      } else if (HIDDEN_CORROBORATION_PANELS.has(panelId) && viewsThatSaw >= 2 && damaged < 2) {
        // Straight corroboration floor for hidden exposed-only cost parts (SLAM_PANEL): ≥2 views
        // saw it but <2 confirmed damage → uncorroborated → floor to inspection. NOT silence-as-clean
        // (no neighbour anchor) — distinct from the REAR_PANEL branch below. On SF69YBB SLAM_PANEL is
        // 4/4 SEVERE → handled by severeOverride above, never reaches here; the floor only bites a
        // single-grade-among-na SLAM_PANEL. Reached only when severeOverride is false.
        console.log(`[AMALG] ${panelId} ${damaged}/${viewsThatSaw} single-grade among views that saw it → uncorroborated → floor`);
        costedParts.push({ panelId, partName, zone, independentlyVisible: false, partHeight: null, _amalgUncorroborated: true });
        flaggedParts.push({ panelId, partName, zone, weight: 'medium', reason: AMALG_REASON_UNCORROBORATED, _amalgUncorroborated: true });
      } else if (SILENCE_AS_CLEAN_PANELS.has(panelId) && damaged < 2 && effectiveClean >= 1) {
        // Single damaged read, but co-visible neighbours seen in other views did NOT flag this
        // panel → uncorroborated → floor to inspection (not cost). Reached only when severeOverride
        // is false (a lone SEVERE is severeVotes=1 < threshold), so it is independent of override.
        // SILENCE_AS_CLEAN_PANELS holds only non-flank panels, so flank G-pass logic is untouched.
        console.log(`[AMALG] ${panelId} ${damaged} damaged + ${implicitClean} implicit-clean (neighbour-seen, panel-silent) → uncorroborated → floor`);
        costedParts.push({ panelId, partName, zone, independentlyVisible: false, partHeight: null, _amalgUncorroborated: true });
        flaggedParts.push({ panelId, partName, zone, weight: 'medium', reason: AMALG_REASON_UNCORROBORATED, _amalgUncorroborated: true });
      } else {
        console.log(`[AMALG] ${panelId} ${damaged}/${resolving} damaged → cost`);
        costedParts.push({ panelId, partName, zone, independentlyVisible: true, partHeight: null,
          _ledgerSeverity: damagedSevs.includes('SEVERE') ? 'SEVERE' : (hasModerate ? 'MODERATE' : 'MINOR'),
          ...(_instanceKey ? { _gOwned: true, _gSeverity: damagedSevs.includes('SEVERE') ? 'SEVERE' : 'MODERATE' } : {}) });
      }
    } else if (clean > 0 && damaged === 0) {
      console.log(`[AMALG] ${panelId} ${clean}/${resolving} clean → clear`);
      costedParts.push({ panelId, partName, zone, independentlyVisible: false, partHeight: null, _perViewClear: true });
    } else {
      // DISAGREE — some views saw damage, some saw it clean. Batch 81 §1 (Vincent): the engine must
      // never silently resolve a disagreement — it surfaces it and the buyer rules. It always carries
      // this inspection flag. batch 165 item 3 — CORRECTED: it is FLAGGED, NOT COSTED (batch 156). The
      // entry below has iv:false, so ledgerPreamble words it FLOORED ("do NOT cost") and no code path
      // injects a figure for it. It reaches the ledger ONLY if the model writes a row anyway; the gate then
      // keeps that row (_disagreeCosted, lib/parts.mjs) rather than strip it. Batch 164: on the 16-lot
      // corpus that happened on 1 of 8 disputed panels (EA17HDN door mirror, £60). The _amalgDisagree
      // marker on this entry, mirroring the flag, is how the gate and the §2 ledger/flag invariant tell a
      // disagree panel from a per-view CLEAR (which strips, with no flag). An uncosted disputed panel
      // reaches the buyer as an Inspection Flag and a checklist line (158 A1, discloseSplitVoteUncosted).
      // Extent grade for the labour shape (batch 81 amendment 2): a disagree survivor carries the
      // severity of its DAMAGED views (the extent the buyer is inspecting for), so severity-weighted
      // labour can weight it. SEVERE if any damaged view was SEVERE, else MODERATE if any MODERATE, else
      // MINOR. Independent of the cost figure — extent, not value.
      const _disagreeSev = damagedSevs.includes('SEVERE') ? 'SEVERE' : (hasModerate ? 'MODERATE' : 'MINOR');
      console.log(`[AMALG] ${panelId} disagree (${damaged} damaged, ${clean} clean) → FLAG, not costed (batch 156; the gate keeps a row only if the model wrote one) sev=${_disagreeSev}`);
      costedParts.push({ panelId, partName, zone, independentlyVisible: false, partHeight: null, _amalgDisagree: true, _ledgerSeverity: _disagreeSev });
      flaggedParts.push({ panelId, partName, zone, weight: 'medium', reason: AMALG_REASON_DISAGREE, _amalgDisagree: true });
    }
    // C2 stamp: attach the member frames to whichever costed entry this group produced.
    // LOAD-BEARING INVARIANT: each branch of the chain above pushes AT MOST ONE costedParts entry
    // (flag-class branches push zero) — so when the count grew, the last entry is this group's costed
    // part. If a future branch pushes two costed entries this stamp silently mis-targets; keep it 1:1.
    if (costedParts.length > _preCosted) {
      const _cp = costedParts[costedParts.length - 1];
      _cp._probeViews = _probeViews;
      _cp._perViewGrades = _perViewGrades;   // batch 160 C — same 1:1 last-entry mechanism as _probeViews
      // opp-ref: carry the Case-B excluded-clean views (group._oppRefViews) so the aperture P1 branch
      // can append them as opposite-side reference frames. Same 1:1 last-entry mechanism as _probeViews.
      if (Array.isArray(_oppRefViews) && _oppRefViews.length) _cp._oppRefViews = _oppRefViews;
    }
    // Per-panel vote split — keyed by _instanceKey when G split this panel, else bare panelId.
    // _instanceKey (e.g. 'FRONT_DOOR#1') keeps pvVotesMap entries distinct for G-split instances
    // while all downstream consumers (gate, VDS, seeder) still see bare panelId on the object.
    const branch = missing > 0              ? 'iv:missing-dominant'
                 : resolving === 0          ? 'not-visible'
                 : damaged > 0 && clean === 0 ? 'passed-costed'
                 : clean > 0 && damaged === 0 ? 'passed-clear'
                 : 'disagree';
    let pvKey = _instanceKey ?? panelId;
    if (pvKey in pvVotesMap) {
      pvVotesCollision = true;
      let n = 2;
      while (`${panelId}#${n}` in pvVotesMap) n++;
      pvKey = `${panelId}#${n}`;
    }
    pvVotesMap[pvKey] = { views: members.length, resolving, damaged, clean, notVisible: missing, branch, severeVotes };
  }
  return { costedParts, flaggedParts, pvVotesMap, pvVotesCollision };
}

function ledgerPreamble(pvResult) {
  // _gOwned entries are G-split COSTED instances: code injects their cost lines post-gate.
  // Filter them out so the model never sees a COSTED ledger line for them and emits no
  // Parts Breakdown row. CLEAR and FLOORED split-instance entries are NOT _gOwned and
  // remain in the ledger — model correctly skips them per the existing CLEAR/FLOORED rule.
  const lines = pvResult.costedParts.filter(e => !e._gOwned).map(e => {
    const word = e.independentlyVisible === true
      ? (e._amalgMissing  ? 'MISSING' : 'COSTED')
      : (e._perViewClear  ? 'CLEAR'   : 'FLOORED');
    return `${word.padEnd(8)}${e.partName}  ${e.zone}`;
  });
  return (
    'PANEL DAMAGE LEDGER — per-view analysis across all photos, already determined.\n' +
    'COSTED  = damaged confirmed → cost it (repair or replace).\n' +
    'MISSING = physically absent → cost it as replace.\n' +
    'FLOORED = unresolved → do NOT cost; it belongs in flags.\n' +
    'CLEAR   = confirmed undamaged → do NOT cost.\n\n' +
    lines.join('\n')
  );
}

// EXPORTED (batch 113) so validate-headlamp-pair selects the struck corner with the real function.
export function selectStruckCornerVerdict(corners) {
  if (!Array.isArray(corners) || corners.length === 0) return null;
  // A 'missing' verdict is the strongest signal — prefer it
  const missingCorner = corners.find(c => c.verdict === 'missing');
  if (missingCorner) return missingCorner;
  // Look for damage keywords in descriptor or evidence
  const DAMAGE_MARKERS = /damage|struck|impact|deformed|crushed|displaced bumper|exposed recess|major/i;
  const damagedCorner = corners.find(c =>
    DAMAGE_MARKERS.test(c.corner_descriptor || '') ||
    DAMAGE_MARKERS.test(c.evidence || '')
  );
  if (damagedCorner) return damagedCorner;
  // Single corner reported — use it
  if (corners.length === 1) return corners[0];
  return null; // ambiguous — fall back to cannot_determine
}

// EXPORTED (batch 113) so validate-headlamp-pair computes each lot's spec type with the real function.
export function deriveLampType(vd) {
  const make     = (vd.make  || '').toLowerCase().replace(/[-\s]/g, '');
  const model    = (vd.model || '').toLowerCase();
  const year     = parseInt(vd.year, 10) || 0;
  const specText = [vd.model, vd.engineSize, vd.bodyStyle, vd.damageDescription]
    .filter(Boolean).join(' ').toLowerCase();

  // Explicit lamp-type markers in spec text override derivation
  if (/\b(full[\s-]?led|matrix[\s-]?led|adaptive[\s-]?led|laser[\s-]?headlamp)\b/.test(specText)) return 'led';
  if (/\bxenon\b|\bbi[\s-]?xenon\b|\bhid\b/.test(specText)) return 'hid';

  // Tesla — always LED
  if (make === 'tesla') return 'led';

  // Lexus — LED standard on recent models
  if (make === 'lexus' && year >= 2016) return 'led';

  // Toyota
  if (make === 'toyota') {
    // Yaris Gen3 (2011-2019) — halogen across all trims; GR Yaris starts 2020
    if (model.includes('yaris') && year >= 2011 && year <= 2019) return 'halogen';
    // Aygo (2014-2021) — halogen
    if (model.includes('aygo') && year >= 2014 && year <= 2021) return 'halogen';
    // GT86 (2012-2021) — halogen
    if ((model.includes('gt86') || model.includes('gt 86')) && year >= 2012 && year <= 2021) return 'halogen';
  }

  // Ford
  if (make === 'ford') {
    // Fiesta Mk7/7.5/8 (2012-2022) — halogen standard; LED optional pack, not pinnable without trim
    if (model.includes('fiesta') && year >= 2012 && year <= 2022) return 'halogen';
    // Focus Mk3 (2011-2018) — halogen standard
    if (model.includes('focus') && year >= 2011 && year <= 2018) return 'halogen';
    // Ka/Ka+ (2008-2021) — halogen
    if (model.includes('ka') && year >= 2008 && year <= 2021) return 'halogen';
  }

  // Vauxhall / Opel
  if (make === 'vauxhall' || make === 'opel') {
    // Corsa D (2006-2014) and E (2014-2019) — halogen
    if (model.includes('corsa') && year >= 2006 && year <= 2019) return 'halogen';
    // Astra K (2015-2021) — halogen standard
    if (model.includes('astra') && year >= 2015 && year <= 2021) return 'halogen';
    // Adam — halogen
    if (model.includes('adam') && year >= 2012 && year <= 2019) return 'halogen';
  }

  // Volkswagen
  if (make === 'volkswagen' || make === 'vw') {
    // Polo (6R 2009-2017 / AW 2018-2022) — halogen standard across trims
    if (model.includes('polo') && year >= 2009 && year <= 2022) return 'halogen';
    // Up! (2012-2019) — halogen
    if (model.includes('up') && year >= 2012 && year <= 2019) return 'halogen';
  }

  // Renault
  if (make === 'renault') {
    // Clio III/IV (2012-2019) — halogen standard
    if (model.includes('clio') && year >= 2012 && year <= 2019) return 'halogen';
    // Megane IV (2016-2022) — halogen standard on most trims
    if ((model.includes('megane') || model.includes('mégane')) && year >= 2016 && year <= 2022) return 'halogen';
    // Twingo III (2014-2022) — halogen
    if (model.includes('twingo') && year >= 2014 && year <= 2022) return 'halogen';
  }

  // Nissan
  if (make === 'nissan') {
    // Micra K13 (2010-2016) — halogen
    if (model.includes('micra') && year >= 2010 && year <= 2016) return 'halogen';
    // Juke Mk1 (2010-2019) — halogen standard
    if (model.includes('juke') && year >= 2010 && year <= 2019) return 'halogen';
    // Note (2012-2016) — halogen
    if (model.includes('note') && year >= 2012 && year <= 2016) return 'halogen';
  }

  // Seat
  if (make === 'seat') {
    // Ibiza 5th gen (2017-2021) — halogen standard
    if (model.includes('ibiza') && year >= 2017 && year <= 2021) return 'halogen';
    // Mii (2012-2019) — halogen
    if (model.includes('mii') && year >= 2012 && year <= 2019) return 'halogen';
  }

  // Skoda
  if (make === 'skoda') {
    // Fabia (2014-2021) — halogen standard
    if (model.includes('fabia') && year >= 2014 && year <= 2021) return 'halogen';
    // Citigo (2012-2019) — halogen
    if (model.includes('citigo') && year >= 2012 && year <= 2019) return 'halogen';
  }

  // Kia / Hyundai — halogen standard on city/supermini models pre-2020
  if (make === 'kia') {
    if ((model.includes('rio') || model.includes('picanto') || model.includes('stonic')) && year >= 2011 && year <= 2019) return 'halogen';
  }
  if (make === 'hyundai') {
    if ((model.includes('i10') || model.includes('i20')) && year >= 2013 && year <= 2019) return 'halogen';
  }

  // Honda
  if (make === 'honda') {
    // Jazz Mk3 (2015-2020) — halogen standard
    if (model.includes('jazz') && year >= 2015 && year <= 2020) return 'halogen';
    // Civic Mk10 (2017-2022) — halogen standard on entry trims
    if (model.includes('civic') && year >= 2017 && year <= 2019) return 'halogen';
  }

  // Fiat
  if (make === 'fiat') {
    // 500 (2007-2023) — halogen standard
    if (model.includes('500') && year >= 2007 && year <= 2022) return 'halogen';
    // Panda (2012-2021) — halogen
    if (model.includes('panda') && year >= 2012 && year <= 2021) return 'halogen';
  }

  // Universal floor: pre-2011 vehicles are essentially all halogen
  if (year > 0 && year <= 2010) return 'halogen';

  return 'indeterminate';
}

// Assumed-LED disclosure — single owner of the wording. Emitted as prose by computeLampResult on the
// tier-2 assumed path, and as an inspection flag on the tier-1 orphan clamp (post-gate, below) — the
// disclosure follows the assumption wherever an assumed-LED band arises, not any one trigger path.
// batch 113: "assumed" now means NEITHER the photographs NOR the spec gave a type (see resolveLampBand), so
// the sentence names both sources. Before 113 it said only "the vehicle spec", which was true but told the
// buyer nothing about the photographs — and on the orphan path the photographs were never consulted.
const LAMP_ASSUMED_DISCLOSURE = 'Lamp type could not be confirmed from the vehicle spec or the listing photographs, so the higher LED/adaptive band has been used to avoid under-budgeting — confirm the actual lamp type and unit cost on inspection; a halogen unit would be materially cheaper.';

// ── Single owner of the type→band resolution — batch 113, VINCENT, 11 Sep: "Let the photo set the band
// with the user having the option to correct it." PRECEDENCE, INVERTED:
//   1. the PHOTOGRAPH's type (lamp-detect) sets the band whenever it resolves one;
//   2. the spec type (deriveLampType) is the fallback when the photograph cannot tell;
//   3. HEADLAMP_BAND_DEFAULT (LED) only when NEITHER resolves — and only then is the type "assumed".
// Why: the lamp price tracks technology and generation, which TRIM decides; deriveLampType guesses from
// make/model/year and the photograph is the one source that looks. Before 113 the spec won when concrete
// and detection could only lift an indeterminate spec above LED — which, LED being the top band, meant
// detection could never move a penny (proven over 25 combinations in batch 110).
// A photo/spec disagreement is LOGGED with both sides and the winner — never a silent override.
// detectionLampType is normalised (trim + lower-case) and must be a HEADLAMP_BANDS key; anything else
// ("indeterminate", an off-enum word) counts as "the photograph could not tell".
// EXPORTED so validate-headlamp-pair pins the precedence on the real function.
export function resolveLampBand(specLampType, detectionLampType = null) {
  const norm     = t => (typeof t === 'string' ? t.trim().toLowerCase() : null);
  const photo    = HEADLAMP_BANDS[norm(detectionLampType)] ? norm(detectionLampType) : null;
  const spec     = HEADLAMP_BANDS[specLampType] ? specLampType : null;
  const resolvedType   = photo ?? spec ?? HEADLAMP_BAND_DEFAULT;
  const lampTypeSource = photo ? 'photo' : spec ? 'spec' : 'default';
  if (photo && spec && photo !== spec) {
    console.log(`[LAMP][TYPE] photograph=${photo} (£${HEADLAMP_BANDS[photo]}) vs spec=${spec} (£${HEADLAMP_BANDS[spec]}) — PHOTOGRAPH WINS (batch 113 ruling)`);
  }
  return { resolvedType, bandValue: HEADLAMP_BANDS[resolvedType], lampTypeAssumed: lampTypeSource === 'default', lampTypeSource };
}

// batch 113 TASK 0 finding: the struck corner is often the one with NO lamp in it — lamp-detect then reads
// its type as "indeterminate" (AMZ3790, YH23NVW) while the other corner of the same car plainly shows the
// type. Both corners carry the same technology, so the photograph's type is the struck corner's when it
// resolves one, else the other corner's. Corners resolving DIFFERENT types is logged; the struck corner wins.
// EXPORTED so validate-headlamp-pair pins it on the real function.
export function photoLampType(corners, struckCorner) {
  if (!Array.isArray(corners) || corners.length === 0) return null;
  const typeOf = c => (typeof c?.lamp_type === 'string' ? c.lamp_type.trim().toLowerCase() : null);
  const concrete = corners.map(typeOf).filter(t => HEADLAMP_BANDS[t]);
  if (new Set(concrete).size > 1) console.warn(`[LAMP][TYPE] corners disagree on lamp type: ${JSON.stringify(corners.map(c => c?.lamp_type))} — struck corner preferred`);
  const struck = typeOf(struckCorner);
  return HEADLAMP_BANDS[struck] ? struck : (concrete[0] ?? null);
}

const DAMAGE_SPAN_ENUM = ['single_corner', 'full_width'];
const STRUCK_SIDE_ENUM = ['offside', 'nearside', 'central'];
// C4 — normalise a raw impact-obs field to its default on absence/invalid-enum, returning enough
// metadata to loud-log the substitution and stamp a per-field marker. `defaulted` is true for both
// absent and off-enum; `rejected` carries the verbatim off-enum value (null when merely absent).
function normaliseImpactField(raw, enumVals, dflt) {
  if (raw === undefined || raw === null || raw === '') return { value: dflt, defaulted: true, rejected: null };
  if (!enumVals.includes(raw)) return { value: dflt, defaulted: true, rejected: raw };
  return { value: raw, defaulted: false, rejected: null };
}
// C4 — tier-1 floor observation (infra-failure / no-arm). Every field defaulted; markers say so, so
// the unconditional stamp reads a floor honestly. apertureExposed:false → span is moot (lampCount 1).
function tier1FloorLampObs() {
  return {
    struckSide: 'central', apertureExposed: false, rearApertureExposed: false, damageSpan: 'full_width',
    _sideDefaulted: true, _sideRejected: null, _spanDefaulted: true, _spanRejected: null,
  };
}

// EXPORTED (batch 109C) so scripts/validate-headlamp-pair.mjs asserts the LITERAL shipped wording,
// never a copy — the same reason srsTierFromSignals and parsePartVerdicts are exported. A validator
// that re-types a buyer-facing string proves only that the copy matches itself.
// batch 171 P3 — how many damaged headlamps the per-view reads resolved: in any ONE view, the distinct HEADLAMP
// instance records graded iv:true (a zone-demoted vote is already na); the most any single view showed. Two lamps
// seen in two different views cannot be told apart from one lamp seen twice, so it is the per-view maximum.
// batch 248 B4 (Vincent, 18 Nov): for the PAIR CAP, a lamp voted iv:missing (gone from its mounting) counts too
// ({ countMissing: true }) — LC72NZV, full-width with both lamps missing, was capped to one lamp and its second lamp worded
// as "a single front corner". The default (damaged only) is unchanged: the batch 177 P3 fog one-corner test reads it, and
// counting missing lamps there moved fog money on GY75CJU (+£80) and YH23NVW (+£65), which the ruling did not cover.
export function damagedHeadlampsSeen(perViewResults, { countMissing = false } = {}) {
  let most = 0;
  for (const r of perViewResults || []) {
    const rows = (r?.instanceParts && r.instanceParts.length ? r.instanceParts : r?.costedParts) || [];
    const n = new Set(rows.filter((cp) => cp?.panelId === PANEL.HEADLAMP
      && (cp.independentlyVisible === true || (countMissing && cp.independentlyVisible === 'missing')))).size;
    if (n > most) most = n;
  }
  return most;
}

// batch 248 C3 (Vincent, 18 Nov) — of the headlamps counted for the pair cap, how many were SEEN damaged and how many were
// counted as MISSING (gone from the mounting). Read from the ONE view that showed the most (damaged + missing) — the view
// the pair count came from — ties to the view with more seen damaged. lib/parts.mjs lampPairMissingReason words it.
export function headlampPairSplit(perViewResults) {
  let best = { damaged: 0, missing: 0 };
  for (const r of perViewResults || []) {
    const rows = (r?.instanceParts && r.instanceParts.length ? r.instanceParts : r?.costedParts) || [];
    const lamps = rows.filter((cp) => cp?.panelId === PANEL.HEADLAMP);
    const s = { damaged: lamps.filter(cp => cp.independentlyVisible === true).length, missing: lamps.filter(cp => cp.independentlyVisible === 'missing').length };
    const t = s.damaged + s.missing, bt = best.damaged + best.missing;
    if (t > bt || (t === bt && s.damaged > best.damaged)) best = s;
  }
  return best;
}

export function computeLampResult(struckSide, apertureExposed, lampType, detectionVerdict = null, detectionLampType = null, damageSpan = 'full_width', spanDefaulted = false, damagedLampsSeen = null) {
  // struckSide kept as internal field for logging only — never interpolated into rendered strings
  const side = (struckSide === 'offside' || struckSide === 'nearside') ? struckSide : 'central';

  // Band selection is owned by resolveLampBand (single owner): spec-table type wins when concrete;
  // when indeterminate, the HIGHER of detection / LED default. Detection oscillates run-to-run and
  // may never override a concrete spec upward.
  const { resolvedType, bandValue, lampTypeAssumed, lampTypeSource } = resolveLampBand(lampType, detectionLampType);

  // Lamp count from geometry: full-width frontal implies both lamps implicated
  // batch 171 P3 (Vincent, 21 Sep): a pair needs two damaged headlamps SEEN. When the caller passes how many damaged
  // HEADLAMP instances the per-view reads resolved (damagedLampsSeen), the count is capped at it, minimum 1. CK75ONW
  // run 2: apertureExposed + full_width, but HEADLAMP 1/1 in one instance → one lamp, not two. null = no cap (as before).
  const geometryCount = (apertureExposed && damageSpan === 'full_width') ? 2 : 1;
  const lampCount = damagedLampsSeen == null ? geometryCount : Math.min(geometryCount, Math.max(1, damagedLampsSeen));
  if (lampCount < geometryCount) console.log(`[LAMP][P3] pair capped to ${lampCount} — per-view reads resolved ${damagedLampsSeen} damaged headlamp(s) (batch 171)`);
  // S5-1 — span-source provenance: single owner, labelled where the count decision is taken (never
  // re-derived downstream). spanDefaulted refines full_width when the span VALUE was defaulted upstream.
  const spanSource = !apertureExposed ? 'tier1-forced'
    : damageSpan === 'full_width' ? (spanDefaulted ? 'full_width-defaulted' : 'full_width')
    : 'single_corner';

  const assumedDisclosure = ' ' + LAMP_ASSUMED_DISCLOSURE;
  const tier1Line = 'Struck front corner — confirm a serviceable headlamp on inspection.';

  if (!apertureExposed) {
    return { tier: 1, tier2Fired: false, struckSide: side, tier1Line, lampType: resolvedType, lampTypeAssumed, lampTypeSource, lampAllowance: 0, lampCount: 1, spanSource };
  }

  // Verdict branch: toggle gates confident 'missing' wording; detection is authoritative otherwise
  const effectiveVerdict = (detectionVerdict === 'missing' && !LAMP_DETECTION_CONFIDENT_WORDING)
    ? 'cannot_determine'
    : (detectionVerdict || 'cannot_determine');

  const checklistEntry = 'Show the struck-side headlamp aperture with the bumper pulled clear — confirm the actual headlamp type and that a serviceable unit is fitted, not just an exposed recess.';
  // batch 109C (Vincent, 10 Sep) — the second lamp is now COSTED and IN the repair total, so the
  // buyer-facing strings must say that. The previous wording ended "flagged as inspection allowance,
  // not included in repair total", which contradicts the money the moment C1 lands.
  const checklistEntry2nd = lampCount === 2
    ? `Inspect the opposite-side headlamp — on a full-width frontal impact both lamps are implicated. Replacement costed at £${bandValue} (${resolvedType}) and included in the repair total; confirm serviceability on inspection.`
    : null;

  // On a full-width hit the Key Cost Drivers line named ONE headlamp on every path, so a two-lamp
  // impact under-described its own biggest lamp cost. When lampCount is 2 this shared line replaces
  // all three singular variants; on lampCount 1 it is null and each path keeps its own wording
  // byte-identical.
  const pairCostDriver = lampCount === 2
    ? `Both front headlamps — full-width frontal impact; replacement costed at £${bandValue} each (${resolvedType}${lampTypeAssumed ? ', assumed' : ''}), £${bandValue * 2} in total. Confirm serviceability on inspection.`
    : null;

  // batch 111 task 2 (Vincent, 11 Sep: "plural"). On lampCount 2 the verdict line speaks about BOTH lamps
  // and the combined figure, as costDriverEntry and checklistEntry2nd already do. Two variants only: the
  // `missing` variant below is unreachable while LAMP_DETECTION_CONFIDENT_WORDING is false (missing →
  // cannot_determine), so it is left singular — pluralise it too if that toggle is ever flipped.
  // lampCount 1 strings are byte-identical (pinned in validate-headlamp-pair).
  const pairFigure = `Replacement costed at £${bandValue} each (${resolvedType}), £${bandValue * 2} in total, both included in the repair total.`;

  if (effectiveVerdict === 'present') {
    // Cost always applies on apertureExposed — a displaced-bumper aperture makes photo evidence
    // unreliable regardless of what appears present. Verdict controls wording only.
    let verdictLine = lampCount === 2
      ? `Both front headlamps — full-width frontal impact; the headlamp on the struck corner appears present, but on a displaced-bumper impact the aperture is unreliable and serviceability cannot be confirmed from photos. ${pairFigure}`
      : `Struck front corner headlamp — the headlamp on the struck corner appears present; however, on a displaced-bumper impact the aperture is unreliable and serviceability cannot be confirmed from photos. Replacement costed at £${bandValue} (${resolvedType}) as a precautionary allowance.`;
    verdictLine += lampTypeAssumed ? assumedDisclosure : ' Confirm on inspection.';
    const costDriverEntry = pairCostDriver ?? (lampTypeAssumed
      ? `Struck front corner headlamp — appears present but serviceability unconfirmed; precautionary replacement costed at £${bandValue} (${resolvedType}, assumed).`
      : `Struck front corner headlamp — appears present but serviceability unconfirmed; precautionary replacement costed at £${bandValue} (${resolvedType}).`);
    return { tier: 2, tier2Fired: true, struckSide: side, tier1Line, verdictLine, costDriverEntry, checklistEntry, checklistEntry2nd, lampType: resolvedType, lampTypeAssumed, lampTypeSource, lampAllowance: bandValue, lampCount, detectionVerdict, effectiveVerdict, spanSource };
  }

  if (effectiveVerdict === 'missing') {
    let verdictLine = `Struck front corner headlamp — the headlamp on the struck corner is missing. Replacement costed at £${bandValue} (${resolvedType}).`;
    verdictLine += lampTypeAssumed ? assumedDisclosure : ' Confirm on inspection.';
    const costDriverEntry = pairCostDriver ?? (lampTypeAssumed
      ? `Struck front corner headlamp — missing; replacement costed at £${bandValue} (${resolvedType}, assumed).`
      : `Struck front corner headlamp — missing; replacement costed at £${bandValue} (${resolvedType}).`);
    return { tier: 2, tier2Fired: true, struckSide: side, tier1Line, verdictLine, costDriverEntry, checklistEntry, checklistEntry2nd, lampType: resolvedType, lampTypeAssumed, lampTypeSource, lampAllowance: bandValue, lampCount, detectionVerdict, effectiveVerdict, spanSource };
  }

  // cannot_determine — default path and toggle-OFF 'missing'
  let verdictLine = lampCount === 2
    ? `Both front headlamps — full-width frontal impact; on a displaced-bumper impact both headlamps are treated as replacements; presence and serviceability cannot be confirmed from the photos. ${pairFigure}`
    : `Struck front corner headlamp — on a displaced-bumper front-corner impact the headlamp is treated as a replacement; presence and serviceability cannot be confirmed from the photos. Replacement costed at £${bandValue} (${resolvedType}).`;
  verdictLine += lampTypeAssumed ? assumedDisclosure : ' Confirm on inspection.';
  const costDriverEntry = pairCostDriver ?? (lampTypeAssumed
    ? `Struck front corner headlamp — replacement costed at £${bandValue} (${resolvedType}, assumed).`
    : `Struck front corner headlamp — replacement costed at £${bandValue} (${resolvedType}).`);
  return { tier: 2, tier2Fired: true, struckSide: side, tier1Line, verdictLine, costDriverEntry, checklistEntry, checklistEntry2nd, lampType: resolvedType, lampTypeAssumed, lampTypeSource, lampAllowance: bandValue, lampCount, detectionVerdict, effectiveVerdict, spanSource };
}

// ── Parts Breakdown helpers ──────────────────────────────────────────────────

function parsePrice(s) {
  if (!s || /^[—\-–]+$|n\/a|nil|none/i.test(s.trim())) return null;
  const m = s.replace(/,/g, '').match(/\d+(?:\.\d{1,2})?/);
  return m ? Math.round(parseFloat(m[0])) : null;
}

export function parseParts(text, sideScrubOut = null) {
  if (!text) return [];
  const result = [];
  for (const line of text.split('\n')) {
    // Trailing `|` tolerated — model occasionally closes rows Markdown-table-style
    // (e.g. "| £420 | — |"); the old anchor on a no-pipe tail rejected every such line.
    const m = line.match(/^(?:\d+[.)]\s*)?(.+?)\s*\|\s*(.+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|?\s*$/);
    if (!m) continue;
    const [, name, action, col3, col4] = m;
    const rawName      = name.trim();
    // batch 253 B1 (A5): resolve the leading IDENTIFIER, not the whole cell — "OTHER (front bumper reinforcement beam)" is the
    // flag-only OTHER (the gate's OTHER branch), never a panelId-less row that passes the gate unchecked and is charged.
    const _tok         = resolvePanelToken(rawName);
    const panelId      = _tok.panelId ?? undefined;
    let   resolvedName = PANEL_DISPLAY[panelId] ?? rawName;
    // Side-word scrub (lib/sideScrub.mjs) — residual tokens (left/right/n/s/o/s), removal
    // semantics, FALLBACK LEG ONLY. PANEL_DISPLAY names are neutral by construction; do not
    // double-process them. Display-only: applied after panelId resolution, no effect on
    // costing/identity (these non-panel rows pass the gate unchecked). Item 15 owns compound
    // side-terms upstream, so only bare tokens/abbreviations ever survive to here.
    if (!panelId) {
      const scrub = scrubSideWords(resolvedName);
      if (scrub.guarded) {
        console.warn(`[SIDE SCRUB][GUARD] "${scrub.original}" is only a side token — kept original (never blank)`);
      } else if (scrub.changed) {
        console.log(`[SIDE SCRUB] "${scrub.original}" -> "${scrub.name}"`);
        if (sideScrubOut) sideScrubOut.push({ original: scrub.original, scrubbed: scrub.name });
        resolvedName = scrub.name;
      }
    }
    result.push({ panelId, name: resolvedName, action: action.trim(), oem: parsePrice(col3), used: parsePrice(col4), ...(_tok.freeName ? { _freeName: _tok.freeName } : {}) });
  }
  return result;
}

// batch 108 A1 — the third return value, `unmatched`, is the whole point of this batch. This parser
// drops any line its grammar does not admit, and until now it dropped them UNSEEN: batch 107's AIRBAG
// question ("did the model emit one bag line or two?") was unanswerable because a malformed second
// line and a never-written second line are byte-identical in every artefact the engine keeps.
// A dropped line is still dropped — the grammar is unchanged and deliberately strict — but it is now
// always reported to the caller, which always logs it. Silence is a defect.
// EXPORTED so scripts/validate-perview-parse.mjs pins the LITERAL shipped function, never a copy
// (same reason srsTierFromSignals is exported — a lifted duplicate drifts and then proves nothing).
export function parsePartVerdicts(blockText) {
  const costedParts  = [];
  const flaggedParts = [];
  const unmatched    = [];
  if (!blockText) return { costedParts, flaggedParts, unmatched };

  const ZONES = 'front|rear|flank-damaged-side|roof|underside|interior';

  for (const line of blockText.split('\n')) {
    const t = line.trim();

    // PART: name | iv:X | z:Y | ph:Z  (ph optional)
    const pm = t.match(
      new RegExp(
        `^PART:\\s+(.+?)\\s*\\|\\s*iv:(true|false|na|missing)\\s*(?:\\|\\s*sev:(SEVERE|MODERATE|MINOR|-)\\s*)?\\|\\s*z:(${ZONES})(?:\\s*\\|\\s*ph:(low|mid|high))?(?:\\s*\\|\\s*inst:([1-4]))?(?:\\s*\\|\\s*pos:(driver|passenger|curtain-left|curtain-right|unknown))?\\s*$`,
        'i'
      )
    );
    if (pm) {
      const [, rawId, ivRaw, sevRaw, zone, phRaw, instRaw, posRaw] = pm;
      const panelId  = rawId.trim();
      const partName = PANEL_DISPLAY[panelId] ?? panelId;
      costedParts.push({
        panelId,
        partName,
        zone,
        independentlyVisible: ivRaw === 'true' ? true : ivRaw === 'false' ? false : ivRaw.toLowerCase() === 'missing' ? 'missing' : null,
        severity:             (sevRaw && sevRaw !== '-') ? sevRaw.toUpperCase() : null,
        partHeight:           phRaw || null,
        // batch 107 task 3 — AIRBAG only; null on every other panel. This is a BAG position, never a
        // vehicle side for damage, so the side-scrub discipline does not apply to it.
        srsPosition:          posRaw ? posRaw.toLowerCase() : null,
        // batch 118 task 1 — which instance, when a photo shows more than one of this part (inst:1..4).
        instance:             instRaw ? Number(instRaw) : null,
      });
      continue;
    }

    // FLAG: name | z:Y | weight:W :: reason  (reason is everything after ::, pipe-safe)
    const fm = t.match(
      new RegExp(
        `^FLAG:\\s+(.+?)\\s*\\|\\s*z:(${ZONES})\\s*\\|\\s*weight:(low|medium|high)\\s*::(.+)$`,
        'i'
      )
    );
    if (fm) {
      const [, rawId, zone, weight, reason] = fm;
      const panelId  = rawId.trim();
      const partName = PANEL_DISPLAY[panelId] ?? panelId;
      flaggedParts.push({ panelId, partName, zone, weight, reason: reason.trim() });
      continue;
    }

    // batch 108 A1 — everything that reached here matched no grammar. It is still DROPPED (nothing
    // below adds it to costedParts or flaggedParts); it is merely no longer dropped in silence.
    // Two exclusions, both "handled, not lost":
    //   - blank lines: the model pads its block; nothing was ever said.
    //   - a WELL-FORMED HV: line: the contract asks for exactly one per photo with three legal
    //     values (:1772, `HV: <visible|absent|na>`). parseHvLines reads it on the separate pass and
    //     returns false for `absent`/`na` BY DESIGN — that is complete handling, not lost evidence.
    //     A MALFORMED HV: line (`HV: yes`) is NOT excluded: the sticker observation was intended and
    //     did not register, which is exactly the loss this array exists to surface.
    if (!t) continue;
    if (HV_LINE_LEGAL.test(t)) continue;
    unmatched.push(t);
  }

  return { costedParts, flaggedParts, unmatched };
}

// The three HV values the per-view contract admits (:1772 — `HV: <visible|absent|na>`). Used ONLY by
// parsePartVerdicts's A1 unmatched-line test, to tell a legitimate HV emission from a malformed one.
// It does NOT widen parseHvLines: hvLabelSeen still fires on `visible` alone, unchanged.
const HV_LINE_LEGAL = /^HV:\s*(?:visible|absent|na)\s*$/i;

// Returns true if any line in the per-view output is "HV: visible".
// Distinct from parsePartVerdicts — HV: lines have a different prefix and are not PART: records.
function parseHvLines(blockText) {
  if (!blockText) return false;
  for (const line of blockText.split('\n')) {
    if (/^HV:\s*visible\s*$/i.test(line.trim())) return true;
  }
  return false;
}

// isLampLine / reconcileParts / sumPartsRealistic / normName / the visibility
// gate live in lib/parts.mjs (CB7 fix, 12 Jun 2026) so the regression harness
// imports the literal shipped functions.

function renderParts(parts) {
  // Three cost columns: OEM | S/H | Repair cost. A row populates EITHER OEM+S/H (replace) OR
  // Repair cost (repair / labour / non-part), NEVER both. Position only — the summed figure is
  // (used ?? oem), exactly as sumPartsRealistic reads it; no value is recomputed here.
  const fmt = v => v != null ? `£${v}` : '—';
  return parts.map((p, i) => {
    const isReplace  = (p.action || '').toLowerCase() === 'replace';
    const oemCell    = isReplace ? fmt(p.oem)            : '—';
    const shCell     = isReplace ? fmt(p.used)           : '—';
    const repairCell = isReplace ? '—'                   : fmt(p.used ?? p.oem);
    return `${i + 1}. ${p.name} | ${p.action} | ${oemCell} | ${shCell} | ${repairCell}`;
  }).join('\n');
}

const EXIT_BAND_STEPS = ['lower', 'mid-low', 'mid', 'mid-high', 'upper'];

const EXIT_BAND_PCT = {
  s: { lower: 70, 'mid-low': 72.5, mid: 75, 'mid-high': 77.5, upper: 80 },
  n: { lower: 80, 'mid-low': 82.5, mid: 85, 'mid-high': 87.5, upper: 90 },
};

function parseExitBandStep(text) {
  if (!text) return null;
  const first = text.trim().split(/\s+/)[0].toLowerCase().replace(/[^a-z-]/g, '');
  return EXIT_BAND_STEPS.includes(first) ? first : null;
}

// ── Cat A / Cat B hard stop (code backstop — batch 71 FIX 1) ──────────────────────────────────
// Safety/compliance gate, not a quality tweak. Category A (scrap — must be crushed, no V5C reissued)
// and Category B (break — shell crushed, licensed dismantlers only, bolt-on parts only) can never
// return to the road as a repairable vehicle. assessmentEngine.js §241/243 instructs the MODEL to
// refuse a repair estimate and whole-vehicle exit valuation — but that is the model choosing to obey
// a prompt, and computeExitFromBand below treats an unknown band (INCLUDING A/B) as Cat S, so absent
// this gate the engine WOULD price one. This reads the recorded category only (enrichedVd.category),
// post-perception, and enforces the refusal regardless of what the model produced.
const CAT_AB_STOP = {
  a: 'Category A — scrap only. This vehicle must be crushed entirely and cannot legally return to the road; no V5C is reissued. It is not a repair or resale prospect, so no repair estimate or exit valuation is produced.',
  b: 'Category B — break/dismantle only. The bodyshell must be crushed and only bolt-on parts may be reused; it may be sold solely to licensed dismantlers. It is not a repairable vehicle, so no repair estimate or whole-vehicle exit valuation is produced.',
};
// Returns 'a' | 'b' | null from the recorded category. Null category never fires (catLetter → null).
function catABHardStopLetter(categoryStr) {
  const c = catLetter(categoryStr || '');
  return (c === 'a' || c === 'b') ? c : null;
}

export function computeExitFromBand(tradeLow, categoryStr, bandText) {
  const cat = catLetter(categoryStr || '');
  const band = cat === 'n' ? 'n' : 's'; // unknown → Cat S (conservative)
  const rawStep = parseExitBandStep(bandText);
  if (!rawStep) {
    console.warn(`[EXIT BAND] unexpected value="${(bandText || '').slice(0, 80)}" defaulted to mid`);
  }
  const step = rawStep ?? 'mid';
  const pct  = EXIT_BAND_PCT[band][step];
  const exit = Math.round(tradeLow * pct / 100);
  if (exit >= tradeLow) {
    console.warn(`[EXIT BAND] sanity fail: exit £${exit} >= trade_low £${tradeLow}`);
  }
  return { exit, band, step, pct };
}

const HAMMER_LADDER_LOW_PCT  = 0.10;
const HAMMER_LADDER_HIGH_PCT = 0.50;
const HAMMER_LADDER_ROWS     = 6;

function buildHammerLadder(exitValue) {
  const low  = exitValue * HAMMER_LADDER_LOW_PCT;
  const high = exitValue * HAMMER_LADDER_HIGH_PCT;
  const step = (high - low) / (HAMMER_LADDER_ROWS - 1);

  const inc = exitValue < 3000  ?  50
            : exitValue < 10000 ? 100
            : exitValue < 25000 ? 250
            :                     500;

  const raw = Array.from({ length: HAMMER_LADDER_ROWS }, (_, i) => low + i * step);
  const rounded = raw.map(v => Math.round(v / inc) * inc);

  // Ensure strict ascending order after rounding (nudge any collision up one increment)
  for (let i = 1; i < rounded.length; i++) {
    if (rounded[i] <= rounded[i - 1]) rounded[i] = rounded[i - 1] + inc;
  }
  return rounded;
}

// ── SalvageGuide market cross-check (Bid Predictor) ──────────────────────────
// One Auto SalvageGuide is a LABELLED, independent market reference shown ALONGSIDE the engine's
// own figures. It NEVER feeds the exit value or the margin maths — Brego/Cazana own the repaired-
// retail/exit value; the engine owns the hammer judgement. The divergence flag fires when the
// engine's break-even hammer sits outside SalvageGuide's predicted bid range by more than this
// fraction. Tunable.
const SALVAGEGUIDE_DIVERGENCE_PCT = 0.15;

// The engine's single implied "predicted hammer" for the cross-check = the break-even hammer:
// where the margin ladder crosses £0 (the most you could pay at hammer and still not lose money).
// Linear-interpolated between the two bracketing ladder rows; null when the ladder never crosses
// £0 (break-even outside the shown range) → no divergence claim (fail-safe, never a false alarm).
function breakEvenHammer(scenarios) {
  if (!Array.isArray(scenarios)) return null;
  const pts = scenarios.filter(s => Number.isFinite(Number(s?.hammer)) && Number.isFinite(Number(s?.margin)));
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    if ((a.margin >= 0 && b.margin < 0) || (a.margin < 0 && b.margin >= 0)) {
      const t = a.margin / (a.margin - b.margin);
      return Math.round(a.hammer + t * (b.hammer - a.hammer));
    }
  }
  return null;
}

// Airbag deployment is CODE-OWNED from structured signals — the per-view AIRBAG enum
// (authoritative: a SEEN deployed bag) and the Copart listing paste (corroborator + the ONLY
// path to an explicit count/position upgrade). Prose is NOT a source: it wobbles run-to-run
// (VXZ2849 — both front bags deployed, prose underplayed them → the retired CALL2 field read
// all-unknown → £0). The per-view position ban means the enum confirms DEPLOYMENT but not
// COUNT; count (T2/T3) is earned only when the paste explicitly names ≥2 distinct bags.

// Parse the raw Copart paste for airbag deployment + explicit count/position. Null-safe
// (rawCopartPaste is Copart-only, null elsewhere). Count signals are scoped to airbag-context
// sentences so "driver's door" / "passenger seat" cannot be mistaken for a front-pair read.
function analyseAirbagPaste(pasteRaw) {
  const paste = typeof pasteRaw === 'string' ? pasteRaw : '';
  if (!paste) return { deployed: false, intact: false, curtainSide: false, bothFront: false };
  // Copart mashes tokens against adjacent values with NO boundary, on BOTH edges — canaries
  // (real pastes): TRAILING "AIRBAGS DEPLOYED2024" (word→digit; ET24KZJ) and LEADING
  // "View NotesAIRBAGS DEPLOYED" (lowercase→UPPERCASE camelCase join from a DOM copy; FP21YHW).
  // Two-part defence — match against `clean`, never the raw paste:
  //   • `clean` inserts a space at every lowercase→UPPERCASE join, so a leading-mashed airbag
  //     word ("NotesAIRBAGS" → "Notes AIRBAGS") becomes reachable by the leading \b. All-lowercase
  //     runs ("repairbags") are untouched → still blocked by the leading \b (no false positive).
  //   • trailing (?=\b|\d) (not \b) matches a normal boundary OR a following digit, still rejecting
  //     a following LETTER (keeps "undeployed" out).
  // Do NOT mutate rawCopartPaste (immutable) and do NOT pre-clean globally in normaliseLot/
  // parseCopart (wrecks mixed-case values like "EcoBoost"/"McLaren"). If you touch these, re-test
  // BOTH canary strings above.
  const clean = paste.replace(/([a-z])([A-Z])/g, '$1 $2');
  const deployed = /\bair\s?bags?(?=\b|\d)[^.\n]{0,20}\bdeployed(?=\b|\d)|\bdeployed(?=\b|\d)[^.\n]{0,20}\bair\s?bags?(?=\b|\d)/i.test(clean);
  // High-bar explicit "airbags NOT deployed / intact" — the only structured positive-no-deployment
  // signal (the enum never emits an intact vote). Only ever suppresses a flag, never a cost.
  const intact = !deployed && /\bair\s?bags?(?=\b|\d)[^.\n]{0,30}\b(?:not deployed|undeployed|intact|did not deploy|didn'?t deploy)(?=\b|\d)/i.test(clean);
  // Count/position — scoped to airbag-context sentences only.
  const ctxBlob = clean.split(/(?<=[.!?\n])\s+/).filter(s => /\bair\s?bags?(?=\b|\d)|\bsrs(?=\b|\d)/i.test(s)).join(' ');
  const curtainSide = /\bcurtain(?=\b|\d)|\bthorax(?=\b|\d)|seat[\s-]?mounted|\bside(?=\b|\d)[^.\n]{0,12}air\s?bag|air\s?bag[^.\n]{0,12}\bside(?=\b|\d)/i.test(ctxBlob);
  const bothFront   = /\bdriver(?=\b|\d)/i.test(ctxBlob) && /\bpassenger(?=\b|\d)/i.test(ctxBlob);
  return { deployed, intact, curtainSide, bothFront };
}

// Code-owned SRS tier from structured signals. deploymentConfirmedByEnum (per-view AIRBAG enum)
// is authoritative; the paste corroborates deployment and is the ONLY count upgrade. Returns
// { deploymentConfirmed, tier, confident, countResolved, branch }.
//   paste names a curtain/side bag         → T3 confident (count resolved)
//   paste names driver AND passenger       → T2 confident (count resolved)
//   deployment confirmed, count unknown    → T1 CONFIDENT FLOOR (never £0; + inspect-for-extent)
//   no enum signal AND no paste deployment → deploymentConfirmed:false (caller: paste-intact → no
//                                            flag; otherwise the honest "confirm whether deployed"
//                                            defer flag). A bare plural "airbags" is NOT a count —
//                                            never infer T2 from the word being plural.
// batch 107 task 3 — the PERCEPTION-derived positions, unioned across views.
// Copart's descriptor says only "AIRBAGS DEPLOYED" and names no position on ANY lot in the corpus,
// so the paste branches below have NEVER fired: all five airbag lots we hold billed the T1 floor
// while Vincent's own read of the interior frames put four of them at T2/T3 (£300–£700 short each,
// and short is the DANGEROUS direction — a cheaper-looking repair makes the bidder bid MORE).
// ⛔ NEVER count votes. `pvVotesMap.AIRBAG.damaged` counts VIEWS, not BAGS — three photos of one
// driver bag are three damaged votes and ONE bag. Only DISTINCT POSITIONS may raise the tier.
// 'unknown' is deliberately NOT a position: it confirms a bag without placing it, so it can never
// contribute to a count. Two views that both say 'unknown' remain one unplaced bag.
// batch 118 task 1 — ONE VOTE PER PANEL PER PHOTO, however many instances the photo showed.
// The per-view read now writes one line per physical INSTANCE (two headlamps in a front shot, two bags
// in a cabin shot). Every vote consumer downstream — amalgamate, the correspondence/G instance pass,
// pvVotes, the lamp and wheel logic — was built on one row per panel per view, and a second row there
// would be read as a second VOTE (a smashed lamp and an intact lamp in one frame would become a
// "disagree"). So the instance rows are collapsed to ONE vote per panel per view, keeping the WORST
// instance — "is this panel damaged in this photo?", the question that vote has always answered.
// The full instance rows are kept alongside (instanceParts) for the consumers that COUNT instances;
// today that is the SRS position count only. EXPORTED so validate-perview-parse pins the shipped
// function, never a copy.
const INSTANCE_RANK = (cp) => {
  if (cp.independentlyVisible === true) return 10 + ({ SEVERE: 3, MODERATE: 2, MINOR: 1 }[cp.severity] ?? 1);
  if (cp.independentlyVisible === 'missing') return 3;
  if (cp.independentlyVisible === false) return 2;
  return 1;   // na
};
export function collapseInstances(costedParts) {
  const byPanel = new Map();
  for (const cp of costedParts || []) {
    const k = cp?.panelId;
    if (!byPanel.has(k)) byPanel.set(k, []);
    byPanel.get(k).push(cp);
  }
  const votes = [];
  const multi = [];
  for (const [panelId, rows] of byPanel) {
    let kept = rows[0];
    for (const r of rows) if (INSTANCE_RANK(r) > INSTANCE_RANK(kept)) kept = r;   // first wins on a tie
    votes.push(kept);
    if (rows.length > 1) multi.push({ panelId, count: rows.length, kept });
  }
  return { votes, multi };
}

export function srsPositionsFromPerView(perViewCostedParts) {
  const positions = new Set();
  for (const cp of perViewCostedParts || []) {
    if (cp?.panelId !== PANEL.AIRBAG) continue;
    if (cp.independentlyVisible !== true) continue;      // a bag we did not actually see
    const p = cp.srsPosition;
    if (p && p !== 'unknown') positions.add(p);
  }
  return positions;
}

export function srsTierFromSignals(deploymentConfirmedByEnum, paste, srsPositions = new Set()) {
  const deploymentConfirmed = Boolean(deploymentConfirmedByEnum) || paste.deployed;
  if (!deploymentConfirmed) return { deploymentConfirmed: false, tier: null, confident: false, countResolved: false, branch: 'no-deployment-signal' };
  const pos = srsPositions instanceof Set ? srsPositions : new Set(srsPositions || []);
  const curtain = [...pos].some(p => p.startsWith('curtain'));
  const front   = ['driver', 'passenger'].filter(p => pos.has(p));
  // PERCEPTION FIRST — it is an observation of the car; the paste is a vendor descriptor.
  if (curtain)          return { deploymentConfirmed: true, tier: 3, confident: true, countResolved: true, positions: [...pos], branch: 'perview-curtain→T3' };
  if (front.length >= 2) return { deploymentConfirmed: true, tier: 2, confident: true, countResolved: true, positions: [...pos], branch: 'perview-both-front→T2' };
  // Paste retained as a corroborating fallback — it has never fired on the corpus, but a vendor who
  // DOES name a position should still be heard when perception placed nothing.
  if (paste.curtainSide) return { deploymentConfirmed: true, tier: 3, confident: true, countResolved: true, positions: [...pos], branch: 'paste-curtain/side→T3' };
  if (paste.bothFront)   return { deploymentConfirmed: true, tier: 2, confident: true, countResolved: true, positions: [...pos], branch: 'paste-both-front→T2' };
  // Floor. Vincent, 9 Sep, REJECTING a move to T2 here: occupant detection suppresses the passenger
  // bag on an empty seat, and salvage lots are disproportionately single-occupant — so "both front
  // always fire" cannot be assumed. Adding cost on an assumption is the mirror of the rule already
  // ruled twice. The floor stays T1; the READ is the fix. The buyer is told the limit either way
  // (the HIGH flag paired with this branch names driver/passenger/curtain as the open question).
  return { deploymentConfirmed: true, tier: 1, confident: true, countResolved: false, positions: [...pos], branch: 'deployment-confirmed-count-unresolved→T1-floor' };
}

// Thrown by runAssessment when too many model calls exhausted their 529 retries (single-instance
// call lost, or 3+ per-view calls lost). The route's envelope catches it to reset session status,
// refund, and return 503 — the old inline 529-abort path, now surfaced from the pure pipeline.
class AssessmentOverloadedError extends Error {
  constructor(reason) { super(`assessment overloaded: ${reason}`); this.name = 'AssessmentOverloadedError'; this.reason = reason; }
}

export async function GET(request) {
  const _routeT0 = Date.now();   // batch 252 A2: _runFacts.routeMs (Stripe check + image fetch + pipeline)
  console.log(`[DEPLOY] sha=${process.env.VERCEL_GIT_COMMIT_SHA || 'n/a'} dep=${process.env.VERCEL_DEPLOYMENT_ID || 'n/a'} url=${process.env.VERCEL_URL || 'n/a'} env=${process.env.VERCEL_ENV || 'n/a'}`);
  const { searchParams } = new URL(request.url);
  const stripeSessionId = searchParams.get('session_id');
  const salvageId = searchParams.get('salvage_id');
  const promoToken = searchParams.get('promo_token');

  // Captured at Stripe verification; used for abort-refund if 529s exhaust all retries.
  // Only set for non-promo sessions (promo has no charge to refund).
  let paymentIntentId = null;
  let chargeAmount    = null;

  if (!salvageId || (!stripeSessionId && !promoToken)) {
    return NextResponse.json({ error: 'Missing parameters' }, { status: 400 });
  }

  const supabase = getSupabase();
  // batch 270 2: the row a run was claimed for (set right after the paid claim / the promo claim's read). The generic catch
  // uses it to put a failed RE-RUN of a delivered report back (restoreDeliveredReport); null before the claim.
  let _runRow = null;
  // batch 270 2: the ONE guarded restore write (lib/runLifecycle.mjs restoreDeliveredReport owns the patch): filtered on the
  // expected status AND assessment IS NULL, so it can never write over a report or a newer run.
  const _claimRestore = async (patch, fromStatus = 'processing') => {
    const { data, error } = await supabase.from('salvage_sessions').update(patch)
      .eq('id', salvageId).eq('status', fromStatus).is('assessment', null).select('id');
    if (error) console.error(`[RERUN RESTORE] write failed salvageId=${salvageId} error=${JSON.stringify(error)}`);
    return Array.isArray(data) && data.length > 0;
  };
  // null = not a re-run with a delivered report to put back (the exit keeps its own path); else the NextResponse to send.
  const _restoreRerun = async (row, cause, fromStatus = 'processing') => {
    if (!row || !isDeliveredRerun(row)) return null;
    const r = await restoreDeliveredReport({ row, cause, claimRestore: _claimRestore, fromStatus, salvageId });
    return r ? NextResponse.json(r.body, { status: r.http }) : null;
  };
  // batch 271 2 (BATCH 270 flag 3): a re-run that was started but never submitted (lib/rerunSnapshot.mjs isAbandonedRerun) gets
  // its report back BEFORE any claim — no 'processing' write, no model call, no refund — instead of a new assessment on the
  // original photos the buyer did not ask for. The re-run is given back. Filter: status 'pending', assessment IS NULL.
  const _restoreAbandoned = async (row) => {
    if (!isAbandonedRerun(row)) return null;
    console.warn(`[RERUN ABANDONED] salvageId=${salvageId} — re-run started but never submitted; report put back, no run`);
    return _restoreRerun(row, RERUN_ABANDONED_CAUSE, 'pending');
  };

  try {
    // CB4 / batch 252 A1+B: whether a 'processing' row is a dead run is decided by lib/runLifecycle.mjs isRunDead — the
    // run's own start stamp (vehicle_details._runProgress.startedAt) + 900 s (maxDuration 800 + margin), or created_at +
    // 1800 s for a row without a stamp. A dead run is settled once by settleDeadRun: paid → refunded (idempotent helper),
    // promo/free → reset to promo_redeemed so the same session runs again. Both guards below use it.
    const _sha = process.env.VERCEL_GIT_COMMIT_SHA || 'n/a';
    const _settleDead = (row, promo, cause) => settleDeadRun({
      row, promo, salvageId, paymentIntentId, chargeAmount, cause,   // batch 267 1b: cause undefined → 'run-died'
      claimRestore: _claimRestore,   // batch 270 2: a dead / photo-failed re-run of a delivered report is put back whole
      stripe: promo ? null : new Stripe(process.env.STRIPE_SECRET_KEY),
      // batch 260 2: the flip writes its vehicle_details patch (the settle lock, or a no-money marker) in the SAME update.
      // batch 269 2: `cols` — only rerun_count may ride the flip (a photo-failed re-run gives the free re-run back); the update
      // never names assessment / prior_assessment, so a delivered report cannot be touched by a settle.
      claimDead: async (next, patch = {}, cols = {}) => {
        const extra = Number.isInteger(cols?.rerun_count) ? { rerun_count: cols.rerun_count } : {};
        const { data } = await supabase.from('salvage_sessions').update({ status: next, vehicle_details: { ...(row.vehicle_details || {}), ...patch }, ...extra })
          .eq('id', salvageId).eq('status', 'processing').is('assessment', null).select('id');
        return Array.isArray(data) && data.length > 0;
      },
      // batch 260 2: the final mark lands only on the row this request locked (status 'failed' + its own _settling token), so it
      // can never write over a newer run. A null field removes the key (releases the lock).
      markRow: async (fields, token) => {
        const merged = { ...(row.vehicle_details || {}), ...fields };
        for (const k of Object.keys(merged)) if (merged[k] === null) delete merged[k];
        const { data, error } = await supabase.from('salvage_sessions').update({ vehicle_details: merged })
          .eq('id', salvageId).eq('status', 'failed').eq('vehicle_details->_settling->>token', String(token)).select('id');
        if (error) throw new Error(JSON.stringify(error));
        if (!Array.isArray(data) || data.length === 0) throw new Error('settle lock no longer held — row not marked');
      },
      reread: async () => (await supabase.from('salvage_sessions').select('status, assessment, vehicle_details').eq('id', salvageId).single()).data,
      alert: sendOpsAlert,
    });

    // batch 263 1: the token row is read ONCE here and is visible to the promo claim below (batch 260 5 read it from a
    // second block where `tokenCheck` was out of scope — every promo / free-report run threw a ReferenceError).
    let tokenCheck = null;
    if (promoToken) {
      ({ data: tokenCheck } = await supabase
        .from('salvage_sessions')
        .select('vehicle_details, status, assessment, prior_assessment, rerun_count, market, created_at, images_purged_at')   // batch 271 2: + what isAbandonedRerun / the restore read
        .eq('id', salvageId)
        .single());
      if (!tokenCheck || tokenCheck.vehicle_details?.promoToken !== promoToken) {
        return NextResponse.json({ error: 'Invalid promo token' }, { status: 403 });
      }
    } else {
      const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
      const stripeSession = await stripe.checkout.sessions.retrieve(stripeSessionId);
      if (stripeSession.payment_status !== 'paid') {
        return NextResponse.json({ error: 'Payment not confirmed' }, { status: 402 });
      }
      // Bind the paid session to THIS salvage session (C§2). Without this, a paid session for salvage A
      // could drive an assessment of salvage B — the promo branch above already binds promoToken, and
      // the vehicle product binds the paid VRM (vehicle/route.js). checkout writes metadata.salvage_id
      // (checkout:145); require it to match, so paymentIntentId/chargeAmount below (and the auto-refund
      // path that reads chargeAmount) are the RIGHT payment for this lot.
      if (stripeSession.metadata?.salvage_id !== salvageId) {
        return NextResponse.json({ error: 'Payment does not match this assessment' }, { status: 403 });
      }
      paymentIntentId = stripeSession.payment_intent || null;
      chargeAmount    = stripeSession.amount_total   || null;
    }

    if (promoToken) {
      // batch 271 2: an abandoned re-run is put back before the promo claim below can turn it into a run.
      const _abandoned = await _restoreAbandoned(tokenCheck);
      if (_abandoned) return _abandoned;
      // batch 260 5: the promo run-start stamp is written IN the claim (same update), so no moment exists where a 'processing'
      // promo row carries an earlier run's _runProgress.startedAt (isRunDead would call a live run dead). The claim's
      // vehicle_details are the row's own (read by tokenCheck above), dead-run markers cleared (batch 260 3).
      const _promoVd = { ...clearRunMarkers(tokenCheck.vehicle_details), _runProgress: runStartStamp(_sha) };
      const { data: claimed } = await supabase
        .from('salvage_sessions')
        .update({ status: 'processing', vehicle_details: _promoVd })
        .eq('id', salvageId)
        .in('status', ['promo_redeemed', 'pending'])
        .select('id');

      if (!claimed?.length) {
        const { data: current } = await supabase
          .from('salvage_sessions')
          .select('status, assessment, vehicle_details, market, rerun_count, created_at, prior_assessment, images_purged_at')
          .eq('id', salvageId)
          .single();
        if (current?.assessment) {
          const vd = current.vehicle_details || {};
          return NextResponse.json({
            assessment: forBuyer(current.assessment),
            vehicleDetails: vd,
            market: current.market,
            rerunCount: current.rerun_count ?? 0,
            photosExpired: isPastPhotoWindow(current),   // batch 271 1
            bregoData: vd.bregoValuation ?? null,
          });
        }
        // CB4: stale-lock recovery for promo path. CE: promo-aware reset — the token stays retryable (the claim accepts
        // 'promo_redeemed'). batch 252 B1: settleDeadRun resets it and the buyer is told the free report was not used.
        if (isRunDead(current)) {
          const settled = await _settleDead(current, true);
          return NextResponse.json(settled.body, { status: settled.http });
        }
        return NextResponse.json({ error: 'Assessment already in progress' }, { status: 409 });
      }
    }

    // Check for cached assessment first (without fetching images)
    // NOTE: zero One Auto calls here — salvageHistory is stored in vehicle_details
    // on the initial assess run and read back verbatim.
    const { data: check } = await supabase
      .from('salvage_sessions')
      .select('status, vehicle_details, market, assessment, rerun_count, stripe_session_id, created_at, prior_assessment, images_purged_at')
      .eq('id', salvageId)
      .single();

    if (check?.assessment) {
      if (stripeSessionId && !check.stripe_session_id && !promoToken) {
        const { error: recoveryWriteError } = await supabase
          .from('salvage_sessions')
          .update({ stripe_session_id: stripeSessionId })
          .eq('id', salvageId);
        if (recoveryWriteError) {
          console.error(`[STRIPE SESSION WRITE FAILED] salvageId=${salvageId} error=${JSON.stringify(recoveryWriteError)}`);
        }
      }
      const vd = check.vehicle_details || {};
      return NextResponse.json({
        assessment: forBuyer(check.assessment),
        vehicleDetails: vd,
        market: check.market,
        rerunCount: check.rerun_count ?? 0,
        photosExpired: isPastPhotoWindow(check),   // batch 271 1
        bregoData: vd.bregoValuation ?? null,
      });
    }

    // batch 271 2: an abandoned re-run (paid) is put back here — after the stored-report return, before any claim.
    {
      const _abandoned = await _restoreAbandoned(check);
      if (_abandoned) return _abandoned;
    }

    // CB4: stale-lock recovery — hard Vercel kills (maxDuration, 800 s since batch 252) bypass catch,
    // leaving status='processing' permanently. Caught exceptions use the catch block
    // to reset to 'failed'; this handles the uncaught hard-kill case only.
    // CE: promo sessions are identified from the row (vehicle_details.promoToken)
    // rather than the request parameter, so the guard is correct even in the
    // cross-contamination edge case (Stripe session_id presented with a promo
    // salvage_id). Promo sessions that just claimed also land here with
    // status='processing'; the row-level exclusion prevents the main guard from
    // 409ing them or overwriting the inner block's promo-aware stale reset.
    // Promo hard-kills are handled entirely by the inner block's CB4 guard;
    // this path is non-promo only. The inner promo guard is promo-scope by
    // definition (it sits inside the if (promoToken) verification block).
    if (check?.status === 'processing' && !check?.assessment && !check.vehicle_details?.promoToken) {
      // batch 252 B1: a paid run found dead is refunded once (settleDeadRun → refundSalvageCharge), the row is marked
      // (_refunded: reason 'run died' + the _runProgress phase), and the buyer is told. A free re-run of a delivered
      // report is not refunded. After a refund the batch 140 block below refuses any further run (a new purchase).
      if (isRunDead(check)) {
        const settled = await _settleDead(check, false);
        return NextResponse.json(settled.body, { status: settled.http });
      }
      // Live processing session (within window) — return 409
      return NextResponse.json({ error: 'Assessment already in progress' }, { status: 409 });
    }

    // batch 260 2: a dead paid run is being settled (refund in flight) — no new run starts until the settle lock is released.
    // Same reply as a live run: the page polls, and the status route reports the outcome once the refund attempt has finished.
    if (!check?.assessment && isSettling(check)) {
      console.warn(`[RUN SETTLING] salvageId=${salvageId} — settle lock held since ${check.vehicle_details?._settling?.at}; run refused`);
      return NextResponse.json({ error: 'Assessment already in progress' }, { status: 409 });
    }

    // batch 140 W4 (Vincent: "yes block."): a salvage charge that has been refunded — by the failed-save path, the 529 abort,
    // or by hand — never runs an assessment again. Refused HERE, server-side (not only a hidden retry button): after a stored
    // report would have been returned, before any image fetch, processing claim or model call. Stripe's refunds list is the
    // record (the same one the idempotent refund helper reads), so no new DB field is needed. If Stripe cannot be read the
    // run is ALLOWED and logged — a paying customer is never blocked by a failed check. Promo / free sessions carry no charge.
    if (!promoToken && paymentIntentId && chargeAmount) {
      const refundCheck = await chargeRefunded(new Stripe(process.env.STRIPE_SECRET_KEY), paymentIntentId, chargeAmount);
      if (refundCheck.refunded) {
        console.warn(`[REFUNDED SESSION] salvageId=${salvageId} paymentIntentId=${paymentIntentId} refunded=${refundCheck.refundedAmount} of ${chargeAmount} — assessment refused: a refunded charge never runs again`);
        return NextResponse.json({ refunded: true, error: REFUNDED_SESSION_MESSAGE }, { status: 409 });
      }
      if (refundCheck.error) {
        console.error(`[REFUND CHECK FAILED] salvageId=${salvageId} paymentIntentId=${paymentIntentId} error=${JSON.stringify(refundCheck.error)} — run allowed`);
      }
    }

    // Need to run assessment — fetch full session including images
    const { data: session, error: fetchError } = await supabase
      .from('salvage_sessions')
      .select('*')
      .eq('id', salvageId)
      .single();

    if (fetchError || !session) {
      return NextResponse.json({ error: 'Session not found' }, { status: 404 });
    }

    // Photos are kept 24 hours (batch 42); the ROW survives, so absence no longer signals expiry —
    // images_purged_at does. Return the honest 410 on that POSITIVE fact, BEFORE any image fetch, so
    // the customer never reaches fetchImagesFromStorage's partial-set throw for an expired assessment.
    if (session.images_purged_at) {
      // batch 270 2: a re-run of a delivered report refused here (before any claim — the row is still as rerun-submit left it)
      // gets its report back. Filter = the row's own status, assessment IS NULL.
      const _restored = await _restoreRerun(session, 'photos-expired', session.status);
      if (_restored) return _restored;
      return NextResponse.json(
        { error: 'The photos for this assessment have expired — they are kept for 24 hours. Please start a new assessment.', expired: true },
        { status: 410 }
      );
    }

    // batch 252 A3: the run-start stamp. Paid: written in the SAME update that claims 'processing', so a paid processing row
    // always carries its start (the dead-run window counts from it). batch 260 5: promo too — its claim above wrote the stamp in
    // the same update, so `session` (read after that claim) already carries it and nothing is written here.
    // batch 260 3: the new run's vehicle_details carry no dead-run marker from an earlier attempt (clearRunMarkers, the one owner).
    session.vehicle_details = promoToken
      ? clearRunMarkers(session.vehicle_details)
      : { ...clearRunMarkers(session.vehicle_details), _runProgress: runStartStamp(_sha) };
    if (!promoToken) {
      const sessionUpdate = { status: 'processing', vehicle_details: session.vehicle_details };
      if (stripeSessionId) sessionUpdate.stripe_session_id = stripeSessionId;
      const { error: sessionWriteError } = await supabase.from('salvage_sessions').update(sessionUpdate).eq('id', salvageId);
      if (sessionWriteError) {
        console.error(`[STRIPE SESSION WRITE FAILED] salvageId=${salvageId} error=${JSON.stringify(sessionWriteError)}`);
      }
    }
    _runRow = session;   // batch 270 2: claimed ('processing') from here on

    const vd = session.vehicle_details || {};
    const market = session.market || 'GB';
    const roiTier = vd.roiTier || 'roi_free';

    // Fetch images once; feed Haiku, Opus, and lamp detection from the same array.
    // Fails loudly if any image is missing — a partial set degrades the assessment invisibly.
    let images;
    try {
      if (session.image_paths?.length) {
        images = await fetchImagesFromStorage(supabase, session.image_paths);
      } else if (session.images?.length) {
        images = session.images; // legacy sessions stored base64 directly
      } else {
        const _restored = await _restoreRerun(session, 'no-photos');   // batch 270 2
        if (_restored) return _restored;
        return NextResponse.json({ error: 'No images found for this session' }, { status: 400 });
      }
    } catch (imgErr) {
      // fetchImagesFromStorage throws rather than assess a partial set. batch 267 1b (Vincent, 10 Dec — BATCH 265 flag): this
      // runs AFTER the 'processing' claim, so the old 410 "photos have expired … start a new assessment" left a paid row
      // 'processing' with the charge kept until a later request found it dead. The run is settled HERE, at once, by the one
      // settle owner (settleDeadRun, cause 'photos-failed'): paid → refunded (or the refund-failed words + the per-salvage ops
      // alert), promo/free → reset to promo_redeemed with the free report restored. No model call has been made.
      // An expired set never reaches here: images_purged_at answers 410 before the claim (above).
      console.warn(`[ASSESS] image fetch failed after the claim — settling (photos-failed): ${imgErr.message}`);
      const settled = await _settleDead(session, !!promoToken, 'photos-failed');
      return NextResponse.json(settled.body, { status: settled.http });
    }

    // === Pure assessment pipeline (extracted for the replay harness — Cowork §7/§8). The route
    // keeps the Stripe/persistence envelope; runAssessment computes the assessment from
    // (images + vehicle_details + market) with no DB writes, no Stripe, and no One-Auto billing of
    // its own (One Auto flows through withOneAutoCache, which the harness overrides). The body below
    // is unchanged — only wrapped — so the prod path stays byte-identical. ===
    // batch 252 A3: _runProgress at phase boundaries (lib/runFacts.mjs markPhase {stamp:true} → onPhase). Writes are chained
    // (never out of order), filtered on status 'processing' (a late write can never touch a saved row), drained before the
    // final save, and a failed write is logged — never thrown. `assessment` stays null until the final save.
    const _baseVd = session.vehicle_details;
    let _progressChain = Promise.resolve();
    const _writeProgress = (phase, ms) => {
      const stamp = { ...(_baseVd._runProgress || {}), phase, ms };
      _progressChain = _progressChain.then(async () => {
        try {
          const { error } = await supabase.from('salvage_sessions').update({ vehicle_details: { ..._baseVd, _runProgress: stamp } })
            .eq('id', salvageId).eq('status', 'processing');
          if (error) console.error(`[RUN PROGRESS] write failed phase=${phase} error=${JSON.stringify(error)}`);
        } catch (err) { console.error(`[RUN PROGRESS] write threw phase=${phase}: ${err?.message || err}`); }
      });
    };
    const _facts = newRunFacts({ sha: _sha, onPhase: _writeProgress });   // batch 252 A2
    let assessment, enrichedVd;
    try {
      ({ assessment, enrichedVd } = await runAssessment({ images, vd, market, roiTier, facts: _facts }));
    } catch (pipelineErr) {
      if (!(pipelineErr instanceof AssessmentOverloadedError)) throw pipelineErr;
      // batch 270 2: a re-run of a delivered report is put back whole — no refund (the report was delivered).
      const _restored = await _restoreRerun(session, 'overloaded');
      if (_restored) return _restored;
      // 529 overloaded — reset session status (as the generic catch would), refund, return 503.
      if (promoToken) {
        await supabase.from('salvage_sessions').update({ status: 'promo_redeemed' }).eq('id', salvageId).eq('status', 'processing');
      } else {
        await supabase.from('salvage_sessions').update({ status: 'failed' }).eq('id', salvageId).eq('status', 'processing');
      }
      let refundStatus = 'no_charge';
      let abortMessage = "Our servers are experiencing high demand right now and your assessment couldn't be completed. Please try again in a few minutes.";
      if (!promoToken && paymentIntentId == null) {
        // Charged session but paymentIntentId not captured — manual reconciliation needed
        refundStatus = 'refund_failed';
        abortMessage = "Our servers are experiencing high demand right now and your assessment couldn't be completed. We were unable to process your refund automatically — please contact support@motorquoter.app and we'll refund you straight away.";
      } else if (paymentIntentId && chargeAmount) {
        // batch 138 item 3: the 529 abort and the failed-save path share ONE idempotent refund helper — a charge already
        // refunded (by either path) is never refunded again. Buyer messages below are unchanged.
        const refund = await refundSalvageCharge(new Stripe(process.env.STRIPE_SECRET_KEY), { paymentIntentId, chargeAmount, salvageId, reason: 'overloaded' });
        if (refund.status === 'refunded') {
          console.log(`[529 ABORT] refund issued refundId=${refund.refundId} idempotent=${refund.idempotent} paymentIntentId=${paymentIntentId} amount=${chargeAmount}`);
          refundStatus = 'refunded';
          // batch 140 W4: "Please try again in a few minutes." removed — a refunded session can no longer run (the screen adds
          // "A new assessment is a new purchase." and a New Assessment button instead of Try Again).
          abortMessage = "Our servers are experiencing high demand right now and your assessment couldn't be completed. Your payment has been automatically refunded and should return to your account within a few working days.";
        } else {
          console.error(`[529 ABORT] refund FAILED paymentIntentId=${paymentIntentId}`, refund.error);
          refundStatus = 'refund_failed';
          abortMessage = `Our servers are experiencing high demand right now and your assessment couldn't be completed. We were unable to process your refund automatically — please contact support@motorquoter.app and we'll refund you straight away. (Reference: ${paymentIntentId}).`;
        }
      }
      return NextResponse.json({
        aborted: true,
        reason: 'overloaded',
        refundStatus,
        message: abortMessage,
      }, { status: 503 });
    }

    // Render hint (Commit 4): copy the session's payment_kind onto the assessment so both surfaces
    // (web + PDF) can mark a free_report without a second query. Source of truth stays
    // salvage_sessions.payment_kind; this is a denormalised copy, like the other assessment._ stamps.
    assessment._payment_kind = session.payment_kind ?? null;
    // batch 136 D1: every One Auto call's record (status / error body / duration / attempts / cache outcome) is stored on
    // the session — on vehicle_details (enrichedVd._oneAutoCalls) and on the assessment the report reads.
    assessment._oneAutoCalls = enrichedVd._oneAutoCalls ?? [];

    // batch 136 task E: the final save is CHECKED. Before this batch its result was never read — a failed write still
    // returned the report, so the buyer saw a report that was never stored (and a re-run or reload would find none).
    // A failed save is loud and throws into the catch below: status reset (promo → promo_redeemed, else failed) and a
    // 500 — the report is NOT returned.
    // batch 252 A2/A3: drain the progress writes, then stamp _runFacts (stored, never shown) and the final _runProgress.
    await _progressChain;
    assessment._runFacts = summariseRunFacts(_facts, { photos: images.length, routeMs: Date.now() - _routeT0 });
    enrichedVd._runProgress = { ...(_baseVd._runProgress || {}), phase: 'saved', ms: assessment._runFacts.runMs ?? null };
    const saved = await saveAssessedSession(supabase, salvageId, { status: 'assessed', assessment, vehicle_details: enrichedVd });
    if (!saved.ok) {
      console.error(`[ASSESSMENT SAVE FAILED] salvageId=${salvageId} rows=${saved.rows} error=${JSON.stringify(saved.error)} — the report was NOT stored and is NOT returned to the buyer`);
      // batch 138 item 3 (Vincent, 15 Sep: yes): a PAID report that failed to save is refunded automatically — the same
      // idempotent helper the 529 abort uses (never refunds a charge twice) — and the buyer is told so (approved wording,
      // lib/salvageRefund.mjs). Promo / free report: nothing was charged → no refund; throw into the catch below exactly
      // as before (status reset to promo_redeemed, "Assessment failed").
      // batch 270 2: a re-run of a delivered report is put back whole first — no refund (the report was delivered).
      const _restored = await _restoreRerun(session, 'save-failed');
      if (_restored) return _restored;
      const outcome = await settleFailedSave({
        promoToken, salvageId, paymentIntentId, chargeAmount,
        stripe: promoToken ? null : new Stripe(process.env.STRIPE_SECRET_KEY),
        resetStatus: () => supabase.from('salvage_sessions').update({ status: 'failed' }).eq('id', salvageId).eq('status', 'processing'),
      });
      if (outcome.generic) throw new Error('Assessment failed');
      return NextResponse.json({ error: outcome.message, refundStatus: outcome.refundStatus }, { status: 500 });
    }

    return NextResponse.json({ assessment: forBuyer(assessment), vehicleDetails: enrichedVd, market, rerunCount: 0, photosExpired: isPastPhotoWindow(session), bregoData: enrichedVd.bregoValuation ?? null });

  } catch (err) {
    console.error('Salvage assess error:', err);
    // batch 270 2: a re-run of a delivered report that threw after its claim is put back whole (no refund, none was made here).
    if (_runRow) {
      try {
        const _restored = await _restoreRerun(_runRow, 'error');
        if (_restored) return _restored;
      } catch (restoreErr) { console.error(`[RERUN RESTORE] threw in the catch: ${restoreErr?.message || restoreErr}`); }
    }
    if (promoToken) {
      // Promo: reset to promo_redeemed so the token remains usable for a retry.
      await supabase
        .from('salvage_sessions')
        .update({ status: 'promo_redeemed' })
        .eq('id', salvageId)
        .eq('status', 'processing');
    } else {
      // Non-promo: reset to 'failed' so the client can retry without hitting the
      // CB4 staleness window. Hard kills (maxDuration) bypass this catch and still
      // need CB4 as a backstop — they leave the session 'processing' until detected stale.
      await supabase
        .from('salvage_sessions')
        .update({ status: 'failed' })
        .eq('id', salvageId)
        .eq('status', 'processing');
    }
    return NextResponse.json({ error: err.message || 'Assessment failed' }, { status: 500 });
  }
}

// ============================================================================================
// runAssessment — the pure assessment pipeline. No Stripe, no DB writes, no One-Auto billing of its
// own; the paid One Auto calls flow through withOneAutoCache (which the replay harness overrides
// with stored fixtures). Shared by the GET route above and scripts/replay.mjs. Returns
// { assessment, enrichedVd }. Interior throws propagate to the route's catch (status reset);
// AssessmentOverloadedError is caught by the route for the 529 refund/503 path. (Cowork §7/§8.)
// ============================================================================================
// batch 252 A2: the route passes `facts` (lib/runFacts.mjs newRunFacts) and the body runs inside it, so every model call
// (with529Retry) and every phase boundary (markPhase) is recorded for `_runFacts`. Without `facts` (the replay harness,
// validators) nothing is recorded and nothing changes.
export async function runAssessment(args) {
  return args?.facts ? runWithFacts(args.facts, () => _runAssessmentBody(args)) : _runAssessmentBody(args);
}

async function _runAssessmentBody({ images, vd, market, roiTier }) {
  beginRun();   // batch 246: one [MODEL MISMATCH] ops alert per run
  const _runT0 = Date.now();   // batch 246: [RUN TIME] at the end of the run

    // Per-view assess calls fire here in parallel with the main call.
    // Grouping + amalgamate run inline after parseParts so the main-call part names
    // can anchor the grouping canonical names (name-seam fix).
    let _pvExhaustedCount = 0;
    const _exhaustedCalls = new Set();
    // Per-view cache write-storm fix: every view carries the IDENTICAL PER_VIEW_PROMPT
    // cached system block (3909 tokens). Firing all 24 concurrently means none can read a
    // cache that hasn't been written yet → ~23 redundant cache WRITES (1.25x) of the same
    // prompt. Sequence ONE view first so it WRITES the cache, then fan out the remaining
    // views so they READ it (0.1x). Dispatch timing ONLY — every view still runs, results
    // are collected in image order, and the fired/landed (_pvExhaustedCount/_exhaustedCalls)
    // accounting is unchanged.
    const _fireView = (img, i) =>
      runPerViewAssess(img, i, () => { _pvExhaustedCount++; _exhaustedCalls.add(`per-view-${i}`); });
    const perViewResultsPromise = images.length === 0
      ? Promise.resolve([])
      : (async () => {
          const first = await _fireView(images[0], 0);                                  // cache WRITE
          const rest  = await Promise.all(images.slice(1).map((img, j) => _fireView(img, j + 1))); // cache READs
          return [first, ...rest];
        })();

    // Frame-zone classification — always-run (supersedes the on-demand sticker frame-ID). Fires in
    // parallel with the per-view fan-out; resolved once after amalgamate (below), consumed by the
    // sticker retry (windscreenLabel frames) and — commit 2 — the attribution probe (aspect zones).
    const frameZonePromise = runFrameZoneId(images, () => _exhaustedCalls.add('frame-zone'));

    const enrichedVd = normaliseLot(vd);

    // batch 242 A (R2, Vincent 30 Oct) — the notes reader. ONE small Haiku call that sees the notes lines and nothing
    // else, fired here so it runs alongside the per-view reads. It never throws: any failure reads every line as a
    // concern with no panels. Awaited at the notes stamp. No notes → no call.
    // Part 9: an "ALL WINDOWS" line also names the windscreen + rear glass (code, lib/notesConfirm.mjs withNoteAdditions).
    const notesReadPromise = readNotes(copartNotes(enrichedVd).lines, { retry: with529Retry }).then(withNoteAdditions);
    // batch 242 C (ruling 3) — the COUNT questions (multi-instance panels the reader named) always run, so they start as
    // soon as the reader returns, alongside the per-view reads. The yes/no questions wait for the ledger (ruling 5).
    const notesCountAskPromise = notesReadPromise.then(read =>
      askPanels(images, notesPanels(read).filter(isCountPanel), { retry: with529Retry }));
    // batch 249 C — 'unable to open bonnet / boot' in the notes: one more narrow notes-confirm question per such panel (Fable,
    // the same cached photo prefix — fired after the count questions so it reads their cache). Fires ONLY on such a note; the
    // answer reaches only that note's wording. Never throws; any failure = not shown open.
    const notesOpenedPromise = notesCountAskPromise.then(() => Promise.all(
      [...new Set(copartNotes(enrichedVd).lines.map(openNoteTarget).filter(Boolean))].map(t => askOpened(images, t, { retry: with529Retry }))));

    // Fetch ROI vehicle data for paid tiers
    let roiData = null;
    if (market === 'IE' && roiTier !== 'roi_free' && enrichedVd.vrm) {
      const oneAutoBase = process.env.ONE_AUTO_BASE_URL || 'https://api.oneautoapi.com';
      const oneAutoKey = process.env.ONE_AUTO_API_KEY;
      const cleanVrm = enrichedVd.vrm.replace(/\s+/g, '').toUpperCase();

      roiData = {};
      const isPro = ['roi_pro', 'roi_history'].includes(roiTier);
      const isHistory = roiTier === 'roi_history';

      // batch 136 D1: every IE One Auto call is recorded too; the ROI Brego valuation is retried like the GB one.
      const ieH = { 'x-api-key': oneAutoKey };
      const ieRec = (label, endpoint) => ({ rec: { label, endpoint }, meta: {} });
      const roiBr = ieRec('BREGO_ROI', 'brego/valuationfromvrm/v2'), roiMd = ieRec('MARKETDEMAND', 'percayso/marketdemandfromvrm');
      const roiPg = ieRec('PRICEGUIDE', 'cartell/priceguide'), roiHp = ieRec('HPICHECK', 'cartell/hpicheck/v1');
      const [bregoResult, demandResult, cpgResult, hpiResult] = await Promise.all([
        withOneAutoCache('BREGO_ROI', cleanVrm, () =>
          oneAutoFetch(roiBr.rec, `${oneAutoBase}/brego/valuationfromvrm/v2?vehicle_registration_mark=${cleanVrm}`, ieH, (raw) => {
            const result = raw?.success === true ? (raw.result ?? raw) : (raw?.result ?? null);
            return (result && !result.error) ? result : null;
          }, { retries: 2 }), roiBr.meta),
        withOneAutoCache('MARKETDEMAND', cleanVrm, () =>
          oneAutoFetch(roiMd.rec, `${oneAutoBase}/percayso/marketdemandfromvrm/?vrm=${cleanVrm}`, ieH, (raw) => {
            const result = raw?.result ?? (raw?.success ? raw : null);
            return (result && !result.error) ? result : null;
          }), roiMd.meta),
        isPro
          ? withOneAutoCache('PRICEGUIDE', cleanVrm, () =>
              oneAutoFetch(roiPg.rec, `${oneAutoBase}/cartell/priceguide/?vehicle_registration_mark=${cleanVrm}`, ieH, (raw) => {
                const result = raw?.result ?? raw;
                return (result && !result.error) ? result : null;
              }), roiPg.meta)
          : Promise.resolve(null),
        isHistory
          ? withOneAutoCache('HPICHECK', cleanVrm, () =>
              oneAutoFetch(roiHp.rec, `${oneAutoBase}/cartell/hpicheck/v1?vehicle_registration_mark=${cleanVrm}`, ieH, (raw) => {
                const result = raw?.result ?? raw;
                return (result && !result.error) ? result : null;
              }), roiHp.meta)
          : Promise.resolve(null),
      ]);
      (enrichedVd._oneAutoCalls ||= []).push(
        finaliseOneAutoRec(roiBr.rec, roiBr.meta, bregoResult),
        finaliseOneAutoRec(roiMd.rec, roiMd.meta, demandResult),
        ...(isPro ? [finaliseOneAutoRec(roiPg.rec, roiPg.meta, cpgResult)] : []),
        ...(isHistory ? [finaliseOneAutoRec(roiHp.rec, roiHp.meta, hpiResult)] : []),
      );
      if (!bregoResult) {
        console.error(`[BREGO FAILED] no ROI valuation for ${cleanVrm} — outcome=${roiBr.rec.outcome ?? 'none'} http=${roiBr.rec.httpStatus ?? '-'} attempts=${roiBr.rec.attempts ?? 0} cache=${roiBr.rec.cache ?? '-'}${roiBr.rec.errorBody ? ` body=${JSON.stringify(roiBr.rec.errorBody)}` : ''}`);
      }

      if (bregoResult) roiData.valuation = bregoResult;
      if (demandResult) roiData.marketDemand = demandResult;
      if (isPro && cpgResult) roiData.priceGuide = cpgResult;
      if (isHistory && hpiResult) roiData.historyCheck = hpiResult;
    }

    if (roiData) enrichedVd.roiData = roiData;

    // Pre-extraction pass (#62): Haiku reads dashboard odometer before Brego valuation
    // batch 222: the read moved, unchanged, into readPhotoOdometer (module scope) so a validator can drive its failure paths.
    const _odoRead = await readPhotoOdometer(images, enrichedVd);
    markPhase('odometer');   // batch 252 A2
    let photoOdometer = _odoRead.photoOdometer;
    const _photoOdoRaw = _odoRead.raw;   // batch 177 P5 — the Haiku reply, verbatim, stamped on the assessment every time

    // Sanity-check photo read against last DVSA MOT mileage (valuation hygiene only).
    // Must run before photoMileageFlag so a nulled-out read doesn't produce a misleading flag.
    if (photoOdometer !== null) {
      const lastMot = parseInt(String(enrichedVd.lastMotMileage || '').replace(/,/g, ''), 10);
      if (lastMot >= 1 && photoOdometer < lastMot) {
        const gap = lastMot - photoOdometer;
        console.log(`[HAIKU ODO SANITY] photo ${photoOdometer} < last MOT ${lastMot}, gap ${gap}, falling back`);
        photoOdometer = null;
      }
      // If lastMot is missing/0/unparseable: no baseline — keep photoOdometer as-is
    }

    // batch 252 C1/C2 (Vincent, 19 Nov): a probable dash MISREAD is not a discrepancy. lib/mileageCheck.mjs
    // photoOdometerMisread owns the rule (one digit added / dropped / adjacent swap / tenths appended, or the listing and
    // the last MOT agree). The photo reading is then ABSENT — no photoMileageFlag, no slot discrepancy, nothing to Call
    // 1/2 — and the code-owned line prints where the flag used to (web valuation box, PDF, Mileage slot detail).
    if (photoOdometer !== null) {
      const _mis = photoOdometerMisread({
        dash: photoOdometer, listing: enrichedVd.copartListedMileage ?? enrichedVd.odometer ?? null,
        lastMot: enrichedVd.lastMotMileage ?? null, lastMotMs: lastMotDateMs(enrichedVd.motHistory),
      });
      if (_mis) {
        console.log(`[HAIKU ODO MISREAD] ${_mis.rule} ${_mis.reason}: photo ${_mis.dash} vs listing ${_mis.listing} — photo reading treated as absent`);
        enrichedVd.photoOdometerMisread = _mis.text;
        photoOdometer = null;
      }
    }

    // batch 254 item 3 (Vincent R4, 19 Nov) — a Fable check before any dash-vs-listing discrepancy (lib/odometerConfirm.mjs owns
    // the question, the parse and the outcome). Trigger: the Haiku figure still standing (or, on the multi-number divergence
    // path, every Haiku number) is beyond DASH_LISTING_DIVERGENCE_MILES of the listing, after the sanity and misread rules.
    // ONE question, the notes-confirm cached photo prefix. Runs before the valuation mileage and before Call 1 is built.
    {
      const _listedN = (() => { const m = String(enrichedVd.copartListedMileage ?? enrichedVd.odometer ?? '').replace(/,/g, '').match(/\d+/); return m ? parseInt(m[0], 10) : NaN; })();
      const _haikuNums = photoOdometer !== null ? [photoOdometer]
        : (enrichedVd.photoMileageFlag && !enrichedVd.photoOdometerMisread ? odometerReplyNumbers(_photoOdoRaw) : []);
      if (needsOdometerConfirm(_haikuNums, _listedN)) {
        const _fab = await askOdometer(images, { retry: with529Retry });
        const _out = odometerConfirmOutcome({ fable: _fab.reading, haiku: _haikuNums, listing: _listedN });
        enrichedVd._odometerConfirm = { haiku: _haikuNums, listing: _listedN, fable: _fab.reading, photo: _fab.photo, verdict: _fab.verdict, branch: _out.branch };
        if (_out.branch === 'listing') {
          photoOdometer = _out.value;
          delete enrichedVd.photoMileageFlag;
        } else if (_out.branch === 'unreadable' || _out.branch === 'neither') {
          enrichedVd.photoOdometerMisread = _out.text;
          photoOdometer = null;
          delete enrichedVd.photoMileageFlag;
        }   // 'haiku': unchanged — the discrepancy flag below (or the multi-number one already set) stands
        console.log(`[ODO CONFIRM] haiku ${JSON.stringify(_haikuNums)} listing ${_listedN} fable ${_fab.reading ?? _fab.verdict} → ${_out.branch}`);
        markPhase('odometer-confirm');
      }
    }

    if (photoOdometer !== null) {
      const listedRaw = enrichedVd.copartListedMileage ?? enrichedVd.odometer;
      const listedMileage = listedRaw != null
        ? (() => { const m = String(listedRaw).replace(/,/g, '').match(/\d+/); return m ? parseInt(m[0], 10) : NaN; })()
        : NaN;
      if (!isNaN(listedMileage) && listedMileage >= 1) {
        const diff = Math.abs(photoOdometer - listedMileage);
        if (diff > DASH_LISTING_DIVERGENCE_MILES) {   // batch 248 B2: one constant, shared with the notes-mileage check
          enrichedVd.photoMileageFlag = `Photo odometer reads ${photoOdometer.toLocaleString()} miles; listing shows ${listedMileage.toLocaleString()} miles — discrepancy of ${diff.toLocaleString()} miles. Verify before bidding.`;
        }
      }
    }

    // Determine mileage for Brego valuation
    const { mileage: brMileage, source: brMileageSource, ageYears: brAgeYears } = getMileageForValuation({
      photoOdometer,
      formMileage: enrichedVd.copartListedMileage ?? null,
      listingOdometer: enrichedVd.odometer ?? null,
      dvsaMileage: enrichedVd.lastMotMileage ?? null,
      vehicleYear: enrichedVd.year ?? null,
    });
    if (brMileageSource === 'age_anomaly') {
      console.log(`[MILEAGE ANOMALY] vrm=${enrichedVd.vrm || 'unknown'} year=${enrichedVd.year || '?'} age=${brAgeYears ?? '?'}yr no listing/photo/DVSA mileage available, estimating ${brMileage} miles from age`);
    }

    // batch 106 §2 (EO-01): count the INDEPENDENT mileage sources that actually produced a reading
    // for THIS lot. "Corroborated" must rest on a second source that positively agreed — not on the
    // absence of a discrepancy flag (a single source has nothing to disagree with, and scoring that
    // silence as agreement is the same fault the £0 rule kills).
    //
    // batch 106 §4 (EO-01 re-opened, Vincent's ruling 8 Sep): there are TWO independent sources, not
    // three. The listing figure IS the dashboard reading — transcribed by the member of auction staff
    // who photographed the cluster — so the listing field and the dash-photo read are ONE source seen
    // twice, and treating their agreement as corroboration compares a number to its own origin. On
    // AMZ3790 they sat 180 miles apart (107,423 listed / 107,243 read): that is not two sources
    // agreeing, it is one source typed wrong by 180. The dashboard contributes exactly 1 whether one
    // or both of its readings landed (never 0 when only the photo read survives, or the slot would
    // mis-route into the age-estimate branch).
    //   1. the DASHBOARD — the listing field (Copart structured or description) OR the dash-photo read
    //   2. the last DVSA MOT record — the only genuinely independent mileage record we hold
    // Brego/One Auto is NOT counted — it consumes brMileage as input, it does not originate a figure.
    // Consequence, deliberate: "corroborated" now REQUIRES a DVSA MOT record. A lot with no MOT ladder
    // reads "nothing independent corroborates it" + the tier-1 odometer ask, agreeing with Red Flags.
    const _listingMileagePresent = (() => {
      const raw = enrichedVd.copartListedMileage ?? enrichedVd.odometer;
      if (raw == null) return false;
      const m = String(raw).replace(/,/g, '').match(/\d+/);
      return m ? parseInt(m[0], 10) >= 1 : false;
    })();
    const _dvsaMileagePresent = (() => {
      const d = parseInt(String(enrichedVd.lastMotMileage ?? '').replace(/,/g, ''), 10);
      return d >= 1;
    })();
    // The dashboard is ONE source however many times it is read (batch 106 §4). The rule itself lives
    // in lib/mileageCorroboration.countIndependentMileageSources so the validator can assert it.
    // batch 177 P5 (Vincent, 22 Sep): a car under 3 years has no MOT record yet. When the dash photo read EQUALS the listing
    // figure, the slot says so (still 'unconfirmed' — batch 106 §4: listing + dash is ONE source).
    {
      const _listedNum = (() => { const m = String(enrichedVd.copartListedMileage ?? enrichedVd.odometer ?? '').replace(/,/g, '').match(/\d+/); return m ? parseInt(m[0], 10) : NaN; })();
      enrichedVd._photoOdometerAgrees = photoOdometer != null && photoOdometer === _listedNum;
      enrichedVd._noMotUnder3 = noMotUnderThree(enrichedVd.year, _dvsaMileagePresent);
    }
    enrichedVd._mileageSourceCount = countIndependentMileageSources({
      listingMileagePresent: _listingMileagePresent,
      photoOdometerPresent: photoOdometer != null,
      dvsaMileagePresent: _dvsaMileagePresent,
    });
    // batch 248 B2 (Vincent, 18 Nov): a mileage figure in the auction notes is compared with the listing (else the dash
    // read) — AFTER the source count above and never passed to it or to getMileageForValuation: the notes figure is not a
    // mileage source. A disagreement stamps the entries; the Mileage slot reads them (unconfirmed) and stampCopartNotes
    // puts the code-owned line in Red Flags + the checklist. lib/mileageCheck.mjs notesMileageCheck owns the rule.
    {
      const _cn = copartNotes(enrichedVd);
      enrichedVd._notesMileage = notesMileageCheck(_cn.lines, {
        listing: enrichedVd.copartListedMileage ?? enrichedVd.odometer ?? null, dash: photoOdometer, source: _cn.source });
      if (enrichedVd._notesMileage.length) console.log(`[NOTES MILEAGE] ${enrichedVd._notesMileage.map(e => `"${e.line}" = ${e.miles} vs ${e.against}`).join('; ')} → line + slot unconfirmed`);
    }

    // Fetch salvage history + Brego valuation in parallel (GB/NI only)
    let bregoData = null;
    if (market !== 'IE' && enrichedVd.vrm) {
      const oneAutoBase = process.env.ONE_AUTO_BASE_URL || 'https://api.oneautoapi.com';
      const cleanVrmB = enrichedVd.vrm.replace(/\s+/g, '').toUpperCase();
      const hdrs = { 'x-api-key': process.env.ONE_AUTO_API_KEY };

      // batch 136 D1: every call below records status / body / duration / attempts / cache outcome (oneAutoFetch).
      const _pickResult = (raw) => { const result = raw?.result ?? raw; return (result && !result.error) ? result : null; };
      const shRec = { label: 'SALVAGEHISTORY', endpoint: 'carguide/salvagecheck/v2' }, shMeta = {};
      const brRec = { label: 'BREGO_GB', endpoint: 'brego/valuationfromvrm/v2' }, brMeta = {};
      const sgRec = { label: 'SALVAGEGUIDE', endpoint: 'salvageguide/bidpredictionfromvrm' }, sgMeta = {};
      const [shResult, brResult, sgResult] = await Promise.all([
        withOneAutoCache('SALVAGEHISTORY', cleanVrmB, () =>
          oneAutoFetch(shRec, `${oneAutoBase}/carguide/salvagecheck/v2?vehicle_registration_mark=${cleanVrmB}`, hdrs, _pickResult), shMeta),
        // Finding 7: current_mileage varies the valuation → it must be in the cache key.
        // batch 136 D1: Brego is RETRIED on transient failure (policy at oneAutoFetch).
        withOneAutoCache('BREGO_GB', cleanVrmB, { current_mileage: brMileage }, () =>
          oneAutoFetch(brRec, `${oneAutoBase}/brego/valuationfromvrm/v2?vehicle_registration_mark=${cleanVrmB}&current_mileage=${brMileage}`, hdrs, _pickResult, { retries: 2 }), brMeta),
        // SalvageGuide Bid Predictor — labelled market cross-check. Data-layer only; salvage_category
        // is a DATA param (never enters the model's context — category-blindness is unaffected).
        // Fail-safe: any error / missing category / no numbers → null → the block is simply omitted.
        // D1 (batch 87 §2): primary_damage_desc REMOVED — the Copart damage descriptor is inadmissible
        // (wrong in both directions across the corpus; on SF69YBB the string sent was literally "Unknown").
        // salvage_category / current_mileage remain and still vary the prediction, so both stay in the
        // cache key. Dropping the desc param CHANGES the key → existing SALVAGEGUIDE cache entries are
        // invalidated, which is correct: they were computed on inadmissible input.
        (() => {
          const sgCat = catLetter(enrichedVd.category)?.toUpperCase();
          const sgMileage = Number.isFinite(Number(brMileage)) ? String(Math.round(brMileage)) : undefined;
          return withOneAutoCache(
            'SALVAGEGUIDE', cleanVrmB,
            { salvage_category: sgCat, current_mileage: sgMileage },
            async () => {
              if (!sgCat) { sgRec.outcome = 'skipped-no-category'; return null; } // category required by the endpoint; skip cleanly if absent
              const p = new URLSearchParams({ vehicle_registration_mark: cleanVrmB, salvage_category: sgCat });
              if (sgMileage) p.set('current_mileage', sgMileage);
              return oneAutoFetch(sgRec, `${oneAutoBase}/salvageguide/bidpredictionfromvrm/?${p.toString()}`, hdrs, _pickResult);
            },
            sgMeta,
          );
        })(),
      ]);

      // batch 136 D1: record every call on the session (enrichedVd._oneAutoCalls → stored with vehicle_details and copied
      // onto the assessment at save) and in the log. A Brego call that came back empty and was not served from cache is a
      // FAILURE, logged loudly — never a silent null.
      (enrichedVd._oneAutoCalls ||= []).push(
        finaliseOneAutoRec(shRec, shMeta, shResult),
        finaliseOneAutoRec(brRec, brMeta, brResult),
        finaliseOneAutoRec(sgRec, sgMeta, sgResult),
      );
      if (!brResult) {
        console.error(`[BREGO FAILED] no valuation for ${cleanVrmB} — outcome=${brRec.outcome ?? 'none'} http=${brRec.httpStatus ?? '-'} attempts=${brRec.attempts ?? 0} ms=${brRec.durationMs ?? '-'} cache=${brRec.cache ?? '-'}${brRec.errorBody ? ` body=${JSON.stringify(brRec.errorBody)}` : ''}`);
      }

      // batch 137: Cazana ONLY when Brego returned nothing. A lot Brego answered never reaches this call.
      let czResult = null;
      if (!brResult) {
        const cz = await fetchCazanaValuation({ vrm: cleanVrmB, mileage: brMileage, base: oneAutoBase, headers: hdrs });
        czResult = cz.result;
        enrichedVd._oneAutoCalls.push(cz.rec);
        if (!czResult) {
          console.error(`[VALUATION FAILED] Brego and Cazana both returned no valuation for ${cleanVrmB} — cazana outcome=${cz.rec.outcome ?? 'none'} http=${cz.rec.httpStatus ?? '-'} attempts=${cz.rec.attempts ?? 0} cache=${cz.rec.cache ?? '-'}${cz.rec.errorBody ? ` body=${JSON.stringify(cz.rec.errorBody)}` : ''}`);
        }
      }

      if (shResult) {
        tagSelfReference(shResult, enrichedVd);
        enrichedVd.salvageHistory = shResult;
      }

      if (brResult) {
        bregoData = { ...brResult, _source: 'Brego', _mileageSource: brMileageSource, _mileageUsed: brMileage };
        enrichedVd.bregoValuation = bregoData;
      } else if (czResult) {
        // batch 137: the valuation the report uses keeps its historic key (bregoValuation — every surface reads it) and
        // says which supplier it came from in _source. Cazana's own answer is stored as returned in cazanaValuation.
        enrichedVd.cazanaValuation = czResult;
        bregoData = { ...valuationFromCazana(czResult), _mileageSource: brMileageSource, _mileageUsed: brMileage };
        enrichedVd.bregoValuation = bregoData;
        console.log(`[VALUATION] source=Cazana trade=£${bregoData.trade_average_valuation} retailAvg=£${bregoData.retail_average_valuation ?? '-'} (Brego had none)`);
      }

      if (sgResult) enrichedVd.salvageGuide = sgResult;
      else {
        // Batch 103 §3 (Vincent): the paid SalvageGuide bid prediction is skipped whenever the salvage
        // category string is one catLetter (:196) does not recognise (it returns null → the fetch is
        // skipped at :3214). Today that is silent — the buyer pays and gets less with no word. Flag it,
        // carrying the raw category string, and log it. DO NOT guess/widen a category: a wrong one returns
        // a confidently wrong number. Fires ONLY on the unrecognised-category case (catLetter null with a
        // non-empty category present) — a null sgResult from an API error / no-numbers is left alone.
        const _rawCat = (enrichedVd.category ?? '').toString().trim();
        if (_rawCat && !catLetter(enrichedVd.category)) {
          enrichedVd.bidPredictionUnavailable = { rawCategory: _rawCat };
          console.warn(`[SALVAGEGUIDE][UNAVAILABLE] category string not recognised — bid prediction skipped; rawCategory=${JSON.stringify(_rawCat)}`);
        }
      }
    }

    // ── Body-class resolution (Stage 5) ───────────────────────────────────────
    // Runs after Brego resolves so vehicle_desc is available as tier-1 source.
    // typeApproval null (pre-Part-1 sessions) → bodyClassResult.bodyClass === null → no enforcement.
    const bodyClassResult = resolveBodyClass(
      enrichedVd.typeApproval,
      enrichedVd.bregoValuation?.vehicle_desc,
      enrichedVd.bodyStyle,
    );
    console.log(`[BODY_CLASS] typeApproval=${enrichedVd.typeApproval ?? 'absent'} bodyClass=${bodyClassResult.bodyClass} source=${bodyClassResult.source} conflict=${bodyClassResult.conflict}${bodyClassResult.conflictDetail ? ` detail="${bodyClassResult.conflictDetail}"` : ''}`);

    if (bodyClassResult.bodyClass === 'UNRESOLVED') {
      // N1 sub-class unresolvable — reset session so the call is retryable, then reject.
      // Throw routes through the outer catch which handles promo/non-promo status reset.
      const errMsg = bodyClassResult.conflict
        ? `Body type conflict — automated sources disagree on vehicle sub-type (${bodyClassResult.conflictDetail}). Please verify the vehicle type and re-submit.`
        : 'Vehicle type could not be confirmed — this N1 vehicle requires body type selection (van, pickup, or specialist body) before assessment. Please re-submit with body type selected.';
      throw new Error(errMsg);
    }

    const AUCTION_SOURCE_LABELS = {
      copart: 'Copart UK',
      iaa: 'IAA UK / SYNETIQ',
      bca: 'BCA',
      manheim: 'Manheim',
      other: 'Other / Private',
    };

    const auctionSource = enrichedVd.auctionSource || 'copart';

    const feeRef = null; // fees/margins are code-computed; model no longer calls computeCopartFees

    const contextLines = [
      enrichedVd.vrm && `Registration: ${enrichedVd.vrm}`,
      enrichedVd.make && `Make: ${enrichedVd.make}`,
      enrichedVd.model && `Model: ${enrichedVd.model}`,
      enrichedVd.year && `Year: ${enrichedVd.year}`,
      enrichedVd.bodyStyle && `Body Style (from listing): ${enrichedVd.bodyStyle}`,
      enrichedVd.lotNumber && `Copart Lot Number: ${enrichedVd.lotNumber}`,
      // batch 73 (3b): the Copart DAMAGE LABEL FAMILY (damageDescription / primary / secondary /
      // additional) is deliberately WITHHELD from the perception context. These fields are a member of
      // auction staff's classification of the damage, not an observation — and run 1 vs run 4 (EN23NJX)
      // proved the model treats the label as evidence and fabricates damage to match it. The engine must
      // report what it SEES. enrichedVd is untouched, so frontStruck/rearStruck below still force
      // recordImpactObservation (nulling the fields at source would un-force the tool — NOT the fix).
      // The label is shown to the BUYER code-side, after both model calls (see §7 injection below).
      enrichedVd.dvlaVerified && `DVLA Verified: Yes — vehicle identity confirmed against DVLA database`,
      enrichedVd.colour && `DVLA Colour: ${enrichedVd.colour}`,
      enrichedVd.fuelType && `DVLA Fuel Type: ${enrichedVd.fuelType}`,
      enrichedVd.taxStatus && `Tax Status: ${enrichedVd.taxStatus}`,
      enrichedVd.motStatus && `MOT Status: ${enrichedVd.motStatus}`,
      // "Recorded" dropped: lastMotMileage is normalised at source (data.motMileage), so for a km car
      // this is no longer the RECORDED figure — the word would make the prompt assert something false.
      enrichedVd.lastMotMileage && `Last MOT Mileage: ${enrichedVd.lastMotMileage} miles`,
      (() => {
        const mh = enrichedVd.motHistory;
        if (!Array.isArray(mh) || mh.length === 0) return null;
        const lines = mh.slice(0, 15).map(t => {
          const result  = (t.testResult || '').toUpperCase() === 'PASSED' ? 'PASS' : 'FAIL';
          // Feed the model NORMALISED miles — a raw km reading labelled "mi" makes it read a unit
          // switch as a rollback. Keep the km original explicit (genuine import/NI signal), never silent.
          const odo = formatOdometerCompact(t);
          const remarks = (t.defects || [])
            .slice(0, 4)
            .map(d => `${(d.type || 'ADVISORY').toUpperCase()}: ${(d.text || '').slice(0, 60)}`)
            .join('; ');
          return [t.completedDate, result, odo, remarks ? `[${remarks}]` : ''].filter(Boolean).join(' ');
        });
        return `DVSA MOT History (most recent first):\n${lines.join('\n')}`;
      })(),
      enrichedVd.motMileageFlag && `MILEAGE DISCREPANCY FLAG: ${enrichedVd.motMileageFlag}`,
      enrichedVd.photoMileageFlag && `PHOTO MILEAGE DISCREPANCY: ${enrichedVd.photoMileageFlag}`,
      `Market: ${market}`,
      market === 'IE' && enrichedVd.motStatus && `NCT Status: ${enrichedVd.motStatus}`,
      market === 'IE' && enrichedVd.motExpiryDate && `NCT Expiry: ${enrichedVd.motExpiryDate}`,
      market === 'IE' && enrichedVd.monthOfFirstRegistration && `First Registered in Ireland: ${enrichedVd.monthOfFirstRegistration}`,
      market === 'IE' && roiData?.valuation?.current?.retail && `Current Retail Valuation (IE): €${roiData.valuation.current.retail}`,
      market === 'IE' && roiData?.valuation?.future?.retail && `Future Retail Valuation (IE): €${roiData.valuation.future.retail}`,
      auctionSource !== 'copart' && `Auction Source: ${AUCTION_SOURCE_LABELS[auctionSource] || auctionSource}`,
      feeRef,
      enrichedVd.vatOnSale && `VAT on Sale: ${enrichedVd.vatOnSale}`,
      enrichedVd.runCondition && `Run Condition: ${enrichedVd.runCondition}`,
      enrichedVd.keys && `Keys: ${enrichedVd.keys}`,
      enrichedVd.transmission && `Transmission: ${enrichedVd.transmission}`,
      // batch 73 (3b): primaryDamage / secondaryDamage / additionalDamage WITHHELD from perception —
      // see the damage-label-family note above. Withheld as a FAMILY: on another lot the staff guess
      // lands in a different field, so removing only the populated one would not hold.
      enrichedVd.v5Status && `V5 Status: ${enrichedVd.v5Status}`,
      (() => {
        const sh = enrichedVd.salvageHistory;
        if (!sh) return null;
        const found = sh.salvage_auction_record_found === true;
        const records = sh.salvage_auction_records || [];
        // §2b (Vincent, 29 Aug): NEUTRAL heading. The old "Previous Salvage Auction History" pre-judged
        // every record as a PRIOR event — false on a lot whose only register record is its own current
        // entry (DL72FVX), and the model wrote about a prior because the heading told it there was one.
        // We do NOT replace it with the opposite assertion either: the code establishes the record
        // carries this lot's number, it does not PROVE the record is this listing's own entry (rests on
        // the untested one-lot-one-record assumption). So the heading names ONLY what the register
        // returned and takes no position; the buyer-facing count still does (buildSalvageCountSlot).
        if (!found) return 'Salvage auction register: no records returned for this vehicle.';
        // §2a (Ruling 1, 28 Aug): Primary/Secondary Damage descriptors are withheld from perception —
        // they are Copart staff free-text (the damage-label family, batch 73) and re-enter the model's
        // eyes through this door. Lot date and mileage stay. The buyer keeps the label code-side (§7).
        const lines = records.map((rec, i) => [
          `Record ${i + 1}:`,
          rec.salvage_auction_lot_date && `  Lot Date: ${rec.salvage_auction_lot_date}`,
          rec.mileage != null          && `  Mileage at Sale: ${Number(rec.mileage).toLocaleString()} miles`,
        ].filter(Boolean).join('\n')).join('\n');
        return `Salvage auction register records for this vehicle (${records.length} found):\n${lines}`;
      })(),
      (() => {
        // batch 139 (batch 138 item 5, G17 — Vincent: yes): with no valuation (Brego and Cazana both empty) the code computes
        // no exit value and no margin, so the model must not describe one. Same wording as config/assessmentEngine.js.
        if (!bregoData) return 'Live market valuation data: UNAVAILABLE — state that live market valuation was not retrieved, do not describe an exit value or a margin, and set Confidence Level: Low.';
        const fmt = (v) => v != null ? `£${Number(v).toLocaleString('en-GB')}` : 'N/A';
        // batch 118 task 3 — NO date in the prompt. `(${monthYear})` used to sit in the header below, fed
        // by the only clock read in this route: it reached no buyer surface (the "Live data · <month>"
        // the buyer sees is built by the page and the PDF), but it made every captured cassette's Call 1
        // go stale at midnight on the 1st with no code change at all. Ruled: take the date out.
        // Map new source codes to strings the engine's mileage-source rules already know
        const engineSrc = brMileageSource === 'listing_odometer' ? 'copart_listed'
          : (brMileageSource === 'age_estimate' || brMileageSource === 'age_anomaly') ? 'default_fallback'
          : brMileageSource;
        // batch 137: a Cazana valuation is described as what it is (one trade figure, a market average). The Brego lines
        // below are unchanged, so every Brego lot's prompt — and every captured cassette — is byte-identical.
        const lines = bregoData._source === 'Cazana' ? [
          'Live market valuation data (one trade figure only — a market average; there is no trade low or trade high):',   // batch 139 W1: no supplier name, so the model cannot repeat one into the report
          `- Retail low: ${fmt(bregoData.retail_low_valuation)}`,
          `- Retail average: ${fmt(bregoData.retail_average_valuation)}`,
          `- Retail high: ${fmt(bregoData.retail_high_valuation)}`,
          `- Trade (market average): ${fmt(bregoData.trade_average_valuation)}`,
          `- Mileage used for valuation: ${bregoData._mileageUsed} miles`,
          `- Mileage source: ${engineSrc}`,
        ] : [
          'Live market valuation data:',
          `- Retail low (poor condition): ${fmt(bregoData.retail_low_valuation)}`,
          `- Retail average (average condition): ${fmt(bregoData.retail_average_valuation)}`,
          `- Retail high (excellent condition): ${fmt(bregoData.retail_high_valuation)}`,
          `- Trade low (poor condition): ${fmt(bregoData.trade_low_valuation)}`,
          `- Trade average (average condition): ${fmt(bregoData.trade_average_valuation)}`,
          `- Trade high (excellent condition): ${fmt(bregoData.trade_high_valuation)}`,
          bregoData.vehicle_desc ? `- Vehicle: ${bregoData.vehicle_desc}` : null,
          `- Mileage used for valuation: ${bregoData._mileageUsed} miles`,
          `- Mileage source: ${engineSrc}`,
        ];
        if (brMileageSource === 'age_estimate') {
          lines.push(`⚠️ MILEAGE ESTIMATE — MUST FLAG IN REPORT: No actual mileage was available from the listing, dashboard photos, or DVSA. The valuation mileage of ${Number(bregoData._mileageUsed).toLocaleString()} miles is estimated from vehicle age only. Label it as "ESTIMATED from age — actual mileage NOT confirmed". State that the valuation, exit value, and margin all depend on this unverified figure. Add a "Confirm actual mileage before bidding" item to the WhatsApp checklist. Reduce Confidence Level by one tier.`);
        }
        if (brMileageSource === 'age_anomaly') {
          lines.push(`⚠️ MILEAGE ANOMALY — MUST FLAG IN REPORT: The vehicle is over 4 years old but no mileage data could be retrieved from the listing, dashboard photos, or DVSA. The figure of ${Number(bregoData._mileageUsed).toLocaleString()} miles is a rough age-based estimate and is highly uncertain. State explicitly in the report that no mileage data was available, the valuation is unreliable without confirmed mileage, and the buyer MUST verify actual mileage before bidding. Set Confidence Level: Low.`);
        }
        return lines.filter(Boolean).join('\n');
      })(),
    ].filter(Boolean).join('\n');

    const imageBlocks = images
      .map((img, i) => {
        let mediaType = 'image/jpeg';
        let data = img;
        const match = img.match(/^data:([^;]+);base64,(.+)$/);
        if (match) { mediaType = match[1]; data = match[2]; }
        const block = { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
        return block;
      });

    const userContent = [
      ...imageBlocks,
      {
        type: 'text',
        text: `Please assess this vehicle for auction bidding purposes.\n\nVehicle Details:\n${contextLines}\n\nAnalyse all provided photos and give a complete assessment using the required output format. After the Margin Calculation field, include a "WhatsApp Inspection Checklist:" section with at minimum 5 specific items tailored to this vehicle's damage profile, selected and expanded from the standard checklist items in your knowledge base. When describing wheel or tyre damage in the Visible Damage Summary, if the affected corner cannot be confidently identified from the photos, hedge the description (e.g. "one or both front tyres" or "front tyre — corner uncertain") rather than asserting a specific corner with false confidence.`,
      },
    ];

    // ── §4 (batch 80) DEV SEAM — dump the assembled Call-1 prompt. £0, vision-free, dev-only ────────
    // When MQ_DUMP_CALL1_PROMPT is set, write the fully-assembled Call-1 user text (Vehicle Details
    // incl. the salvage-history block) to a file and log a one-liner. This is the only way to OBSERVE —
    // not reconstruct — that §2a/§2b landed in the bytes the model receives (closes batch 77 §1), and
    // it hands over the byte-exact salvage-history block batch 78 could not reach at £0. It dumps the
    // string that is ABOUT to be sent — nothing goes to any API here — and never fires in production
    // (no env var). MQ_DUMP_CALL1_PROMPT=1 → default filename; any other value → that path.
    if (process.env.MQ_DUMP_CALL1_PROMPT) {
      try {
        const _dumpText = userContent.find(b => b.type === 'text')?.text ?? '';
        const _dumpPath = process.env.MQ_DUMP_CALL1_PROMPT === '1'
          ? `call1-prompt-${enrichedVd.vrm || 'lot'}.txt`
          : process.env.MQ_DUMP_CALL1_PROMPT;
        const { writeFileSync } = await import('node:fs');
        writeFileSync(_dumpPath, _dumpText, 'utf8');
        console.log(`[CALL1 DUMP] assembled Call-1 prompt (${_dumpText.length} chars, ${imageBlocks.length} images) → ${_dumpPath}`);
      } catch (e) {
        console.warn(`[CALL1 DUMP] failed: ${e.message}`);
      }
    }

    const LAMP_OBS_TOOL = {
      name: 'recordImpactObservation',
      description: 'Call exactly once on any impact lot (front or rear damage), before writing your assessment. Pass your plate-anchor side determination, bumper displacement and removal-mode observations, and damage span. After calling, include each implicated front headlamp as a separate Parts Breakdown line. The engine reconciles costs to the authoritative band — do NOT pre-adjust your repair figure. Do not write lamp commentary outside the Parts Breakdown lines.',
      input_schema: {
        type: 'object',
        properties: {
          struckSide: {
            type: 'string',
            enum: ['offside', 'nearside', 'central'],
            description: 'Struck side from plate-relative-to-lights internal reasoning. Use "central" if side is not confidently determinable.',
          },
          apertureExposed: {
            type: 'boolean',
            description: 'True if the front bumper is visibly displaced or removed on the struck corner, exposing the front-wing-to-bumper seam or the lamp mounting recess. Set on lots with front bumper displacement; omit or set false if the front bumper is intact. Assess the front and rear apertures INDEPENDENTLY — a front-primary impact does not mean the rear bumper is intact.',
          },
          damageSpan: {
            type: 'string',
            enum: ['single_corner', 'full_width'],
            description: 'Structural extent of damage across the front. single_corner: damage confined to one side (one wing, one bumper corner). full_width: damage spans the full front width — bonnet crumpled, slam panel or front panel affected, both front corners involved. Judge from structural damage footprint (bonnet, slam panel, wing, bumper reach), NOT from lamp absence or presence.',
          },
          rearApertureExposed: {
            type: 'boolean',
            description: 'True if the rear bumper is torn away or displaced from the body on the struck corner, exposing the rear-quarter-to-bumper seam or fold. Set on lots with rear bumper displacement; omit or set false if the rear bumper is intact. Assess this INDEPENDENTLY of the front — set it whenever the rear bumper is displaced, even if the primary impact is at the front.',
          },
          frontBumperPresent: {
            type: 'string',
            enum: ['present', 'absent', 'cannot_tell'],
            description: 'Is the front bumper skin still attached to and mounted on the vehicle? Judge ONLY presence/attachment, INDEPENDENT of damage: a cracked, scuffed, dented, or partially detached-but-still-hanging bumper that remains on the car is "present"; "absent" ONLY if the bumper skin has been fully removed or torn off the vehicle. "cannot_tell" if no photo shows the front bumper area clearly enough to judge. Do NOT infer absence from exposed structure behind a damaged wing — a hard corner hit can expose the recess with the bumper still fitted.',
          },
          rearBumperPresent: {
            type: 'string',
            enum: ['present', 'absent', 'cannot_tell'],
            description: 'Is the rear bumper skin still attached to and mounted on the vehicle? Judge ONLY presence/attachment, INDEPENDENT of damage (a damaged-but-attached bumper is "present"; "absent" ONLY if the skin has been fully removed or torn off). "cannot_tell" if no photo shows the rear bumper area clearly. Do NOT infer absence from exposed structure behind a damaged quarter.',
          },
        },
        required: ['struckSide', 'apertureExposed', 'damageSpan', 'frontBumperPresent'],
      },
    };

    // frontStruck / rearStruck are STILL descriptor-derived and STILL inadmissible under D1 — but they
    // are retained here ONLY for the two non-lamp consumers the batch-89 ruling explicitly left in place:
    // the sticky-rescue struck-zone seed (:4281-4282) and the _struckZones flag-suppression set
    // (:4878-4879). Vincent rules on those two in a later batch; do not wire them into the lamp path.
    const frontStruck    = /front/i.test(enrichedVd.primaryDamage || '') || /front/i.test(enrichedVd.secondaryDamage || '');
    const rearStruck     = /rear/i.test(enrichedVd.primaryDamage  || '') || /rear/i.test(enrichedVd.secondaryDamage  || '');

    // Call 1 tools: LAMP_OBS_TOOL always offered AND forced on iter 0 for EVERY lot (batch 89 — the
    // headlamp check runs on every car; the descriptor-derived hasImpactZone force-gate is deleted).
    // A costed lamp line still requires apertureExposed===true downstream (computeLampResult:2392), so a
    // non-impact lot with an intact bumper produces a tier-1 £0 observation, not a phantom cost.
    const claudeTools = [LAMP_OBS_TOOL];
    const messages = [{ role: 'user', content: userContent }];
    let lampObs = null;
    let lampObsSource = null;
    let coreObs = null;
    let rawText = '';

    // Fire lamp detection on EVERY lot, in parallel with the Claude assess call (batch 89 — Vincent:
    // run the headlamp check on every car). The old frontStruck gate was descriptor-derived (D1) and
    // is deleted with no replacement — deleting it removes an owner, it does not add a rule. A costed
    // lamp line still requires apertureExposed===true (computeLampResult:2392), so a non-impact lot with
    // an intact bumper reads tier-1 £0; the phantom risk §1 accepts is a lamp costed only where the model
    // asserts an exposed aperture.
    const lampDetectionPromise = runLampDetection(images, () => _exhaustedCalls.add('lamp-detect'));
    // Fire dash cluster read on ALL lots (not gated on isBev or frontStruck) — joins in post-call region
    const dashReadPromise = runDashClusterRead(images, () => _exhaustedCalls.add('dash-read'), enrichedVd.bregoValuation?.vehicle_desc || null);

    // raw per-view ledger assembled pre-main-call (Step 4a) — finalisation (aperture/bumper-off) still applies post-call
    markPhase('one-auto');   // batch 252 A2: One Auto + lamp/dash dispatch (the per-view chain runs alongside from t0)
    const perViewResults = await perViewResultsPromise;
    markPhase('per-view', { stamp: true });

    // Survivor-count diagnostic — coarse health signal (not the billing gate)
    const viewsFired  = images.length;
    const viewsLanded = perViewResults.filter(r => r.costedParts.length > 0 || r.hvLabelSeen).length;
    console.log(`[PER-VIEW] fired=${viewsFired} landed≈${viewsLanded}`);
    const viewsRefused = perViewResults.filter(r => r.refused === true).length;   // batch 246: refused views cast no vote — counted, never silent
    if (viewsRefused) console.warn(`[PER-VIEW] refused=${viewsRefused} — those photos cast NO damage vote and NO clean vote (an empty view adds nothing to viewPanelSets, so silence-as-clean cannot count it); Call 1 still sees every photo`);

    const hvLabelSeen    = perViewResults.some(r => r.hvLabelSeen === true);
    console.log(`[HV] hvLabelSeen=${hvLabelSeen}`);

    // Resolve the always-run frame-zone pass once (fired at the per-view fan-out). By here per-view is
    // already awaited, so this single Haiku call is long done — a no-cost join. batch 119: joined HERE,
    // before the correspondence pass and grouping, so the contradiction demote below lands before any
    // vote is counted. Also consumed by the sticker retry (windscreenLabel) and the attribution probe.
    const _frameZones = await frameZonePromise; // { ok, frames:[{i,zones,windscreenLabel}] }
    const _zoneDemotions = demoteContradictedVotes(perViewResults, _frameZones);
    for (const d of _zoneDemotions) {
      const wasIv = d.was.iv === true ? 'true' : d.was.iv === false ? 'false' : d.was.iv;
      console.log(`[ZONE DEMOTE] view ${d.view} ${d.panelId} iv:${wasIv}${d.was.sev ? ` sev:${d.was.sev}` : ''} → na — the frame-zone read tags this photo ${JSON.stringify(d.tags)} (${frameEndOnly(d.tags)} only), so a ${frameEndOnly(d.tags) === 'front' ? 'REAR' : 'FRONT'} panel cannot be in it. Vote discarded (na), never flipped to clean.`);
    }
    console.log(`[ZONE DEMOTE] ${_zoneDemotions.length} vote(s) demoted${_frameZones.ok ? '' : ' — frame-zone pass failed, rule not applied (fail open)'}`);

    const correspondenceMap = await runCorrespondencePass(perViewResults, images, () => _exhaustedCalls.add('correspondence'));
    markPhase('correspondence');   // batch 252 A2 (includes the frame-zone await just above)
    console.log(`[G] correspondenceMap size=${correspondenceMap.size} panels=${[...correspondenceMap.keys()].join(',') || 'none'}`);
    const rawGroups         = groupByPanelId(perViewResults);
    const groups            = splitGroupsByInstance(rawGroups, correspondenceMap);
    const splitKeys         = groups.map(g => g._instanceKey).filter(Boolean);
    if (splitKeys.length > 0) console.log(`[G] split produced ${splitKeys.length} instance-group(s): ${splitKeys.join(', ')}`);
    // Per-view panel sets (view idx → Set of panelIds that view emitted). Feeds amalgamate's
    // silence-as-clean inference (option C): a view that imaged a rear neighbour but emitted no
    // REAR_PANEL line is an implicit-clean vote. Built from the raw per-view results.
    const viewPanelSets = new Map(
      perViewResults.map(r => [r.idx, new Set((r.costedParts || []).map(cp => cp.panelId).filter(Boolean))])
    );
    const pvResult          = amalgamate(groups, viewPanelSets);
    // batch 171 P1: an OTHER flag is shown under the model's own word for the part, never a bare "Other".
    // Flags are not part of any model call's input (only ledgerPreamble below is), so this is buyer-facing only.
    nameOtherFlags(pvResult.flaggedParts, perViewResults);
    messages[0].content.push({ type: 'text', text: ledgerPreamble(pvResult) });

    const callClaude = async (withTools, forced = false) => {
      const body = JSON.stringify({
        model: MODELS.assessPrimary,
        ...outputBudgetFor(MODELS.assessPrimary, 16000),
        system: [{ type: 'text', text: ASSESSMENT_ENGINE_PROMPT, cache_control: { type: 'ephemeral', ttl: '1h' } }],
        messages,
        ...(withTools && claudeTools.length > 0 ? {
          tools: claudeTools,
          ...(forced ? { tool_choice: toolChoiceFor(MODELS.assessPrimary, { type: 'any' }) } : {}),
        } : {}),
      });
      const { res, exhausted } = await with529Retry('call1', () => fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
        body,
      }));
      if (exhausted || !res) {
        if (exhausted) _exhaustedCalls.add('call1');
        return { res: null, data: null, exhausted: exhausted ?? false };
      }
      const data = await res.json();
      // Live infra-failure alert (throttled) — awaited before returning so it runs on Vercel
      // (post-response work is not guaranteed). The caller throws on !res.ok; the alert already ran.
      if (!res.ok && isInfraFailure(res.status, data)) {
        await sendOpsAlert('claude-assess', 'MotorQuoter: assess Claude call failing', `status ${res.status} — ${data?.error?.type || ''}: ${data?.error?.message || ''}. Model: ${MODELS.assessPrimary}. Likely retired/auth — check config/models.js.`);
      }
      return { res, data, exhausted: false };
    };

    // Tool-use loop — keep calling with tools while the model keeps recording observations,
    // then a final no-tools call forces the prose (mirrors the existing lamp two-call shape,
    // generalised so either/both forced tools can fire in one round or across several).
    // iter=0 on EVERY lot (batch 89): forced=true so the model MUST call
    // recordImpactObservation (tool_choice via toolChoiceFor: {type:'any'} where the model accepts forcing, else auto —
    // batch 246; on auto a missed tool call leaves lampObs null and the Layer 2 backstop runs). iter>=1: forced=false — continuation
    // rounds have tool_result context and must be free to end_turn into prose naturally.
    const MAX_TOOL_ROUNDS = 4;
    for (let iter = 0; iter < MAX_TOOL_ROUNDS; iter++) {
      const { res: apiRes, data: apiData, exhausted: call1Exhausted } = await callClaude(true, iter === 0);
      if (call1Exhausted) break; // _exhaustedCalls.add('call1') already done inside callClaude
      if (!apiRes) throw new Error(`Claude API network error (call1 iter=${iter})`);
      console.log(`[TOKEN LOG] iter=${iter} Input:`, apiData.usage?.input_tokens, '| Output:', apiData.usage?.output_tokens, '| Stop:', apiData.stop_reason, '| Model:', apiData.model || 'unknown');
      await checkServedModel(`call1-iter${iter}`, apiData);   // batch 246: fail loud on the wrong model
      console.log(`[CACHE] iter=${iter} write=` + (apiData.usage?.cache_creation_input_tokens ?? 0) + ' read=' + (apiData.usage?.cache_read_input_tokens ?? 0) + ' input=' + (apiData.usage?.input_tokens ?? 0));
      if (!apiRes.ok) throw new Error(apiData.error?.message || `Claude API error (iter ${iter})`);

      const content = apiData.content || [];

      if (apiData.stop_reason !== 'tool_use') {
        if (apiData.stop_reason === 'max_tokens') throw new Error(`[MAX_TOKENS] main assess call truncated at iter=${iter} — response ceiling hit`);
        if (apiData.stop_reason === 'refusal')   throw new Error(`[REFUSAL] main assess call refused at iter=${iter} — content policy`);
        rawText = content.filter(c => c.type === 'text').map(c => c.text).join('');
        break;
      }

      const toolResults = content
        .filter(c => c.type === 'tool_use')
        .map(block => {
          if (block.name === 'recordImpactObservation') {
            const _side = normaliseImpactField(block.input?.struckSide, STRUCK_SIDE_ENUM, 'central');
            const _span = normaliseImpactField(block.input?.damageSpan, DAMAGE_SPAN_ENUM, 'full_width');
            lampObs = {
              struckSide:          _side.value,
              apertureExposed:     Boolean(block.input?.apertureExposed),
              damageSpan:          _span.value,
              rearApertureExposed: block.input?.rearApertureExposed === true,
              frontBumperPresent:  block.input?.frontBumperPresent ?? null,   // batch 100: direct presence read; null → treated as PRESENT (no demote)
              rearBumperPresent:   block.input?.rearBumperPresent ?? null,
              _sideDefaulted: _side.defaulted, _sideRejected: _side.rejected,
              _spanDefaulted: _span.defaulted, _spanRejected: _span.rejected,
            };
            lampObsSource = (iter === 0) ? 'iter0-forced' : 'voluntary-iter0'; // batch 93 (PART D): tool forced on iter 0 for EVERY lot — nothing about the listing forces it post-batch-89 ungate (label was 'listing-forced'; renamed to describe what actually happens)
            if (_side.defaulted) console.log(`[IMPACT OBS][DEFAULT] struckSide ${_side.rejected != null ? `invalid "${_side.rejected}"` : 'absent'} → central (neutral default — C2, inert for rear)`);
            if (_span.defaulted) console.log(`[IMPACT OBS][DEFAULT] damageSpan ${_span.rejected != null ? `invalid "${_span.rejected}"` : 'absent'} → full_width (over-warn ruling 08Jul)`);
            console.log(`[IMPACT OBS] recordImpactObservation: struckSide=${lampObs.struckSide} apertureExposed=${lampObs.apertureExposed} rearApertureExposed=${lampObs.rearApertureExposed} damageSpan=${lampObs.damageSpan}`);
            return { type: 'tool_result', tool_use_id: block.id, content: JSON.stringify({ recorded: true }) };
          }
          return { type: 'tool_result', tool_use_id: block.id, content: JSON.stringify({ error: 'Unknown tool' }) };
        });

      messages.push({ role: 'assistant', content });
      messages.push({ role: 'user', content: toolResults });
    }

    // Force the prose if the loop ended without text (e.g. the model was still mid tool-use
    // when MAX_TOOL_ROUNDS was hit) — final call with no tools available, same as the existing
    // lamp flow's second call.
    if (!rawText && !_exhaustedCalls.has('call1')) {
      const { res: finalRes, data: finalData, exhausted: finalExhausted } = await callClaude(false);
      if (!finalExhausted) {
        if (!finalRes) throw new Error('Claude API network error (call1-final)');
        console.log('[TOKEN LOG] iter=final Input:', finalData.usage?.input_tokens, '| Output:', finalData.usage?.output_tokens, '| Stop:', finalData.stop_reason, '| Model:', finalData.model || 'unknown');
        await checkServedModel('call1-final', finalData);   // batch 246: fail loud on the wrong model
        console.log('[CACHE] iter=final write=' + (finalData.usage?.cache_creation_input_tokens ?? 0) + ' read=' + (finalData.usage?.cache_read_input_tokens ?? 0) + ' input=' + (finalData.usage?.input_tokens ?? 0));
        if (!finalRes.ok) throw new Error(finalData.error?.message || 'Claude API error (final)');
        if (finalData.stop_reason === 'max_tokens') throw new Error('[MAX_TOKENS] main assess call truncated (final) — response ceiling hit');
        if (finalData.stop_reason === 'refusal')   throw new Error('[REFUSAL] main assess call refused (final) — content policy');
        rawText = (finalData.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
      }
    }

    // Call 2 — Haiku structured extraction from committed prose
    // Text-only (no images re-sent), forced tool_choice. Extracts provenance verdicts and
    // per-zone damage classification from Call-1 prose. windscreenSticker and bodyStyle are
    // now code-owned (dash-read vision + Brego vehicle_desc) — no longer extracted here.
    const CORE_EXTRACTION_TOOL = {
      name: 'recordCoreObservations',
      description: 'Extract two provenance-faithfulness verdicts and per-zone damage event classification from the assessment text below. Transcribe exactly what the assessment states — do not interpret, infer, or add anything beyond what is written.',
      input_schema: {
        type: 'object',
        properties: {
          provenanceConcernFlagged: {
            type: 'boolean',
            description: 'Set true ONLY if the assessment raises a SUBSTANTIVE concern about WHY this vehicle is in salvage or about the vendor entry channel — specifically one of: a non-insurer vendor suffix (Q- or C-suffix), a Copart re-entry / salvage-self-reference risk (the record may be a prior write-off re-entered rather than the current event), or explicit doubt that the described damage explains the write-off. DO NOT set true for any of these (they are NOT provenance concerns): generic "before bidding" / "resolve before any bid" / inspection-checklist language; partial-V5, documentation, or re-registration notes; mechanical, HV/EV, electrical, or warning-light fault concerns. Set false — the common case — if the assessment is silent on provenance, gives a clean provenance read, or only raises the non-provenance matters just listed. When you set true you MUST also fill provenanceConcernReason with the specific concern; if you cannot name a concrete one, set false. Default false when uncertain.',
          },
          provenanceConcernReason: {
            type: 'string',
            description: 'REQUIRED whenever provenanceConcernFlagged is true: a specific, substantive sentence naming the actual provenance concern — e.g. "Q-suffix non-insurer vendor entry on a structural write-off" or "single salvage record may be a prior write-off re-entered, not the current event". Empty string when provenanceConcernFlagged is false. If you cannot write a concrete why-in-salvage / vendor-channel reason, set provenanceConcernFlagged=false rather than writing a vague or boilerplate reason.',
          },
          salvageSelfReferenceConfirmed: {
            type: 'boolean',
            description: 'Set true ONLY if the assessment explicitly concludes that the single salvage history record found IS this lot\'s own current first write-off entry — i.e. the record is not a prior event. Set false if the assessment raises any prior salvage events as genuine concerns, is silent on the matter, or does not address this. Default false when uncertain.',
          },
          perZone: {
            type: 'array',
            description: 'One entry per damage zone the assessment identifies. Transcribe from the prose — do not infer zones not mentioned.',
            items: {
              type: 'object',
              properties: {
                zone: {
                  type: 'string',
                  enum: ['front', 'rear', 'flank-damaged-side', 'roof', 'underside', 'interior'],
                  description: 'Zone label from the fixed set. front/rear = frontal or rear impacts. flank-damaged-side = side/flank impact on the affected side. roof = overhead damage. underside = suspension/drivetrain/floor. interior = cockpit/cabin.',
                },
                eventType: {
                  type: 'string',
                  enum: ['impact', 'thermal', 'water', 'other-non-impact'],
                  description: 'Damage event type the assessment states for this zone.',
                },
                heightBand: {
                  type: ['string', 'null'],
                  enum: ['low', 'mid', 'high', 'indeterminate', null],
                  description: 'Strike height band. Populate ONLY when eventType is "impact" and the prose states a band. MUST be null for thermal/water/other-non-impact — absence is correct, not a failure.',
                },
              },
              required: ['zone', 'eventType', 'heightBand'],
            },
          },
          namedAsIntact: {
            type: 'array',
            description: 'Panels the assessment text EXPLICITLY describes as undamaged / intact / undisturbed / sound / clean. Transcribe ONLY panels the prose affirmatively calls sound — e.g. "the bonnet, grille and both headlamps read undamaged". Do NOT include a panel merely because it is unmentioned: silence is not intactness. Emit only the fixed tokens below. Empty array when the prose makes no affirmative soundness statement (the common case).',
            items: {
              type: 'string',
              enum: ['DOOR_MIRROR', 'FOG_LAMP', 'HEADLAMP', 'FRONT_WING', 'REAR_QUARTER', 'FRONT_DOOR', 'REAR_DOOR', 'SILL', 'BONNET', 'GRILLE'],
            },
          },
        },
        required: ['provenanceConcernFlagged', 'salvageSelfReferenceConfirmed', 'perZone'],
      },
    };

    markPhase('call1', { stamp: true });   // batch 252 A2
    const call2Start = Date.now();
    const { res: call2Res, exhausted: call2Exhausted } = await with529Retry('call2', () => fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: MODELS.assessLight,
        max_tokens: 1024,
        tools: [CORE_EXTRACTION_TOOL],
        tool_choice: toolChoiceFor(MODELS.assessLight, { type: 'tool', name: 'recordCoreObservations' }),   // batch 246: Haiku accepts forcing → this exact object
        messages: [{
          role: 'user',
          content: `Extract provenance verdicts and per-zone damage classification from this vehicle assessment. Report only what the text explicitly states — do not interpret, infer, or add anything beyond what is written.\nFor provenanceConcernFlagged: set true ONLY if the text explicitly raises a concern about why the vehicle is in salvage or its vendor entry channel; false otherwise.\nFor salvageSelfReferenceConfirmed: set true ONLY if the text explicitly concludes the single salvage record is this lot's own current first write-off entry; false otherwise.\nFor perZone: one entry per damage zone mentioned in the prose; zone must be one of: front, rear, flank-damaged-side, roof, underside, interior; heightBand must be null for non-impact eventTypes.\nFor namedAsIntact: list ONLY panels the text affirmatively describes as undamaged/intact/undisturbed/sound/clean, using the fixed tokens. Do NOT list a panel just because it is unmentioned — silence is not intactness. Empty array if the prose makes no soundness statement.\n\n${rawText}`,
        }],
      }),
    }));
    let call2Data = null;
    if (call2Exhausted) {
      _exhaustedCalls.add('call2');
      console.error('[CALL2] 529-exhausted — coreObs floor default will fire');
    } else if (!call2Res?.ok) {
      console.error(`[CALL2] API error ${call2Res?.status}`);
      // Body only read in this !ok branch (no double-read). Live infra-failure alert, awaited.
      const call2Err = await call2Res?.json().catch(() => null);
      if (isInfraFailure(call2Res?.status, call2Err)) {
        await sendOpsAlert('claude-assess', 'MotorQuoter: assess (light classifier) Claude call failing', `status ${call2Res?.status} — ${call2Err?.error?.type || ''}: ${call2Err?.error?.message || ''}. Model: ${MODELS.assessLight}. Likely retired/auth — check config/models.js.`);
      }
    } else {
      call2Data = await call2Res.json();
    }
    const call2Latency = Date.now() - call2Start;
    if (call2Data) console.log(`[CALL2] stop_reason=${call2Data?.stop_reason} input=${call2Data.usage?.input_tokens} output=${call2Data.usage?.output_tokens} latency=${call2Latency}ms`);
    if (call2Data?.stop_reason === 'max_tokens') {
      console.error('[CALL2][TRUNCATED] stop_reason=max_tokens — extraction JSON cut mid-structure; perZone array may be incomplete or absent');
    }
    if (call2Data?.stop_reason === 'refusal') {   // batch 246: named before the existing no-tool-block floor below
      console.error('[CALL2][REFUSAL] stop_reason=refusal — content policy; no extraction, coreObs floor default applies');
    }

    const call2ToolBlock = (call2Data?.content || []).find(b => b.type === 'tool_use' && b.name === 'recordCoreObservations');
    if (call2ToolBlock?.input) {
      console.log('[CALL2] raw tool_use input:', JSON.stringify(call2ToolBlock.input));
      const inp = call2ToolBlock.input;
      coreObs = {
        proseFlags: {
          provenanceConcernFlagged:      typeof inp.provenanceConcernFlagged === 'boolean'      ? inp.provenanceConcernFlagged      : null,
          provenanceConcernReason:       (typeof inp.provenanceConcernReason === 'string' && inp.provenanceConcernReason.trim()) ? inp.provenanceConcernReason.trim() : null,
          salvageSelfReferenceConfirmed: typeof inp.salvageSelfReferenceConfirmed === 'boolean' ? inp.salvageSelfReferenceConfirmed : null,
        },
        perZone: Array.isArray(inp.perZone) ? inp.perZone : [],
        // batch 75 §1 — panels the prose EXPLICITLY calls sound; the completeness net (Fix A) excludes
        // these so it stops telling the buyer to inspect parts the engine just described as undamaged.
        // Absent/empty (older payload / parse failure) → [] → the net behaves EXACTLY as before.
        namedAsIntact: Array.isArray(inp.namedAsIntact) ? inp.namedAsIntact.filter(s => typeof s === 'string') : [],
      };
      console.log(`[CALL2] extracted provenanceConcernFlagged=${coreObs.proseFlags.provenanceConcernFlagged} provenanceConcernReason=${coreObs.proseFlags.provenanceConcernReason ? JSON.stringify(coreObs.proseFlags.provenanceConcernReason.slice(0, 100)) : 'none'} salvageSelfReferenceConfirmed=${coreObs.proseFlags.salvageSelfReferenceConfirmed} perZone=${coreObs.perZone.length} namedAsIntact=${coreObs.namedAsIntact.length}`);
    } else {
      console.error(`[CALL2] EXTRACTION FAILURE — no tool block returned (tool_choice ${supportsForcedToolChoice(MODELS.assessLight) ? 'forced' : 'auto'}). stop_reason=${call2Data?.stop_reason ?? 'exhausted/error'} latency=${call2Latency}ms`);
      // coreObs floor default fires below
    }

    // Guarantee CORE observations — floor defaults if Call 2 failed to return a tool block.
    // windscreenSticker and bodyStyleMismatch are NOT in this floor — they are backfilled
    // from the vision dash-read (runDashClusterRead) after it awaits at line ~2498.
    if (!coreObs) {
      coreObs = {
        proseFlags: { provenanceConcernFlagged: null, provenanceConcernReason: null, salvageSelfReferenceConfirmed: null },
        perZone:     [],
        namedAsIntact: [],
        costedParts: [],
        flaggedParts: [],
      };
      console.log('[CORE OBS] Call 2 extraction failed — honest-absence floor defaults applied; proseFlags=null perZone/costedParts/flaggedParts=[] (unavailable)');
    }

    // Join lamp detection (ran in parallel with Claude calls)
    markPhase('call2', { stamp: true });   // batch 252 A2
    const lampDetectionRaw = await lampDetectionPromise;
    const detectedCorner   = lampDetectionRaw ? selectStruckCornerVerdict(lampDetectionRaw) : null;
    // batch 113 — the photograph's lamp TYPE: the struck corner's if it resolves one, else the other corner's.
    const photoType        = photoLampType(lampDetectionRaw, detectedCorner);
    console.log('[LAMP DETECT]', detectedCorner   // batch 89: lamp detection runs on every lot now
      ? `struck corner: verdict=${detectedCorner.verdict} lamp_type=${detectedCorner.lamp_type} evidence="${(detectedCorner.evidence || '').slice(0, 80)}"`
      : lampDetectionRaw ? 'no struck corner identified in response' : 'call skipped or failed');

    // Layer 2 backstop (item 14): frontStruck=true but no lampObs from Call 1.
    // Migrated from perZone-based trigger to code-owned frontStruck — no prose dependency.
    // Uses the full Call-1 thread (Opus — thread carries 1568px images, Haiku-safe resize not applicable).
    // Expected input: ~22–33K tokens (system prefix cached + messages thread). max_tokens=512 covers
    // one tool_use block; observed backstop output at BL75JAU iter=0: 97 tokens.
    if (!_exhaustedCalls.has('call1') && !lampObs) {   // batch 89: backstop on every lot with no Call-1 lampObs
      console.log('[LAMP] Layer 2 backstop triggered — no Call-1 lamp observation');
      const { res: backstopRes, exhausted: backstopExhausted } = await with529Retry('backstop', () => fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: MODELS.assessPrimary,
          ...outputBudgetFor(MODELS.assessPrimary, 512),
          system: [{ type: 'text', text: ASSESSMENT_ENGINE_PROMPT, cache_control: { type: 'ephemeral', ttl: '1h' } }],
          messages: [
            ...messages,
            { role: 'assistant', content: rawText },
            { role: 'user', content: 'You identified impact damage in your assessment above. Call recordImpactObservation now, based on the photos and your assessment: record struckSide and damageSpan; set apertureExposed if the FRONT bumper is displaced or removed exposing the wing-to-bumper or lamp seam; and set rearApertureExposed if the REAR bumper is torn or displaced exposing the rear-quarter seam. Assess the front and rear apertures independently — do not assume the rear bumper is intact because the main impact is at the front.' },
          ],
          tools: [LAMP_OBS_TOOL],
          tool_choice: toolChoiceFor(MODELS.assessPrimary, { type: 'any' }),   // batch 246: auto for a model that rejects forcing → no tool block → the tier-1 floor below
        }),
      }));
      if (backstopExhausted || !backstopRes?.ok) {
        lampObs = tier1FloorLampObs();
        lampObsSource = 'layer2-backstop';
        console.warn('[LAMP] Layer 2 backstop 529-exhausted or error — tier-1 floor applied (apertureExposed:false)');
      } else {
        const backstopData = await backstopRes.json();
        console.log(`[LAMP] Layer 2: stop=${backstopData.stop_reason} input=${backstopData.usage?.input_tokens} output=${backstopData.usage?.output_tokens}`);
        await checkServedModel('backstop', backstopData);   // batch 246: fail loud on the wrong model
        const backstopBlock = (backstopData.content || []).find(b => b.type === 'tool_use' && b.name === 'recordImpactObservation');
        if (backstopBlock?.input) {
          const _side = normaliseImpactField(backstopBlock.input?.struckSide, STRUCK_SIDE_ENUM, 'central');
          const _span = normaliseImpactField(backstopBlock.input?.damageSpan, DAMAGE_SPAN_ENUM, 'full_width');
          lampObs = {
            struckSide:      _side.value,
            apertureExposed: Boolean(backstopBlock.input?.apertureExposed),
            damageSpan:      _span.value,
            rearApertureExposed: false,
            _sideDefaulted: _side.defaulted, _sideRejected: _side.rejected,
            _spanDefaulted: _span.defaulted, _spanRejected: _span.rejected,
          };
          lampObsSource = 'layer2-backstop';
          if (_side.defaulted) console.log(`[LAMP][DEFAULT] struckSide ${_side.rejected != null ? `invalid "${_side.rejected}"` : 'absent'} → central (neutral default — C2, inert for rear)`);
          if (_span.defaulted) console.log(`[LAMP][DEFAULT] damageSpan ${_span.rejected != null ? `invalid "${_span.rejected}"` : 'absent'} → full_width (over-warn ruling 08Jul)`);
          console.log(`[LAMP] Layer 2 observation: struckSide=${lampObs.struckSide} apertureExposed=${lampObs.apertureExposed} damageSpan=${lampObs.damageSpan}`);
        } else {
          lampObs = tier1FloorLampObs();
          lampObsSource = 'layer2-backstop';
          console.log('[LAMP] Layer 2 backstop failed — no tool block returned; tier-1 floor applied (apertureExposed:false)');
        }
      }
    }

    // Defensive floor: no observation after all layers on any lot (batch 89 — every car is checked now)
    // (guards against transient API failures on the forced path; should not fire in practice)
    if (!lampObs) {
      lampObs = tier1FloorLampObs();
      lampObsSource = 'no-arm';
      console.log('[LAMP] no observation after all layers; tier-1 floor applied (apertureExposed:false → £0)');
    }

    // Layer 3: unconditional trigger observability — one line per run, every lot
    lampObsSource = lampObsSource || 'no-arm';
    console.log(`[LAMP][TRIGGER] source=${lampObsSource}`);

    // Fault 1a — the aperture panel read now fires per aperture-suspect panel inside the
    // bumper-off rule (C3), targeted to that panel's frames; no early full-set single call.

    let lampResult = null;
    const _damagedLampsSeen = damagedHeadlampsSeen(perViewResults);   // batch 171 P3 count — batch 177 P3 (fog one-corner) reads it
    const _pairLampsSeen = damagedHeadlampsSeen(perViewResults, { countMissing: true });   // batch 248 B4 — the pair cap: damaged OR missing
    if (lampObs) {
      const derivedLampType = deriveLampType(enrichedVd);
      lampResult = computeLampResult(
        lampObs.struckSide, lampObs.apertureExposed, derivedLampType,
        detectedCorner?.verdict   || null,
        photoType,
        lampObs.damageSpan        || 'full_width',
        lampObs._spanDefaulted    === true,
        _pairLampsSeen   // batch 171 P3 — the pair needs two damaged headlamps seen; batch 248 B4: a missing lamp counts
      );
      lampResult.pairSplit = headlampPairSplit(perViewResults);   // batch 248 C3 — read only by the pair wording (lampPairMissingReason)
      console.log(`[LAMP] final: tier=${lampResult.tier} effectiveVerdict=${lampResult.effectiveVerdict} band=£${lampResult.lampAllowance} pairSplit=${JSON.stringify(lampResult.pairSplit)} type=${lampResult.lampType} source=${lampResult.lampTypeSource} (photo=${photoType ?? 'none'} spec=${derivedLampType}) assumed=${lampResult.lampTypeAssumed}`);
    }

    // Item 15 — enforce prose-ban on absolute side labels before any buyer-facing field is parsed.
    // Single chokepoint: rawText is final here (Call 2 already read it); parseAssessment and
    // _raw both receive the sanitized version so every surface is covered in one pass.
    const sanitizedRawText = sanitizeSideTerms(rawText);
    const assessment = parseAssessment(sanitizedRawText);
    assessment._raw = sanitizedRawText;
    assessment._market = market;
    assessment._frameZones = _frameZones; // { ok, frames:[{i,zones,windscreenLabel}] } — always-run frame-zone pass
    assessment._zoneDemotions = _zoneDemotions; // batch 119 — every per-view vote the frame-zone read contradicted (→ na)
    if (lampResult) assessment._lampResult = lampResult;
    assessment._photoOdometer = { value: photoOdometer, raw: _photoOdoRaw, confirm: enrichedVd._odometerConfirm ?? null };   // batch 177 P5 — stored every time, null included; batch 254 3: the Fable check
    assessment._damagedHeadlampsSeen = _damagedLampsSeen;   // batch 177 P3 — stamped so the one-corner test is auditable
    assessment._pairHeadlampsSeen = _pairLampsSeen;         // batch 248 B4 — the pair-cap count (damaged or missing), auditable
    assessment._lampObs = lampObs ? {
      struckSide:          lampObs.struckSide ?? 'central',
      apertureExposed:     lampObs.apertureExposed === true,
      rearApertureExposed: lampObs.rearApertureExposed === true,
      damageSpan:          lampObs.damageSpan ?? 'full_width',
      _spanDefaulted:      lampObs._spanDefaulted === true,
      _spanRejected:       lampObs._spanRejected ?? null,
      _sideDefaulted:      lampObs._sideDefaulted === true,
      _sideRejected:       lampObs._sideRejected ?? null,
      lampObsSource:       lampObsSource ?? null,
    } : null;

    // Append deterministic 2nd-lamp checklist item on full-width lots (before Supabase write)
    if (lampResult?.checklistEntry2nd) {
      const existing = (assessment['WhatsApp Inspection Checklist'] || '').trim();
      if (existing) {
        const itemCount = (existing.match(/^\d+[.)]/mg) || []).length;
        assessment['WhatsApp Inspection Checklist'] = existing + `\n${itemCount + 1}. ${lampResult.checklistEntry2nd}`;
      }
    }

    // Parts reconciliation — lamp band folded in; parts_sum is the sole repair figure
    const _sideScrubbed = [];
    const _partsBreakdownText = assessment['Parts Breakdown'] || '';
    const rawParts = parseParts(_partsBreakdownText, _sideScrubbed);
    assessment._sideScrubbed = _sideScrubbed; // provenance stamp — [] when scrub ran and changed nothing

    // Loud-fail on silent parse collapse (parts-parser-brittleness follow-up, loud-fail only —
    // format broadening deferred). BL75JAU class: the model closes rows in a format parseParts
    // doesn't match, every row fails, rawParts is [], and the repair total silently falls back to
    // the lamp-floor — a plausible-looking WRONG number. Detect it: table-shaped text (a line with
    // ≥2 pipes) that yielded ZERO parsed rows. A loud failure beats a silent wrong number.
    const _partsTextHasRows = _partsBreakdownText.split('\n').some(l => (l.match(/\|/g) || []).length >= 2);
    assessment._partsParseFailed = rawParts.length === 0 && _partsTextHasRows;
    if (assessment._partsParseFailed) {
      const _firstRow = _partsBreakdownText.split('\n').find(l => (l.match(/\|/g) || []).length >= 2) || '';
      console.error(`[PARTS][PARSE FAILED] Parts Breakdown has table-shaped rows but parseParts returned 0 — format mismatch; repair total would fall back to lamp-floor only. First row: ${JSON.stringify(_firstRow.trim())}`);
    }

    // (raw ledger computation moved above main call — Step 4a; assignments remain below)
    coreObs.costedParts  = pvResult.costedParts;
    coreObs.flaggedParts = pvResult.flaggedParts;
    assessment._pvVotes  = pvResult.pvVotesMap ?? null;

    // ── §9 FLAG-TRACE SEAM (batch 81) — dev-only, env-flagged, £0, never fires in prod ─────────────
    // Batch 79/81 could not name the line that removes a disagree panel's flag downstream (DL72FVX's
    // WHEEL_ARCH_MOULDING vanished silently). The §2 invariant re-establishes it regardless, but this
    // seam names WHERE it goes: when MQ_TRACE_FLAGS is set, it logs the disagree / single-MINOR flag
    // panelIds present at each stage, so ONE instrumented run bisects the removal to a code region. The
    // markers are on the amalgamate flags, so the trace follows the exact class the invariant guards.
    const _traceFlags = (stage) => {
      if (!process.env.MQ_TRACE_FLAGS) return;
      const ids = (coreObs.flaggedParts || [])
        .filter(f => f._amalgDisagree || f._amalgSingleMinor)
        .map(f => `${f.panelId}${f._amalgSingleMinor ? '(minor)' : ''}`);
      console.log(`[FLAG TRACE][${stage}] disagree/single-minor flags present: [${ids.join(', ')}]`);
    };
    _traceFlags('post-amalgamate');
    if (pvResult.pvVotesCollision) {
      assessment._pvVotesCollision = true;
      console.warn('[AMALG] key collision in pvVotes — duplicate canonical part name; see _pvVotesCollision marker');
    }
    console.log(`[PART VERDICTS][PER-VIEW] costedParts=${pvResult.costedParts.length} flaggedParts=${pvResult.flaggedParts.length}`);
    console.log('[PART VERDICTS][PER-VIEW] costedParts:', JSON.stringify(pvResult.costedParts));
    console.log('[PART VERDICTS][PER-VIEW] flaggedParts:', JSON.stringify(pvResult.flaggedParts));

    // ── Aperture-grille cost rule ──────────────────────────────────────────────
    // Code-owned, no model call. Condition: front bumper physically displaced
    // (apertureExposed) AND lamp-detect confirmed headlamp mount empty
    // (detectedCorner.verdict='missing'). Together these establish the grille is
    // absent — no bumper and no lamp means nothing sits between camera and
    // radiator. Per-view cannot reliably adjudicate absence (empty region reads
    // as damaged-present or clean-background per angle); the deterministic
    // structured pair overrides per-view amalgamation.
    // Distinct from the bumper-off panel floor rule (acts on wing/quarter, floors
    // downward): this acts on the grille and costs upward. No collision.
    // Note: detectedCorner.verdict is the RAW lamp-detect verdict — not
    // lampResult.effectiveVerdict, which is suppressed by LAMP_DETECTION_CONFIDENT_WORDING.
    if (lampObs?.apertureExposed === true && detectedCorner?.verdict === 'missing') {
      const grilleEntry = coreObs.costedParts.find(cp => cp.panelId === PANEL.GRILLE);
      if (!grilleEntry) {
        console.log('[AMALG][APERTURE] grille established absent but no canonical match — LOGGED, not applied');
      } else {
        const prior = grilleEntry._amalgMissing        ? 'cost (missing)'
          : grilleEntry.independentlyVisible === true  ? 'cost (damaged)'
          : grilleEntry._perViewClear                  ? 'clear (all-clean)'
          : 'floor';
        console.log(`[AMALG][APERTURE] "${grilleEntry.partName}" bumper-off + lamp-missing → force cost (replace), per-view said ${prior}`);
        grilleEntry.independentlyVisible = true;
        grilleEntry._amalgMissing = true;
        const fi = coreObs.flaggedParts.findIndex(fp => fp.panelId === PANEL.GRILLE);
        if (fi !== -1) coreObs.flaggedParts.splice(fi, 1);
      }
    }
    // ── End aperture-grille cost rule ─────────────────────────────────────────

    // Hard-fail if the per-view pipeline produced nothing while costed parts exist.
    // A bare return here would bypass the catch block and strand the session in
    // 'processing' until the dead-run window (lib/runLifecycle.mjs). Throwing routes through catch (2239–2258)
    // which resets promo→promo_redeemed (immediately retryable) and non-promo→failed
    // (retry via same stripe session_id passes payment_status=paid at no re-charge).
    if (pvResult.costedParts.length === 0 && rawParts.length > 0) {
      console.error(`[PER-VIEW][ABORT] pipeline produced 0 verdicts while ${rawParts.length} costed part(s) exist — aborting; session reset to retryable`);
      throw new Error('Assessment could not be completed — please retry');
    }

    // ── Bumper-off rule ────────────────────────────────────────────────────────
    // Code-owned, no model call. Runs BEFORE perception probe so the probe never
    // challenges a panel already demoted here.
    // Signal: bumper physically off (apertureExposed / rearApertureExposed from the
    // structured early call) → adjacent wing/quarter seam exposed → line demoted.
    // No peel/crush classification: bumper off is sufficient — the seam is exposed
    // regardless of how the bumper left.
    // Batch 103 (Vincent, 1 Sep 2026): the bumper-off DEMOTE is removed end-to-end — the
    // bumper's state never suppresses another part. Only the derivation below survives (it
    // feeds the fog rule + consequential seed, both of which ADD money). The old
    // collect-suspects / aperture-probe / deterministic-demote / aperture-rescue machinery
    // is gone; §4 adds a "state the limit" buyer note in its place.
    {
      // Adjacent-bumper LEDGER signal (code-owned fact) OR'd with the model flag.
      // A severe/displaced/missing bumper means the wing/quarter seam behind it is exposed →
      // the panel is aperture-suspect and cannot be certainly visible → floor to inspect, even
      // if the front-framed impact prompt never elicited the model aperture flag, and even if
      // the panel was SEVERE-overridden. Severity is read from the costed entry: _severeOverride
      // (≥2-SEVERE-vote path) OR _ledgerSeverity==='SEVERE' (stamped on every costed entry,
      // catching the normal damaged>0/clean===0 path and missing too). Bumpers aren't G-split,
      // so _gSeverity is never present on them — _ledgerSeverity is the field that covers them.
      const bumperSevereInLedger = (pid) => coreObs.costedParts.some(cp =>
        cp.panelId === pid && cp.independentlyVisible === true &&
        (cp._severeOverride === true || cp._ledgerSeverity === 'SEVERE'));
      const frontBumperSevere = bumperSevereInLedger(PANEL.FRONT_BUMPER);
      const rearBumperSevere  = bumperSevereInLedger(PANEL.REAR_BUMPER);
      // batch 100 (Vincent): the demote gates on whether the bumper is ACTUALLY OFF — a direct, positive
      // presence read — not on apertureExposed (which a destroyed wing sets with the bumper still fitted,
      // AK75RDX). frontBumperPresent === 'absent' is the ONLY positive trigger; present / cannot_tell /
      // missing / null all read as PRESENT → no demote, keep the cost (removing cost on an unreadable
      // signal is the under-cost direction, A4). The frontBumperSevere limb is KEPT (Vincent overruled the
      // drop): a severe-but-attached bumper still tears mounting furniture, the ambiguity the demote exists
      // for. apertureExposed is UNTOUCHED — the lamp path still gates all lamp cost on it.
      // REPLAY_BUMPER_LEGACY: dev-only A/B toggle (prod NEVER sets it) — reverts to the legacy apertureExposed
      // derivation so the fix can be measured against it on the SAME cassettes (per-view noise cancels).
      // batch 101 (Vincent, reversing the afternoon's keep-ruling): the severe limb is DROPPED. A demote must
      // not hang off a grade that moves — the severe grade proved run-unstable (AK75RDX severe on the re-capture,
      // not on the probe an hour earlier, same photos), and it fired ALONE on 4 present-bumper lots, masking
      // the whole fix. If the bumper is still ON you cannot see behind it, so there is nothing exposed to be
      // confused by — the confusion the demote exists for REQUIRES the bumper gone. So: absent, and only absent.
      const _bumperLegacy = process.env.REPLAY_BUMPER_LEGACY === 'true';   // dev A/B: old apertureExposed||severe derivation
      const _frontOffNew    = (lampObs?.frontBumperPresent === 'absent');
      const _rearOffNew     = (lampObs?.rearBumperPresent  === 'absent');
      const _frontOffLegacy = ((lampObs?.apertureExposed     === true) || frontBumperSevere);
      const _rearOffLegacy  = ((lampObs?.rearApertureExposed === true) || rearBumperSevere);
      const frontBumperOff = _bumperLegacy ? _frontOffLegacy : _frontOffNew;
      const rearBumperOff  = _bumperLegacy ? _rearOffLegacy  : _rearOffNew;
      // batch 107 — DECOUPLE THE WARNING FROM THE MONEY. The presence read wins the accuracy count
      // (3/4 vs 2/4) and keeps the money path, but on SF69YBB it reads a torn-off rear bumper as
      // PRESENT — and that same wrong read was also suppressing the §4 limit note, so the buyer got
      // "seriously impact-damaged … requiring replacement" asserted as fact, plus an eBay link, on a
      // panel the ground truth says is UNDAMAGED. A phantom is only cheap when the buyer is TOLD it
      // might be one. So the NOTE fires when EITHER derivation says the bumper is off.
      // ⛔ NOTE ONLY. These two values must never reach a money path, a zone, a gate input or a bid
      // parameter — a spurious note on a sound bumper is mild noise; a missing one is a confident
      // phantom with a shopping link, and A4 says which way that asymmetry should run.
      assessment._frontBumperOffAny = _frontOffNew || _frontOffLegacy;
      assessment._rearBumperOffAny  = _rearOffNew  || _rearOffLegacy;
      // batch 151 V3: WHICH limb said "off" — the §4 note may only say "torn away" when the presence read
      // says the bumper is ABSENT. The legacy limb fires on an exposed aperture (a missing garnish, a destroyed
      // wing) or a SEVERE bumper with the bumper still fitted (CK75ONW: _frontBumperOff=false, OffAny=true).
      // Note wording only — never read by money.
      assessment._bumperOffWhy = {
        front: bumperOffWhy(_frontOffNew, lampObs?.apertureExposed === true, frontBumperSevere),
        rear:  bumperOffWhy(_rearOffNew,  lampObs?.rearApertureExposed === true, rearBumperSevere),
      };
      console.log(`[BUMPER-OFF] frontBumperOff=${frontBumperOff} (present=${lampObs?.frontBumperPresent ?? 'missing'} severe=${frontBumperSevere}) rearBumperOff=${rearBumperOff} (present=${lampObs?.rearBumperPresent ?? 'missing'} severe=${rearBumperSevere})`);
      // Persist the authoritative bumper-off determination for the downstream fog-bumper rule
      // (Fix B, lib/partsCompleteness) — it runs after the gate, out of this block's scope.
      assessment._frontBumperOff = frontBumperOff;
      assessment._rearBumperOff  = rearBumperOff;
    }

    // ── End bumper-off rule ────────────────────────────────────────────────────

    // ── RADIATOR_PACK corroboration floor + low-centre escape hatch (post-amalgamate) ──
    // RADIATOR_PACK is hidden — only in frame when the front is torn open. A single damaged grade
    // among na's can false-cost £300. Floor it to inspection UNLESS the ledger shows a low-centre
    // front structural impact, which corroborates the rad by geometry (Vincent's trade ruling).
    // Lives HERE, not in amalgamate: the proxy (SLAM/FRONT_STRUCTURE severity) and the geometry
    // signals are produced after amalgamate and group iteration order is undefined, so the ledger
    // isn't reliably present during amalgamate. Code-owned proxy ONLY — NOT struckSide (defaults to
    // 'central' on absence → unsound) or heightBand (null on most runs). pvVotesMap is returned by
    // amalgamate and pvResult is in scope here; coreObs.costedParts/flaggedParts already assigned.
    {
      const radVotes = pvResult.pvVotesMap?.RADIATOR_PACK;
      const radEntry = coreObs.costedParts.find(cp => cp.panelId === PANEL.RADIATOR_PACK && cp.independentlyVisible === true);
      if (radEntry && radVotes && radVotes.damaged < 2) {
        // Escape-hatch proxy, read from the costed/flagged ledger (deterministic, code-owned):
        //   SLAM_PANEL severe — costed entry carries _severeOverride (≥2-SEVERE path) or _ledgerSeverity==='SEVERE'.
        //   FRONT_STRUCTURE severe — flag-class, so it lives in flaggedParts as the high-weight damage
        //     flag (weight:'high' + AMALG_REASON_FLAG_CLASS; the not-visible flag is weight:'medium').
        const slamSevere = coreObs.costedParts.some(cp =>
          cp.panelId === PANEL.SLAM_PANEL && cp.independentlyVisible === true &&
          (cp._severeOverride === true || cp._ledgerSeverity === 'SEVERE'));
        const frontStructureSevere = coreObs.flaggedParts.some(f =>
          f.panelId === PANEL.FRONT_STRUCTURE && f.weight === 'high' && f.reason === AMALG_REASON_FLAG_CLASS);
        if (slamSevere || frontStructureSevere) {
          console.log(`[RAD FLOOR] RADIATOR_PACK damaged=${radVotes.damaged} (single-grade, views=${radVotes.views}) BUT low-centre proxy fired (slamSevere=${slamSevere} frontStructureSevere=${frontStructureSevere}) → hatch=fired → £cost retained`);
          assessment._radPackDisposition = 'retained-proxy';
        } else {
          // Mirror the bumper-off demotion: iv=false in place → the gate strips it from the total
          // and the G-inject guard skips it. Push the specific inspection flag here so the gate's
          // generic strip reason is deduped out (it keys on partName).
          radEntry.independentlyVisible = false;
          radEntry._radUncorroborated = true;
          coreObs.flaggedParts.push({ panelId: PANEL.RADIATOR_PACK, partName: PANEL_DISPLAY[PANEL.RADIATOR_PACK], zone: radEntry.zone, weight: 'medium', reason: AMALG_REASON_RAD_UNCORROBORATED, _radUncorroborated: true });
          console.log(`[RAD FLOOR] RADIATOR_PACK damaged=${radVotes.damaged} (single-grade, views=${radVotes.views}) AND no low-centre proxy (slamSevere=false frontStructureSevere=false) → floor to inspection`);
          assessment._radPackDisposition = 'floored';
        }
      } else {
        // Rule did not fire: a corroborated costed rad entry (damaged≥2 / no votes) is retained
        // as-is; no costed rad entry at all → nothing to price. Purely observational stamp — no
        // behaviour change (the outcome above is exactly what the untouched rule already produced).
        assessment._radPackDisposition = radEntry ? 'retained-corroborated' : 'none';
      }
      // Step 5 interface — rad-pack grade carried off the amalgamate ledger record (accurate
      // three-state _ledgerSeverity, :1777; survives the iv flip above). Inert: nothing reads it today.
      assessment._radPackSeverity = radEntry ? (radEntry._ledgerSeverity ?? null) : null;
    }

    // ── KCD scrub retired (4d) ────────────────────────────────────────────────
    // The Key Cost Drivers list is now code-assembled from the finalised ledger
    // (_kcdParts, assembleKcdParts). Demoted/floored parts are absent from gatedParts
    // by construction, so they can never appear as drivers — the demoted-part line-drop
    // this scrub performed is preserved automatically. Model KCD prose is bound by the
    // claim-class binder (class 4 covers demoted-part claims). Closes the "kept until 4e" note.

    // ── VDS scrub retired (Step 4c) ───────────────────────────────────────────
    // The model no longer authors per-panel VDS prose, so there is nothing to
    // reframe — the per-panel damage section is code-assembled into _vdsParts after
    // finalisation (see assembleVdsParts below). The bumper-off seam reason now
    // reaches the buyer via the gate-generated Inspection Flag (BUMPER_OFF_SEAM_REASON
    // in applyVisibilityGate) and the assembled VDS block for the demoted panel.

    // ── Red Flags demoted-part scrub retired (4e) ─────────────────────────────
    // Absorbed into the claim-class binder (PART STATUS, class 4): a demoted/floored
    // part asserted as damaged or a cost driver is dropped there, keyed on the ledger's
    // iv:false set (which includes bumper-off demoted parts). Not stacked — the binder is
    // the single owner of demoted-part claim removal. Inner-structure concern still reaches
    // the buyer via the gate-generated Inspection Flag. Closes the "kept until 4e" note.

    // Perception probe retired — bumper-off rule demotes wing/quarter panels
    // deterministically before reconcile. Completeness probe will be built separately.

    // ── Sill rocker-discrimination read ──────────────────────────────────────
    // Fires ONLY when SILL is in the costed set (independentlyVisible=true after
    // amalgamate + bumper-off rule). Per-view votes SILL iv:true where a torn
    // door bottom meets sill height — correct perception, wrong attribution.
    // This call asks the discriminating question per-view never asks; code owns
    // the cost consequence: deformed+confident → cost; not-deformed → flag;
    // uncertain / null → floor to inspection flag (never costs a guess).
    {
      const sillEntry = coreObs.costedParts.find(cp => cp.panelId === PANEL.SILL && cp.independentlyVisible === true);
      if (sillEntry) {
        const sillResult = await runSillRockerRead(images, () => _exhaustedCalls.add('sill-rocker'));
        const confident  = sillResult?.confidence === 'med' || sillResult?.confidence === 'high';
        const deformed   = sillResult?.rocker_independently_deformed === true;
        let action;
        if (sillResult === null) {
          action = 'flag-uncertain';
        } else if (deformed && confident) {
          action = 'cost';
        } else if (!deformed) {
          action = 'flag-clean';
        } else {
          // deformed=true, confidence=low
          action = 'flag-uncertain';
        }
        console.log(`[SILL ROCKER] deformed=${sillResult?.rocker_independently_deformed ?? 'null'} confidence=${sillResult?.confidence ?? 'null'} → action=${action}`);
        if (action !== 'cost') {
          const reason = action === 'flag-clean'
            ? 'Sill/rocker condition: low damage at sill height reads as door-edge, not rocker deformation — verify inner sill on inspection.'
            : 'Sill condition not independently confirmable from photos — verify rocker/inner-sill on inspection.';
          const sillIdx = coreObs.costedParts.indexOf(sillEntry);
          if (sillIdx !== -1) coreObs.costedParts.splice(sillIdx, 1);
          coreObs.flaggedParts.push({ panelId: PANEL.SILL, partName: sillEntry.partName, zone: sillEntry.zone, weight: 'medium', reason });
        }
      } else {
        console.log('[SILL ROCKER] no SILL costed entry — skipped');
      }
    }
    // ── End sill rocker-discrimination read ───────────────────────────────────

    // ── Bonnet skin-vs-displaced discriminator read ───────────────────────────
    // Mirror of the sill read, OPPOSITE direction. Per-view disagrees on a displaced-but-intact
    // bonnet (proud edge / open shut-line read as damage by some views, intact by others), so
    // amalgamate floors it (_amalgDisagree). At ratio≥0.70 the sticky pass below would rescue that
    // floor to a phantom cost. This read asks whether the hood SKIN itself is deformed; a confident
    // "skin intact" converts the disagree-floor to a genuine CLEAR — dropping the _amalgDisagree
    // flag (so sticky's input set no longer contains it) and marking the twin _perViewClear (so the
    // gate strips any model Bonnet row with no flag). ONE-WAY: only clears on a confident
    // skin-intact read; a genuinely skin-damaged or uncertain/failed bonnet keeps its floor (a real
    // one can still be rescued by sticky at ratio≥0.70). Runs pre-sticky AND pre-gate by placement.
    {
      const bonnetFlag = coreObs.flaggedParts.find(f => f.panelId === PANEL.BONNET && f._amalgDisagree);
      const bonnetTwin = coreObs.costedParts.find(cp =>
        cp.panelId === PANEL.BONNET && cp.independentlyVisible === false &&
        !cp._perViewClear && !cp._amalgMissing && !cp._amalgUncorroborated &&
        !cp._amalgNotVisible && !cp._radUncorroborated);
      if (bonnetFlag && bonnetTwin) {
        const bonnetRead  = await runBonnetSkinRead(images, () => _exhaustedCalls.add('bonnet-skin'));
        const confident   = bonnetRead?.confidence === 'med' || bonnetRead?.confidence === 'high';
        const skinDamaged = bonnetRead?.skin_damaged === true;
        const action = bonnetRead === null       ? 'leave-floor-null'
                     : (!skinDamaged && confident) ? 'clear'
                     : skinDamaged && confident    ? 'leave-floor-damaged'
                     : 'leave-floor-uncertain';
        console.log(`[BONNET_READ] skin_damaged=${bonnetRead?.skin_damaged ?? 'null'} confidence=${bonnetRead?.confidence ?? 'null'} → action=${action}`);
        if (action === 'clear') {
          // Floor → CLEAR. Drop the disagree flag (removes it from sticky's input set AND from the
          // buyer flags), mark the twin _perViewClear (gate strips any model Bonnet row, no gate
          // flag), and add ONE neutral low-weight breadcrumb — NOT _amalgDisagree, NOT a cost, so
          // nothing sticky or the gate acts on it.
          const fi = coreObs.flaggedParts.indexOf(bonnetFlag);
          if (fi !== -1) coreObs.flaggedParts.splice(fi, 1);
          bonnetTwin._perViewClear   = true;
          bonnetTwin._bonnetDisplaced = true;
          delete bonnetTwin._amalgDisagree;   // batch 81 §2: the skin-read genuinely CLEARED this disagree — drop the marker so the invariant does not re-add a disagree flag
          coreObs.flaggedParts.push({
            panelId: PANEL.BONNET, partName: PANEL_DISPLAY[PANEL.BONNET], zone: bonnetTwin.zone, weight: 'low',
            reason: 'Bonnet sits proud / shut line disturbed — hood skin intact; refits with the structural repair, no separate panel cost.',
            _bonnetDisplaced: true,
          });
          console.log('[BONNET_READ] CLEAR — displaced-but-intact bonnet: dropped disagree floor, marked _perViewClear, breadcrumb added (no cost, no sticky target)');
        }
      } else {
        console.log(`[BONNET_READ] gate skip — bonnet not disagree-floored (flag=${!!bonnetFlag} twin=${!!bonnetTwin})`);
      }
    }
    // ── End bonnet skin-vs-displaced discriminator read ───────────────────────

    // ── In-zone sticky cost rescue (Option B) ─────────────────────────────────
    // Code-owned, no model call. Promotes a disagree-FLOORED panel back to cost when the
    // vote split is lopsided toward damage AND the panel sits in a struck zone. Kills the
    // disagree→floor knife-edge swing (LP71NSU £3,685↔£2,965): amalgamate's disagree branch
    // (:1672) floors any panel with BOTH damaged>0 AND clean>0, ignoring the damaged:clean
    // ratio, so model run-to-run variance on a single clean vote flips a heavily-damaged
    // panel in/out of the total. This pass restores the panel when ≥STICKY_COST_THRESHOLD of
    // resolving views called it damaged.
    //
    // ONE-WAY: this pass ONLY sets independentlyVisible false→true on _amalgDisagree entries.
    // It never demotes, never touches a non-disagree-floored panel. Its input set
    // ({iv:false + _amalgDisagree}) is DISJOINT from the demotion rules above (bumper-off/rad/
    // sill all act on iv:true only), so a rescued panel cannot be re-demoted here and order
    // is immaterial — running last makes the promotion sticky.
    //
    // The cost materialises only because the model authored a Parts Breakdown row for the
    // panel: the gate keeps that row iff the matching verdict is iv:true (lib/parts.mjs :254),
    // it does NOT inject rows. So we GUARD on a matching rawParts row — without one, flipping
    // iv:true would drop the flag and produce no cost (the panel would vanish). No row → leave
    // floored, flag intact.
    {
      // Struck set: model-classified zones (coreObs.perZone, ANY eventType) ∪ listing-derived
      // front/rear. Byte-identical to the _struckZoneSet built later at the FLAG SUPPRESS block,
      // computed earlier here where perZone + frontStruck/rearStruck are already in scope.
      const stickyStruck = new Set((coreObs.perZone || []).map(z => z?.zone).filter(Boolean));
      if (frontStruck) stickyStruck.add('front');
      if (rearStruck)  stickyStruck.add('rear');

      // Count _amalgDisagree flags per panelId so we only rescue an UNAMBIGUOUS match — a
      // G-split instance (pvVotes keyed by _instanceKey) or a bare-panelId collision cannot be
      // matched to amalgamate's own vote counts with certainty → skip (fail-safe: stay floored).
      const disagreeCountByPanel = new Map();
      for (const f of coreObs.flaggedParts) {
        if (f._amalgDisagree) disagreeCountByPanel.set(f.panelId, (disagreeCountByPanel.get(f.panelId) || 0) + 1);
      }

      const pvVotes = pvResult.pvVotesMap || {};
      // Snapshot the flag list — we splice rescued entries out of coreObs.flaggedParts inside the loop.
      for (const flag of [...coreObs.flaggedParts]) {
        if (!flag._amalgDisagree) continue;
        const panelId = flag.panelId;

        // (a) unambiguous disagree match + amalgamate's OWN damaged/resolving (no recompute).
        if ((disagreeCountByPanel.get(panelId) || 0) !== 1) {
          console.log(`[AMALG][STICKY] ${panelId} — ${disagreeCountByPanel.get(panelId)} disagree flags share this panelId (G-split/collision) → ambiguous vote match, floor retained`);
          continue;
        }
        const votes = pvVotes[panelId];
        if (!votes || votes.branch !== 'disagree' || !(votes.resolving > 0)) {
          console.log(`[AMALG][STICKY] ${panelId} — no clean disagree vote entry in pvVotesMap (branch=${votes?.branch ?? 'absent'}) → floor retained`);
          continue;
        }
        const ratio = votes.damaged / votes.resolving;

        // (d) COST class only — the disagree branch does NOT gate on isFlagOnly, so a flag-class
        // panel can carry a disagree floor; never promote one. effClass exactly as amalgamate (:1562).
        const rawClass = PANEL_BEHAVIOUR[panelId];
        const effClass = rawClass === PANEL_CLASS.EV_CONDITIONAL ? EV_PANEL_RESOLVED_CLASS[panelId] : rawClass;
        if (effClass !== PANEL_CLASS.COST) {
          console.log(`[AMALG][STICKY] ${panelId} ratio=${ratio.toFixed(3)} — effClass=${effClass} not COST → floor retained`);
          continue;
        }

        // (b) lopsided toward damage and (c) zone struck.
        if (ratio < STICKY_COST_THRESHOLD) continue;
        if (!stickyStruck.has(flag.zone)) {
          console.log(`[AMALG][STICKY] ${panelId} damaged=${votes.damaged}/${votes.resolving} ratio=${ratio.toFixed(3)} zone=${flag.zone} NOT struck=[${[...stickyStruck].join(', ')}] → floor retained`);
          continue;
        }

        // GUARD: cost only materialises if the model authored a Parts Breakdown row for this
        // panel (the gate keeps it; it never injects). No row → flipping iv would vanish the
        // panel (no cost, no flag) → leave floored.
        if (!rawParts.some(p => p.panelId === panelId)) {
          console.log(`[AMALG][STICKY] ${panelId} damaged=${votes.damaged}/${votes.resolving} ratio=${ratio.toFixed(3)} zone=${flag.zone} struck — no model Parts row to cost; floor retained`);
          continue;
        }

        // Locate the disagree-floor costed twin: iv:false carrying the _amalgDisagree marker and NONE
        // of the other floor/clear markers (the disagree branch pushes exactly this shape — batch 81 §1
        // added _amalgDisagree to the costed entry; the exclusions below are unchanged and still isolate
        // it from per-view-clear / missing / uncorroborated / not-visible / rad / bumper-off twins).
        const twin = coreObs.costedParts.find(cp =>
          cp.panelId === panelId &&
          cp.independentlyVisible === false &&
          !cp._perViewClear && !cp._amalgMissing && !cp._amalgUncorroborated &&
          !cp._amalgNotVisible && !cp._radUncorroborated);
        if (!twin) {
          console.log(`[AMALG][STICKY] ${panelId} ratio=${ratio.toFixed(3)} — no bare disagree-floor costed twin found → floor retained`);
          continue;
        }

        // Promote: iv true (gate keeps the model row → costs once) + drop the flag so it does
        // not ALSO surface in Inspection Flags (_flaggedParts is built downstream at FLAG SUPPRESS).
        twin.independentlyVisible = true;
        twin._stickyRescued = true;
        delete twin._amalgDisagree;   // batch 81 §1: rescued = CONFIRMED, no longer a disagree (so the gate/§2 invariant do not treat it as costed-but-flagged)
        const fi = coreObs.flaggedParts.indexOf(flag);
        if (fi !== -1) coreObs.flaggedParts.splice(fi, 1);
        console.log(`[AMALG][STICKY] ${flag.partName} damaged=${votes.damaged}/${votes.resolving} ratio=${ratio.toFixed(3)} zone=${flag.zone} struck → cost (was disagree-floor)`);
      }
    }
    _traceFlags('post-sticky-and-flank-reads');
    // ── End in-zone sticky cost rescue ─────────────────────────────────────────

    // ── Attribution probe (commit 2) — universal per-panel claim challenge ──────
    // Option B: fire over the surviving costed set (iv:true) right here, after every upstream floor
    // (aperture/RAD/sticky/zone) has run — universal by construction, no wasted calls, no skip
    // bookkeeping (skipped-already-floored stays in the action enum as documented-unreachable under
    // B). One-way: a verdict may FLOOR, never promote. Code-owned money systems are EXEMPT: rad-pack
    // (disposition machinery above is sole owner) — probe fired for telemetry, no mutation; HEADLAMP
    // (lamp-band allowance does not read iv) — skipped entirely, no vision call, no verdict.
    // Action enum: exempt-rad | exempt-lamp | probe-error | kept | unconfirmed-kept | r2-severe-kept |
    // floored (+ skipped-already-floored, documented-unreachable under B). batch 163 T1 added
    // r2-severe-kept: the verdict contradicted the claim, but ≥2 views graded the panel SEVERE and none
    // graded it clean, so the money stays. It is a KEEP — iv is untouched and no flag is raised.
    assessment._attributionProbe = { ok: true, panels: [] };
    {
      const _probeSurvivors = coreObs.costedParts.filter(cp => cp.independentlyVisible === true);
      const _probeOne = async (cp) => {
        const _missing = cp._amalgMissing === true;
        const _graded = PROBE_SEVERITY_WORDING[cp._ledgerSeverity] ? cp._ledgerSeverity : null;
        if (!_graded) console.log(`[ATTRIB PROBE] ${cp.panelId} no ledger grade → MODERATE wording (guard)`);
        const grade = _graded || 'MODERATE';
        // HEADLAMP: lamp-band money is code-owned (does not read iv) — probe-exempt, no vision call.
        if (cp.panelId === PANEL.HEADLAMP) {
          return { cp, grade, missing: _missing, frames: 'exempt', frameSource: 'exempt-lamp', r: null, exempt: 'exempt-lamp' };
        }
        const claimWording = _missing ? PROBE_MISSING_WORDING : PROBE_SEVERITY_WORDING[grade];
        const { indices, source } = selectProbeFramesForPanel(cp, _frameZones, lampObs?.apertureExposed === true);   // batch 136 A: no side input
        const r = await runAttributionProbe(images, indices, PANEL_DISPLAY[cp.panelId], claimWording, _missing, () => _exhaustedCalls.add('attribution-probe'));
        return { cp, grade, missing: _missing, frames: indices ? indices : 'full-set', frameSource: source, r };
      };
      // batch 250: the first all-photos probe runs ALONE and writes the image cache; the rest run in parallel and read it
      // (in parallel they would each pay the full image write). Results keep the survivors' order.
      const _firstAll = _probeSurvivors.findIndex(cp => cp.panelId !== PANEL.HEADLAMP
        && selectProbeFramesForPanel(cp, _frameZones, lampObs?.apertureExposed === true).indices === null);
      const _firstResult = _firstAll >= 0 ? await _probeOne(_probeSurvivors[_firstAll]) : null;
      const _probeResults = await Promise.all(_probeSurvivors.map((cp, i) => (i === _firstAll ? _firstResult : _probeOne(cp))));
      const _attribFloored = [];
      for (const { cp, grade, missing, frames, frameSource, r, exempt } of _probeResults) {
        const claim = missing
          ? `${PANEL_DISPLAY[cp.panelId]} is ${PROBE_MISSING_WORDING}`
          : `${PANEL_DISPLAY[cp.panelId]} is ${PROBE_SEVERITY_WORDING[grade]}`;
        let action;
        if (exempt) {
          action = exempt;                                         // exempt-lamp — no vision call, no mutation
        } else if (cp.panelId === PANEL.RADIATOR_PACK) {
          action = 'exempt-rad';                                   // telemetry only, no mutation
        } else if (r === null) {
          action = 'probe-error';                                 // infra-failure → KEEP
        } else if (probeVerdictAction(r.verdict, missing) === 'kept') {
          action = 'kept';
        } else if (probeVerdictAction(r.verdict, missing) === 'unconfirmed-kept') {
          // batch 136 task B: cannot-determine never deletes money. The panel STAYS costed (iv unchanged) and the buyer
          // is told the second check could not confirm it, so he can strike the line.
          coreObs.flaggedParts.push({
            panelId:  cp.panelId,
            partName: PANEL_DISPLAY[cp.panelId],
            zone:     cp.zone,
            weight:   'medium',
            reason:   attribUnconfirmedWording(PANEL_DISPLAY[cp.panelId], missing),
            _attribUnconfirmed: true,
          });
          action = 'unconfirmed-kept';
        } else if (r2SevereKeep(cp._perViewGrades)) {
          // batch 163 T1 (Vincent, 20 Sep) — R2: THE PROBE MAY NOT ZERO A PANEL EVERY VIEW GRADED SEVERE.
          // The probe is one re-read of a few frames. When two or more separate views already graded this
          // panel SEVERE and not one view called it clean, that is the stronger evidence, and a single
          // contradicting re-read must not delete the money. Measured before it was built (batch 160 §4):
          // on the 16-lot corpus this fires on exactly two panels, GY75CJU FRONT_WING and SD75YGC GRILLE,
          // both labelled damaged and both MISSES today.
          const g = cp._perViewGrades || [];
          console.log(`[PROBE][R2] ${cp.panelId} kept — severe views:[${g.filter(x => x.sev === 'SEVERE').map(x => x.view).join(',')}] clean:none (na/missing neutral)`);
          action = 'r2-severe-kept';
        } else {
          // FLOOR — only a verdict that POSITIVELY contradicts the claim (PROBE_CONTRADICTS). Mirror the zone-floor flag
          // push EXACTLY (:3748-3755); only the marker differs.
          cp.independentlyVisible = false;
          cp._attribFloored = true;
          coreObs.flaggedParts.push({
            panelId:  cp.panelId,
            partName: PANEL_DISPLAY[cp.panelId],
            zone:     cp.zone,
            weight:   grade === 'SEVERE' ? 'high' : 'medium',
            reason:   attribFlagWording(PANEL_DISPLAY[cp.panelId], grade, missing, r?.verdict ?? null),
            _attribFloored: true,
          });
          _attribFloored.push({ partName: PANEL_DISPLAY[cp.panelId] });
          action = 'floored';
        }
        assessment._attributionProbe.panels.push({
          panelId: cp.panelId, claim, verdict: r ? r.verdict : action,
          note: r ? r.note : '', frames, action,
        });
        console.log(`[ATTRIB PROBE] ${cp.panelId} ${r ? r.verdict : action} ${action} frames=${frameSource}`);
      }

      // Post-application prose scrub retired (4d/4e) — probe-floored panels set iv:false, so they
      // are in the claim binder's demoted set. KCD is code-assembled (floored parts absent from the
      // ledger by construction); Red Flags probe-floored claims are dropped by PART STATUS (class 4).
      // Single owner, not stacked. _attribFloored retained for the flag-push bookkeeping above.
    }
    // ── End attribution probe ───────────────────────────────────────────────────

    // Grille-set allowance detection: fires when per-view or aperture rule established
    // the front grille missing (_amalgMissing) and the main call did not price it.
    const grilleIsMissing     = coreObs.costedParts.some(cp => cp._amalgMissing === true && normName(cp.partName) === normName('front grille'));
    const grilleAlreadyPriced = rawParts.some(p => normName(p.name) === normName('front grille'));
    const grilleAllowance     = (grilleIsMissing && !grilleAlreadyPriced) ? 250 : 0;
    if (grilleAllowance > 0) console.log('[GRILLE BAND] front grille established missing, not in main-call Parts Breakdown — queuing £250 allowance');

    const bandKey = derivePriceBand(enrichedVd.bregoValuation?.trade_average_valuation ?? null);
    if (bandKey) {
      console.log(`[PRICE TABLE] band=${bandKey} (trade_avg=£${enrichedVd.bregoValuation.trade_average_valuation} source=${enrichedVd.bregoValuation._source ?? 'Brego'})`);
    } else {
      console.log('[PRICE TABLE] no trade_average_valuation — all panels retain model figures (Q2 fallback)');
    }
    // batch 158 A2 — persist the band the ledger was priced at. The buyer's Edit control re-prices a line
    // repair ↔ replace from the SAME grid (lib/priceBand.mjs), and the edit layer runs long after this
    // request, so the band has to be on the assessment or it cannot be consulted. Read-only downstream;
    // a report stored before this batch simply has no band and is offered the amount override only.
    assessment._priceBandKey = bandKey ?? null;

    // Spec-table lamp band, computed at request scope regardless of tier / lampObs — the tier-1 orphan
    // clamp (reconcileParts) needs a band even when the lamp machinery never fired (undisplaced front).
    // batch 113: this used to pass detection as null on the premise that "the orphan path has no lamp-detect
    // read". That premise has been false since batch 89 — lamp-detect runs on every lot and is joined above —
    // so the orphan band now follows the same ruled precedence as the tier-2 band: photograph, then spec, then
    // the LED default. Single owner of the resolution: resolveLampBand (shared with computeLampResult).
    const _specLampType = deriveLampType(enrichedVd);
    const { resolvedType: _specLampResolvedType, bandValue: specLampBand, lampTypeAssumed: specLampAssumed, lampTypeSource: _orphanTypeSource } = resolveLampBand(_specLampType, photoType);
    console.log(`[LAMP][SPEC-BAND] type=${_specLampType || 'indeterminate'} photo=${photoType ?? 'none'} → source=${_orphanTypeSource} band=£${specLampBand} assumed=${specLampAssumed}`);

    const { parts: reconciledParts, allowanceParts } = reconcileParts(rawParts, lampResult, coreObs.costedParts, grilleAllowance, bandKey, specLampBand, specLampAssumed, HEADLAMP_BANDS[HEADLAMP_BAND_DEFAULT]);

    // Phase 2 — visibility gate (Test 1); lamp rows are rule-B paired. A1 (Vincent 5 Aug): a
    // precautionary (iv≠true) mandated lamp is now moved OUT of the repair total into an inspection
    // allowance — the gate returns those rows in gateAllowanceParts; merge them into allowanceParts
    // (same £0-in-total, band-shown-as-allowance treatment as the reconcileParts lamp allowances).
    // Exception (batch 111, Vincent 11 Sep): the full-width lamp PAIR stays costed with a strike-the-line flag.
    const { gatedParts, gateAllowanceParts } = applyVisibilityGate(reconciledParts, coreObs.costedParts, coreObs.flaggedParts, lampResult);
    if (gateAllowanceParts?.length) allowanceParts.push(...gateAllowanceParts);
    _traceFlags('post-gate');

    // Tier-1 orphan clamp disclosure — reconcileParts marks assumed-LED orphan rows; the disclosure
    // follows the assumption, so emit the assumed-LED inspection flag here wherever such a row survives
    // the gate. computeLampResult carries the same disclosure as prose on the tier-2 assumed path; the
    // orphan has no prose surface, so it gets the flag instead. Single-owner wording: LAMP_ASSUMED_DISCLOSURE.
    // batch 242 Part 11: a function so the notes-confirm step (below) runs the SAME disclosure for a headlamp it adds.
    const _emitOrphanLampDisclosure = () => {
      for (const gp of gatedParts) {
        if (!gp._orphanAssumedDisclosure) continue;
        if (coreObs.flaggedParts.some(f => normName(f.partName) === normName(gp.name) && f._orphanLampDisclosure)) continue;
        coreObs.flaggedParts.push({
          partName: gp.name, zone: 'front', weight: 'medium',
          reason: LAMP_ASSUMED_DISCLOSURE, _orphanLampDisclosure: true, _gateGenerated: true,
        });
        console.log(`[LAMP ORPHAN] "${gp.name}" assumed-LED disclosure flag emitted`);
      }
    };
    _emitOrphanLampDisclosure();
    // batch 112 task 2 (Vincent, 11 Sep) — the SAME disclosure on the tier-2 path. On a tier-2 lot with an
    // indeterminate spec the buyer is charged the higher LED band (2 × on a pair), and since 0724bfd (2 Jun)
    // the only sentence saying the type was ASSUMED lived in _lampResult.verdictLine, which no surface reads.
    // Follows the orphan mechanism above rather than reviving the dead verdictLine → page/PDF chain; one
    // flag per lot, raised only when a lamp is actually in the money. Single owner: LAMP_ASSUMED_DISCLOSURE.
    const _emitTier2LampDisclosure = () => {
      const _t2Disclosure = tier2LampDisclosureFlag(lampResult, gatedParts, coreObs.flaggedParts, LAMP_ASSUMED_DISCLOSURE);
      if (_t2Disclosure) {
        coreObs.flaggedParts.push(_t2Disclosure);
        console.log(`[LAMP] tier-2 assumed-type disclosure flag emitted (type=${lampResult.lampType}, band £${lampResult.lampAllowance})`);
      }
    };
    _emitTier2LampDisclosure();
    // batch 114 task 2 — the struck-side headlamp ask goes back into the WhatsApp checklist. batch 115: on TIER 2
    // ALONE — costed or shelved (A1), the lamp gets the ask. lib/parts.mjs owns the rule.
    {
      const _lampAsk = lampChecklistItem(lampResult);
      if (_lampAsk) {
        const _before = assessment['WhatsApp Inspection Checklist'];
        assessment['WhatsApp Inspection Checklist'] = appendChecklistItem(_before, _lampAsk);
        console.log((_before || '').trim()
          ? '[LAMP] struck-side headlamp checklist item appended (batch 114)'
          : '[LAMP] checklist section empty — struck-side headlamp item not appended');
      }
    }

    // Option G — inject code-owned cost lines for G-split COSTED instances.
    // These entries were filtered out of the model-facing ledger (see ledgerPreamble) so the
    // model emitted no Parts Breakdown row for them. Code prices them here from PANEL_PRICE_TABLE
    // at the lot's band figure. Injected post-gate: the gate only sees reconciledParts (model
    // output); injected rows are never gated, never deduped, summed by sumPartsRealistic identically
    // to any normal row. Two COSTED instances of the same panel → two injected lines → 2× table
    // figure. Locked Option A reconciliation is preserved: no new sum path, no divergence flag.
    for (const e of coreObs.costedParts) {
      if (!e._gOwned) continue;
      // Honour the gate demotion: a _gOwned entry that amalgamate/the gate demoted to
      // inspection (independentlyVisible=false) must NOT be re-costed here. The demotion is a
      // fact set on coreObs.costedParts; the gate already stripped the row and moved it to
      // inspection flags. Re-injecting full table cost would put a stripped panel back into
      // the repair total (it must stay in inspection flags only).
      if (e.independentlyVisible === false) {
        console.log(`[G INJECT] ${e.panelId} skipped — demoted (iv=false); not re-costed`);
        continue;
      }
      // batch 160 R1 — quarter/wing called straight by a side-on member view goes to Inspection Flags,
      // not the ledger. Runs BEFORE the band lookup: the outcome does not depend on a price, and a
      // band-less lot must reach the same answer. The model row is stripped here too — the rule says
      // "no £ on the ledger for it", and ledgerPreamble hiding the panel does not guarantee the model
      // wrote no row (:5077 records the row as non-deterministic). Nothing here reads rawParts: the
      // strip is the consequence of the decision, never an input to it (ruling A).
      if (e.panelId === PANEL.REAR_QUARTER || e.panelId === PANEL.FRONT_WING) {
        const sideOnClear = r1SideOnClearView(e._perViewGrades, assessment._frameZones);
        if (sideOnClear) {
          let r1Stripped = 0;
          for (let i = gatedParts.length - 1; i >= 0; i--) {
            if (gatedParts[i].panelId === e.panelId) { gatedParts.splice(i, 1); r1Stripped++; }
          }
          e.independentlyVisible = false;
          e._r1SideOnClear = true;
          coreObs.flaggedParts.push({
            panelId:  e.panelId,
            partName: PANEL_DISPLAY[e.panelId],
            zone:     e.zone,
            weight:   'high',
            reason:   R1_SIDE_CLEAR_WORDING[e.panelId],
            _r1SideOnClear: true,
          });
          console.log(`[G INJECT][R1] ${e.panelId} NOT costed — side-on view:${sideOnClear.view} zones=[${sideOnClear.zones.join(',')}] graded it clean; → Inspection Flags (model rows stripped=${r1Stripped})`);
          continue;
        }
      }
      if (!bandKey) {
        console.log(`[G INJECT] ${e.panelId} floored — no band (no Brego trade valuation)`);
        continue;
      }
      const tableEntry = PANEL_PRICE_TABLE[e.panelId]?.[bandKey];
      if (!tableEntry) {
        console.log(`[G INJECT] ${e.panelId} floored — no table entry for band "${bandKey}"`);
        continue;
      }
      // batch 209 3 (Vincent, 2 Oct): ruling A applies where the model wrote no row. A code-injected BODY panel enters as
      // a REPAIR and applyGradeOwnsAction (lib/labour.mjs, SEVERE_OVERRIDE_THRESHOLD) decides: a bolt-on becomes replace
      // only with ≥2 SEVERE photos; a welded panel is never upgraded. Non-body parts (mirror, glass…) are unchanged.
      const action = isBodyPanel(e.panelId) ? 'repair' : (e._gSeverity === 'SEVERE' ? 'replace' : 'repair');
      // Strip any model-emitted row for this panel — model's row is non-deterministic (some runs
      // emit it, others don't). Code owns the cost for _gOwned panels via injection; the model
      // row would double-count if present. Reverse-iterate to splice safely in-place.
      let strippedCount = 0;
      for (let i = gatedParts.length - 1; i >= 0; i--) {
        if (gatedParts[i].panelId === e.panelId) { gatedParts.splice(i, 1); strippedCount++; }
      }
      gatedParts.push({
        panelId:  e.panelId,
        name:     PANEL_DISPLAY[e.panelId],
        action,
        oem:      tableEntry.oem,
        used:     tableEntry.used,
        _tableMandated: true,
        _gOwned:  true,
      });
      console.log(`[G INJECT] ${e.panelId} stripped-model-rows=${strippedCount} action=${action} used=£${tableEntry.used} oem=£${tableEntry.oem} band=${bandKey}`);
    }

    // ── batch 242 C — a panel the notes name, confirmed by the photos (rulings 1-5, Vincent 30 Oct) ──────────────────
    // The narrow question saw the photos and a code-owned question — never the note. A confirmed panel is FINAL: it is
    // added here, after G INJECT, and skips the vote, G split, paired-flank logic, the attribution probe, R1/R2, the
    // model-row gate and sticky. It still passes stripBodyIneligible, applyGradeOwnsAction, labour and every surface.
    // Ruling 5: a single-instance panel already charged is not asked (the line says "costed" directly). Ruling 4: cost
    // the difference between the confirmed count and the rows already charged. lib/notesConfirm.mjs owns the rules.
    {
      markPhase('ledger-probes', { stamp: true });   // batch 252 A2: ledger build, bonnet/sill reads, attribution probes
      const _nRead = await notesReadPromise;
      const _countAnswers = await notesCountAskPromise;
      const _chargedNow = (id) => gatedParts.some(r => r?.panelId === id && isChargedRow(r));
      const _singles = notesPanels(_nRead).filter(id => !isCountPanel(id));
      const _skipped = _singles.filter(_chargedNow);
      for (const id of _skipped) console.log(`[NOTES CONFIRM] ${id} already charged — question skipped (ruling 5)`);
      const _yesNoAnswers = await askPanels(images, _singles.filter(id => !_chargedNow(id)), { retry: with529Retry });
      markPhase('notes-questions');   // batch 252 A2
      // Part 9 (Vincent, 3 Nov): photos confirm WHETHER; the note sets the minimum count (code-read, never a model).
      const _answers = applyNoteMinimum([..._countAnswers, ..._yesNoAnswers], _nRead);
      // Part 11: a confirmed headlamp is priced from the lamp band THIS lot's engine headlamp rows use — the tier-2 result
      // when the lamp machinery fired (reconcileParts prices those rows from it), else the request-scope spec band (the
      // orphan path). Already resolved above; not re-resolved here. The figures live in lib/lampBands.mjs.
      const _lamp = (lampResult?.tier2Fired && lampResult.lampAllowance)
        ? { type: lampResult.lampType, band: lampResult.lampAllowance, assumed: lampResult.lampTypeAssumed === true, tier2: true }
        : { type: _specLampResolvedType, band: specLampBand, assumed: specLampAssumed === true, tier2: false };
      const _added = applyConfirmations({ gatedParts, answers: _answers, bandKey, priceTable: PANEL_PRICE_TABLE, isCharged: isChargedRow, lamp: _lamp });
      // …and the same "type assumed" disclosure an engine headlamp gets (both steps are idempotent).
      if (_added.some(r => r._lampMandated)) { _emitOrphanLampDisclosure(); _emitTier2LampDisclosure(); }
      // Part 13: the notes + photos settle the engine's set-aside headlamp — its £0 allowance row and A1 flag go.
      const _settled = settleLampAllowance({ added: _added, allowanceParts, flaggedParts: coreObs.flaggedParts });
      assessment._notesConfirm = { answers: _answers, skipped: _skipped, added: _added.map(r => r.panelId),
        ...(_settled.allowance.length || _settled.flags.length ? { settledLamp: { allowanceRows: _settled.allowance.length, flags: _settled.flags.length } } : {}) };
    }

    // ── batch 177 M1 — MEASUREMENT SWITCH, OFF BY DEFAULT (Vincent rules on turning it on) ──────────
    // Question: cost a disputed panel (batch 156 flags it, uncosted) when at least one damaged vote is MODERATE or worse.
    // On: price it from the grid by grade (MODERATE → repair: panel work carries it, via applyGradeOwnsAction below;
    // SEVERE → replace at the band), strip any model row, and word its flag as costed. Off: nothing here runs.
    if (M1_COST_DISPUTED) {
      for (const cp of coreObs.costedParts) {
        if (!cp._amalgDisagree || !['MODERATE', 'SEVERE'].includes(cp._ledgerSeverity)) continue;
        if (PANEL_BEHAVIOUR[cp.panelId] !== PANEL_CLASS.COST) continue;
        const tableEntry = bandKey ? PANEL_PRICE_TABLE[cp.panelId]?.[bandKey] : null;
        if (!tableEntry) { console.log(`[M1] ${cp.panelId} not costed — no band/table entry`); continue; }
        for (let i = gatedParts.length - 1; i >= 0; i--) if (gatedParts[i].panelId === cp.panelId) gatedParts.splice(i, 1);
        const action = cp._ledgerSeverity === 'SEVERE' ? 'replace' : 'repair';
        gatedParts.push({ panelId: cp.panelId, name: PANEL_DISPLAY[cp.panelId], action, oem: tableEntry.oem, used: tableEntry.used, _tableMandated: true, _m1CostedDisputed: true });
        for (const f of coreObs.flaggedParts) {
          if (f.panelId === cp.panelId && f._amalgDisagree) { f.reason = M1_DISPUTED_COSTED_REASON(PANEL_DISPLAY[cp.panelId]); f._m1CostedDisputed = true; }
        }
        console.log(`[M1] ${cp.panelId} disputed (${cp._ledgerSeverity}) → costed ${action} used=£${tableEntry.used} oem=£${tableEntry.oem} band=${bandKey}`);
      }
    }

    // ── WHEEL / TYRE injection (Fault 3, table-sourced) ──────────────────────
    // Amalgamate-confirmed wheel/tyre damage (an iv=true entry in coreObs.costedParts)
    // frequently carries no model Parts Breakdown row → no cost line today. Inject the
    // band figure, mirroring G-inject. Strip any model wheel/tyre row first so a model
    // line can never double with the injected one. One row each, 1× (four-corner counting
    // deferred). Clean / na / hidden read → inject NEITHER (confirmed damage only).
    for (const [pid, logTag] of [[PANEL.WHEEL, 'WHEEL_INJECT'], [PANEL.TYRE, 'TYRE_INJECT']]) {
      const confirmed = coreObs.costedParts.some(cp => cp.panelId === pid && cp.independentlyVisible === true);
      if (!confirmed) continue;
      const wtEntry = bandKey ? PANEL_PRICE_TABLE[pid]?.[bandKey] : null;
      if (!wtEntry) {
        console.log(`[${logTag}] ${pid} confirmed iv=true but skipped — ${bandKey ? `no table entry for band "${bandKey}"` : 'no band (no Brego trade valuation)'}`);
        continue;
      }
      let wtStripped = 0;
      for (let i = gatedParts.length - 1; i >= 0; i--) {
        if (gatedParts[i].panelId === pid) { gatedParts.splice(i, 1); wtStripped++; }
      }
      gatedParts.push({
        panelId: pid,
        name:    PANEL_DISPLAY[pid],
        action:  'replace',
        oem:     wtEntry.oem,
        used:    wtEntry.used,
        _tableMandated: true,
        _gOwned:  true,
      });
      console.log(`[${logTag}] ${pid} band=${bandKey} used=£${wtEntry.used} (oem=£${wtEntry.oem}) stripped-model-rows=${wtStripped}`);
    }

    // ── £0-RULE INJECTION (batch 106) — cost-at-band + state-the-limit for the flip families ────────
    // Vincent's ruling: where the engine cannot resolve something that MOVES MONEY, cost it (band
    // figure, or the structural jig FLOOR), KEEP the inspection flag (it states the limit), and the
    // buyer strikes the line via the edit layer (batch 105). Mirrors G-inject: post-gate, additive,
    // summed identically by sumPartsRealistic. Families that FLIP:
    //   A structural  — positive structural read (FLAG_CLASS, high) → £500 FLOOR, rendered "from £500";
    //                   a STRUCTURE panel flagged ONLY via NOT_VISIBLE gets NO floor (nobody saw it).
    //   B not-visible — REMOVED from the money (batch 151 V2, Vincent 17 Sep: "a part no photo shows is
    //                   flagged, not charged"). A not-visible panel stays a £0 flag whatever its neighbours.
    //   C/D uncorrob  — cost at band + flag (consistency; dormant on the corpus).
    //   F cosmetic    — cost at the panel's band (repair) + low flag.
    // E single-MINOR (Ruling 2) and G allowance (batch 107) do NOT flip; H/I/J untouched.
    const ZERO_RULE_STRUCT_FLOOR = STRUCT_FLOOR_GBP;   // £500 — one owner (lib/labour.mjs), money unchanged
    // batch 151 V2: ZERO_RULE_ADJACENCY (the family-B neighbour set) is gone with the rule — nothing reads it.

    // batch 156 T0: batch 151 V1 (disagreeMajorityRows — cost a disputed panel on a damaged majority) is
    // REVERTED. It made 5 phantoms worth £2,685 on the 16-lot corpus and no hits. A disputed panel is
    // flagged, not costed; the rear quarter keeps Q4. See lib/parts.mjs.
    {
      const alreadyCosted = new Set(gatedParts.filter(p => (p.used ?? p.oem ?? 0) > 0).map(p => p.panelId));
      // batch 147 X2: costed damage = money in the total OR a repaired panel (batch 116 — its cost is
      // in panel work, so it is costed damage even at £0 part price).
      const damagedPanels = new Set(gatedParts.filter(isChargedRow).map(p => p.panelId));   // batch 163 T2 — one owner
      // EV battery — Vincent ruling: NO band, NO floor (a hit HV pack ranges £0-to-total-loss, so no
      // honest figure exists). But it is the LARGEST unknown on the car, not one of fifteen inspection
      // items — upgrade the generic medium not-visible flag to HIGH with its own wording. Limit-only:
      // never costed. The Red Flags HV paragraph is left as-is (it is correct).
      for (const f of (coreObs.flaggedParts || [])) {
        if (/EV_BATTERY|HV_BATTERY|\bBATTERY\b/.test(f.panelId || '')) {
          f.weight = 'high';
          f.reason = 'High-voltage battery — condition cannot be determined from photographs. A damaged pack can range from no cost to a total loss. Confirm HV isolation and pack integrity before bidding.';
          f._evBatteryLimit = true;
          console.log(`[ZERO-RULE][EV] ${f.panelId} → HIGH limit-only flag (no cost, no band)`);
        }
      }
      // batch 208 D (Vincent, 2 Oct): AT MOST ONE £500 structure floor per report (lib/structureFloor.mjs owns the count).
      // The first structure panel that qualifies, in coreObs.flaggedParts order, takes it; any other qualifying structure
      // panel keeps its inspection flag (structural/inspection-class wording, "not included in the repair cost"), no money.
      const _structFloorsTaken = [];
      for (const f of (coreObs.flaggedParts || [])) {
        const pid = f.panelId;
        if (!pid || alreadyCosted.has(pid)) continue;                 // no panel, or already in the money → never double
        if (f._amalgSingleMinor) continue;                            // E — Ruling 2 exception
        if (f._apertureDemoted || f._bumperOffStripped) continue;     // H — dies on the held bumper branch
        if (f._srsExtentFloor) continue;                              // I — batch 107
        // batch 150 Z1: a positive flag-class read. Keyed on the marker (the reason constant is kept as a
        // fallback for a flag rebuilt without it) — never on a substring every flag-only class shares.
        const isFlagClassRead = !f._amalgNotVisible && (f._flagClassRead === true || f.reason === AMALG_REASON_FLAG_CLASS);
        const te = bandKey ? PANEL_PRICE_TABLE[pid]?.[bandKey] : null;
        let injected = null;
        if (isFlagClassRead && !isStructureFloorPanel(pid)) {
          // batch 150 Z1 — the jig/geometry floor is for FRONT/REAR/SIDE_STRUCTURE only (lib/structureFloor.mjs).
          // A spare wheel, parcel shelf, displaced wheel or airbag marker stays a £0 inspection flag, plain reason.
          if (f.reason === AMALG_REASON_FLAG_CLASS) f.reason = AMALG_REASON_INSPECT_CLASS;
          console.log(`[ZERO-RULE][A] ${pid} → NO floor (batch 150 Z1) — not a structure panel; £0 inspection flag retained`);
          continue;
        }
        if (isFlagClassRead) {
          // batch 147 X2 — the zone must show damage beyond its own bumper, or there is no floor.
          // batch 208 D — and only one floor per report.
          const _sf = structureFloorDecision(pid, damagedPanels, _structFloorsTaken);
          if (_sf.why === 'zone-bumper-only') {
            // Flag RETAINED at £0 — the buyer is still told to look at the structure; it just is not charged.
            console.log(`[ZERO-RULE][A] ${pid} → NO floor (batch 147 X2) — the only damage in this zone is ${_sf.bumperCosted ? 'the bumper' : 'none'}; flag retained at £0`);
            continue;
          }
          if (STRUCT_FLOOR_ZONE[pid]) console.log(`[ZERO-RULE][A] ${pid} zone damage beyond the bumper: [${_sf.otherDamage.join(', ')}] → floor applies`);
          if (_sf.why === 'one-per-report') {
            console.log(`[ZERO-RULE][A] ${pid} → NO floor (batch 208 D) — ${_sf.takenBy} already carries the report's one £${ZERO_RULE_STRUCT_FLOOR} floor; flag retained at £0`);
            continue;
          }
          _structFloorsTaken.push(pid);
          // A — positive structural read → £500 FLOOR (never a complete figure)
          injected = { panelId: pid, name: PANEL_DISPLAY[pid] || f.partName || pid, action: 'inspect',
            oem: null, used: ZERO_RULE_STRUCT_FLOOR, _tableMandated: true, _structFloor: true, _zeroRule: 'A' };
          // The floor IS in the repair total — the flag (and its damage card) must say so, not the old
          // "not included in the repair cost" (which now contradicts the Parts Breakdown line). batch 106.
          // batch 117 task 6: the floor states its ceiling (Vincent 11 Sep) — single owner, lib/labour.mjs.
          f.reason = STRUCT_FLOOR_NOTE;
          f._structFloorFlag = true;
        } else if (f._amalgNotVisible) {
          // B — batch 151 V2: REMOVED from the money. A part no photo shows is flagged, not charged.
          console.log(`[ZERO-RULE][B] ${pid} not visible → £0 inspection flag (batch 151 V2 — no neighbour costing)`);
          continue;
        } else if (f._amalgUncorroborated || f._radUncorroborated) {
          // C / D — cost at band + flag (dormant on the corpus, path must obey the rule)
          if (!te) continue;
          injected = { panelId: pid, name: PANEL_DISPLAY[pid] || f.partName || pid, action: 'replace',
            oem: te.oem, used: te.used, _tableMandated: true, _zeroRule: f._radUncorroborated ? 'D' : 'C' };
        } else if (f._amalgCosmetic) {
          // F — cosmetic 2-vote → band figure, repair
          if (!te) continue;
          injected = { panelId: pid, name: PANEL_DISPLAY[pid] || f.partName || pid, action: 'repair',
            oem: null, used: te.used, _tableMandated: true, _zeroRule: 'F' };
        }
        if (!injected) continue;
        // Defensive: strip any residual £0 row for this panel so the injected line is the only one.
        for (let i = gatedParts.length - 1; i >= 0; i--) if (gatedParts[i].panelId === pid) gatedParts.splice(i, 1);
        gatedParts.push(injected);
        alreadyCosted.add(pid);
        console.log(`[ZERO-RULE][${injected._zeroRule}] ${pid} → cost £${injected.used}${injected._structFloor ? ' (floor, "from")' : ''} (inspection flag retained — states the limit)`);
      }
    }

    // ── SRS airbag tier (CODE-owned from per-view enum + Copart paste) ───────────
    // THREE cleanly separated jobs — do not let them bleed:
    //   IN-PLAY = _srsGateOpen: the INDEPENDENT impact/interior signal (frontStruck / listing
    //             damage text / a per-view interior OTHER hit). SOLE in-play authority. A frontal
    //             cabin hit must gate OPEN so it reaches the flag path, never a silent £0.
    //   DEPLOYMENT = CODE-owned, structured: the per-view AIRBAG enum (a SEEN deployed bag —
    //             authoritative) OR the Copart paste "airbags deployed" match (corroborator).
    //             NOT prose — prose wobbles (VXZ2849: both bags deployed, prose underplayed →
    //             the retired CALL2 field read all-unknown → £0). Enum is ground truth.
    //   TIER    = srsTierFromSignals: paste explicitly names curtain/side → T3; names driver AND
    //             passenger → T2; deployment confirmed but count unresolvable → T1 CONFIDENT FLOOR
    //             (never £0) + inspect-for-extent flag. £900/T2 must be EARNED by ≥2-bag evidence,
    //             never floored blind. ⚠️ batch 130: the tier is READ AND LOGGED ONLY — it sets no figure.
    //             The money is ONE flat £500 floor for any deployment (spec §10); no band lookup.
    const SRS_ROW_RE = /\bair\s?bags?\b|\bsrs\b|supplementary restraint|restraint system/i;
    // Strip the model's free-text airbag row(s) from the repair total (mirror G-inject); returns count.
    const stripModelAirbagRows = () => {
      let n = 0;
      for (let i = gatedParts.length - 1; i >= 0; i--) {
        if (gatedParts[i].panelId === PANEL.AIRBAG || SRS_ROW_RE.test(gatedParts[i].name || '')) { gatedParts.splice(i, 1); n++; }
      }
      return n;
    };
    // Drop flag-class AIRBAG inspection entries; returns count. Each terminal path below
    // re-establishes the SINGLE canonical airbag signal (costed line [+ extent flag], or one
    // defer flag) — the raw amalgamate detection is collapsed INTO that, never silently discarded.
    const suppressAirbagFlags = () => {
      let n = 0;
      for (let i = coreObs.flaggedParts.length - 1; i >= 0; i--) {
        if (coreObs.flaggedParts[i].panelId === PANEL.AIRBAG) { coreObs.flaggedParts.splice(i, 1); n++; }
      }
      return n;
    };

    // DEPLOYMENT — CODE-owned from the per-view AIRBAG enum (authoritative), corroborated by paste.
    const _airbagVotes    = pvResult.pvVotesMap?.AIRBAG ?? null;
    const _airbagEnumFlag = coreObs.flaggedParts.some(f => f.panelId === PANEL.AIRBAG);
    const _deploymentByEnum = (_airbagVotes?.damaged > 0) || _airbagEnumFlag;
    const _srsPaste = analyseAirbagPaste(enrichedVd.rawCopartPaste);
    // batch 107 task 3 — POSITIONS from the raw per-view reads (amalgamate pools by panelId, which
    // would collapse two bags into one row and lose exactly the distinction we need).
    // batch 118 task 1: read the INSTANCE rows — the vote rows are collapsed to one per panel per photo,
    // which would keep one bag of two from the same frame. Distinct positions only, as before.
    const _srsPositions = srsPositionsFromPerView(perViewResults.flatMap(r => r.instanceParts || r.costedParts || []));
    const srsT = srsTierFromSignals(_deploymentByEnum, _srsPaste, _srsPositions);

    // IN-PLAY gate — §3 THIRD-DOOR FIX (Vincent, 29 Aug). Previously this gate opened on
    // `frontStruck || /front|cabin|.../.test(enrichedVd.primaryDamage/secondaryDamage)` — i.e. on the
    // COPART DAMAGE LABEL, a staff guess withheld from perception (batch 73). Its "Front End" on
    // DL72FVX opened the gate and produced an airbag-unconfirmed HIGH defer flag on an UNDEPLOYED BEV.
    // The label must not author the SRS gate code-side either. The gate now opens ONLY on genuine,
    // independent evidence: a per-view interior OTHER hit the model actually saw, OR confirmed airbag
    // deployment (enum/paste, via srsT.deploymentConfirmed). This preserves every real cost path
    // (deployment ⟹ gate open ⟹ tier costed) and the perception-based defer (interior vision, no
    // deployment), and drops ONLY the label-driven phantom. frontStruck/rearStruck are UNTOUCHED at
    // source — they still force recordImpactObservation (run 4) — they are simply no longer read here.
    const _srsInteriorVision = coreObs.costedParts.some(cp =>
      cp.panelId === PANEL.OTHER && cp.zone === 'interior' && cp.independentlyVisible === true);
    const _srsGateOpen = _srsInteriorVision || srsT.deploymentConfirmed;
    let srsInjected = false;
    let srsDeferred = false;
    console.log(`[SRS_TIER] gateOpen=${_srsGateOpen} (interiorVision=${_srsInteriorVision} deploymentConfirmed=${srsT.deploymentConfirmed}; label no longer opens the gate) enumDeployed=${_deploymentByEnum} (votes=${_airbagVotes?.damaged ?? 0} amalgFlag=${_airbagEnumFlag}) paste={deployed:${_srsPaste.deployed},intact:${_srsPaste.intact},curtainSide:${_srsPaste.curtainSide},bothFront:${_srsPaste.bothFront}} positions=[${[..._srsPositions].join(',') || 'none'}] → tier=${srsT.tier ? 'T' + srsT.tier : 'none'} confident=${srsT.confident} countResolved=${srsT.countResolved} branch=${srsT.branch}`);

    if (_srsGateOpen && srsT.deploymentConfirmed) {
      // Deployment CERTAIN (enum and/or paste). batch 130 (Vincent, 14 Sep — spec §10): ONE flat £500 FLOOR for ANY
      // deployment, whatever the tier — no band lookup, no tier, no fitting rider in the money. This one row replaces
      // batch 95's tiered kit row AND its fitting rider. It carries _srsFloor, NOT _srsTier, so the labour reconcile
      // below finds no tier and adds no rider (validate-labour pins both). The tier is still read and logged above —
      // it sets no figure. Same shape as the jig floor (spec §5): the floor in the total, the words carry the rest.
      // No band is needed for a flat figure, so the old no-band fallback (model airbag row retained) is gone.
      const srsStripped = stripModelAirbagRows();
      console.log(`[SRS_STRIP] removed ${srsStripped} model airbag row(s) from repair total`);
      gatedParts.push({
        panelId: SRS_ROW_PANEL_ID, // injection-only sentinel, distinct from PANEL.OTHER
        name:    SRS_ROW_NAME,      // batch 259 1: one owner (lib/panelEnum.mjs)
        action:  'replace',
        oem:     null,
        used:    SRS_FLOOR_GBP,
        _tableMandated: true,
        _gOwned:  true,
        _srsFloor: true,   // batch 130: the flat floor — renders "from £500"; never read for money beyond `used`
      });
      srsInjected = true;
      const srsFlagDropped = suppressAirbagFlags(); // collapse the raw amalgamate flag INTO the canonical signal
      console.log(`[SRS_INJECT] flat floor £${SRS_FLOOR_GBP} — tier read T${srsT.tier} sets no figure; branch=${srsT.branch} countResolved=${srsT.countResolved} collapsed-airbag-flags=${srsFlagDropped}`);
      // batch 129, kept by 130: EVERY costed deployment is flagged and the count is never claimed. Number and location
      // live in these words, never in the figure; the collateral is named, not costed; "must be checked".
      coreObs.flaggedParts.push({
        panelId: PANEL.AIRBAG, partName: PANEL_DISPLAY[PANEL.AIRBAG], zone: 'interior', weight: 'high',
        reason: srsDeploymentNote(),
        _srsExtentFloor: true,
      });
      console.log(`[SRS_TIER] deployment flagged, count not claimed — from £${SRS_FLOOR_GBP} (flat floor, in the total)`);
    } else if (_srsGateOpen && _srsPaste.intact) {
      // Gate open, no deployment evidence, and the paste EXPLICITLY states airbags intact/undeployed
      // → genuine no-deployment read → no cost, no flag.
      console.log('[SRS_TIER] no SRS cost/flag — gate open but paste explicitly states airbags not deployed');
    } else if (_srsGateOpen) {
      // Gate open, NO deployment signal (enum or paste) and no explicit-intact statement → the honest
      // defer flag. This is the ONLY path that still says "confirm whether deployed" — and only when
      // there is genuinely no deployment evidence. Strip any unreliable model £; £0 + inspect flag.
      const srsStripped = stripModelAirbagRows();
      suppressAirbagFlags();
      coreObs.flaggedParts.push({
        panelId: PANEL.AIRBAG, partName: PANEL_DISPLAY[PANEL.AIRBAG], zone: 'interior', weight: 'high',
        reason: 'Interior/cabin disturbance visible in the photos but airbag deployment not confirmed — confirm whether the SRS airbags deployed on inspection before bidding.',
        _srsDeferred: true,
      });
      srsDeferred = true;
      console.log(`[SRS_TIER] DEFER — gate open, no deployment signal (enum/paste) → inspect flag, no price; stripped-model-rows=${srsStripped}`);
    } else {
      console.log('[SRS_TIER] no SRS cost/flag — gate closed (no front/cabin/interior signal)');
    }

    // ── Coachbuilt body-panel strip (Stage 5) ────────────────────────────────
    // When body class resolves to coachbuilt, the van/pickup body panels are
    // out-of-model. Cab/front panels (not in COACHBUILT_BODY_PANELS) are retained.
    if (bodyClassResult.bodyClass === 'coachbuilt') {
      const strippedPanels = [];
      for (let i = gatedParts.length - 1; i >= 0; i--) {
        if (COACHBUILT_BODY_PANELS.has(gatedParts[i].panelId)) {
          strippedPanels.push(gatedParts[i].panelId);
          gatedParts.splice(i, 1);
        }
      }
      // Mirror strip in coreObs.flaggedParts (removes flags for stripped panels)
      for (let i = coreObs.flaggedParts.length - 1; i >= 0; i--) {
        if (COACHBUILT_BODY_PANELS.has(coreObs.flaggedParts[i].panelId)) {
          coreObs.flaggedParts.splice(i, 1);
        }
      }
      console.log(`[COACHBUILT] body-panel strip: removed [${strippedPanels.join(', ')}]. Cab/front section retained.`);
      // Inject a high-weight flag so the buyer knows the body is out of model
      coreObs.flaggedParts.push({
        panelId: null,
        partName: 'Coachbuilt body — out of model',
        zone: 'rear',
        weight: 'high',
        reason: 'Coachbuilt specialist body detected — body structure not in model. Cost above covers cab/front section only. Inspect the full load body on site before bidding.',
      });
    }

    // ── Body-class panel-eligibility gate — MOVED (batch 165 item 1) ─────────
    // It used to run here. A panel it removed then came back through later steps (158 A1 re-added
    // AK75RDX's pickup quarter from the votes; Q4 and the checklist seed followed). It now runs once,
    // after every step that can add a panel and before every step that reads the result: see
    // "Body-class panel-eligibility gate (Stage 5, allow-set)" just above §11 CODE-OWNED LABOUR.

    // batch 158 A1 — a panel the photographs disagree on that ends up UNCOSTED is still an inspection
    // item. Runs here, after the last step that removes an eligible panel's row, so "not costed" is the
    // real answer. It never costs anything. One owner: lib/parts.mjs. batch 165: a panel this body cannot
    // carry may still be disclosed here — the body-class gate below (above §11 labour) removes it from
    // every buyer surface afterwards, so A1 needs no body check of its own.
    {
      const _split = discloseSplitVoteUncosted({ pvVotes: pvResult.pvVotesMap, gatedParts,
        flags: coreObs.flaggedParts, display: PANEL_DISPLAY });
      for (const s of _split) {
        const v = pvResult.pvVotesMap?.[s.panelId];
        console.log(`[SPLIT VOTE] ${s.panelId} damaged ${v?.damaged} / clean ${v?.clean}, not costed → inspection flag ${s.action} + checklist item (batch 158 A1)`);
      }
    }

    // batch 156 T2 — the model named a trim item AND the panel behind it, read in the same frames. REPORT
    // ONLY: no merge rule yet (Vincent, 18 Sep), no money moves, no row struck. One owner: lib/parts.mjs.
    {
      const _trimOverlap = trimPanelOverlaps(coreObs.costedParts);
      if (_trimOverlap.length) {
        assessment._trimPanelOverlap = _trimOverlap;
        for (const o of _trimOverlap) {
          console.log(`[TRIM/PANEL] ${o.trim} and ${o.panel} both reported in frame(s) [${o.frames.join(', ')}] — reported, not merged (batch 156)`);
        }
      }
    }

    // ── Door-count strip (Stage 5) ───────────────────────────────────────────
    // A body with ≤3 doors physically has no REAR_DOOR — a rear car door is a
    // 4/5-door-only panel. Strip any REAR_DOOR row when the listing AFFIRMS ≤3
    // doors (e.g. a 3-door Defender 90), mirroring BODY_CLASS_STRIP's mechanism
    // and pipeline point exactly. REAR_QUARTER and all other panels are untouched
    // — a genuinely torn rear quarter survives this strip.
    // FAIL OPEN: extractDoorCount returns null when the paste has no door token.
    // null = unknown, NOT a default — we strip ONLY on an affirmative ≤3 reading,
    // so a missing/legacy paste field can never delete a real REAR_DOOR on a 5-door.
    const _doorCount = extractDoorCount(enrichedVd.rawCopartPaste);
    if (_doorCount !== null && _doorCount <= 3) {
      let _doorStripped = 0;
      for (let i = gatedParts.length - 1; i >= 0; i--) {
        if (gatedParts[i].panelId === PANEL.REAR_DOOR) { gatedParts.splice(i, 1); _doorStripped++; }
      }
      // Mirror strip in coreObs.flaggedParts (removes any REAR_DOOR flag too).
      for (let i = coreObs.flaggedParts.length - 1; i >= 0; i--) {
        if (coreObs.flaggedParts[i].panelId === PANEL.REAR_DOOR) { coreObs.flaggedParts.splice(i, 1); }
      }
      console.log(`[DOOR_STRIP] doors=${_doorCount} (≤3) → REAR_DOOR removed (cost rows=${_doorStripped})`);
    } else {
      console.log(`[DOOR_STRIP] doors=${_doorCount === null ? 'unknown' : _doorCount} → no strip (fail-open)`);
    }

    // EV-integrity Step 1 — code-derived BEV fact (DVLA precedence; live-feed strings).
    // Dash read is awaited HERE (its promise was fired early at the per-view stage, :~2739) so its
    // HV-marking evidence can OR into isBev and its telltales can drive the EV/HV flag below — all
    // BEFORE the Step-2 weight-sort. This is a reorder of the single existing await, not a new
    // call; the _dashState / sticker / _dashLine assignments further down reuse this same dashRead.
    const dashRead = await dashReadPromise;
    const hvEvidence = hvLabelSeen || dashRead.hvMarkings === true;
    const isBev = isBevLot(enrichedVd, hvEvidence);
    assessment._isBev = isBev;
    console.log(`[EV GATE] isBev=${isBev} (DVLA fuelType="${enrichedVd.fuelType ?? ''}" listing fuel="${enrichedVd.fuel ?? ''}" hvLabelSeen=${hvLabelSeen} dashHvMarkings=${dashRead.hvMarkings})`);

    // EV-integrity Step 2 — EV_BATTERY_PRESENCE flag enrich (FLAG-ONLY: reason + weight only).
    // Mirrors the aperture-reason post-call mutation on coreObs.flaggedParts, but BEFORE the
    // weight-sort below since weight changes. Fires ONLY when isBev — non-EV / HYBRID ELECTRIC /
    // ICE lots are byte-identical. Mutates ONLY the flagged entry; the floored costedPart is
    // never touched (no price, no iv flip, no zone change). Never asserts absence: positive
    // inference only from runs-and-drives, otherwise cannot-confirm → inspect.
    if (isBev) {
      const runsAndDrives = /runs?\s+and\s+drives?/i.test(enrichedVd.runCondition || '');
      for (const flag of coreObs.flaggedParts) {
        if (flag.panelId !== PANEL.EV_BATTERY_PRESENCE) continue;
        flag.weight = runsAndDrives ? 'low' : 'medium';
        flag.reason = runsAndDrives ? EV_BATTERY_REASON_RUNS : EV_BATTERY_REASON_UNCONFIRMED;
        flag._evPresence = true;
        console.log(`[EV PRESENCE] EV_BATTERY_PRESENCE → weight=${flag.weight} (runsAndDrives=${runsAndDrives}, runCondition="${enrichedVd.runCondition ?? ''}")`);
      }
    }

    // EV-integrity Step 3 — EV/HV telltale → high-weight expensive-repair flag. Pushed directly to
    // coreObs.flaggedParts (the surviving per-assessment pattern — never through amalgamate). Fires
    // whenever the cluster shows a warning AND an EV/HV telltale is read (a warning is a warning —
    // NOT gated on isBev). This is the ONLY consequence rule built here; coolant→rad-pack is Step 4.
    // The flag always fires; only wording strength is gated by TELLTALE_CONFIDENT_WORDING (OFF).
    const _evHvTelltales = dashRead.cluster === 'warning'
      ? dashRead.telltales.filter(t => EV_HV_SET.includes(t))
      : [];
    if (_evHvTelltales.length > 0) {
      const reason = TELLTALE_CONFIDENT_WORDING
        ? 'EV/HV system warning lit on the cluster — high-voltage battery / EV-system fault indicated; expensive specialist repair likely. Confirm with an EV diagnostic before bidding.'
        : 'EV/HV system warning lit on the cluster — possible high-voltage battery / EV-system fault; potentially expensive to resolve. Have an EV diagnostic read the fault code before bidding.';
      coreObs.flaggedParts.push({
        panelId: null, partName: 'EV/HV system warning', zone: 'interior',
        weight: 'high', reason, _evHvTelltale: true,
      });
      console.log(`[EV HV TELLTALE] flagged — telltales=[${_evHvTelltales.join(',')}] confidentWording=${TELLTALE_CONFIDENT_WORDING}`);
    }

    // ── EV-integrity Step 5 — cooling/HV governing verdict ───────────────────
    // Single governing EV verdict on BEV lots. Three-tier: cost-prohibitive (tier 1, ≥2-view SEVERE
    // corroboration of EV_BATTERY_ZONE — positive photographic evidence only), inspect (tier 2,
    // default under false-positive-preferred), clear (tier 3, all-green running lot). Subsumes the
    // Step-2 presence flag and Step-3 telltale flag so the report never ships duplicate EV flags.
    // Money-neutral: tiers move no cost; tier 1 is VERDICT LANGUAGE (Red Flags lead + margin caveat
    // at :C site) — repair total / exit band / margin maths untouched. Runs after the Step-3 push so
    // both prior flags are present to subsume; before the :_flaggedParts snapshot so removals land.
    if (isBev) {
      const ez = pvResult.pvVotesMap?.EV_BATTERY_ZONE ?? null; // null = model never observed the pack
      const ezSevere  = (ez?.severeVotes ?? 0) >= 2;           // ≥2-view SEVERE corroboration gate
      const ezDamaged = (ez?.damaged ?? 0) > 0;
      const dashWarning = dashRead.cluster === 'warning';
      const dashClean   = dashRead.cluster === 'clean';        // 'no-photo' is NOT clean → never tier 3
      const radFloored  = assessment._radPackDisposition === 'floored';
      const runsAndDrives = /runs?\s+and\s+drives?/i.test(enrichedVd.runCondition || '');
      const hardSignal = dashWarning || radFloored || ezDamaged;

      let verdict, tier;
      if (ezSevere)                                                        { verdict = 'cost-prohibitive'; tier = 1; }
      else if (dashClean && runsAndDrives && !radFloored && !ezDamaged)    { verdict = 'clear';            tier = 3; }
      else                                                                 { verdict = 'inspect';          tier = 2; }

      // Subsume prior EV flags into the single verdict. Tier 1/2 remove the Step-2 presence flag, the
      // Step-3 telltale flag, AND the raw EV_BATTERY_ZONE amalgamate flag; tier 3 removes the presence
      // flag only (no telltale/pack damage exists on an all-green lot).
      const _before = coreObs.flaggedParts.length;
      coreObs.flaggedParts = coreObs.flaggedParts.filter(f => tier === 3
        ? !(f._evPresence)
        : !(f._evPresence || f._evHvTelltale || f.panelId === PANEL.EV_BATTERY_ZONE));
      const _subsumed = _before - coreObs.flaggedParts.length;

      assessment._evCoolingHvVerdict = verdict;
      assessment._evCoolingHvEvidence = {
        tier, severeVotes: ez?.severeVotes ?? 0, dashCluster: dashRead.cluster,
        telltales: dashRead.telltales ?? [], radDisposition: assessment._radPackDisposition ?? null,
        runsAndDrives, packViewed: ez !== null,
      };

      if (tier === 1) {
        // Tier-1 flag only here; the cost-prohibitive Red Flags LEAD is injected post-binder (4f C-2),
        // so it is exempt from bindClaimClasses BY SEQUENCE rather than by a fragile prefix match.
        coreObs.flaggedParts.push({ panelId: PANEL.EV_BATTERY_ZONE, partName: 'HV battery pack', zone: 'underside', weight: 'high', reason: EV_VERDICT_TIER1_FLAG, _evVerdict: 'cost-prohibitive' });
      } else if (tier === 2) {
        coreObs.flaggedParts.push({ panelId: PANEL.EV_BATTERY_ZONE, partName: 'HV battery / EV system', zone: 'interior', weight: 'high', reason: hardSignal ? EV_VERDICT_TIER2_HARD : EV_VERDICT_TIER2_SOFT, _evVerdict: 'inspect' });
      } else {
        coreObs.flaggedParts.push({ panelId: PANEL.EV_BATTERY_ZONE, partName: 'HV battery', zone: 'underside', weight: 'low', reason: EV_VERDICT_TIER3_NOTE, _evVerdict: 'clear' });
      }
      console.log(`[EV VERDICT] tier=${tier} verdict=${verdict} ezSevere=${ez?.severeVotes ?? 0} dash=${dashRead.cluster} radDispo=${assessment._radPackDisposition ?? 'none'} runsAndDrives=${runsAndDrives} hardSignal=${hardSignal} subsumed=${_subsumed} flag(s)`);
    }

    // ── Rear-closure display label by body shape (LABEL ONLY) ────────────────
    // Estates/tourings/avants/sportbrakes/5-door/hatchbacks have a TAILGATE; saloons,
    // coupes and 4-door cars have a BOOT LID. Indeterminate → Boot lid (safe default).
    // Derived from held data (Brego vehicle_desc / listing body style / Copart paste /
    // damage description) — NO API call. This rewrites ONLY the buyer-facing display name
    // on BOOT_LID cost rows and flags; the enum ID stays BOOT_LID and the cost / flag /
    // vote / gate logic is untouched. No new panel.
    const REAR_CLOSURE_TAILGATE = /\b(estate|touring|avant|sport[\s-]?brake|shooting[\s-]?brake|5[\s-]?dr|5[\s-]?door|hatch(?:back)?)\b/i;
    const _rearBlob = [enrichedVd.bregoValuation?.vehicle_desc, enrichedVd.bodyStyle, enrichedVd.rawCopartPaste, enrichedVd.damageDescription]
      .filter(Boolean).join(' ');
    const _rearClosureLabel = REAR_CLOSURE_TAILGATE.test(_rearBlob) ? 'Tailgate' : 'Boot lid';
    if (_rearClosureLabel !== 'Boot lid') {
      const _isBootLid = (pid, nm) => pid === PANEL.BOOT_LID || /\bboot[\s-]?lid\b|\btrunk[\s-]?lid\b/i.test(nm || '');
      let _relabelled = 0;
      for (const p of gatedParts)           if (_isBootLid(p.panelId, p.name))     { p.name = _rearClosureLabel; _relabelled++; }
      for (const f of coreObs.flaggedParts) if (_isBootLid(f.panelId, f.partName)) { f.partName = _rearClosureLabel; _relabelled++; }
      if (_relabelled > 0) console.log(`[REAR CLOSURE] body indicates tailgate → relabelled ${_relabelled} BOOT_LID entry(ies) "${_rearClosureLabel}"`);
    }

    // ── Struck-zone set for zone-aware not-visible flag suppression (Task 6, no new call) ──
    // Authoritative damage zones the model classified (coreObs.perZone — ANY eventType, so a
    // thermal/flood zone still protects its panels) ∪ the listing-derived front/rear. Enable
    // suppression ONLY on a confidently SINGLE struck zone that is NOT the roof; multi-zone
    // (≥2), rollover (roof struck), or no-known-zone → _suppressActive=false → buildBuyerFlags
    // suppresses NOTHING (fail-open). Stored on the assessment because BOTH buyer surfaces (the
    // server checklist seed and the client Inspection Flags render) call buildBuyerFlags.
    // Amalgamate floor logic is untouched — this only governs what reaches the buyer.
    const _struckZoneSet = new Set((coreObs.perZone || []).map(z => z?.zone).filter(Boolean));
    if (frontStruck) _struckZoneSet.add('front');
    if (rearStruck)  _struckZoneSet.add('rear');
    assessment._struckZones    = [..._struckZoneSet];
    assessment._suppressActive = _struckZoneSet.size === 1 && !_struckZoneSet.has('roof');
    console.log(`[FLAG SUPPRESS] struckZones=[${assessment._struckZones.join(', ')}] suppressActive=${assessment._suppressActive} (perZone=${(coreObs.perZone || []).length} frontStruck=${frontStruck} rearStruck=${rearStruck})`);

    _traceFlags('pre-invariant');
    // ── §2 LEDGER/FLAG INVARIANT (batch 81) ────────────────────────────────────────────────────────
    // Every panel amalgamate DECIDED ABOUT — a disagree floor OR a single-unsupported-MINOR (Ruling 2) —
    // must reach the buyer as exactly one inspection flag. Silent clearance is the defect, at either
    // threshold (DL72FVX: WHEEL_ARCH_MOULDING was disagree-floored, its flag pushed by amalgamate, then
    // removed by a downstream splice with NO log line — costed nothing, warned nothing, the one item
    // physically confirmed as damaged vanished without trace). Finding the splice is the §9 seam's job;
    // THIS is what stops the next one — a code-owned backstop that re-establishes the flag from the
    // authoritative marker on coreObs.costedParts, regardless of which splice removed it. Runs after all
    // amalgamate/flank/gate mutations and just before the _flaggedParts snapshot. Additive only: never
    // removes a flag, never a cost, never touches parts_sum. Markers are kept accurate upstream — sticky
    // rescue and the bonnet skin-read both delete _amalgDisagree when they genuinely resolve a disagree,
    // so a rescued/re-cleared panel is not re-flagged here.
    {
      let _reAdded = 0;
      for (const cp of coreObs.costedParts) {
        const isDisagree = cp._amalgDisagree === true && cp.independentlyVisible === false && !cp._perViewClear;
        const isSingleMinor = cp._amalgSingleMinor === true;
        if (!isDisagree && !isSingleMinor) continue;
        if (coreObs.flaggedParts.some(f => f.panelId === cp.panelId)) continue;   // a flag for this panel already survives
        coreObs.flaggedParts.push(isDisagree
          ? { panelId: cp.panelId, partName: cp.partName ?? PANEL_DISPLAY[cp.panelId] ?? cp.panelId, zone: cp.zone, weight: 'medium', reason: AMALG_REASON_DISAGREE, _amalgDisagree: true, _invariantReAdded: true }
          : { panelId: cp.panelId, partName: cp.partName ?? PANEL_DISPLAY[cp.panelId] ?? cp.panelId, zone: cp.zone, weight: 'low', reason: AMALG_REASON_SINGLE_MINOR, _amalgSingleMinor: true, _invariantReAdded: true });
        _reAdded++;
        console.error(`[LEDGER/FLAG INVARIANT] ${cp.panelId} was ${isDisagree ? 'disagree-floored' : 'single-MINOR'} but had NO surviving flag — a downstream splice removed it silently; flag RE-ESTABLISHED. Investigate the remover (§9 seam).`);
      }
      if (_reAdded === 0) console.log('[LEDGER/FLAG INVARIANT] all disagree / single-MINOR panels retained their flag — no re-add needed');
    }

    assessment._flaggedParts = [...coreObs.flaggedParts].sort((a, b) =>
      ({'high': 0, 'medium': 1, 'low': 2}[a.weight] ?? 1) -
      ({'high': 0, 'medium': 1, 'low': 2}[b.weight] ?? 1)
    );

    // Aperture-confusion reason (Step 4c — Path 2a: post-call, NOT in amalgamate).
    // amalgamate runs pre-main-call and cannot know apertureExposed; lampObs is a
    // main-call output. The aperture reason is therefore set HERE, on the ledger flag
    // entry, keyed by panelId — replacing the former post-hoc flag overwrite. A DISAGREE
    // floor sitting behind a confirmed displaced bumper is not genuine disagreement: the
    // entry carries the neutral exposed-aperture wording natively, which the assembled VDS
    // reads. (assessment._flaggedParts shares object refs with coreObs.flaggedParts, so
    // the buyer flags list updates in lockstep.)
    if (lampObs) {
      const apertureMap = new Map();
      if (lampObs.rearApertureExposed === true) apertureMap.set(PANEL.REAR_QUARTER, AMALG_REASON_APERTURE_REAR);
      if (lampObs.apertureExposed     === true) apertureMap.set(PANEL.FRONT_WING,   AMALG_REASON_APERTURE_WING);
      if (lampObs.apertureExposed     === true) apertureMap.set(PANEL.HEADLAMP,     AMALG_REASON_APERTURE_LAMP);
      if (apertureMap.size > 0) {
        for (const flag of coreObs.flaggedParts) {
          if (flag._amalgDisagree && apertureMap.has(flag.panelId)) {
            console.log(`[APERTURE-REASON] "${flag.partName}" reason set on ledger entry (aperture-confusion, not genuine disagreement)`);
            flag.reason = apertureMap.get(flag.panelId);
            flag._amalgAperture = true;
          }
        }
      }
    }

    // EV-integrity dash/cluster read joins here (fields set from the SAME dashRead awaited earlier
    // at the isBev step — no second await). Fires on ALL lots; extracts sticker suffix + body-style
    // mismatch (Part C) so Call-2 no longer mines prose for those values.
    assessment._dashState  = dashRead.cluster;
    assessment._airbagState = dashRead.airbag;
    assessment._dashReadFailed = dashRead.readFailed === true;   // batch 136 F: stored, so a failed read is never mistaken for "no photo"
    console.log(`[DASH READ] cluster=${dashRead.cluster} airbag=${dashRead.airbag} telltales=[${dashRead.telltales.join(',')}] hvMarkings=${dashRead.hvMarkings} readFailed=${dashRead.readFailed === true}`);

    // Part B — body-style owner: Brego vehicle_desc (code-owned for all GB lots with a live
    // valuation call). Degrades gracefully to make/model/year if vehicle_desc absent (~7%
    // of lots where Brego is unavailable). Never fabricates a class word.
    assessment._bodyStyle = enrichedVd.bregoValuation?.vehicle_desc ||
      [enrichedVd.make, enrichedVd.model, enrichedVd.year].filter(Boolean).join(' ') || null;

    // Part C — sticker suffix from vision dash-read, with a targeted re-read on a miss (frame-ID +
    // full-res Opus read; full-set fallback). Fires ONLY when the primary read is a miss ("" or
    // UNREADABLE); a valid primary letter short-circuits — the retry fills misses, never overrides.
    const _primarySticker = dashRead.sticker;
    let _finalSticker = _primarySticker;
    let _stickerRetry = { fired: false, primary: _primarySticker, frameSource: null, final: _primarySticker };
    if (_primarySticker === '' || _primarySticker === 'UNREADABLE') {
      // windscreenLabel frames come from the always-run frame-zone pass (already sanitised to in-range
      // unique indices). Full-set fallback is load-bearing: pass failed OR zero windscreenLabel frames
      // → _wlFrames=[] → runStickerRead re-reads the FULL set (broad retry, never no-retry).
      const _wlFrames = _frameZones.ok ? _frameZones.frames.filter(f => f.windscreenLabel).map(f => f.i) : [];
      console.log(`[STICKER RETRY] windscreenLabel frames=${_wlFrames.length ? _wlFrames.join(',') : 'none'} source=${_frameZones.ok ? 'frame-zone' : 'frame-zone-failed'}`);
      console.log(`[STICKER RETRY] primary="${_primarySticker}" → fired (frames=${_wlFrames.length || 'all'})`);
      const _retry = await runStickerRead(images, _wlFrames, () => _exhaustedCalls.add('sticker-read'));
      if (STICKER_LEGIBLE.includes(_retry)) {
        _finalSticker = _retry;                                               // retry rescued a legible letter
        console.log(`[STICKER RETRY] result=${_retry} adopted`);
      } else {
        // both passes missed — keep the two states distinct; UNREADABLE (from either pass) beats "".
        _finalSticker = (_primarySticker === 'UNREADABLE' || _retry === 'UNREADABLE') ? 'UNREADABLE' : '';
        console.log(`[STICKER RETRY] result=${_finalSticker === 'UNREADABLE' ? 'unreadable' : 'confirmed-empty'}`);
      }
      _stickerRetry = { fired: true, primary: _primarySticker, frameSource: _wlFrames.length ? `frame-zone:[${_wlFrames.join(',')}]` : 'full-set-fallback', final: _finalSticker };
    }
    assessment._stickerRetry = _stickerRetry;

    // Backfill coreObs.windscreenSticker so resolveVendorSuffix() works unchanged downstream. The two
    // miss states are preserved (no collapse): stickerSeen=true means a sticker was seen but its suffix
    // is illegible; false means no sticker was seen at all. Both keep visible=false → resolveVendorSuffix
    // status 'absent' → the tier system stays correctly silent; only the checklist wording splits.
    assessment._stickerSuffix = _finalSticker || 'UNREADABLE';
    coreObs.windscreenSticker = {
      visible:      Boolean(_finalSticker && _finalSticker !== 'UNREADABLE'),
      suffixLetter: _finalSticker || 'UNREADABLE',
      stickerSeen:  _finalSticker === 'UNREADABLE',
    };
    coreObs.bodyStyleMismatch = dashRead.bodyStyleMismatch || 'unclear';
    console.log(`[BODY/STICKER] bodyStyle="${assessment._bodyStyle}" stickerSuffix=${assessment._stickerSuffix} bodyStyleMismatch=${coreObs.bodyStyleMismatch} retryFired=${_stickerRetry.fired}`);

    // Assemble code-owned dashboard line (replaces model VDS cluster assertion).
    // batch 75 §2a: distinguish "no cluster photograph at all" from "cluster photographed but unlit".
    // The read declining a dark cluster is CORRECT (you cannot read telltales off it) — but "not
    // visible" reads as a missed photo. "Unlit because the car is a non-runner" is true and useful.
    const _dashLine = buildDashLine(dashRead);
    assessment._dashLine = _dashLine;

    // Assemble code-owned Airbags line from _airbagState (overwrites any model-authored field).
    // When a costed SRS kit was injected (srsInjected — the confident-tier path), the injected
    // line + Red Flags ARE the authoritative deployment record — POINT to them here instead of
    // letting the cluster-telltale read assert "no deployed bags visible" and contradict the
    // £-charged SRS line. When deployment was DEFERRED (srsDeferred — gate open, extent
    // unresolved, £0 + inspect flag), point to the inspect flag rather than assert a cluster
    // verdict that would contradict it. Otherwise (no SRS cost/flag) the cluster-telltale text is
    // byte-for-byte unchanged — a genuinely undeployed lot still reads its real cluster verdict.
    assessment['Airbags'] = srsInjected
      ? 'Airbags deployed - the replacement is shown as a from-figure in the repair breakdown (SRS airbag kit and fitting). The number and location of the bags must be checked before bidding.'   // batch 129: no count claimed, Vincent's "must be checked"
      : srsDeferred
      ? 'Airbag deployment could not be fully confirmed from the listing — see Red Flags; confirm SRS status and extent on inspection.'
      : dashRead.airbag === 'warning-lit'
      ? 'Airbag warning light shown on the cluster — airbag system fault or deployment likely; confirm on inspection.'
      : dashRead.airbag === 'not-lit'
      ? 'No airbag warning light shown on the cluster; no deployed bags visible in the cabin shots. Confirm on inspection.'
      : dashRead.readFailed === true
      ? ''   // batch 139 W3 (ruled "say nothing"): a failed read leaves the field EMPTY — never the failed-read line, and never
             // the no-photo fallback below (batch 136 F: a failed read is not "no dashboard photograph")
      : dashRead.cluster === 'unlit'
      ? 'The instrument cluster is photographed but unlit (non-runner) — airbag warning state cannot be read from it. Confirm on inspection.'
      : 'No dashboard photograph in the listing — airbag state could not be confirmed. Confirm on inspection.';

    // 529 abort decision — fires before report assembly.
    // ABORT if any single-instance call exhausted (Call-1/Call-2/lamp-detect/dash-read),
    // or if more than 2 per-view calls exhausted (3+ lost = beyond redundancy).
    {
      const singleExhausted = ['call1', 'call2', 'lamp-detect', 'dash-read']
        .some(k => _exhaustedCalls.has(k));
      const shouldAbort = singleExhausted || _pvExhaustedCount > 2;
      if (shouldAbort) {
        const reason = singleExhausted ? 'singleInstanceCall' : 'perView>2';
        console.error(`[529 ABORT] reason=${reason} exhausted=[${[..._exhaustedCalls].join(', ')}]`);
        throw new AssessmentOverloadedError(reason);   // route envelope resets status + refunds + 503
      } else if (_exhaustedCalls.size > 0) {
        console.log(`[529 OK] degraded-within-tolerance lostViews=${_pvExhaustedCount}`);
      }
    }

    // ── Parts-completeness (batch 61 rewrite, lib/partsCompleteness) — LAST mutation of gatedParts
    // before parts_sum, and after the _flaggedParts snapshot so buildBuyerFlags sees the survivors.
    // Fix B FIRST (adds fog rows + fog flags) so Fix A's survivor check already sees any fog flag.
    {
      // Fix B — fogs follow the bumper. Bumper gone ⇒ that end's fogs costed (seeded from the fog price
      // band, or flagged if no band) up to its count — front 2, rear 1 (batch 167; one owner,
      // FOG_LAMPS_PER_END in lib/partsCompleteness.mjs). Bumper intact ⇒ nothing (batch 208 C dropped the pairing flag).
      // "Gone" = v2.0's AUTHORITATIVE bumper-off signal (aperture exposed OR ledger-severe), NOT any
      // costed bumper `replace`. The pre-v2.0 module OR'd in a costed-replace fallback; the batch-65
      // fixture survey showed that over-firing on 4 of 11 lots (a cosmetic replace is not "gone" and
      // must not seed fogs). v2.0 has the authoritative flag, so trust it alone.
      const fogSeed = PANEL_PRICE_TABLE[PANEL.FOG_LAMP]?.[bandKey] ?? null;
      // §3 (batch 81): the seeded fog is a CHILD of the bumper — cost it only when the bumper is a
      // CONFIRMED cost (iv:true), not when it merely survived as a disagree or fired _rearBumperOff from
      // an aperture read. An unconfirmed parent yields a fog FLAG, not a cost (applyFogBumperRule).
      const _bumperConfirmed = (pid) => coreObs.costedParts.some(cp => cp.panelId === pid && cp.independentlyVisible === true);
      const fogRule = applyFogBumperRule({
        costedParts: gatedParts,
        frontBumperGone: assessment._frontBumperOff === true,
        rearBumperGone:  assessment._rearBumperOff === true,
        frontBumperConfirmed: _bumperConfirmed(PANEL.FRONT_BUMPER),
        rearBumperConfirmed:  _bumperConfirmed(PANEL.REAR_BUMPER),
        fogSeed,
        // batch 177 P3 (Vincent, 22 Sep): a one-corner front seeds ONE fog and asks about the second.
        frontOneCorner: frontImpactIsOneCorner(assessment._lampObs?.damageSpan, assessment._damagedHeadlampsSeen),
      });
      if (fogRule.costedToAdd.length) {
        gatedParts.push(...fogRule.costedToAdd);
        console.log(`[FOG RULE] +${fogRule.costedToAdd.length} fog row(s) costed (bumper gone)`);
      }
      if (fogRule.flagsToAdd.length) assessment._flaggedParts.push(...fogRule.flagsToAdd);

      // Fix A — completeness net. Any component NAMED in the (model-authored) Visible Damage Summary
      // that is neither costed nor in the SURVIVING buyer flags becomes an inspection flag. FLAG-ONLY —
      // never a cost, so parts_sum is untouched. Survivors via buildBuyerFlags (post-suppression view).
      const extraFlags = completenessFlagsFor(assessment, gatedParts, buildBuyerFlags, coreObs.namedAsIntact);
      if (extraFlags.length) {
        assessment._flaggedParts.push(...extraFlags);
        console.log(`[COMPLETENESS NET] +${extraFlags.length} flag(s) for VDS-named-but-uncosted components`);
      }
    }

    // ── FIX 3 (batch 71 → batch 81 §5): bumper-off / bumper-UNCONFIRMED — a CONTROL, not narration ──
    // A bumper read as displaced (_frontBumperOff/_rearBumperOff) drives consequential spend (seeded
    // fogs). If that bumper is NOT CONFIRMED (iv:true) — merely disagreed under §1, or "off" via an
    // aperture read — the engine would spend on the consequence while too uncertain to cost the cause.
    // §5 (Vincent): a flag that only WATCHES money leave is not a control — where the contradiction
    // identifies unsupported spend it must SUPPRESS it. §3 already gates the fog SEED on parent
    // confirmation (computed BEFORE the spend), so nothing is normally seeded here; this is the
    // enforcement backstop that STRIPS any bumper-off-derived fog cost that reached the ledger without a
    // confirmed parent, then raises ONE buyer flag if §3 did not already surface it. Confirmation is read
    // from the VERDICT (iv:true), not mere presence in gatedParts — which a §1 disagree row now satisfies.
    for (const [off, panelId, end] of [
      [assessment._frontBumperOff, PANEL.FRONT_BUMPER, 'front'],
      [assessment._rearBumperOff,  PANEL.REAR_BUMPER,  'rear'],
    ]) {
      if (off !== true) continue;
      const bumperConfirmed = coreObs.costedParts.some(cp => cp.panelId === panelId && cp.independentlyVisible === true);
      if (bumperConfirmed) continue;   // parent confirmed → the consequential spend is supported → no contradiction
      const endRe = new RegExp(end, 'i');
      let stripped = 0, strippedVal = 0;
      for (let i = gatedParts.length - 1; i >= 0; i--) {
        const gp = gatedParts[i];
        if (gp.panelId === PANEL.FOG_LAMP && gp._fogPaired && endRe.test(`${gp.zone || ''} ${gp.name || ''}`)) {
          strippedVal += gp.used ?? gp.oem ?? 0; gatedParts.splice(i, 1); stripped++;
        }
      }
      if (stripped) console.error(`[BUMPER CONTROL] ${end} bumper off but UNCONFIRMED — stripped ${stripped} unsupported seeded fog cost(s) (£${strippedVal}) from the repair total`);
      const alreadyFlagged = assessment._flaggedParts.some(f => (f._fogUnconfirmedParent || f._bumperOffContradiction) && (f.zone === end || endRe.test(f.partName || '')));
      if (!alreadyFlagged) {
        assessment._flaggedParts.push({
          panelId, partName: `${end} bumper`, zone: end, weight: 'high',
          reason: `The ${end} bumper was read as displaced but could not be confirmed on the photos, so nothing that depends on it being off has been costed. Confirm whether the ${end} bumper is genuinely off on the WhatsApp inspection before relying on the ${end}-end damage read.`,
          _bumperOffContradiction: true,
        });
        console.log(`[BUMPER CONTROL] ${end} bumper off but unconfirmed → flagged (no unsupported spend remains)`);
      }
    }

    // ── Body-class panel-eligibility gate (Stage 5, allow-set) ───────────────
    // Strip any costed/flagged panel that the resolved bodyClass cannot carry
    // (e.g. a BOOT_LID costed on a pickup, or van body panels on a car). Mirrors
    // the coachbuilt deny-strip. Bypass by construction: bodyClass === null
    // (pre-Part-1, no enforcement) and 'coachbuilt' (own deny-strip) are absent
    // from ELIGIBLE_PANELS → _eligibleSet undefined → skip; 'UNRESOLVED' throws
    // upstream and never reaches here. Only car/panel_van/pickup/minibus gate.
    // batch 165 item 1 (Vincent, 21 Sep): a panel removed here never comes back. THIS is the one point.
    // Everything that can ADD a panel runs above it: 158 A1 (discloseSplitVoteUncosted), the §2
    // ledger/flag invariant, the fog rule, the completeness net and the bumper control. Everything
    // that READS the result runs below it and reads only what it filtered: Q4 (promoteFlaggedQuarter
    // reads coreObs.flaggedParts), labour, the ledger (_reconciledParts / VDS / KCD / parts_sum),
    // the §4 limit note (needs a charged row), the damage cards (coreObs.flaggedParts +
    // assessment._flaggedParts), and buildBuyerFlags (assessment._flaggedParts), which feeds the
    // screen, the PDF and the checklist seed. One owner of the rule: stripBodyIneligible (lib/parts.mjs).
    const _eligibleSet = ELIGIBLE_PANELS[bodyClassResult.bodyClass];
    if (_eligibleSet) {
      const _stripped = stripBodyIneligible({ eligible: _eligibleSet, gatedParts,
        flagLists: [coreObs.flaggedParts, assessment._flaggedParts], costedParts: coreObs.costedParts });
      assessment._bodyClassStripped = [...new Set([..._stripped.rows, ..._stripped.flags, ..._stripped.verdicts])];
      console.log(`[BODY_CLASS_STRIP] bodyClass=${bodyClassResult.bodyClass} removed=[${_stripped.rows.join(', ')}]`);
      if (_stripped.flags.length || _stripped.verdicts.length) {
        console.log(`[BODY_CLASS_STRIP] also removed flags=[${_stripped.flags.join(', ')}] verdicts=[${_stripped.verdicts.join(', ')}] — never comes back (batch 165)`);
      }
    }

    // ── §11 CODE-OWNED LABOUR (batch 92/95) — replaces the model-authored labour + computeLabourRatio ──
    // Authority: docs/LABOUR_SPEC_v1.md §9-11. The model's "Labour & paint" aggregate is DELETED
    // and rebuilt from code: parts_sum = part costs + panel work (NEW+PAINTED column top) + structural
    // allowance (≥2 named tells, band top, NOT re-ranged) + SRS fitting rider. The SECOND-HAND column is
    // DISPLAY ONLY and never drives the bid. Runs AFTER fog seeding and BEFORE parts_sum.
    {
      const isLabour = (nm) => /labour|paint|prep/i.test(nm || '');
      const sevByPanel  = new Map();
      const zoneByPanel = new Map();
      // batch 208 A — how many photos graded each panel SEVERE (from the per-view grades the entry carries, batch 160 C).
      // applyGradeOwnsAction upgrades a model REPAIR on a bolt-on panel only at SEVERE_OVERRIDE_THRESHOLD of these.
      const severeVotesByPanel = new Map();
      for (const cp of coreObs.costedParts) {
        if (cp.panelId && cp._ledgerSeverity) sevByPanel.set(cp.panelId, cp._ledgerSeverity);
        if (cp.panelId && cp.zone)            zoneByPanel.set(cp.panelId, cp.zone);
        if (cp.panelId && Array.isArray(cp._perViewGrades)) {
          const n = cp._perViewGrades.filter(g => g.sev === 'SEVERE').length;
          severeVotesByPanel.set(cp.panelId, Math.max(n, severeVotesByPanel.get(cp.panelId) || 0));
        }
      }

      // Q4 (flagged→costed): the flagged £0 quarter gets its band-default part cost + welded labour, flag
      // RETAINED. FRONT_STRUCTURE needs no per-part promotion — its money is the structural allowance below.
      // batch 127 (Vincent, 14 Sep — spec open item 6): the promotion SETS A GRADE, SEVERE, so it can no longer
      // produce an ungraded row; applyGradeOwnsAction below prices it as a welded REPLACE at NEW. One owner in
      // lib/labour.mjs (unit-proven in validate-labour — no stored or replayable fixture promotes a quarter).
      const costedIds = new Set(gatedParts.filter(p => !isLabour(p.name) && p.panelId).map(p => p.panelId));
      // batch 130 (Vincent, 14 Sep): NOT on a losing vote — where every REAR_QUARTER vote entry has damaged < clean the
      // flag stays and nothing is costed ("One damaged read against three is not a genuine disagreement").
      const _q4 = promoteFlaggedQuarter({
        gatedParts, flaggedParts: coreObs.flaggedParts, costedIds, sevByPanel, zoneByPanel,
        entry: bandKey ? PANEL_PRICE_TABLE[PANEL.REAR_QUARTER]?.[bandKey] : null, name: PANEL_DISPLAY[PANEL.REAR_QUARTER],
        pvVotes: assessment._pvVotes,
      });
      if (_q4?.row) console.log(`[Q4 PROMOTE] flagged REAR_QUARTER → costed band-default, grade ${sevByPanel.get(PANEL.REAR_QUARTER)} (was ${_q4.gradeWas ?? 'ungraded'}) oem £${_q4.row.oem} used £${_q4.row.used}; flag retained`);
      else if (_q4?.declined) console.log(`[Q4 DECLINED] flagged REAR_QUARTER NOT costed — losing vote (damaged < clean) ${JSON.stringify(_q4.declined)}; flag retained, £0 (batch 130)`);

      // batch 116 (Vincent, 11 Sep: "Fix this duplication of parts and repair") — the GRADE owns repair vs
      // replace on a bolt-on body panel, and a MINOR/MODERATE repair carries NO part cost (spec §1: MODERATE is
      // £700 all-in; "PART cost separate" is on SEVERE only). batch 127 (14 Sep): the welded three follow the same
      // owner — repair buys no panel, replace is priced at NEW (oem). Runs before bodyPanels so labour sees the
      // grade-owned action; lib/labour.mjs owns the rule and its exclusions (_zeroRule, ungraded).
      {
        const _gradeChanges = applyGradeOwnsAction(gatedParts, sevByPanel, severeVotesByPanel);
        for (const c of _gradeChanges) console.log(`[GRADE→ACTION] ${c.panelId} ${c.grade}: ${c.from} → ${c.to}`);
      }

      // Surviving BODY panels get panel-work labour (isBodyPanel excludes lamps/glass/grille/rad-pack/slam/
      // wheels — those carry their own price, fitting supply-and-fit or absorbed; spec §10 audit).
      // batch 106 interaction (re-applied at the rebase — the old computeLabourRatio carried this, and the
      // conflict resolution took the new mechanism whole, so it had to be re-stated here): £0-rule injected
      // rows (_zeroRule) get NO panel-work labour. Vincent's ruled magnitude for the £0 rule is PARTS ONLY —
      // a band figure stated because the engine could not resolve a panel must not also buy labour on a
      // panel nobody has confirmed is damaged. FRONT_STRUCTURE's £500 floor is excluded anyway (it is not in
      // BODY_PANEL_LABOUR, and the floor is jig-work all-in), but families B/C/D/F inject REAL body panels
      // at band and those would otherwise pull labour.
      // batch 147 X1 — LABOUR ZONING. flattenPanelWork (spec §3) gives the first panel of EACH zone its
      // full price and every extra in that zone half. The per-view pass tags a FRONT WING by FLANK on
      // some lots ('flank-damaged-side' — AMZ3790, HV25ODX) and by END on others ('front' — SA26KVT),
      // so the same damage bought a whole extra full-price zone on the flank-tagged lots: +£300, or
      // +£375 after §6's +25% top. A front wing is part of the FRONT of the car, so on a front-struck
      // lot it flattens WITH the front panels.
      //
      // LABOUR ONLY. zoneByPanel is shared — promoteFlaggedQuarter reads it just above, and the flag and
      // damage-card zones come from the same coreObs.costedParts .zone field — so the map is NOT mutated
      // and no buyer-facing zone label changes. This normalisation lives in the labour mapping alone.
      //
      // The REAR QUARTER is deliberately NOT included: spec §3 defines zones generically ("each runs its
      // OWN curve") and says nothing that supports folding a quarter into the rear end. Left alone, as
      // the brief directs when the spec does not support it.
      const _labourStruckZones = new Set(assessment._struckZones || []);
      const labourZoneOf = (p) => {
        const z = zoneByPanel.get(p.panelId) || p.zone || 'default';
        if (p.panelId === PANEL.FRONT_WING && _labourStruckZones.has('front') && z !== 'front') {
          console.log(`[LABOUR ZONE] FRONT_WING zone "${z}" → "front" for panel-work flattening (front is a struck zone)`);
          return 'front';
        }
        return z;
      };
      const bodyPanels = gatedParts
        .filter(p => !isLabour(p.name) && p.panelId && !p._zeroRule && isBodyPanel(p.panelId))
        .map(p => ({ panelId: p.panelId, zone: labourZoneOf(p), severity: sevByPanel.get(p.panelId) || 'MODERATE', action: p.action || 'replace' }));

      // The four NAMED structural tells (spec §9), genuine firings only; chassis-leg limb NOT shipped.
      // batch 116: a repaired panel (_repairNoPart, £0 part, cost in panel work) is still a costed, damaged panel.
      const costedNow = new Set(gatedParts.filter(p => !isLabour(p.name) && isChargedRow(p)).map(p => p.panelId));   // batch 163 T2 — one owner
      const flagObs = (pid) => (coreObs.flaggedParts || []).some(f => f.panelId === pid && !/not visible in any photo/i.test(f.reason || ''));
      // Bonnet tell = the bonnet displaced OR costed-with-damage — matches the Q2 measurement grid Vincent
      // ruled ≥2 against (a crumpled bonnet on a frontal is the "not lining up" sign; a costed bonnet counts).
      const bonnetTell = costedNow.has(PANEL.BONNET)
        || (coreObs.flaggedParts || []).some(f => f.panelId === PANEL.BONNET && !/not visible in any photo/i.test(f.reason || '') && /proud|shut ?line|displac|misalign|lining up/i.test(f.reason || ''));
      const tellCount =
          ((costedNow.has(PANEL.SLAM_PANEL) || flagObs(PANEL.SLAM_PANEL)) ? 1 : 0)
        + (flagObs(PANEL.DISPLACED_WHEEL) ? 1 : 0)
        + (flagObs(PANEL.SIDE_STRUCTURE) ? 1 : 0)
        + (bonnetTell ? 1 : 0);

      // batch 130: DEAD — no row carries _srsTier since the flat £500 floor (spec §10), so srsTier is always null and
      // the SRS fitting push below never fires. Left in place, not deleted: Vincent rules on removal.
      const srsRow  = gatedParts.find(p => p.panelId === 'SRS_AIRBAG' && p._srsTier);
      const srsTier = srsRow ? `T${srsRow._srsTier}` : null;

      const labour = computeLabour({ bodyPanels, structuralTellCount: tellCount, srsTier });
      assessment._labourColumns    = labour.columns;
      assessment._labourBasis      = LABOUR_BASIS_CURRENT;   // batch 209 1 — the basis this report's labour was priced on
      assessment._labourStructural = labour.structural;
      assessment._labourSrsFitting = labour.srsFitting;
      assessment._labourTellCount  = tellCount;
      assessment._labourBodyPanels = bodyPanels;   // debug/report: the panels + grades that fed panel work

      // Delete the model labour aggregate; insert the code-owned rows.
      for (let i = gatedParts.length - 1; i >= 0; i--) if (isLabour(gatedParts[i].name)) gatedParts.splice(i, 1);
      gatedParts.push({ name: 'Labour & paint (new & painted)', action: '—', oem: labour.panelWorkMoney, used: null, _codeLabour: true });
      if (labour.structural) {
        gatedParts.push({ name: 'Structural allowance', action: '—', oem: labour.structural.money, used: null, _structuralAllowance: true });
      }
      if (labour.srsFitting > 0) {
        gatedParts.push({ name: 'SRS fitting', action: '—', oem: labour.srsFitting, used: null, _srsFitting: true });
      }
      console.log(`[LABOUR CODE] panelWork(new+painted)=£${labour.panelWorkMoney} secondHand=£${labour.secondHandMoney} structural=£${labour.structural?.money ?? 0} srs=£${labour.srsFitting} tells=${tellCount} bodyPanels=${bodyPanels.length}`);
    }

    // ── §4 (batch 103, Vincent — RATIFIED as the FULL fix) — STATE THE LIMIT ──────────────────────
    // The demote is gone: the bumper's state never suppresses a part. Where an END's bumper is off
    // AND the adjacent panel (front wing / rear quarter) IS costed, the panel stays costed on the
    // visible evidence — but the bumper being torn away means the panel face behind it cannot be
    // fully confirmed from listing photos. So COST IT and STATE THE LIMIT plainly; the buyer strikes
    // the line on the ledger edit layer (batch 82) if the inspection shows it sound. This is the
    // replacement for the old "excluded from repair total" flag — it ADDS certainty for the buyer
    // without removing money. Reads the FINALISED gatedParts (post-Q4, post-labour).
    // batch 107: gated on the NOTE-ONLY signal (either derivation), not the money-path read — see the
    // bumper block above. The note adds certainty and removes nothing, so a false positive is cheap.
    for (const [off, panelId, end, panelWord] of [
      [assessment._frontBumperOffAny, PANEL.FRONT_WING,   'front', 'wing'],
      [assessment._rearBumperOffAny,  PANEL.REAR_QUARTER, 'rear',  'quarter panel'],
    ]) {
      if (off !== true) continue;
      const costed = gatedParts.some(p => p.panelId === panelId && isChargedRow(p));   // batch 163 T2 — one owner (batch 116: a repaired panel is costed, in panel work)
      if (!costed) continue;   // §4 fires only on a COSTED adjacent panel
      if (assessment._flaggedParts.some(f => f._bumperOffLimit && f.zone === end)) continue;
      const _why = assessment._bumperOffWhy?.[end] ?? 'absent';
      assessment._flaggedParts.push({
        panelId, partName: PANEL_DISPLAY[panelId], zone: end, weight: 'medium',
        reason: bumperLimitReason(end, panelWord, _why),   // batch 179: one wording for every branch (_why kept on the flag)
        _bumperOffLimit: true, _bumperOffWhy: _why,
      });
      console.log(`[BUMPER-OFF §4] ${end} bumper off (${_why}) + ${panelId} costed → stated the limit (panel kept costed)`);
    }

    // batch 254 item 1 / batch 255 R1 — the bumper reinforcement is charged only when the front bumper is a charged row AND the
    // beam's own attribution probe (run above, assessment._attributionProbe) confirmed it (lib/parts.mjs enforceBeamSeenOnly); a charged undertray carries its strike note. Reads the FINALISED
    // ledger (post-labour: the beam has no labour row) and runs above the VDS / KCD / parts_sum / cards / buyer flags.
    {
      const _beam = enforceBeamSeenOnly({ gatedParts, flagLists: [assessment._flaggedParts, coreObs.flaggedParts], probePanels: assessment._attributionProbe?.panels ?? null });
      if (_beam.uncosted.length) assessment._beamNotSeen = { uncosted: _beam.uncosted.map(r => ({ action: r.action, used: r.used, oem: r.oem })), why: _beam.why };
      if (_beam.why) console.log(`[BEAM SEEN-ONLY] ${_beam.uncosted.length ? 'uncosted' : 'kept'} — ${_beam.why}`);
      if (_beam.undertrayNoted) console.log('[UNDERTRAY] charged → strike note added');
    }

    // Code-assembled Visible Damage Summary (Step 4c). COSTED PANELS ONLY — one block per
    // real repair line (action + finalised figure). Floored/flagged panels live in the
    // Inspection Flags surface, never here (one panel, one surface). No model-authored
    // per-panel prose survives. Reads the FINALISED ledger (post bumper-off, post gate).
    // batch 115: each block carries rowKeyFor(gatedParts)[i]. That is the ledger key ONLY because gatedParts
    // is not mutated between here and `assessment._reconciledParts = gatedParts` below — every splice/push
    // on gatedParts in this route happens ABOVE this line. Keep it that way, or move this assembly after
    // the last mutation (validate-headlamp-pair pins that the keys match the stored ledger).
    assessment._vdsParts = assembleVdsParts(coreObs.costedParts, gatedParts, assessment._pvVotes);   // batch 247 B3: votes pick the missing wording
    console.log(`[VDS ASSEMBLE] ${assessment._vdsParts.length} code-assembled costed block(s)`);

    // Code-assembled Key Cost Drivers (4d). The ledger IS the driver list — biggest-ticket repair
    // lines, code-owned figures. Demoted/floored parts are absent from gatedParts by construction,
    // so the retired KCD scrub is no longer needed. Model KCD prose (bound below) is judgement colour.
    assessment._kcdParts = assembleKcdParts(gatedParts);
    console.log(`[KCD ASSEMBLE] ${assessment._kcdParts.length} code-assembled driver(s)`);

    const parts_sum = sumPartsRealistic(gatedParts);

    // Instrumentation finalised post-gate: lamp_delta/lamp_inserted describe the
    // rows actually inside parts_sum — reality, never assumption (CB7 fix)
    const { lamp_delta, lamp_inserted, lamp_count, lamp_money_rows, orphan_collapse } = finalizeLampInstrumentation(gatedParts, lampResult);
    const lamp_span_source = lampResult?.spanSource ?? 'no-lamp-result';   // S5-1 — verbatim copy of the branch computeLampResult labelled

    if (gatedParts.length > 0) {
      assessment['Parts Breakdown'] = renderParts(gatedParts);
    }
    assessment._reconciledParts = gatedParts;
    assessment._preGateParts    = reconciledParts;
    assessment._allowanceParts  = allowanceParts;
    assessment._partsReconciliation = { parts_sum, lamp_delta, lamp_inserted, lamp_count, lamp_money_rows, lamp_span_source, orphan_collapse };

    // batch 150 Z2 — the ledger is final here. A panel in the money must not carry a flag saying it is not
    // (CK75ONW Rear panel: zero-rule C costed it at band, the uncorroborated flag still said "not included").
    // Runs before the damage cards and the buyer flags read the reasons. Words only — no money moves.
    {
      // batch 177 P2: a charged panel carries no "not clear from the listing photographs" floor flag.
      for (const d of dropNotVisibleForCharged([assessment._flaggedParts, coreObs.flaggedParts], gatedParts)) {
        console.log(`[FLAG NOT-VISIBLE] ${d.panelId} is charged — "not clear" floor flag dropped (batch 177 P2)`);
      }
      // batch 252 D1: the raw disagree flags read the one sentence, written once here (after aperture + Q4, before the reads).
      for (const d of rewordDisputedFlags([assessment._flaggedParts, coreObs.flaggedParts])) console.log(`[DISPUTED LINE] ${d.panelId} (${d.partName}) → the one disputed-panel sentence (batch 252 D1)`);
      const _z2 = reconcileFlagMoneyWording([...(assessment._flaggedParts || []), ...(coreObs.flaggedParts || [])], gatedParts, assessment._pvVotes);   // batch 267 2
      for (const r of _z2) console.log(`[FLAG MONEY WORDING] ${r.panelId} is costed — no-cost reason rewritten ("${r.from.slice(0, 50)}…")`);
      if (_z2.length === 0) console.log('[FLAG MONEY WORDING] no costed panel carried a no-cost reason');
    }

    // Per-part damage cards (AEP-style) — purely additive; READS the finalised parts pipeline.
    // Never mutates parts_sum / the reconciliation. Wrapped so it can never break the assessment.
    try {
      const _cards = buildDamageCards({
        gatedParts,
        costedParts:    coreObs.costedParts,
        flaggedParts:   coreObs.flaggedParts,
        allowanceParts,
        // batch 107: the §4 limit note is pushed onto assessment._flaggedParts (a copy taken earlier),
        // so the limit lookup reads the authoritative list; card composition is unchanged.
        limitFlags:     assessment._flaggedParts,
        pvVotes:        assessment._pvVotes,   // batch 247 B3: votes pick the missing wording
        preGateParts:   assessment._preGateParts,   // batch 253 A1: cards follow the Inspection Flags' 4f disagree filter
      });
      if (_cards.length > 0) {
        assessment._damageCards = _cards;
        const byOrigin = _cards.reduce((m, c) => { m[c.origin] = (m[c.origin] || 0) + 1; return m; }, {});
        console.log(`[DAMAGE CARDS] ${_cards.length} card(s): ${JSON.stringify(byOrigin)}`);
      }
    } catch (e) {
      console.warn(`[DAMAGE CARDS] skipped — ${e?.message || e}`);
    }

    // batch 106 (6th & 7th surface) — stamp the ledger rowKey onto Key Cost Drivers + damage cards so the
    // buyer edit layer (batch 105) can grey/drop a struck line here too, not just in the parts table. The
    // keys are the SAME identity lib/ledgerEdits.rowKeyFor derives from _reconciledParts (panelId#ordinal,
    // or name:slug#ordinal for a panelless row), consumed in LEDGER order per base — never re-derived
    // positionally over the figure-sorted KCD array (the batch-105 trap). Paired identical rows are
    // interchangeable, so which of the pair a key lands on is immaterial to the buyer.
    {
      const _baseOf = (e) => e?.panelId != null ? String(e.panelId)
        : `name:${String(e?.name ?? e?.partName ?? e?.part ?? 'row').toLowerCase().trim().replace(/\s+/g, '-')}`;
      const _ledgerKeys = new Map();   // base → [rowKeys in ledger order]
      { const seen = new Map();
        for (const p of gatedParts) {
          const base = _baseOf(p);
          const n = seen.get(base) ?? 0; seen.set(base, n + 1);
          if (!_ledgerKeys.has(base)) _ledgerKeys.set(base, []);
          _ledgerKeys.get(base).push(`${base}#${n}`);
        }
      }
      const _stamp = (arr) => {
        const q = new Map([..._ledgerKeys].map(([k, v]) => [k, [...v]]));   // fresh per-array queue copy
        for (const e of (arr || [])) { const a = q.get(_baseOf(e)); e._rowKey = (a && a.length) ? a.shift() : null; }
      };
      _stamp(assessment._kcdParts);
      _stamp(assessment._damageCards);
    }

    // Floored-panel driver drop (Cowork §13, batch 158 A4). Deterministic post-processor: using the FINAL
    // ledger and damage cards as ground truth, it drops Key-Cost-Driver bullets whose lead panel was FLOORED
    // (not charged) unless they also name a charged panel. Kept bullets and the Visible Damage Summary are
    // left exactly as written — batch 188 (Vincent, 24 Sep) removed the word-deleting neutraliser. Wrapped so
    // it can never break the assessment.
    try {
      const _scrub = scrubFlooredProse(assessment);
      if (_scrub.kcdDropped.length) {
        console.log(`[FLOORED SCRUB] KCD dropped ${_scrub.kcdDropped.length} bullet(s) led by an uncharged panel`);
      }
    } catch (e) {
      console.warn(`[FLOORED SCRUB] skipped — ${e?.message || e}`);
    }

    // Parts Sourcing (AEP-style) — purely additive shoppable-link layer. READS the reconciled
    // basket (gatedParts); never mutates a costed figure. eBay UK is the only feed wired now.
    // EPN campaign ID comes from server env; when unset the links are honest plain eBay searches
    // (no campid) so nothing fabricated/broken ships — the panel switches live when the ID lands.
    // Wrapped so it can never break the assessment. Presence-gated: no links → no panel.
    const _ledgerRowKeys = rowKeyFor(gatedParts);   // batch 117 — the ledger's own keys, for edit-aware Parts Sourcing
    try {
      const epn = {
        campaignId: (process.env.EBAY_EPN_CAMPAIGN_ID || '').trim() || null,
        customId:   (process.env.EBAY_EPN_CUSTOM_ID   || '').trim() || null,
      };
      const _sourcing = buildPartsSourcing({
        // batch 106: the £0-rule injected rows are excluded from the shoppable eBay list — you cannot buy
        // a chassis jig from a breaker, and the band-flip lines are unconfirmed until inspection.
        // batch 116: no eBay link for a panel being repaired — there is no part to buy.
        // batch 141 item 6b (Vincent, 16 Sep — EVERY COSTED PART GETS A SOURCING ROW): the batch-107
        // exclusion of a panel carrying the §4 bumper-off LIMIT note is REMOVED. It was written against
        // the pre-§4 semantics, where such a panel was held OUT of the repair total. Under §4 (batch 103,
        // ratified) the panel IS costed and the buyer IS being asked to pay for it — HV25ODX billed the
        // front wing at £235 new / £130 S/H and then offered no way to buy it. Withholding the link does
        // not un-bill the part; it only leaves the buyer to find it himself. The LIMIT note still renders
        // beside the row, so he is told exactly what is unconfirmed.
        // batch 117: each row carries its LEDGER key, taken from
        // rowKeyFor over the FULL gatedParts (= _reconciledParts, unmutated since the VDS assembly) BEFORE filtering —
        // never re-derived over the filtered array — so a struck row's link can be dropped at render.
        parts:   gatedParts.map((p, i) => ({ ...p, _rowKey: _ledgerRowKeys[i] }))
          .filter(p => !p._zeroRule && !p._repairNoPart),
        vehicle: { make: enrichedVd.make, model: enrichedVd.model, year: enrichedVd.year },
        epn,
      });
      if (_sourcing.links.length > 0) {
        assessment._partsSourcing = _sourcing;
        console.log(`[PARTS SOURCING] ${_sourcing.links.length} eBay link(s), campid=${epn.campaignId ? 'set' : 'unset (plain search)'}`);
      }
    } catch (e) {
      console.warn(`[PARTS SOURCING] skipped — ${e?.message || e}`);
    }
    console.log(`[PARTS] repair=£${parts_sum} lamp_inserted=${lamp_inserted} lamps=${lamp_count} band_each=£${lampResult?.lampAllowance ?? 0} lamp_delta=£${lamp_delta}`);
    console.log(`[LAMP MONEY] rows_in_money=${lamp_money_rows} span_source=${lamp_span_source} orphan_collapse=${orphan_collapse} (lamp_count intent=${lamp_count})`);
    // >1 lamp row: the 109C full-width pair logs as expected; every other shape still warns (lib/parts.mjs).
    const _lampMoneyLine = classifyLampMoneyRows(gatedParts, lampResult, lamp_span_source);
    if (_lampMoneyLine) console[_lampMoneyLine.level](_lampMoneyLine.line);

    // CB8: wheel-net item adapts when costed wheel/tyre lines are in gatedParts,
    // avoiding contradiction with already-confirmed wheel damage in the checklist.
    {
      // batch 150 Z1: "damage already identified and costed" must be true of every row it names. Only a road
      // wheel/tyre row that is actually in the money (or repaired) counts — never a presence check (spare wheel),
      // a flag-class marker (displaced wheel), or a floor/inspect row. CK75ONW named "Spare wheel" here off a
      // £500 jig floor. wheelNetParts is the single definition, exported for the validator.
      const damagedWheelParts = wheelNetParts(gatedParts);
      const netItem = damagedWheelParts.length > 0
        ? `Wheel/tyre damage already identified and costed (${damagedWheelParts.map(p => p.name).join(', ')}) — photograph ALL corners close-up to confirm extent of identified damage and that unaffected corners are serviceable`
        : `Inspect and photograph all four wheels and tyres close-up — confirm no shredding, kerbing, cuts or bulges`;
      console.log(`[WHEEL NET] ${damagedWheelParts.length > 0 ? 'adapt' : 'unconditional'} — appending to checklist. damagedWheels=${damagedWheelParts.length}`);
      const existing = (assessment['WhatsApp Inspection Checklist'] || '').trim();
      if (existing) {
        const itemCount = (existing.match(/^\d+[.)]/mg) || []).length;
        assessment['WhatsApp Inspection Checklist'] = existing + `\n${itemCount + 1}. ${netItem}`;
      } else {
        console.warn('[WHEEL NET] checklist section empty — item not appended; model may have used a non-standard section header');
      }
    }

    // EV Step 4 — dash telltale → WhatsApp inspection query. Supplementary evidence ONLY:
    // a lit coolant / oil lamp NEVER gates money (no cost, no flag, no rad-rule input — Vincent's
    // ruling). It appends a code-owned inspection item and nothing more. Runs once, in the
    // deterministic tier (before buyer-flag seeding). dashRead.telltales is already Set-deduped
    // (:947) so each telltale yields at most one item. Fires on ANY lot with the telltale; the
    // frontStruck boolean only selects the coolant wording, it does not gate the item.
    {
      const _telltaleItems = [];
      if (dashRead.cluster === 'warning' && dashRead.telltales.includes('COOLANT_TEMP')) {
        _telltaleItems.push(frontStruck
          ? 'Coolant temperature warning is lit on the cluster and the front impact has exposed the radiator pack — show the coolant level in the expansion tank and the radiator/condenser faces close up for leaks or crush damage before bidding.'
          : 'Coolant temperature warning is lit on the cluster — show the coolant level in the expansion tank and check for visible leaks before bidding.');
      }
      if (dashRead.cluster === 'warning' && dashRead.telltales.includes('OIL_PRESSURE')) {
        _telltaleItems.push('Oil pressure warning is lit on the cluster — show the engine oil level and the sump/underside of the engine for impact damage or leaks before bidding.');
      }
      if (_telltaleItems.length > 0) {
        const existing = (assessment['WhatsApp Inspection Checklist'] || '').trim();
        if (existing) {
          let nextItem = (existing.match(/^\d+[.)]/mg) || []).length + 1;
          let text = existing;
          for (const item of _telltaleItems) { text += `\n${nextItem}. ${item}`; nextItem++; }
          assessment['WhatsApp Inspection Checklist'] = text;
          console.log(`[DASH TELLTALE] appended ${_telltaleItems.length} inspection quer${_telltaleItems.length === 1 ? 'y' : 'ies'} (coolant/oil) frontStruck=${frontStruck} telltales=[${dashRead.telltales.join(',')}]`);
        } else {
          console.warn('[DASH TELLTALE] checklist section empty — telltale item(s) not appended');
        }
      }
    }

    // Seed buyer-flag items onto the checklist after all curated/deterministic items. The seeding rules (de-dupe rules,
    // item wording, batch 131's airbag line, batch 132's declined-quarter line) live in ONE place,
    // lib/parts.mjs seedChecklistFromFlags — moved there in batch 132, logic unchanged, so a validator can drive it.
    {
      const buyerFlags = buildBuyerFlags(assessment);
      if (buyerFlags.length > 0) {
        const checklistText = (assessment['WhatsApp Inspection Checklist'] || '').trim();
        if (checklistText) {
          // batch 248 B5: the charged panels, by the one charged check (rule 7), so a dedup flag on a charged panel seeds nothing.
          const chargedPanelIds = new Set((assessment._reconciledParts || []).filter(isChargedRow).map(r => r.panelId).filter(Boolean));
          assessment['WhatsApp Inspection Checklist'] = seedChecklistFromFlags(checklistText, buyerFlags, { lampTier2Fired: !!lampResult?.tier2Fired, chargedPanelIds });
        } else {
          console.warn('[SEED] checklist empty — flag items not seeded');
        }
      }
    }

    // ── FIX 1 (batch 71): Cat A/B hard stop — refuse repair estimate + whole-vehicle exit valuation ──
    // Post-perception, code-owned, reads the recorded category only. On Cat A/B: null the whole-vehicle
    // money outputs (exit value, margin ladder, SalvageGuide cross-check, investment block are all
    // guarded below on !_catAB) and state the legal position in the buyer-facing fields. The itemised
    // visible-damage ledger is left intact — it is a damage record, not a repair plan.
    const _catAB = catABHardStopLetter(enrichedVd.category);
    if (_catAB) {
      const _stop = CAT_AB_STOP[_catAB];
      assessment._catABHardStop = _catAB.toUpperCase();
      assessment['Realistic Exit Value'] = _stop;
      assessment['Exit Band Position']   = '';
      assessment['Recommended Action']   = _stop;
      const _rfAB = (assessment['Red Flags'] || '').trim();
      assessment['Red Flags'] = _rfAB ? `- ${_stop}\n${_rfAB}` : `- ${_stop}`;
      assessment._exitValue       = null;
      assessment._marginScenarios = null;
      console.log(`[CAT A/B HARD STOP] category="${enrichedVd.category}" → repair estimate + whole-vehicle exit valuation refused`);
    }

    // Code-owned exit value: trade-low × band percentage keyed by category + model's 5-step position
    let exitValue = null;
    // batch 137: every stored valuation says which supplier it came from. Brego: the exit base is trade-low, exactly as
    // before. Cazana (only when Brego had none): its single trade_valuation is the base (Vincent ruled, 15 Sep).
    assessment._valuationSource = bregoData?._source ?? null;
    const _exitBase = exitBaseOf(bregoData);
    if (!_catAB && _exitBase) {
      const { exit, band, step, pct } = computeExitFromBand(
        _exitBase.value,
        enrichedVd.category || '',
        assessment['Exit Band Position'] || ''
      );
      exitValue = exit;
      const catLabel    = band === 'n' ? 'Cat N' : 'Cat S';
      const baseFmt     = Number(_exitBase.value).toLocaleString('en-GB');
      const exitFmt     = Number(exit).toLocaleString('en-GB');
      assessment['Realistic Exit Value'] = (assessment['Realistic Exit Value'] || '').trimEnd() + (_exitBase.source === 'Cazana'
        ? `\n\nExit: £${exitFmt} — ${step} position, ${pct}% of trade valuation £${baseFmt} (${catLabel} band)`   // batch 139 W1: no supplier name
        : `\n\nExit: £${exitFmt} — ${step} position, ${pct}% of trade-low £${baseFmt} (${catLabel} band)`);
      assessment._exitValue = exitValue;
      console.log(`[EXIT BAND] cat=${catLabel} step=${step} pct=${pct}% base=${_exitBase.source}.${_exitBase.field}=£${_exitBase.value} → exit=£${exitValue}`);
    } else {
      console.warn(`[EXIT BAND] no exit base (source=${bregoData?._source ?? 'none'}) — exit value unavailable, margin skipped`);
    }

    const lotIsVatQualifying = enrichedVd.vatOnSale === 'Yes';

    const feeStackFn = FEE_STACKS[auctionSource];
    if (!_catAB && feeStackFn && parts_sum > 0 && exitValue != null) {
      const marginScenarios = buildHammerLadder(exitValue).map(hammer => {
        const fees = feeStackFn(hammer);
        const hammerVat = lotIsVatQualifying ? Math.round(hammer * 0.20 * 100) / 100 : 0;
        const margin = Math.round((exitValue - parts_sum - hammer - hammerVat - fees.totalIncVat) * 100) / 100;
        return { hammer, exit_value: exitValue, repair: parts_sum, hammerVat, ...fees, margin };
      });
      assessment._marginScenarios = marginScenarios;
      console.log(`[MARGIN] source=${auctionSource} exit=£${exitValue} repair=£${parts_sum} scenarios=${marginScenarios.length}`);
    } else if (feeStackFn) {
      console.warn(`[MARGIN] skipped — source=${auctionSource} parts_sum=${parts_sum} exitValue=${exitValue}`);
    }

    // batch 138 item 1 (Vincent, 15 Sep: yes): with NO valuation at all (Brego and Cazana both empty) there is no exit value
    // and so no ladder — show the Copart fee stack at SalvageGuide's predicted bids (low / average / high) instead. Fees
    // only: margin and outcome are null ("—"), SalvageGuide never becomes an exit value or a price-band source. Stored on
    // its own field so no ceiling, break-even or ledger edit can read a null margin as £0. No SalvageGuide → nothing
    // more than the no-valuation note.
    if (!_catAB && !bregoData && feeStackFn) {
      const _bidFeeRows = feeRowsAtPredictedBids(enrichedVd.salvageGuide, feeStackFn, lotIsVatQualifying);
      if (_bidFeeRows) {
        assessment._predictedBidFees = _bidFeeRows;
        console.log(`[BID FEES] no valuation — Copart fees at SalvageGuide predicted bids: ${_bidFeeRows.map((r) => `${r.which} £${r.hammer} → £${r.totalIncVat}`).join(' · ')}`);
      }
    }

    // ── SalvageGuide market cross-check (labelled reference; NEVER feeds exit/margin) ──
    // Maps the predicted-bid range + a secondary retail ref, and computes the divergence flag vs
    // the engine's break-even hammer. Attached only when a usable bid range came back; otherwise the
    // block is silently omitted downstream and the assessment renders exactly as before.
    if (!_catAB && enrichedVd.salvageGuide) {
      const sg = enrichedVd.salvageGuide;
      const sgNum = v => Number.isFinite(Number(v)) ? Math.round(Number(v)) : null;
      const bidLow  = sgNum(sg.salvage_auction_predicted_bid_low_gbp);
      const bidAvg  = sgNum(sg.salvage_auction_predicted_bid_average_gbp);
      const bidHigh = sgNum(sg.salvage_auction_predicted_bid_high_gbp);
      if (bidLow != null && bidHigh != null) {
        // batch 94 §5: fall back to rebuildCeilingHammer when the in-range break-even is null (every
        // sampled margin positive → true break-even sits above the ladder top). rebuildCeilingHammer is
        // the SAME quantity — the hammer at which margin is zero — identical in-range, extrapolated past
        // the top, and null ONLY when repair is non-viable (all-negative/ascending). Null still means
        // "cannot compare", never false. beReal (in-range crossing) decides which figure was used.
        const beReal = breakEvenHammer(assessment._marginScenarios);
        const be     = rebuildCeilingHammer(assessment._marginScenarios);
        const breakEvenSource = be == null ? null : (beReal != null ? 'breakEven' : 'extrapolated');
        const divergence = (be != null)
          ? (be < bidLow * (1 - SALVAGEGUIDE_DIVERGENCE_PCT) || be > bidHigh * (1 + SALVAGEGUIDE_DIVERGENCE_PCT))
          : null;
        assessment._salvageGuide = {
          bidLow, bidAvg, bidHigh,
          retailLow: sgNum(sg.category_adjusted_retail_value_low_gbp),
          retailHigh: sgNum(sg.category_adjusted_retail_value_high_gbp),
          breakEven: be, breakEvenSource, divergence,
        };
        console.log(`[SALVAGEGUIDE] bid £${bidLow}-£${bidHigh} (avg £${bidAvg ?? '—'}) breakEven=${be ?? 'n/a'}(${breakEvenSource ?? '—'}) divergence=${divergence}`);
      }
    }
    // Batch 103 §3: surface the unrecognised-category bid-prediction skip to the buyer (not on a Cat A/B
    // hard stop — no bid framing there anyway). The raw category string travels for the report + logs.
    if (!_catAB && enrichedVd.bidPredictionUnavailable) {
      assessment._bidPredictionUnavailable = enrichedVd.bidPredictionUnavailable;
    }

    // ── Investment Block (AEP-style) — purely additive; READS the figures above ──────
    // Never mutates _exitValue / parts_sum / _marginScenarios / "Realistic Exit Value".
    // Packages as-is-clean (undamaged retail), after-repair value (_exitValue), part-out,
    // as-is-salvage, and three named bid ceilings. Omitted (null) if nothing meaningful.
    // batch 71 FIX 1: skipped entirely on a Cat A/B hard stop — no whole-vehicle investment framing.
    if (!_catAB) try {
      const ib = buildInvestmentBlock({
        retailLow:     bregoData?.retail_low_valuation,
        retailAverage: bregoData?.retail_average_valuation,
        retailHigh:    bregoData?.retail_high_valuation,
        tradeAverage:  bregoData?.trade_average_valuation,   // same band input as the repair estimate
        exitValue,
        breakEven:     breakEvenHammer(assessment._marginScenarios),
        rebuildHammer: rebuildCeilingHammer(assessment._marginScenarios),   // surfaces the ceiling when break-even sits above the ladder top (healthy repairable lots)
        hammerLadder:  exitValue != null ? buildHammerLadder(exitValue) : null,
        salvageGuide:  enrichedVd.salvageGuide || null,
        confidence:    assessment['Confidence Level'] || null,
        feeStackFn:    FEE_STACKS[auctionSource],
        vatQualifying: lotIsVatQualifying,   // batch 141 item 2: the flip and part-out ceilings charge hammer VAT, as the ladder already does
      });
      if (ib) {
        assessment._investmentBlock = ib;
        console.log(`[INVEST BLOCK] asIsClean=${ib.asIsClean?.mid ?? '—'} afterRepair=${ib.afterRepairValue ?? '—'} partOut=${ib.partOut ? `${ib.partOut.low}-${ib.partOut.high}` : '—'} asIsSalvage=${ib.asIsSalvage ? `${ib.asIsSalvage.low}-${ib.asIsSalvage.high}(${ib.asIsSalvage.basis})` : '—'} ceilings=rebuild:${ib.bidCeilings.rebuild?.value ?? '—'}/flip:${ib.bidCeilings.flip?.value ?? '—'}/parts:${ib.bidCeilings.partsOut?.value ?? '—'}`);
      }
    } catch (e) {
      // Additive block must never break the assessment — omit on any error.
      console.warn(`[INVEST BLOCK] skipped — ${e?.message || e}`);
    }

    // EV Step 5 — tier-1 margin caveat (VERDICT LANGUAGE only; maths above untouched). The repair
    // total excludes the HV pack, so on a cost-prohibitive verdict the margin figures are best-case;
    // append a code-owned caveat line to the buyer-facing Margin Calculation field.
    if (assessment._evCoolingHvVerdict === 'cost-prohibitive' && assessment['Margin Calculation']) {
      assessment['Margin Calculation'] = assessment['Margin Calculation'].trimEnd() + `\n\n${EV_VERDICT_MARGIN_CAVEAT}`;
      console.log('[EV VERDICT] tier-1 margin caveat appended');
    }

    // ── 4d/4e/4f — claim-class binder ──────────────────────────────────────────
    // Bind narrative claims to the finalised ledger across the five claim classes. Contradicting
    // sentences are DROPPED (no rewrite) and recorded in _narrativeBindings. Bound surfaces:
    // KCD + Red Flags (redflags); Alt Scenario + Bidder Note (speculation — hedged prose spared);
    // and 4f C-3 adds VDS standfirst preamble (redflags, via 'Visible Damage Summary'; parseVdsParts
    // re-parses at render), plus Realistic Exit Value + Margin Calculation + Recommended Action
    // (speculation — class-2 context-gating preserves the legitimate exit/margin/bid figures these
    // surfaces quote; the code-owned exit-band line and EV margin caveat carry no repair-context
    // figure, so they survive the pass). Runs after the ledger/exit/EV-verdict are final and BEFORE
    // both the provenance inject and the EV tier-1 lead injection below, which are therefore
    // sequence-exempt by construction.
    {
      const _claimCtx = {
        lampType: lampResult?.lampType ?? null,
        allowedFigures: [
          ...gatedParts.filter(gp => !/labour|paint|prep/i.test(gp.name)).map(gp => gp.used ?? gp.oem),
          parts_sum, exitValue,
        ].filter(v => v != null && Number.isFinite(Number(v))).map(Number),
        partActions: gatedParts.filter(gp => !/labour|paint|prep/i.test(gp.name)).map(gp => [gp.name, gp.action ?? 'replace']),
        evVerdict: assessment._evCoolingHvVerdict ?? null,
      };
      // batch 175: the uncosted panels — once the binder's part-status class, now what prose damage is checked against.
      // "Not independently visible" is not "uncosted": a demoted panel can still carry a charged ledger row (DL72FVX's
      // wheel arch moulding, EA17HDN's door mirror, KT73YAJ's wheel). The inspection line says "not in the repair total",
      // so a panel charged in the final ledger is excluded — the one charged-row check (CLAUDE.md rule 7), below.
      const _chargedRows = gatedParts.filter(isChargedRow);   // batch 184 P2: the rows; _chargedIds below is their panels
      const _chargedIds = new Set(_chargedRows.map(p => p.panelId).filter(Boolean));
      const _uncostedPanels = coreObs.costedParts
        .filter(cp => cp.independentlyVisible === false && !_chargedIds.has(cp.panelId))
        .map(cp => ({ panelId: cp.panelId ?? null, name: PANEL_DISPLAY[cp.panelId] || cp.partName || '', zone: cp.zone ?? null }))
        .filter(p => p.name);
      const _proseDamage = [];
      assessment._narrativeBindings = [];   // stamp always: [] = binder ran, dropped nothing (≠ never-ran)
      // batch 247 B2(ii) (Vincent, 16 Nov) — code is the only voice on the salvage category. Every model sentence about a
      // category goes from every buyer-facing prose field, Confidence Level and Exit Band Position included. Runs before the
      // binder (which then checks what is left) and before the provenance line (route below), so a dropped model line can
      // never feed the provenance dedup. Code lines are not read: the exit line, the notes lines, the Cat A/B stop text.
      // _investmentBlock.confidence is a copy of Confidence Level taken earlier; it is kept in step. One owner: lib/categoryProse.mjs.
      {
        const _catProtect = assessment._catABHardStop ? [CAT_AB_STOP[String(assessment._catABHardStop).toLowerCase()]] : [];
        for (const field of ['Key Cost Drivers', 'Red Flags', 'Alternative Damage Scenario', 'Bidder Note', 'Visible Damage Summary',
          'Realistic Exit Value', 'Margin Calculation', 'Recommended Action', 'Confidence Level', 'Exit Band Position']) {
          if (!assessment[field]) continue;
          const was = assessment[field];
          // batch 247 B3 ruling 1: code is the only voice on the V5 too (lib/v5Prose.mjs, same engine). The marker line
          // that says it is added later (route below), so neither filter ever reads it.
          const cat = dropCategorySentences(was, { protect: _catProtect });
          const v5 = dropV5Sentences(cat.text, { protect: _catProtect });
          if (!cat.dropped.length && !v5.dropped.length) continue;
          const text = v5.text;
          assessment[field] = text;
          for (const d of cat.dropped) assessment._narrativeBindings.push({ surface: field, droppedSentence: d.sentence, claimClass: d.orphan ? 'category-orphan' : 'category', reason: d.orphan ? 'points back at a dropped category sentence (batch 247 B2)' : 'the model is never shown the salvage category; code is the only voice on it (batch 247 B2)', ...(d.keptAs ? { keptAs: d.keptAs } : {}) });
          for (const d of v5.dropped) assessment._narrativeBindings.push({ surface: field, droppedSentence: d.sentence, claimClass: d.orphan ? 'v5-orphan' : 'v5', reason: d.orphan ? 'points back at a dropped V5 sentence (batch 247 B3)' : 'code owns the V5 line (lib/categoryMarker.mjs); the model does not speak on it (batch 247 B3)', ...(d.keptAs ? { keptAs: d.keptAs } : {}) });
          if (field === 'Confidence Level' && assessment._investmentBlock && assessment._investmentBlock.confidence === was) assessment._investmentBlock.confidence = text || null;
          const _sum = (ds) => ds.map(d => d.keptAs ? 'cut' : 'dropped').join(', ');
          if (cat.dropped.length) console.log(`[CATEGORY PROSE] ${field}: ${cat.dropped.length} sentence(s) ${_sum(cat.dropped)}${text ? '' : ' — field now empty'}`);
          if (v5.dropped.length) console.log(`[V5 PROSE] ${field}: ${v5.dropped.length} sentence(s) ${_sum(v5.dropped)}${text ? '' : ' — field now empty'}`);
        }
      }
      assessment._costClaimUncharged = [];   // batch 183 P3: stamp always; [] = no sentence claimed an uncharged line
      assessment._driverSentence = null;     // batch 184 P2: { surface, before, after, rows } when the Margin driver sentence was replaced
      for (const [field, mode] of [
        ['Key Cost Drivers', 'redflags'], ['Red Flags', 'redflags'],
        ['Alternative Damage Scenario', 'speculation'], ['Bidder Note', 'speculation'],
        ['Visible Damage Summary', 'redflags'],                                    // 4f C-3: standfirst preamble
        ['Realistic Exit Value', 'speculation'], ['Margin Calculation', 'speculation'], // 4f C-3: figures-bearing
        ['Recommended Action', 'speculation'],                                     // 4f C-3: full set
      ]) {
        if (!assessment[field]) continue;
        // batch 184 P2 / 185 P1 / 189 P2 (Vincent, 23–24 Sep): the Margin "driven by" sentence is code-owned, from the charged
        // rows, and it runs BEFORE the claim binder — the binder must never be the step that decides its fate (SV24YCN: the
        // binder's action class read the noun "repair" as the bonnet's action and dropped the whole band-position sentence,
        // so the driver step never saw it). The binder still checks the whole field afterwards, code sentence included.
        // A replaced sentence's own "… per the Parts Breakdown" claim is still read by the 183 P3 check first, so a panel it
        // names that is not charged keeps its inspection record exactly as when P3 ran before this step.
        if (field === 'Margin Calculation') {
          const _dr = codeOwnDriverSentence(assessment[field], _chargedRows);
          // batch 185 P1: a mixed sentence of shape A (band position + driver clause) or B (rebuild list + swing clause) is
          // replaced by rule (stamp.shape); any other mixed sentence is still held and logged.
          if (_dr.stamp) {
            for (const h of unbindUnchargedCostClaims(_dr.stamp.before, _chargedIds).hits) {
              assessment._costClaimUncharged.push({ surface: field, sentence: h.sentence, after: h.after, panels: h.panels });
              for (const pn of h.panels.filter(x => !x.charged)) _proseDamage.push({ panel: pn.name, panelId: pn.panelId, surface: field, sentence: h.after, _costClaim: true });
            }
            assessment[field] = _dr.text; assessment._driverSentence = { surface: field, ..._dr.stamp };
            console.log(`[DRIVER] Margin driver sentence replaced from the charged ledger${_dr.stamp.shape ? ` (mixed, shape ${_dr.stamp.shape})` : ''}`);
          }
          for (const h of _dr.held) console.log('[DRIVER] mixed sentence left as written (held, batch 185 — matches neither shape): ' + h.slice(0, 100));
        }
        const { text, dropped, keptWhole } = bindClaimClasses(assessment[field], _claimCtx, mode);
        for (const d of dropped) assessment._narrativeBindings.push({ surface: field, droppedSentence: d.sentence, claimClass: d.class, reason: d.reason });
        if (dropped.length) console.log(`[CLAIM BIND] ${field}: dropped ${dropped.length} sentence(s) [${dropped.map(d => d.class).join(', ')}]`);
        // batch 136 task C2: a checker never blanks a section. When every sentence would have gone, the binder keeps the
        // field whole — say so loudly, and record what it would have dropped (keptToAvoidBlank) for review.
        if (keptWhole?.length) {
          for (const d of keptWhole) assessment._narrativeBindings.push({ surface: field, droppedSentence: d.sentence, claimClass: d.class, reason: d.reason, keptToAvoidBlank: true });
          console.error(`[CLAIM BIND] ${field}: EVERY sentence contradicted the ledger — field KEPT WHOLE, not blanked (batch 136 C2) [${keptWhole.map(d => d.class).join(', ')}]`);
        }
        assessment[field] = text;
        // batch 183 P3 (Vincent, 23 Sep): a sentence may not claim a ledger line that does not exist. "… per the Parts
        // Breakdown" naming an uncharged panel keeps the sentence, loses the phrase, and gains one code-owned sentence naming
        // the panel; the panel goes on the inspection list below (existing flag / checklist line stands). No money moves.
        const _cc = unbindUnchargedCostClaims(text, _chargedIds);
        for (const h of _cc.hits) {
          assessment._costClaimUncharged.push({ surface: field, sentence: h.sentence, after: h.after, panels: h.panels });
          for (const pn of h.panels.filter(x => !x.charged)) _proseDamage.push({ panel: pn.name, panelId: pn.panelId, surface: field, sentence: h.after, _costClaim: true });
          console.log(`[COST CLAIM] ${field}: "per the Parts Breakdown" removed; not charged: ${h.panels.filter(x => !x.charged).map(x => x.name).join(', ')}`);
        }
        assessment[field] = _cc.text;
        // batch 175 (Vincent, 22 Sep): prose that says an uncosted panel is damaged is KEPT (it was true every time the
        // binder deleted it) and recorded; read from the text the buyer sees.
        for (const h of findProseDamageUncosted(assessment[field], _uncostedPanels, mode)) _proseDamage.push({ panel: h.panel, panelId: h.panelId, surface: field, sentence: h.sentence });
      }
      // One inspection line per panel (none where a flag or checklist line already covers it). No money moves: the engine
      // does not cost the panel; the buyer can add it to the ledger. Runs after the checklist seed, so it appends.
      assessment._proseDamageUncosted = addProseDamageInspection(assessment, _proseDamage,
        (pid) => (_uncostedPanels.find(p => p.panelId === pid) ?? coreObs.costedParts.find(cp => cp.panelId === pid))?.zone ?? null);
    }

    // ── EV tier-1 lead: post-binder injection (4f C-2) ──────────────────────────────
    // The cost-prohibitive HV-pack verdict leads Red Flags. Injected AFTER bindClaimClasses so the
    // code-owned lead is exempt from the scrub BY SEQUENCE — replacing the pre-binder prepend +
    // _exemptLeads prefix match, which was fragile to lead-wording drift. Prepends (lead goes first);
    // the code-owned provenance line below still appends last.
    if (assessment._evCoolingHvVerdict === 'cost-prohibitive') {
      const _rf = (assessment['Red Flags'] || '').trim();
      assessment['Red Flags'] = _rf ? `- ${EV_VERDICT_TIER1_REDFLAG}\n${_rf}` : `- ${EV_VERDICT_TIER1_REDFLAG}`;
      console.log('[EV LEAD] tier-1 cost-prohibitive lead prepended to Red Flags (post-binder)');
    }

    // CORE slot engine — code-owned structured verdicts from coreObs (model vision read) +
    // enrichedVd/bregoData (code-owned data). Phase 1: identity, mileage, physical (wheel/tyre).
    // proseFlags: Call-2 prose-faithfulness conclusions; null fields = Call 2 unavailable.
    const proseFlags = coreObs.proseFlags ?? { provenanceConcernFlagged: null, provenanceConcernReason: null, salvageSelfReferenceConfirmed: null };
    assessment._slots = assembleCoreSlots([
      buildIdentityGroup(enrichedVd, coreObs, brMileage, brAgeYears, proseFlags),
      buildMileageGroup(enrichedVd, brMileage, brMileageSource, proseFlags),
      buildPhysicalGroup(assessment._pvVotes),
    ]);
    const _physSlots = (assessment._slots.groups.find(g => g.id === CORE_GROUPS.PHYSICAL.id)?.slots ?? [])
      .map(s => `${s.id}:${s.verdict}`).join(' ');
    console.log(`[CORE SLOTS] groups=${assessment._slots.groups.length} allClear=${assessment._slots.allClear.length} flags=${assessment._slots.flags.length} physical=[${_physSlots}]`);

    // ── §7 (batch 73): show Copart's damage LABEL to the BUYER — code-side, AFTER both model calls ──
    // The label family is withheld from perception (3b) because it is auction staff's classification,
    // not an observation. But a bidder may still want to see what Copart recorded. It is injected HERE,
    // downstream of Call 1 (perception) AND Call 2 (extraction), so it can never re-enter a prompt — it
    // is a render-time fact only, like category (route.js:390/:445). The two statements are printed
    // plainly with NO agreement/disagreement scoring; the buyer draws the conclusion. This is the whole
    // product on a lot where the label and the photos disagree (EN23NJX: "Rear End" vs a moulding).
    const _labelParts = [enrichedVd.primaryDamage, enrichedVd.secondaryDamage, enrichedVd.additionalDamage]
      .map(s => (s || '').trim()).filter(Boolean);
    if (_labelParts.length) {
      const _label = _labelParts.join('; ');
      assessment._copartDamageLabel = {
        label: _label,
        line1: `Copart record this lot as: ${_label}.`,
        line2: 'This assessment is from the photographs only.',
      };
    }

    // ── Provenance concern: code-owned Red Flags line (deterministic surfacing) ──
    // The two-tier non-insurer concern (C/Q suffix on Cat U primary / Cat S secondary) renders in
    // the Structured Checklist, but its appearance in Red Flags was model-prose lottery (same lot/
    // suffix: present on some runs, absent on others). Inject a fixed high-severity line when the
    // CODE determination fires, suffix-specific lead + tier-specific body, deduped against a
    // model-authored provenance line so the buyer never sees it twice. Runs after the vendor-suffix
    // backfill (:4003) so resolveVendorSuffix is valid. Code-owned ONLY — the null-paste model-raised
    // concern (category null → qcProvenanceConcern null) stays model-owned, never injected.
    {
      const _provVendorSuffix = resolveVendorSuffix(coreObs);
      const _provTier = qcProvenanceConcern(enrichedVd, _provVendorSuffix); // 'catU' | 'catS' | null
      if (_provTier) {
        const _suffixLead = _provVendorSuffix.letter === 'Q'
          ? 'Copart-owned Cash-for-Cars entry (Q windscreen suffix)'
          : 'Private or trade entry (C windscreen suffix)';
        const _provLine = _provTier === 'catU'
          ? `${_suffixLead} with no insurance salvage category recorded: this vehicle has never been categorised by an insurer, so its damage and disposal history is wholly unvouched. This can be routine trade or fleet disposal — but 'why is it here?' is the question to answer before bidding. Establish the entry reason and apply extra scrutiny on inspection.`
          : `${_suffixLead} on a Cat S structural write-off: the category is historic — this is a previously written-off vehicle re-entered by a non-insurer, possibly unrepaired. Establish why the last owner disposed of it before bidding.`;
        const _provDedupRx = /insurer write-?off|non-insurer|copart[- ](acquired|purchased|owned)|copart estate|cash[- ]for[- ]cars|disposal route|reason for disposal|entered the copart|undisclosed reason|unvouched|unrecorded|uncategori[sz]ed|never (been )?categori[sz]ed|no (insurance |salvage )?category|re-?entered|previously written[- ]off|private or trade entry|why (this|the) vehicle (is in salvage|entered|was written off|was disposed)/i;
        const _rfExisting = (assessment['Red Flags'] || '').trim();
        if (_rfExisting.split('\n').some(l => _provDedupRx.test(l))) {
          console.log(`[PROVENANCE INJECT] model line present — injected line suppressed (tier=${_provTier})`);
        } else {
          assessment['Red Flags'] = _rfExisting ? `${_rfExisting}\n- ${_provLine}` : `- ${_provLine}`;
          console.log(`[PROVENANCE INJECT] red-flag line injected (code-owned concern, tier=${_provTier})`);
        }
      }
    }

    // ── batch 247 B2 ruling 2 (Vincent, 17 Nov): the code-owned V5 / category marker line ──
    // From the RECORDED category (catLetter) and the listing's V5 field only, never the model. One owner,
    // lib/categoryMarker.mjs (its header has the matrix; batch 247 B3 added the no-V5 line on a non-S/N lot and the
    // category half for a partial / blank V5). Added AFTER the category filter (so it is never read by it) and AFTER the provenance dedup
    // above (so it can neither feed nor suppress it). Appended to Red Flags, which the page and the PDF both print.
    {
      const _markerLine = categoryMarkerLine(catLetter(enrichedVd.category), enrichedVd.v5Status);
      assessment._categoryMarkerLine = _markerLine;
      if (_markerLine) {
        const _rfM = (assessment['Red Flags'] || '').trim();
        assessment['Red Flags'] = _rfM ? `${_rfM}\n- ${_markerLine}` : `- ${_markerLine}`;
      }
      console.log(`[CATEGORY MARKER] cat=${catLetter(enrichedVd.category) ?? 'none'} v5=${JSON.stringify(enrichedVd.v5Status ?? null)} → ${_markerLine ? 'line added' : 'no line'}`);
    }

    // ── batch 202: the auction's notes, shown AS WRITTEN (Vincent, 1 Oct) ──
    // lib/copartNotes.mjs owns it: the "Additional notes" box if the buyer filled it, else (Copart only) the upper-case
    // lines below the paste's VAT line. Stamped once here, after the ledger is final. batch 242: the notes reach ONE
    // prompt, the notes reader's (never a photo or assessment prompt). Two code-owned lines (pyro fuses,
    // stolen-recovered) and every line the reader calls a concern go into Red Flags + the checklist.
    {
      // batch 242 B: the reader's concern lines go in with the code lines. chargedCounts uses the one charged check (rule 7) on the
      // final ledger, so a line names a panel as costed only when it is charged.
      const _notesRead = await notesReadPromise;
      assessment._notesRead = _notesRead;
      // Part 12: counted by lib/notesConfirm.mjs chargedCounts — the confirm step's own rule, so a headlamp the engine
      // inserted (no panelId) is counted on the line as it is in the money.
      const _chargedCounts = chargedCounts(assessment._reconciledParts, isChargedRow);
      // batch 259 5: the Fable opened-question's answer per target is STORED (it was only in the Vercel log). No buyer surface reads it.
      const _opened = await notesOpenedPromise;
      assessment._notesOpened = _opened.map(o => ({ target: o.target, answer: o.verdict, photo: o.photo, shows: o.shows }));
      const _notes = stampCopartNotes(assessment, enrichedVd, { catABStopLine: _catAB ? CAT_AB_STOP[_catAB] : null,
        notesRead: _notesRead, chargedCounts: _chargedCounts, countPanels: COUNT_PANELS,
        notesMileage: enrichedVd._notesMileage || [],   // batch 248 B2
        openedPanels: new Set(_opened.filter(o => o.open).map(o => o.target)) });   // batch 249 C
      // batch 250 (ruling 2): openedPanels comes from the Fable notes-confirm "opened" question (lib/notesConfirm.mjs askOpened,
      // fired above only on an "unable to open bonnet/boot" note, fail closed). The Haiku check (248 C2) and the frame-zone
      // `opened` field (248 B1b) are not used.
      console.log(`[COPART NOTES] source=${_notes.source} lines=${_notes.lines.length} codeLines=${_notes.codeLines.length} concernLines=${_notes.concernLines.length}${_notesRead.fallback ? ' (reader fallback)' : ''} — notes only in the reader's prompt; mechanical never costed`);
    }

    // ── Sale-date → booking-reminder stamp (4f C-6) ───────────────────────────
    // enrichedVd.saleDate is { ms, offsetH } on a successful STRICT parse of the one observed Copart
    // format, else null (parse failure or absent). Stamp numeric ms + offset for the render state
    // machine; ISO is human-facing. HARD RULE upstream: a partial/unrecognised format → null → the
    // render shows generic 48h wording, never a computed date. The now-vs-sale state fires at render.
    {
      const _sd = enrichedVd.saleDate || null;
      assessment._saleDateMs      = _sd ? _sd.ms : null;
      assessment._saleDateOffsetH = _sd ? _sd.offsetH : null;
      assessment._saleDateISO     = _sd ? new Date(_sd.ms).toISOString() : null;
      console.log(`[BOOKING REMINDER] saleDate ${_sd
        ? `parsed → ${assessment._saleDateISO} (GMT${_sd.offsetH >= 0 ? '+' : ''}${_sd.offsetH})`
        : `absent/unparseable (raw=${JSON.stringify(enrichedVd.saleDateRaw ?? null)}) → generic 48h wording`}`);
    }

    logEvent('assessment_submitted', { vrm: enrichedVd.vrm || '', metadata: { lot_number: enrichedVd.lotNumber || null } });

    // Pure pipeline complete. The route envelope stamps assessment._payment_kind (needs the
    // session), persists { status:'assessed', assessment, vehicle_details: enrichedVd }, and returns.
    markPhase('finish', { stamp: true });   // batch 252 A2: everything after the notes questions (sticker retry, prose, gates)
    console.log(`[RUN TIME] ms=${Date.now() - _runT0} photos=${images.length} model=${MODELS.assessPrimary}`);   // batch 246: the real margin under maxDuration
    return { assessment, enrichedVd };
}
