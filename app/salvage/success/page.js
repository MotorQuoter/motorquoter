'use client';

import { useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import TrustpilotReviewCollector from '@/app/components/TrustpilotReviewCollector';
import { formatOdometer } from '@/lib/odometerDisplay';
import { parseVdsParts, buildBuyerFlags } from '@/lib/parts.mjs';
import { partsTableCells } from '@/lib/labour.mjs';
import { scrubSideWords } from '@/lib/sideScrub.mjs';
import {
  applyEdits, ledgerHash, EDITS_DISCARDED_NOTICE,
  lampRepricedKeys, repriceStoredEntry, withoutAnsweredLampDisclosure, editedVdsParts, editedSourcingLinks,
  amendableRow,
} from '@/lib/ledgerEdits.mjs';
import { HEADLAMP_BANDS, LAMP_TYPES } from '@/lib/lampBands.mjs';
import { computeBookingLine, bookingHeaderSuffix, isChecklistSuppressed, checklistWarning } from '@/lib/bookingLine.mjs';
import { NO_VALUATION_NOTE } from '@/config/booking.mjs';
import { FREE_REPORT_STRINGS } from '@/config/freeReport.mjs';
import { FEEDBACK_URL, FEEDBACK_STRINGS } from '@/config/feedback.mjs';
import { VENDOR_SUFFIX_MAP } from '@/lib/coreSlots';
import { NOTES_HEADING, NOTES_SOURCE_LINE, NOTES_NOT_COSTED } from '@/lib/copartNotes.mjs';   // batch 202
import { REPAIR_FIGURE_FOOTER } from '@/config/reportFooter.mjs';
import { fmtCopartErv } from '@/lib/copartErv.mjs';
import { rerunNoteFor, RERUN_FAILED_MARKER } from '@/lib/rerunSnapshot.mjs';   // batch 270 3; batch 271 2: note by cause
import { PHOTO_WINDOW_NOTE } from '@/lib/photoWindow.mjs';   // batch 271 1: the retention note, one owner
import { nextPollAction, shouldPoll, POLL_INTERVAL_MS, MAX_POLLS } from '@/lib/assessPoll.mjs';   // batch 253 A2

const LOADING_MESSAGES = [
  'Verifying payment...',
  'Analysing photos...',
  'Identifying damage areas...',
  'Checking Cat S/N indicators...',
  'Calculating repair estimates...',
  'Applying market value discounts...',
  'Building inspection checklist...',
  'Finalising your report...',
];

const FIELD_ORDER = [
  'Visible Damage Summary',
  'Estimated Repair Range',
  'Parts Breakdown',
  'Key Cost Drivers',
  'Red Flags',
  'Alternative Damage Scenario',
  'Airbags',
  'Confidence Level',
  'Bidder Note',
  'Recommended Action',
  'Realistic Exit Value',
  'Margin Calculation',
];

function parseParts(text) {
  if (!text) return [];
  const result = [];
  for (const line of text.split('\n')) {
    // 5-field: name | action | OEM | S/H | Repair cost
    const m = line.match(/^(?:\d+[.)]\s*)?(.+?)\s*\|\s*(.+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*$/);
    if (!m) continue;
    const [, name, action, col3, col4, col5] = m;
    const parseP = s => {
      if (!s || /^[—\-–]+$|n\/a/i.test(s.trim())) return null;
      const n = s.replace(/,/g, '').match(/\d+(?:\.\d{1,2})?/);
      return n ? Math.round(parseFloat(n[0])) : null;
    };
    // Reconstruct {oem, used} to match the _reconciledParts objects exactly, so the one table-
    // render path works identically on both sources: replace → oem=OEM, used=S/H; repair →
    // used=Repair; labour/non-part → oem=Repair (figure lives in oem, matching the model shape).
    const act = action.trim().toLowerCase();
    const oem  = act === 'replace' ? parseP(col3) : act === 'repair' ? null : parseP(col5);
    const used = act === 'replace' ? parseP(col4) : act === 'repair' ? parseP(col5) : null;
    // Side-word scrub (lib/sideScrub.mjs) — display-only fallback parser (runs only when the
    // server never produced _reconciledParts). No stamp: this degraded path is not persisted.
    result.push({ name: scrubSideWords(name.trim()).name, action: action.trim(), oem, used });
  }
  return result;
}

function parseChecklist(text) {
  if (!text) return [];
  return text
    .split('\n')
    .map(l => l.replace(/^\d+[.)]\s*/, '').trim())
    .filter(l => l.length > 0);
}

// 4f C-6 booking-reminder state machine now lives in lib/bookingLine.mjs (single owner,
// shared with the PDF). computeBookingLine is impure (Date.now()) — call it only in the
// async handler / off-render, never in a render or effect body.

// batch 117 — a comparable identity for an edit layer's content (strikes, adds, lamp type), used to tell whether
// the buyer's on-screen edits differ from what the server has stored. Strikes are a set, so order is ignored.
function editsKeyOf(strikes, adds, lampType, amends) {
  return JSON.stringify({
    s: [...(strikes || [])].sort(),
    a: (adds || []).map((x) => [x?.id ?? null, x?.text ?? '', Number(x?.amount) || 0]),
    t: lampType ?? null,
    // batch 158 A2 — amends join the identity, or an unsaved repair↔replace would look saved.
    m: [...(amends || [])].map((x) => [x?.rowKey ?? '', x?.action ?? '', Number(x?.amount) ?? null])
      .sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
  });
}

function confidenceColor(level) {
  if (!level) return '#f0ebe6';
  const l = level.toLowerCase();
  if (l.includes('high')) return '#4ade80';
  if (l.includes('medium')) return '#f5c842';
  if (l.includes('low')) return '#f87171';
  return '#f0ebe6';
}

// One mapping covers every CORE slot verdict vocabulary (confirmation/damage/wheel/tyre) —
// the "clear" word is always green, the "contradicts" word always red, anything else (the
// honest-absence/info states: unconfirmed/not-visible/genuinely-not-visible/
// no-dedicated-shot-but-appears-intact) sits in amber.
function slotVerdictColor(verdict) {
  if (verdict === 'confirmed' || verdict === 'undamaged' || verdict === 'dedicated-photo-intact') return '#4ade80';
  if (verdict === 'discrepancy' || verdict === 'damaged') return '#f87171';
  return '#f5c842';
}

export default function SalvageSuccessPage() {
  const router = useRouter();
  const [status, setStatus] = useState('loading'); // loading | success | error | overloaded
  const [assessment, setAssessment] = useState(null);
  const [vehicleDetails, setVehicleDetails] = useState(null);
  const [market, setMarket] = useState('GB');
  const [errorMsg, setErrorMsg] = useState('');
  const [msgIdx, setMsgIdx] = useState(0);
  const [pdfLoading, setPdfLoading] = useState(false);
  const [rerunCount, setRerunCount] = useState(null);
  const [savedLot, setSavedLot] = useState(null);
  const [showComparison, setShowComparison] = useState(false);
  const [bregoData, setBregoData] = useState(null);
  const [rerunLimitReached, setRerunLimitReached] = useState(false);
  const [overloadedMessage, setOverloadedMessage] = useState('');
  const [photosExpired, setPhotosExpired] = useState(false);   // batch 271 1: the photo window has passed → no Re-run button
  const [rerunNotice, setRerunNotice] = useState('');   // batch 270 3: a failed re-run gave the original report back
  const [refunded, setRefunded] = useState(false);   // batch 140 W4: a refunded charge is never offered a retry
  const [bodyTypeSelect, setBodyTypeSelect] = useState('');
  const [bookingLine, setBookingLine] = useState(null);   // 4f C-6 booking reminder (computed off-render — impure now/log)
  const [bookingState, setBookingState] = useState(null);       // booking window state for the CURRENT lot (off-render)
  const [savedBookingState, setSavedBookingState] = useState(null); // …and for the SAVED lot (compare view)
  // Buyer ledger edits (batch 82 → wired batch 105). Working set for the CURRENT ledger; loaded from
  // the stored edit_layer on success, saved back on demand. editsAvailable stays false until the GET
  // succeeds (deploy-before-apply: before the edit_layer column exists the GET fails and the controls
  // simply never appear — the report renders normally).
  const [editStrikes, setEditStrikes] = useState([]);           // [rowKey]
  const [editAdds, setEditAdds] = useState([]);                 // [{id,text,amount}]
  const [editAmends, setEditAmends] = useState([]);              // batch 158 A2: [{rowKey, action}|{rowKey, amount}]
  const [amendOpen, setAmendOpen] = useState(null);              // rowKey whose Edit panel is open
  const [amendDraft, setAmendDraft] = useState('');              // the amount being typed
  const [editLampType, setEditLampType] = useState(null);        // batch 114: buyer lamp-type correction (halogen|hid|led) or null
  // batch 117 — what the SERVER holds (last loaded or saved layer), so the page knows when the buyer's edits are
  // unsaved. The PDF is built from the stored layer; without this, a download silently contradicted the screen.
  const [savedEditsKey, setSavedEditsKey] = useState(editsKeyOf([], [], null));
  const [pdfUnsavedPrompt, setPdfUnsavedPrompt] = useState(false);
  const [editMode, setEditMode] = useState(false);
  const [editsAvailable, setEditsAvailable] = useState(false);
  const [editSaving, setEditSaving] = useState(false);
  const [editNotice, setEditNotice] = useState('');
  const [addDraft, setAddDraft] = useState({ text: '', amount: '' });
  const intervalRef = useRef(null);
  const salvageIdRef = useRef(null);
  const sessionIdRef = useRef(null);
  const promoTokenRef = useRef(null);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    salvageIdRef.current = params.get('salvage_id');
    sessionIdRef.current = params.get('session_id');
    promoTokenRef.current = params.get('promo_token');
    if (!salvageIdRef.current || (!sessionIdRef.current && !promoTokenRef.current)) {
      setErrorMsg('Invalid session. Please return to the salvage tool.');
      setStatus('error');
      return;
    }
    runAssessment();
  }, []);

  useEffect(() => {
    try {
      const saved = sessionStorage.getItem('motorquoter_saved_lot');
      if (saved) {
        const _sv = JSON.parse(saved);
        setSavedLot(_sv);
        setSavedBookingState(computeBookingLine(_sv.assessment).state); // off-render
      }
    } catch {}
  }, []);

  useEffect(() => {
    if (status === 'loading') {
      intervalRef.current = setInterval(() => {
        setMsgIdx(i => (i + 1) % LOADING_MESSAGES.length);
      }, 3500);
    } else {
      clearInterval(intervalRef.current);
    }
    return () => clearInterval(intervalRef.current);
  }, [status]);

  // batch 253 A2: the one place a delivered report is put on screen — the direct assess reply and the status poll both use it.
  const showReport = (data) => {
      setAssessment(data.assessment);
      {
        const _bk = computeBookingLine(data.assessment);
        console.log(`[BOOKING REMINDER] state=${_bk.state} saleMs=${data.assessment?._saleDateMs ?? 'none'}`);
        setBookingLine(_bk.line);
        setBookingState(_bk.state);
      }
      setVehicleDetails(data.vehicleDetails || {});
      setMarket(data.market || 'GB');
      setRerunCount(data.rerunCount ?? 0);
      setPhotosExpired(data.photosExpired === true);   // batch 271 1: carried by every delivered reply
      setBregoData(data.bregoData || null);
      // batch 270 3: the restore reply (restored:true) and every later load of that report (assess GET / status poll — the
      // row carries vehicle_details._rerunFailed until a new re-run starts) show the note above the report.
      setRerunNotice(data.restored === true || data.vehicleDetails?.[RERUN_FAILED_MARKER] ? (data.notice || rerunNoteFor(data.vehicleDetails?.[RERUN_FAILED_MARKER])) : '');
      setStatus('success');
      loadEditLayer(data.assessment);   // buyer ledger edits — off the critical render path
  };

  const failWith = (data, fallback) => {
    // batch 140 W4: refunded by this failure (failed save / dead run) or on an earlier attempt (server refusal) → no retry offered.
    setRefunded(data?.refunded === true || data?.refundStatus === 'refunded');
    setErrorMsg(data?.error || fallback);
    setStatus('error');
  };

  // batch 253 A2: when the assess fetch drops (network error) or answers 409 "already in progress", the run carries on server-side.
  // Poll the status route every 15 s (lib/assessPoll.mjs decides) until a report, a failure or a dead run; a dead run asks the
  // assess GET once, which settles it (refund / free run) and answers as it always does.
  const pollForResult = async (polls = 0) => {
    if (polls >= MAX_POLLS) { failWith(null, 'Your assessment is taking longer than expected. Please reload this page in a few minutes.'); return; }
    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));
    let reply = null;
    try {
      const url = promoTokenRef.current
        ? `/api/salvage/status?salvage_id=${salvageIdRef.current}&promo_token=${promoTokenRef.current}`
        : `/api/salvage/status?salvage_id=${salvageIdRef.current}&session_id=${sessionIdRef.current}`;
      const res = await fetch(url, { cache: 'no-store' });
      reply = (res.headers.get('content-type') || '').includes('application/json') ? await res.json() : null;
      if (!res.ok && !reply?.status) { failWith(reply, `Assessment failed (${res.status})`); return; }
    } catch {
      return pollForResult(polls + 1);   // still offline — keep waiting
    }
    const next = nextPollAction(reply);
    if (next === 'show') return showReport(reply);
    if (next === 'continue') return pollForResult(polls + 1);
    if (next === 'reassess') return runAssessment({ fromPoll: true });
    return failWith(reply, 'Your assessment did not complete. Please try again.');
  };

  const runAssessment = async ({ fromPoll = false } = {}) => {
    let res, data;
    try {
      const url = promoTokenRef.current
        ? `/api/salvage/assess?salvage_id=${salvageIdRef.current}&promo_token=${promoTokenRef.current}`
        : `/api/salvage/assess?salvage_id=${salvageIdRef.current}&session_id=${sessionIdRef.current}`;
      res = await fetch(url);
      const ct = res.headers.get('content-type') || '';
      data = ct.includes('application/json') ? await res.json() : null;
    } catch {
      // the connection dropped — the run may still be going server-side
      if (shouldPoll({ networkError: true })) return pollForResult();
      return;
    }
    if (data?.aborted) {
      setOverloadedMessage(data.message || '');
      setRefunded(data.refundStatus === 'refunded');   // batch 140 W4
      setStatus('overloaded');
      return;
    }
    // a 409 from the poll's own re-ask would loop; only the first fetch hands over to polling
    if (!fromPoll && shouldPoll({ httpStatus: res.status, body: data })) return pollForResult();   // batch 260 1: a refunded 409 → failWith
    if (!res.ok) return failWith(data, `Assessment failed (${res.status})`);
    try { showReport(data); } catch (e) { failWith(null, e.message); }
  };

  // Fetch the stored edit layer for this ledger and seed the working set. Apply it ONLY when its
  // stamp still matches the current ledger (a re-run / body-type patch invalidates it — kept in the DB
  // as valid calibration, but shown as no-longer-applicable). Any failure (e.g. the edit_layer column
  // not yet migrated) leaves editing unavailable and the report renders normally. Never throws.
  const loadEditLayer = async (asmt) => {
    setEditMode(false); setEditNotice('');
    if (!asmt?._reconciledParts?.length) { setEditStrikes([]); setEditAdds([]); setEditLampType(null); setEditsAvailable(false); return; }
    try {
      const cred = promoTokenRef.current
        ? `promo_token=${encodeURIComponent(promoTokenRef.current)}`
        : `session_id=${encodeURIComponent(sessionIdRef.current || '')}`;
      const res = await fetch(`/api/salvage/edits?salvage_id=${salvageIdRef.current}&${cred}`);
      if (!res.ok) { setEditsAvailable(false); return; }
      const j = await res.json();
      setEditsAvailable(true);
      const layer = j.editLayer;
      const cur = ledgerHash(asmt._reconciledParts);
      if (layer && layer.stamp === cur) {
        const s = Array.isArray(layer.strikes) ? layer.strikes : [];
        const a = Array.isArray(layer.adds) ? layer.adds : [];
        const t = LAMP_TYPES.includes(layer.lampType) ? layer.lampType : null;
        const m = Array.isArray(layer.amends) ? layer.amends : [];
        setEditStrikes(s); setEditAdds(a); setEditLampType(t); setEditAmends(m);
        setSavedEditsKey(editsKeyOf(s, a, t, m));   // batch 117: this IS what the PDF will print
      } else {
        setEditStrikes([]); setEditAdds([]); setEditLampType(null); setEditAmends([]);
        setSavedEditsKey(editsKeyOf([], [], null, []));   // a discarded (stale-stamp) layer applies nothing on the PDF either
        if (layer && ((layer.strikes?.length || 0) + (layer.adds?.length || 0) + (layer.amends?.length || 0) + (layer.lampType ? 1 : 0)) > 0) {
          setEditNotice(EDITS_DISCARDED_NOTICE);
        }
      }
    } catch {
      setEditsAvailable(false);
    }
  };

  const handleRerun = async () => {
    if (!salvageIdRef.current) return;
    try {
      const res = await fetch('/api/salvage/rerun', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          salvage_id: salvageIdRef.current,
          ...(promoTokenRef.current ? { promo_token: promoTokenRef.current } : { session_id: sessionIdRef.current }),
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        // batch 271 1: past the photo window the re-run is refused (410) — the report stays on screen, the button goes.
        if (res.status === 410) { setPhotosExpired(true); return; }
        if (res.status === 403) {
          setRerunLimitReached(true);
          setErrorMsg("You've used your free re-run for this assessment.");
          setStatus('error');
          return;
        }
        throw new Error(body.error || 'Re-run failed');
      }
      // Carry the ownership credential to the re-run form — rerun-submit now requires it (C§1). Uses
      // the same credential this handler just proved to /api/salvage/rerun.
      const cred = promoTokenRef.current
        ? `&promo_token=${encodeURIComponent(promoTokenRef.current)}`
        : `&session_id=${encodeURIComponent(sessionIdRef.current || '')}`;
      router.push(`/salvage?rerun=${salvageIdRef.current}&vrm=${encodeURIComponent(vehicleDetails?.vrm || '')}${cred}`);
    } catch(e) {
      setErrorMsg(e.message);
      setStatus('error');
    }
  };

  const handleBodyTypeFix = async () => {
    if (!bodyTypeSelect) return;
    try {
      const res = await fetch('/api/salvage/patch-body-type', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          salvage_id: salvageIdRef.current,
          body_style: bodyTypeSelect,
          ...(promoTokenRef.current ? { promo_token: promoTokenRef.current } : { session_id: sessionIdRef.current }),
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to update vehicle type');
      }
      setStatus('loading');
      setMsgIdx(0);
      runAssessment();
    } catch (e) {
      setErrorMsg(e.message);
    }
  };

  const handleDownloadPdf = async ({ ignoreUnsaved = false } = {}) => {
    if (!assessment) return;
    // batch 117 (found by Vincent on the preview): the PDF is built from the SAVED edit layer, so downloading
    // with unsaved edits produced a report that silently contradicted the screen (£4,480 on screen, £5,250 on
    // paper). Stop and say so; the buyer chooses — save first, or download without them. Never auto-saved.
    const unsaved = editsAvailable && editsKeyOf(editStrikes, editAdds, editLampType, editAmends) !== savedEditsKey;
    if (unsaved && !ignoreUnsaved) { setPdfUnsavedPrompt(true); return; }
    setPdfUnsavedPrompt(false);
    setPdfLoading(true);
    try {
      const res = await fetch('/api/salvage/pdf', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          salvage_id: salvageIdRef.current,
          ...(promoTokenRef.current ? { promo_token: promoTokenRef.current } : { session_id: sessionIdRef.current }),
        }),
      });
      if (!res.ok) throw new Error('PDF generation failed');
      const buf = await res.arrayBuffer();
      const blob = new Blob([buf], { type: 'application/pdf' });
      const link = document.createElement('a');
      const now = new Date();
      const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
      const datePart = `${now.getDate()}${months[now.getMonth()]}${now.getFullYear()}`;
      const vd = vehicleDetails || {};
      const ref = (vd.vrm || vd.lotNumber || [vd.make, vd.model, vd.year].filter(Boolean).join(' ') || 'Salvage')
        .replace(/\s+/g, '').replace(/[^A-Za-z0-9]/g, '').toUpperCase() || 'Salvage';
      link.href = URL.createObjectURL(blob);
      link.download = `${ref}Assessment${datePart}.pdf`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    } catch (e) {
      alert('PDF download failed: ' + e.message);
    } finally {
      setPdfLoading(false);
    }
  };

  const handleSaveForComparison = () => {
    try {
      const lotData = {
        identifier,
        assessment,
        vehicleDetails,
        market,
        savedAt: new Date().toISOString(),
      };
      sessionStorage.setItem('motorquoter_saved_lot', JSON.stringify(lotData));
      setSavedLot(lotData);
      setSavedBookingState(computeBookingLine(lotData.assessment).state); // off-render
      alert(`${identifier} saved for comparison`);
    } catch {
      alert('Could not save lot for comparison');
    }
  };

  const handleClearSaved = () => {
    sessionStorage.removeItem('motorquoter_saved_lot');
    setSavedLot(null);
    setSavedBookingState(null);
    setShowComparison(false);
  };

  const identifier = vehicleDetails
    ? (vehicleDetails.vrm || vehicleDetails.lotNumber || [vehicleDetails.make, vehicleDetails.model, vehicleDetails.year].filter(Boolean).join(' ') || 'Assessment')
    : 'Assessment';

  const checklist = parseChecklist(assessment?.['WhatsApp Inspection Checklist']);

  // ── Buyer ledger edits — handlers + the single recompute path (batch 105) ─────────────────────────
  const toggleStrike = (key) => {
    if (!key) return;
    setEditStrikes((s) => (s.includes(key) ? s.filter((k) => k !== key) : [...s, key]));
  };
  const removeAdd = (id) => setEditAdds((a) => a.filter((x) => x.id !== id));
  // batch 158 A2 — one amend per row, last wins; ↺ simply drops it, so the engine's own figure returns.
  const amendOf = (key) => editAmends.find((x) => x.rowKey === key) || null;
  const putAmend = (key, patch) => setEditAmends((m) => [...m.filter((x) => x.rowKey !== key), { rowKey: key, ...patch }]);
  const clearAmend = (key) => setEditAmends((m) => m.filter((x) => x.rowKey !== key));
  const applyAmendAmount = (key) => {
    const n = Number(String(amendDraft).replace(/[^0-9.]/g, ''));
    if (!Number.isFinite(n)) return;
    putAmend(key, { amount: n });
    setAmendDraft(''); setAmendOpen(null);
  };
  const handleAddLine = () => {
    const amt = Number(String(addDraft.amount).replace(/[^0-9.]/g, ''));
    if (!addDraft.text.trim() || !Number.isFinite(amt)) return;
    setEditAdds((a) => [...a, {
      id: `add_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      text: addDraft.text.trim(), amount: amt,
    }]);
    setAddDraft({ text: '', amount: '' });
  };
  // Returns true when the layer reached the server (batch 117: the unsaved-download prompt saves, then downloads).
  const handleSaveEdits = async () => {
    if (!salvageIdRef.current || !assessment?._reconciledParts?.length) return false;
    setEditSaving(true); setEditNotice('');
    try {
      const res = await fetch('/api/salvage/edits', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          salvage_id: salvageIdRef.current,
          stamp: ledgerHash(assessment._reconciledParts),
          strikes: editStrikes,
          adds: editAdds,
          amends: editAmends,
          lampType: editLampType,
          ...(promoTokenRef.current ? { promo_token: promoTokenRef.current } : { session_id: sessionIdRef.current }),
        }),
      });
      const j = await res.json().catch(() => ({}));
      if (res.status === 409) { setEditNotice(j.error || 'The report changed since you started — reload before saving.'); return false; }
      if (!res.ok) throw new Error(j.error || 'Could not save your changes.');
      // Adopt the server-sanitised layer so the screen matches exactly what will render on the PDF.
      const s = j.editLayer?.strikes ?? [];
      const a = j.editLayer?.adds ?? [];
      const t = j.editLayer?.lampType ?? null;
      const m = j.editLayer?.amends ?? [];
      setEditStrikes(s); setEditAdds(a); setEditLampType(t); setEditAmends(m);
      setSavedEditsKey(editsKeyOf(s, a, t, m));   // batch 117: screen and PDF agree again
      setEditNotice('Saved. Your changes are stored and appear on the downloaded PDF.');
      return true;
    } catch (e) {
      setEditNotice(e.message);
      return false;
    } finally {
      setEditSaving(false);
    }
  };

  // The SINGLE recompute path, shared with the PDF (lib/ledgerEdits.applyEdits). With no edits it
  // reproduces the engine's stored figures exactly (no-edit parity), so every parts_sum-downstream
  // surface — repair banner, parts table + total, margin ladder, break-even, rebuild ceiling,
  // SalvageGuide divergence — can route through `edited` unconditionally. Cheap + pure → in render.
  const editStamp = assessment?._reconciledParts?.length ? ledgerHash(assessment._reconciledParts) : null;
  const edited = assessment
    ? applyEdits(assessment, { stamp: editStamp, strikes: editStrikes, adds: editAdds, amends: editAmends, lampType: editLampType })
    : null;
  // batch 114 — rows the buyer's lamp-type correction re-priced (rowKey → {from,to}); the stored KCD and
  // Damage Breakdown entries for those rows are re-priced at render so no surface keeps the engine figure.
  const lampRepriced = lampRepricedKeys(edited);
  // The lamp-type picklist shows where the engine's type came from (batch 113's lampTypeSource).
  const lampSourceText = { photo: 'read from the photographs', spec: 'from the vehicle spec', default: 'assumed — neither the photographs nor the spec showed it' };
  const engineLampType = assessment?._lampResult?.lampType ?? null;
  const engineLampSource = assessment?._lampResult?.lampTypeSource ?? null;
  const lampTypeLabel = t => (t === 'hid' ? 'HID' : t === 'led' ? 'LED' : t);
  // Editable only with a structured ledger, the column present (GET succeeded), and no Cat A/B stop.
  const ledgerEditable = !!(editsAvailable && assessment?._reconciledParts?.length && edited && !edited.notEditable);
  // batch 106 — struck row keys drive the 6th/7th surfaces (Key Cost Drivers + Damage Breakdown): an
  // entry whose _rowKey is struck is greyed/dropped there too, and buyer-added lines appear.
  const struckKeys = new Set((edited?.rows || []).filter(r => r._struck).map(r => r._rowKey));

  return (
    <>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@700;800;900&family=Barlow:wght@400;500;600&display=swap');
        *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
        :root {
          --bg: #1e1a17; --bg2: #2a2420; --bg3: #332e29;
          --orange: #f05a1a; --orange-light: #ff6b2b; --orange-dim: rgba(240,90,26,0.15);
          --text: #f0ebe6; --text-dim: #9a8f87;
          --border: rgba(240,90,26,0.25); --border-dim: rgba(255,255,255,0.08);
          --yellow: #f5c842;
        }
        body { background: var(--bg); color: var(--text); font-family: 'Barlow', sans-serif; min-height: 100vh; }
        .app { max-width: 480px; margin: 0 auto; padding: 0 0 60px; }

        .header { display: flex; align-items: center; justify-content: space-between; padding: 16px 20px; border-bottom: 1px solid var(--border-dim); }
        .logo { display: flex; align-items: center; gap: 10px; cursor: pointer; }
        .logo-text { font-family: 'Barlow Condensed', sans-serif; font-weight: 800; font-size: 20px; letter-spacing: 0.05em; }

        /* Loading */
        .loading-wrap { display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: 60vh; padding: 40px 20px; text-align: center; }
        .spinner { width: 56px; height: 56px; border: 4px solid var(--border-dim); border-top-color: var(--orange); border-radius: 50%; animation: spin 0.9s linear infinite; margin-bottom: 24px; }
        @keyframes spin { to { transform: rotate(360deg); } }
        .loading-title { font-family: 'Barlow Condensed', sans-serif; font-size: 22px; font-weight: 800; color: var(--text); margin-bottom: 8px; }
        .loading-msg { font-size: 14px; color: var(--orange); min-height: 22px; }
        .loading-sub { font-size: 13px; color: var(--text-dim); margin-top: 12px; line-height: 1.5; }

        /* Error */
        .error-wrap { padding: 32px 20px; }
        .error-box { background: rgba(248,113,113,0.1); border: 1.5px solid rgba(248,113,113,0.3); border-radius: 12px; padding: 20px; text-align: center; }
        .error-title { font-family: 'Barlow Condensed', sans-serif; font-size: 18px; font-weight: 800; color: #f87171; margin-bottom: 8px; }
        .error-msg { font-size: 14px; color: var(--text-dim); line-height: 1.5; margin-bottom: 16px; }
        .btn-retry { padding: 12px 24px; background: var(--orange); border: none; border-radius: 8px; color: white; font-family: 'Barlow Condensed', sans-serif; font-weight: 800; font-size: 15px; cursor: pointer; }
        .btn-retry:hover { background: var(--orange-light); }

        /* Results */
        .result-header { padding: 20px 20px 0; }
        .result-eyebrow { font-family: 'Barlow Condensed', sans-serif; font-size: 12px; font-weight: 700; letter-spacing: 0.2em; color: var(--orange); text-transform: uppercase; margin-bottom: 6px; }
        .result-id { font-family: 'Barlow Condensed', sans-serif; font-size: 32px; font-weight: 900; letter-spacing: 0.06em; color: var(--text); margin-bottom: 4px; }
        .result-sub { font-size: 13px; color: var(--text-dim); }

        .repair-banner { margin: 16px 20px 0; background: var(--orange); border-radius: 12px; padding: 16px 20px; }
        .repair-banner-label { font-family: 'Barlow Condensed', sans-serif; font-size: 11px; font-weight: 700; letter-spacing: 0.2em; text-transform: uppercase; color: rgba(255,255,255,0.75); margin-bottom: 4px; }
        .repair-banner-value { font-family: 'Barlow Condensed', sans-serif; font-size: 28px; font-weight: 900; color: white; line-height: 1.1; }

        .section { margin: 12px 20px 0; background: var(--bg2); border: 1.5px solid var(--border-dim); border-radius: 12px; overflow: hidden; }
        .section-title { background: rgba(255,255,255,0.04); border-bottom: 1px solid var(--border-dim); padding: 10px 16px; font-family: 'Barlow Condensed', sans-serif; font-size: 12px; font-weight: 700; letter-spacing: 0.15em; color: var(--text-dim); text-transform: uppercase; }
        .section-body { padding: 14px 16px; display: flex; flex-direction: column; gap: 12px; }
        .field-row { border-bottom: 1px solid var(--border-dim); padding-bottom: 10px; }
        .field-row:last-child { border-bottom: none; padding-bottom: 0; }
        .field-key { font-family: 'Barlow Condensed', sans-serif; font-size: 11px; font-weight: 700; letter-spacing: 0.15em; color: var(--text-dim); text-transform: uppercase; margin-bottom: 4px; }
        .field-val { font-size: 14px; color: var(--text); line-height: 1.55; white-space: pre-wrap; }

        .checklist-section { margin: 12px 20px 0; background: var(--bg2); border: 1.5px solid var(--border); border-radius: 12px; overflow: hidden; }
        .checklist-header { background: var(--orange-dim); border-bottom: 1px solid var(--border); padding: 12px 16px; display: flex; align-items: center; justify-content: space-between; }
        .checklist-header-left { font-family: 'Barlow Condensed', sans-serif; font-size: 14px; font-weight: 800; letter-spacing: 0.06em; color: var(--orange); }
        .checklist-header-right { font-size: 12px; color: var(--text-dim); }
        .checklist-body { padding: 12px 16px; display: flex; flex-direction: column; gap: 8px; }
        .checklist-item { display: flex; gap: 12px; font-size: 13px; color: var(--text); line-height: 1.5; padding: 6px 0; border-bottom: 1px solid var(--border-dim); }
        .checklist-item:last-child { border-bottom: none; }
        .checklist-num { font-family: 'Barlow Condensed', sans-serif; font-size: 16px; font-weight: 900; color: var(--orange); flex-shrink: 0; width: 22px; }

        .actions { margin: 16px 20px 0; display: flex; flex-direction: column; gap: 10px; }
        .btn-pdf { width: 100%; padding: 16px; background: var(--orange); border: none; border-radius: 10px; color: white; font-family: 'Barlow Condensed', sans-serif; font-weight: 800; font-size: 18px; letter-spacing: 0.06em; text-transform: uppercase; cursor: pointer; transition: all 0.2s; }
        .btn-pdf:hover:not(:disabled) { background: var(--orange-light); transform: translateY(-1px); box-shadow: 0 4px 20px rgba(240,90,26,0.4); }
        .btn-pdf:disabled { opacity: 0.5; cursor: not-allowed; transform: none; box-shadow: none; }
        .btn-new { width: 100%; padding: 14px; background: var(--bg2); border: 1.5px solid var(--border-dim); border-radius: 10px; color: var(--text-dim); font-family: 'Barlow Condensed', sans-serif; font-weight: 700; font-size: 15px; letter-spacing: 0.06em; cursor: pointer; transition: all 0.2s; }
        .btn-new:hover { border-color: var(--orange); color: var(--text); }
        .btn-rerun { width: 100%; padding: 12px; background: transparent; border: 1.5px solid var(--orange); border-radius: 10px; color: var(--orange); font-family: 'Barlow Condensed', sans-serif; font-weight: 700; font-size: 15px; letter-spacing: 0.06em; cursor: pointer; transition: all 0.2s; }
        .btn-rerun:hover { background: var(--orange-dim); }
        .rerun-used { text-align: center; font-size: 12px; color: var(--text-dim); padding: 8px; }

        .footer-note { text-align: center; padding: 24px 20px 0; font-size: 11px; color: var(--text-dim); line-height: 1.6; }
        .footer-note a { color: var(--orange); text-decoration: none; }

        .compare-bar { margin: 16px 20px 0; padding: 12px 16px; background: var(--bg2); border: 1.5px solid var(--border); border-radius: 10px; display: flex; flex-direction: column; gap: 8px; }
        .compare-bar-title { font-family: 'Barlow Condensed', sans-serif; font-size: 13px; font-weight: 700; color: var(--orange); letter-spacing: 0.1em; text-transform: uppercase; }
        .compare-bar-saved { font-size: 12px; color: var(--text-dim); }
        .btn-compare { width: 100%; padding: 13px; background: transparent; border: 1.5px solid var(--orange); border-radius: 10px; color: var(--orange); font-family: 'Barlow Condensed', sans-serif; font-weight: 800; font-size: 16px; letter-spacing: 0.06em; cursor: pointer; transition: all 0.2s; }
        .btn-compare:hover { background: var(--orange-dim); }
        .btn-save { width: 100%; padding: 13px; background: transparent; border: 1.5px solid var(--border-dim); border-radius: 10px; color: var(--text-dim); font-family: 'Barlow Condensed', sans-serif; font-weight: 700; font-size: 15px; letter-spacing: 0.06em; cursor: pointer; transition: all 0.2s; }
        .btn-save:hover { border-color: var(--orange); color: var(--text); }
        .comparison-view { margin: 16px 20px 0; }
        .comparison-title { font-family: 'Barlow Condensed', sans-serif; font-size: 20px; font-weight: 900; color: var(--text); margin-bottom: 12px; letter-spacing: 0.05em; }
        .compare-table { width: 100%; border-collapse: collapse; font-size: 12px; }
        .compare-table th { background: var(--bg3); padding: 8px 6px; text-align: left; font-family: 'Barlow Condensed', sans-serif; font-size: 13px; font-weight: 800; color: var(--orange); letter-spacing: 0.08em; border-bottom: 1px solid var(--border-dim); }
        .compare-table td { padding: 8px 6px; border-bottom: 1px solid var(--border-dim); color: var(--text); vertical-align: top; line-height: 1.4; }
        .compare-table tr:nth-child(even) td { background: var(--bg2); }
        .compare-field { font-size: 10px; color: var(--text-dim); font-weight: 600; letter-spacing: 0.05em; text-transform: uppercase; padding-bottom: 2px; }

        @media print {
          .actions { display: none; }
          .header { display: none; }
        }
      `}</style>

      <div className="app">
        <header className="header">
          <div className="logo" onClick={() => router.push('/')}>
            <svg viewBox="0 0 36 36" width="36" height="36" xmlns="http://www.w3.org/2000/svg">
              <circle cx="18" cy="18" r="16" fill="none" stroke="#e8500a" strokeWidth="2.5"/>
              <circle cx="18" cy="18" r="11" fill="none" stroke="#e8500a" strokeWidth="1.5"/>
              <line x1="18" y1="18" x2="18"   y2="7"    stroke="#e8500a" strokeWidth="1.5"/>
              <line x1="18" y1="18" x2="28.5" y2="14.6" stroke="#e8500a" strokeWidth="1.5"/>
              <line x1="18" y1="18" x2="24.5" y2="26.9" stroke="#e8500a" strokeWidth="1.5"/>
              <line x1="18" y1="18" x2="11.5" y2="26.9" stroke="#e8500a" strokeWidth="1.5"/>
              <line x1="18" y1="18" x2="7.5"  y2="14.6" stroke="#e8500a" strokeWidth="1.5"/>
              <circle cx="18" cy="18" r="2.5" fill="#e8500a"/>
            </svg>
            <span className="logo-text">MOTORQUOTER</span>
          </div>
        </header>

        {status === 'loading' && (
          <div className="loading-wrap">
            <div className="spinner" />
            <div className="loading-title">Running Assessment</div>
            <div className="loading-msg">{LOADING_MESSAGES[msgIdx]}</div>
            <div className="loading-sub">This usually takes 2 to 4 minutes, longer for lots with a lot of photos.<br />Please keep this page open.</div>
          </div>
        )}

        {status === 'overloaded' && (
          <div className="error-wrap">
            <div className="error-box">
              <div className="error-title">High Demand</div>
              <div className="error-msg">{overloadedMessage}</div>
              {refunded ? (
                <>
                  <div className="error-msg">A new assessment is a new purchase.</div>
                  <button className="btn-retry" onClick={() => router.push('/salvage')}>
                    + New Assessment
                  </button>
                </>
              ) : (
                <button className="btn-retry" onClick={() => { setStatus('loading'); setMsgIdx(0); runAssessment(); }}>
                  Try Again
                </button>
              )}
            </div>
          </div>
        )}

        {status === 'error' && (
          <div className="error-wrap">
            <div className="error-box">
              {rerunLimitReached ? (
                <>
                  <div className="error-title">Re-run Limit Reached</div>
                  <div className="error-msg">{errorMsg}</div>
                </>
              ) : /body type/i.test(errorMsg) ? (
                <>
                  <div className="error-title">Vehicle Type Required</div>
                  <div className="error-msg">The vehicle body type couldn&apos;t be confirmed automatically. Select the type below — your images and details are saved, no re-upload needed.</div>
                  <select
                    value={bodyTypeSelect}
                    onChange={e => setBodyTypeSelect(e.target.value)}
                    style={{ width: '100%', margin: '12px 0 16px', background: 'var(--bg2)', border: '1.5px solid var(--border-dim)', borderRadius: 8, padding: '10px 14px', color: 'var(--text)', fontSize: 14, fontFamily: "'Barlow', sans-serif", outline: 'none', cursor: 'pointer' }}
                  >
                    <option value="">Select body type...</option>
                    <option value="Panel van">Panel van</option>
                    <option value="Crew van">Crew van</option>
                    <option value="Pickup">Pickup</option>
                    <option value="Luton van">Luton / box van</option>
                    <option value="Dropside tipper flatbed">Dropside / tipper / flatbed</option>
                  </select>
                  <button className="btn-retry" onClick={handleBodyTypeFix} disabled={!bodyTypeSelect} style={{ opacity: !bodyTypeSelect ? 0.45 : 1 }}>
                    Run Assessment
                  </button>
                </>
              ) : (
                <>
                  <div className="error-title">Assessment Failed</div>
                  <div className="error-msg">{errorMsg || 'Something went wrong. Your payment has been taken — click Retry to try again.'}</div>
                  {refunded ? (
                    <>
                      <div className="error-msg">A new assessment is a new purchase.</div>
                      <button className="btn-retry" onClick={() => router.push('/salvage')}>
                        + New Assessment
                      </button>
                    </>
                  ) : (
                    <button className="btn-retry" onClick={() => { setStatus('loading'); setMsgIdx(0); runAssessment(); }}>
                      Retry Assessment
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        {status === 'success' && assessment && (
          <>
            {rerunNotice && (
              <div className="rerun-failed-note" role="status" style={{ margin: '0 0 14px', padding: '10px 14px', borderRadius: 8, border: '1px solid var(--orange, #f05a1a)', fontSize: 14, lineHeight: 1.45 }}>
                {rerunNotice}
              </div>
            )}
            <div className="result-header">
              <p className="result-eyebrow">Damage Assessment Report</p>
              <div className="result-id">{identifier}</div>
              <div className="result-sub">
                {vehicleDetails && [vehicleDetails.year, vehicleDetails.make, vehicleDetails.model].filter(Boolean).join(' ')}
                {vehicleDetails?.lotNumber && ` · Lot ${vehicleDetails.lotNumber}`}
                {` · ${market} Market`}
              </div>
            </div>

            {assessment._payment_kind === 'free_report' && (
              <div style={{ margin: '10px 20px 0', padding: '8px 12px', borderRadius: 10,
                background: 'var(--orange-dim, rgba(240,90,26,0.12))', border: '1px solid var(--orange, #f05a1a)',
                fontSize: 12, fontWeight: 600, color: 'var(--orange, #f05a1a)' }}>
                {FREE_REPORT_STRINGS.marking}
              </div>
            )}

            {/* Repair estimate banner — code-owned parts_sum, edited view (buyer strikes/adds applied) */}
            {assessment._partsReconciliation?.parts_sum > 0 && (
              <div className="repair-banner">
                <div className="repair-banner-label">Estimated Repair — visible items</div>
                <div className="repair-banner-value">£{Number(edited.partsSum).toLocaleString('en-GB')}</div>
                {edited.applied && (
                  <div style={{ fontSize: 11, color: 'rgba(255,255,255,0.85)', marginTop: 4 }}>
                    {/* batch 159 T2: "engine" reads as the motor to a buyer — this is OUR figure. */}
                    Adjusted by you — we assessed £{Number(assessment._partsReconciliation.parts_sum).toLocaleString('en-GB')}
                  </div>
                )}
                {/* batch 202: when the report shows notes, the figure says they are not in it unless itemised */}
                {assessment._copartNotes?.lines?.length > 0 && (
                  <div style={{ fontSize: 11, fontWeight: 700, color: '#fff', marginTop: 4 }}>
                    {NOTES_NOT_COSTED}
                  </div>
                )}
              </div>
            )}

            {/* Confidence level quick badge */}
            {assessment['Confidence Level'] && (
              <div style={{ margin: '10px 20px 0', display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontFamily: "'Barlow Condensed', sans-serif", fontSize: 12, fontWeight: 700, letterSpacing: '0.15em', color: 'var(--text-dim)', textTransform: 'uppercase' }}>Confidence:</span>
                <span style={{ fontFamily: "'Barlow Condensed', sans-serif", fontSize: 15, fontWeight: 800, color: confidenceColor(assessment['Confidence Level']) }}>
                  {assessment['Confidence Level']}
                </span>
              </div>
            )}

            {/* CORE Checklist — code-owned forced-verdict slots, shared shape with the PDF */}
            {(() => {
              const slotData = assessment._slots;
              if (!slotData?.groups?.length) return null;
              const allClearSet = new Set(slotData.allClear);
              const allClearSlots = slotData.groups.flatMap(g => g.slots).filter(s => allClearSet.has(s.id));
              return (
                <div className="section">
                  <div className="section-title">Structured Checklist (CORE)</div>
                  <div className="section-body">
                    {allClearSlots.length > 0 && (
                      <div className="field-row">
                        <div className="field-val" style={{ color: '#4ade80' }}>
                          ✓ Verified clear — {allClearSlots.map(s => s.label).join(' · ')}
                        </div>
                      </div>
                    )}
                    {slotData.groups.map((group) => {
                      if (group.id === 'physical') return null;
                      const shown = group.slots.filter(s => !allClearSet.has(s.id));
                      if (shown.length === 0) return null;
                      return (
                        <div className="field-row" key={group.id}>
                          <div className="field-key">{group.label}</div>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
                            {shown.map((slot) => (
                              <div key={slot.id} style={{ display: 'flex', gap: 10, alignItems: 'baseline' }}>
                                <span style={{ fontFamily: "'Barlow Condensed', sans-serif", fontSize: 10.5, fontWeight: 800, letterSpacing: '0.08em', textTransform: 'uppercase', color: slotVerdictColor(slot.verdict), minWidth: 84, flexShrink: 0 }}>
                                  {slot.verdict}
                                </span>
                                <span style={{ fontSize: 13, color: 'var(--text)', lineHeight: 1.5 }}>
                                  <strong style={{ color: 'var(--text-dim)', fontWeight: 700 }}>{slot.label}:</strong> {slot.detail}
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })()}

            {/* MOT History */}
            {vehicleDetails?.motHistory?.length > 0 && (
              <div className="section">
                <div className="section-title">MOT History</div>
                <div className="section-body">
                  {vehicleDetails.motHistory.map((test, i) => {
                    const pass = test.testResult?.toUpperCase() === 'PASSED';
                    const failures  = test.rfrAndComments?.filter(c => c.type === 'FAIL') || [];
                    const advisories = test.rfrAndComments?.filter(c => c.type === 'ADVISORY') || [];
                    return (
                      <div className="field-row" key={i}>
                        <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: (failures.length || advisories.length) ? 5 : 0 }}>
                          <span style={{ fontFamily: "'Barlow Condensed', sans-serif", fontSize: 13, fontWeight: 800, color: pass ? '#4ade80' : '#f87171' }}>
                            {test.testResult}
                          </span>
                          <span style={{ fontSize: 12, color: 'var(--text-dim)' }}>
                            {test.completedDate}
                            {formatOdometer(test).label ? ` · ${formatOdometer(test).label}` : ''}
                            {pass && test.expiryDate ? ` · exp ${test.expiryDate}` : ''}
                          </span>
                        </div>
                        {failures.map((f, j) => (
                          <div key={`f${j}`} style={{ fontSize: 12, color: '#f87171', paddingLeft: 10, lineHeight: 1.5 }}>✗ {f.text}</div>
                        ))}
                        {advisories.map((a, j) => (
                          <div key={`a${j}`} style={{ fontSize: 11, color: 'var(--text-dim)', paddingLeft: 10, lineHeight: 1.5 }}>↳ {a.text}</div>
                        ))}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Salvage History */}
            {(() => {
              const sh = vehicleDetails?.salvageHistory;
              if (!sh) return null;
              const found = sh.salvage_auction_record_found === true;
              const records = sh.salvage_auction_records || [];
              const isSelfRef = sh.isSelfReferenceFirstWriteOff === true;
              const genuinePriors = sh.genuinePriorCount ?? records.length;
              return (
                <div className="section">
                  <div className="section-title">Salvage History Check</div>
                  <div className="section-body">
                    {!found ? (
                      <div className="field-row">
                        <div className="field-val" style={{ color: '#4ade80' }}>✓ No previous salvage auction records found</div>
                      </div>
                    ) : (isSelfRef || genuinePriors === 0) ? (
                      <>
                        <div className="field-row">
                          <div className="field-val" style={{ color: '#4ade80' }}>✓ First write-off — no prior salvage auction history</div>
                        </div>
                        {records.map((rec, i) => (
                          <div className="field-row" key={i}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 4 }}>
                              <span style={{ fontFamily: "'Barlow Condensed', sans-serif", fontSize: 14, fontWeight: 800, color: 'var(--text)' }}>
                                {rec.salvage_auction_lot_date ? rec.salvage_auction_lot_date.split('T')[0].split('-').reverse().join('/') : '—'}
                              </span>
                              {rec.salvage_auction_lot_desc && (
                                <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-dim)', background: 'rgba(255,255,255,0.06)', border: '1px solid var(--border-dim)', borderRadius: 4, padding: '2px 8px' }}>
                                  {rec.salvage_auction_lot_desc}
                                </span>
                              )}
                            </div>
                            {rec.mileage != null          && <div style={{ fontSize: 12, color: 'var(--text-dim)', marginBottom: 2 }}>{Number(rec.mileage).toLocaleString('en-GB')} miles at sale</div>}
                            {rec.primary_damage_desc      && <div style={{ fontSize: 13, color: 'var(--text)', marginBottom: 2 }}>Primary: {rec.primary_damage_desc}</div>}
                            {rec.secondary_damage_desc    && <div style={{ fontSize: 13, color: 'var(--text)', marginBottom: 2 }}>Secondary: {rec.secondary_damage_desc}</div>}
                            {rec.salvage_auction_location && <div style={{ fontSize: 12, color: 'var(--text-dim)' }}>{rec.salvage_auction_location}</div>}
                          </div>
                        ))}
                      </>
                    ) : (
                      <>
                        <div className="field-row" style={{ background: 'rgba(248,113,113,0.07)', borderRadius: 8, padding: '10px 12px', marginBottom: 4 }}>
                          <div className="field-val" style={{ color: '#f87171', fontWeight: 700 }}>
                            ⚠️ This vehicle has been through salvage auction {genuinePriors} time{genuinePriors !== 1 ? 's' : ''}
                          </div>
                        </div>
                        {records.map((rec, i) => (
                          <div className="field-row" key={i}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 4 }}>
                              <span style={{ fontFamily: "'Barlow Condensed', sans-serif", fontSize: 14, fontWeight: 800, color: 'var(--text)' }}>
                                {rec.salvage_auction_lot_date ? rec.salvage_auction_lot_date.split('T')[0].split('-').reverse().join('/') : '—'}
                              </span>
                              {rec.salvage_auction_lot_desc && (
                                <span style={{ fontSize: 11, fontWeight: 700, color: '#f87171', background: 'rgba(248,113,113,0.12)', border: '1px solid rgba(248,113,113,0.25)', borderRadius: 4, padding: '2px 8px' }}>
                                  {rec.salvage_auction_lot_desc}
                                </span>
                              )}
                            </div>
                            {rec.mileage != null          && <div style={{ fontSize: 12, color: 'var(--text-dim)', marginBottom: 2 }}>{Number(rec.mileage).toLocaleString('en-GB')} miles at sale</div>}
                            {rec.primary_damage_desc      && <div style={{ fontSize: 13, color: 'var(--text)', marginBottom: 2 }}>Primary: {rec.primary_damage_desc}</div>}
                            {rec.secondary_damage_desc    && <div style={{ fontSize: 13, color: 'var(--text)', marginBottom: 2 }}>Secondary: {rec.secondary_damage_desc}</div>}
                            {rec.salvage_auction_location && <div style={{ fontSize: 12, color: 'var(--text-dim)' }}>{rec.salvage_auction_location}</div>}
                            {rec.external_image_urls?.length > 0 && (
                              <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
                                {rec.external_image_urls.slice(0, 4).map((url, j) => (
                                  <img key={j} src={url} alt="Salvage record photo"
                                    style={{ width: 80, height: 60, objectFit: 'cover', borderRadius: 6, border: '1px solid var(--border-dim)' }} />
                                ))}
                              </div>
                            )}
                          </div>
                        ))}
                      </>
                    )}
                  </div>
                </div>
              );
            })()}

            {/* batch 202: the auction's notes AS WRITTEN — read from the assessment-time stamp (lib/copartNotes.mjs), never
                re-derived here. A report stamped before batch 202 has none and shows nothing (ruled). */}
            {assessment._copartNotes?.lines?.length > 0 && (
              <div className="section">
                <div className="section-title">{NOTES_HEADING}</div>
                <div className="section-body">
                  <div style={{ fontSize: 12, color: 'var(--text-dim)', fontStyle: 'italic', marginBottom: 8 }}>
                    {NOTES_SOURCE_LINE[assessment._copartNotes.source]}
                  </div>
                  <div style={{ background: 'rgba(240,90,26,0.08)', border: '1px solid rgba(240,90,26,0.25)', borderRadius: 8, padding: '10px 12px' }}>
                    {assessment._copartNotes.lines.map((l, i) => (
                      <div key={i} style={{ fontSize: 13, lineHeight: 1.5, color: 'var(--text)', overflowWrap: 'anywhere' }}>{l}</div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* Damage Assessment section */}
            <div className="section">
              <div className="section-title">Damage Assessment</div>
              <div className="section-body">
                {vehicleDetails?.runCondition && (
                  <div className="field-row">
                    <div className="field-key">Run Condition</div>
                    <div className="field-val">{vehicleDetails.runCondition}</div>
                  </div>
                )}
                {assessment._copartDamageLabel && (
                  // §7 (batch 73): Copart's damage LABEL, shown to the buyer as a plain fact. It never
                  // reached the assessment (withheld from both model calls, 3b) — printed here beside the
                  // photo-based read, with no agreement/disagreement scoring. The buyer draws the conclusion.
                  <div className="field-row">
                    <div className="field-key">Auction Damage Label</div>
                    <div className="field-val" style={{ fontSize: 13 }}>
                      <div>{assessment._copartDamageLabel.line1}</div>
                      <div style={{ color: 'var(--text-dim)', marginTop: 4, fontStyle: 'italic' }}>{assessment._copartDamageLabel.line2}</div>
                    </div>
                  </div>
                )}
                {(assessment['Visible Damage Summary'] || assessment._vdsParts?.length > 0) && (() => {
                  // Asset ID line: code-assembled from Brego vehicle_desc + dash-read sticker.
                  // Standfirst (1-2 sentences) is model-authored synthesis.
                  // Per-panel section is code-assembled (_vdsParts, Step 4c).
                  const { preamble } = parseVdsParts(assessment['Visible Damage Summary'] || '');
                  // batch 115: through the edit layer — struck blocks struck through, lamp corrections re-priced.
                  const vdsParts = editedVdsParts(assessment._vdsParts || [], edited);
                  const bodyStyle = assessment._bodyStyle || '';
                  const stickerSuffix = assessment._stickerSuffix || '';
                  const vendorEntry = stickerSuffix && stickerSuffix !== 'UNREADABLE'
                    ? (VENDOR_SUFFIX_MAP[stickerSuffix]?.vendorType
                        ? `${stickerSuffix} — ${VENDOR_SUFFIX_MAP[stickerSuffix].vendorType}`
                        : stickerSuffix)
                    : stickerSuffix === 'UNREADABLE' ? 'Vendor suffix not legible' : null;
                  // Non-insurer suffixes (C, Q) badge amber — map stays the single owner of the class.
                  const isNonInsurerSuffix = !!(stickerSuffix && stickerSuffix !== 'UNREADABLE'
                    && VENDOR_SUFFIX_MAP[stickerSuffix]?.insurerEntered === false);
                  return (
                    <div className="field-row">
                      <div className="field-key">Visible Damage Summary</div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                        {(bodyStyle || vendorEntry) && (
                          <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-dim)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                            {bodyStyle}
                            {vendorEntry && (
                              <>
                                {bodyStyle ? '  ·  Vendor: ' : 'Vendor: '}
                                {isNonInsurerSuffix ? (
                                  <span style={{ display: 'inline-block', padding: '1px 7px', borderRadius: 6, background: 'rgba(245,200,66,0.16)', border: '1px solid #f5c842', color: '#f5c842', fontWeight: 800 }}>
                                    {vendorEntry}
                                  </span>
                                ) : vendorEntry}
                              </>
                            )}
                          </div>
                        )}
                        {preamble && <div className="field-val">{preamble}</div>}
                        {vdsParts.map((p, i) => (
                          <div key={i} style={p._struck ? { textDecoration: 'line-through', opacity: 0.5 } : undefined}>
                            <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-dim)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 3 }}>
                              {p.partName}{p.action ? ` — ${p.action}` : ''}
                            </div>
                            <div className="field-val">{p.prose}</div>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })()}
                {/* Parts Breakdown — structured line-per-item table */}
                {(() => {
                  // 4f C-4 render guard: refuse any row with a blank/whitespace name (loud log).
                  const _named = (rows, src) => rows.filter(p => {
                    if ((p?.name ?? '').trim() !== '') return true;
                    console.warn(`[PARTS RENDER GUARD] dropped blank-name row from ${src}:`, JSON.stringify(p));
                    return false;
                  });
                  const hasStructured = assessment._reconciledParts?.length > 0;
                  // Render from the edit view's rows when we have a structured ledger — each row carries
                  // its full-ledger _rowKey + _struck. Filter the blank-name guard over THESE rows so the
                  // key travels with the row; NEVER re-derive keys over the filtered array (batch 105).
                  const parts = hasStructured
                    ? _named(edited.rows, 'parts')
                    : _named(parseParts(assessment['Parts Breakdown'] || ''), 'parts');
                  const addedRows = hasStructured ? (edited.addedRows || []) : [];
                  const firstLampKey = parts.find(r => r._lampMandated && !r._struck)?._rowKey ?? null;
                  const allowanceParts = _named(assessment._allowanceParts || [], 'allowance');
                  if (!parts.length && !allowanceParts.length && !addedRows.length) return null;
                  const fmtP = v => v != null ? `£${Number(v).toLocaleString('en-GB')}` : '—';
                  const colSt = (align = 'left', bold = false) => ({
                    fontSize: 12, fontWeight: bold ? 700 : 400,
                    color: 'var(--text)', textAlign: align,
                    padding: '5px 4px', borderTop: '1px solid var(--border-dim)',
                  });
                  const headSt = (align = 'left') => ({
                    fontSize: 10, fontFamily: "'Barlow Condensed', sans-serif", fontWeight: 700,
                    letterSpacing: '0.1em', color: 'var(--text-dim)', textTransform: 'uppercase',
                    textAlign: align, paddingBottom: 4,
                  });
                  // Column totals — render-only; oemTotal never written to any stored field.
                  const shTotal  = hasStructured && assessment._partsReconciliation?.parts_sum > 0
                    ? edited.partsSum : null;
                  const oemTotal = shTotal != null
                    ? parts.filter(p => !p._struck).reduce((acc, p) => acc + (p.oem ?? p.used ?? 0), 0)
                      + addedRows.reduce((acc, a) => acc + (Number(a.amount) || 0), 0)
                    : null;
                  // Three cost columns — ONE owner, shared with the PDF (batch 131, lib/labour.mjs partsTableCells):
                  // replace → OEM + S/H · repair → OEM + Repair cost · labour/other → Repair cost · a FLOOR row (the £500
                  // jig and SRS floors) → Repair cost, printed "from". Totals untouched.
                  const costCells = partsTableCells;
                  return (
                    <div className="field-row">
                      <div className="field-key">Parts Breakdown</div>
                      <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: 6 }}>
                        <thead>
                          <tr>
                            <th style={headSt('left')}>Part</th>
                            <th style={headSt('center')}>Action</th>
                            <th style={headSt('right')}>OEM</th>
                            <th style={headSt('right')}>S/H</th>
                            <th style={headSt('right')}>Repair cost</th>
                          </tr>
                        </thead>
                        <tbody>
                          {parts.map((p, i) => { const c = costCells(p); const struck = !!p._struck; const strikeSt = struck ? { textDecoration: 'line-through' } : null; return (
                            <tr key={p._rowKey || i} style={struck ? { opacity: 0.5 } : undefined}>
                              <td style={{ ...colSt('left'), ...strikeSt }}>
                                {p.name}
                                {/* batch 158 A2 (Vincent, 18 Sep) — EDIT a line, not only strike or add it.
                                    Repair ↔ replace re-prices from the code-owned grid (lib/priceBand.mjs) at
                                    this car's band and re-derives labour through lib/labour.mjs, exactly as a
                                    strike does; "your figure" overrides the amount. The engine's own figure is
                                    never lost — it is shown greyed and ↺ restores it, because the amend is only
                                    a view-time recompute of an untouched ledger. The action choice appears only
                                    where the grid prices the panel; otherwise the amount override stands alone. */}
                                {/* batch 159 T3 (Vincent: "There is NO edit button") — the controls now sit on
                                    their OWN LINE under the part name, never glued to it, and they are labelled.
                                    The old 11px dim pill read as part of the name ("Rear bumperedit") when the
                                    page was printed. Orange outline, 13px, 32px touch target, wraps at 480px. */}
                                {/* batch 161 E1 (Vincent, 19 Sep) — the Labour & paint row gets BOTH controls back.
                                    `!p._codeLabour` was added here in batch 158 A2 and silently took Remove off the
                                    one row the report's own addendum tells the buyer to remove. The labour row needs
                                    no repair/replace toggle and gets none: amendableRow returns action:[] for a row
                                    the price grid does not price (no panelId), so Change opens the amount field
                                    alone. One rule, no special case. */}
                                {ledgerEditable && editMode && (() => {
                                  const cap = amendableRow(p, assessment?._priceBandKey ?? null);
                                  const am = amendOf(p._rowKey);
                                  const open = amendOpen === p._rowKey;
                                  const ctl = (extra = {}) => ({
                                    padding: '6px 12px', minHeight: 32, fontSize: 13, fontWeight: 700, lineHeight: 1.4,
                                    background: 'transparent', border: '1.5px solid var(--orange)', borderRadius: 8,
                                    color: 'var(--orange)', cursor: 'pointer', textDecoration: 'none', ...extra,
                                  });
                                  return (
                                    <div style={{ textDecoration: 'none', fontWeight: 400, marginTop: 6, display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                                      <button type="button" onClick={() => toggleStrike(p._rowKey)}
                                        title={struck ? 'Put this line back in the repair total' : 'Take this line out of the repair total'}
                                        style={ctl({ borderColor: struck ? '#4ade80' : '#f87171', color: struck ? '#4ade80' : '#f87171' })}>
                                        {struck ? '↺ Restore' : '✕ Remove'}
                                      </button>
                                      {!struck && (
                                      <button type="button" onClick={() => { setAmendOpen(open ? null : p._rowKey); setAmendDraft(''); }}
                                        title={cap.action.length ? 'Change repair/replace, or enter your own figure' : 'Enter your own figure'}
                                        style={ctl(am ? { background: 'var(--orange)', color: '#fff' } : {})}>
                                        {am ? 'Changed — edit' : 'Change'}
                                      </button>
                                      )}
                                      {am && !struck && (
                                        <button type="button" onClick={() => clearAmend(p._rowKey)} title="Restore our original figure"
                                          style={ctl({ borderColor: '#4ade80', color: '#4ade80' })}>↺ Undo</button>
                                      )}
                                      {open && (
                                        <div style={{ flexBasis: '100%', marginTop: 2, display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                                          {cap.action.map(a => (
                                            <button key={a} type="button" onClick={() => { putAmend(p._rowKey, { action: a }); setAmendOpen(null); }}
                                              disabled={a === p.action}
                                              style={{ padding: '6px 10px', fontSize: 12, fontWeight: 700, background: 'transparent', border: '1px solid var(--border-dim)', borderRadius: 8, color: a === p.action ? 'var(--text-dim)' : 'var(--orange)', cursor: a === p.action ? 'default' : 'pointer', opacity: a === p.action ? 0.5 : 1 }}>
                                              {a === 'repair' ? 'Repair' : `Replace${cap.replaceFigure != null ? ` £${cap.replaceFigure.toLocaleString('en-GB')}` : ''}`}
                                            </button>
                                          ))}
                                          {/* ≥16px so mobile Safari does not zoom the 480px layout on focus. */}
                                          <input type="text" inputMode="decimal" value={amendDraft} onChange={e => setAmendDraft(e.target.value)}
                                            placeholder="your figure £"
                                            style={{ width: 120, background: 'var(--bg3)', border: '1px solid var(--border-dim)', borderRadius: 8, padding: '8px 10px', color: 'var(--text)', fontSize: 16, fontFamily: "'Barlow', sans-serif", outline: 'none' }} />
                                          <button type="button" onClick={() => applyAmendAmount(p._rowKey)}
                                            disabled={!String(amendDraft).replace(/[^0-9.]/g, '')}
                                            style={{ padding: '8px 12px', fontSize: 13, fontWeight: 700, background: 'var(--orange)', border: 'none', borderRadius: 8, color: '#fff', cursor: 'pointer', opacity: !String(amendDraft).replace(/[^0-9.]/g, '') ? 0.45 : 1 }}>Use</button>
                                        </div>
                                      )}
                                      {p._amended && (
                                        <div style={{ flexBasis: '100%', fontSize: 11, color: 'var(--text-dim)', marginTop: 2 }}>
                                          {p._amended.kind === 'amount' ? 'your figure' : `changed to ${p._amended.toAction}`}
                                          {' · was '}
                                          <span style={{ textDecoration: 'line-through' }}>£{Number(p._amended.from).toLocaleString('en-GB')}</span>
                                        </div>
                                      )}
                                    </div>
                                  );
                                })()}
                                {/* batch 127 — the labour range and the second-hand comparison (spec §6 + item 4, wording approved
                                    by Vincent 14 Sep). Display only: one owner (lib/labour.mjs) via the edit view, so a struck
                                    body panel re-derives it. Hidden when the buyer struck the labour line itself. */}
                                {p._codeLabour && !struck && edited?.labourDisplay && (
                                  <div style={{ fontSize: 10, color: 'var(--text-dim)', marginTop: 2, textDecoration: 'none', fontWeight: 400 }}>
                                    <div>{edited.labourDisplay.range}</div>
                                    {edited.labourDisplay.secondHand && <div style={{ marginTop: 1 }}>{edited.labourDisplay.secondHand}</div>}
                                  </div>
                                )}
                                {/* batch 114 — the lamp-type picklist, once, on the first costed headlamp row: where the
                                    engine's type came from, and (in edit mode) the buyer's correction. Lot-level: both
                                    headlamps of one car share one technology, so one choice re-prices every lamp row. */}
                                {p._lampMandated && !struck && p._rowKey === firstLampKey && engineLampType && (
                                  <div style={{ fontSize: 10, color: 'var(--text-dim)', marginTop: 2, textDecoration: 'none' }}>
                                    {edited?.lampTypeCorrection
                                      ? <>Type: {lampTypeLabel(edited.lampTypeCorrection.type)} — corrected by you (we assessed: {lampTypeLabel(engineLampType)}, {lampSourceText[engineLampSource] || 'assumed'})</>
                                      : <>Type: {lampTypeLabel(engineLampType)} — {lampSourceText[engineLampSource] || 'assumed'}</>}
                                    {ledgerEditable && editMode && (
                                      <select value={editLampType ?? ''} onChange={e => setEditLampType(e.target.value || null)}
                                        title="Correct the headlamp type if the inspection shows a different unit"
                                        style={{ marginLeft: 8, fontSize: 11, background: 'var(--bg3)', color: 'var(--text)', border: '1px solid var(--border-dim)', borderRadius: 6, padding: '1px 4px' }}>
                                        {/* batch 159 T2 (Vincent): a buyer reads "engine" as the motor. This is OUR assessment. */}
                                        <option value="">As assessed — {lampTypeLabel(engineLampType)}</option>
                                        {LAMP_TYPES.map(t => <option key={t} value={t}>{lampTypeLabel(t)} (£{HEADLAMP_BANDS[t]} per unit)</option>)}
                                      </select>
                                    )}
                                  </div>
                                )}
                              </td>
                              <td style={{ ...colSt('center'), color: 'var(--text-dim)', fontSize: 11, ...strikeSt }}>{p._structFloor ? 'jig/geometry' : p.action}</td>
                              <td style={{ ...colSt('right'), ...strikeSt }}>{fmtP(c.oem)}</td>
                              <td style={{ ...colSt('right', c.sh != null), ...strikeSt }}>{fmtP(c.sh)}</td>
                              <td style={{ ...colSt('right', c.repair != null), ...strikeSt }}>{c.from && c.repair != null ? `from ${fmtP(c.repair)}` : fmtP(c.repair)}</td>
                            </tr>
                          ); })}
                          {addedRows.map((a, i) => (
                            <tr key={`add-${a.id || i}`}>
                              <td style={colSt('left')}>
                                {ledgerEditable && editMode && (
                                  <button type="button" onClick={() => removeAdd(a.id)} title="Remove your line"
                                    style={{ marginRight: 8, padding: '1px 6px', fontSize: 11, lineHeight: 1.4, background: 'transparent', border: '1px solid var(--border-dim)', borderRadius: 6, color: '#f87171', cursor: 'pointer', display: 'inline-block' }}>✕</button>
                                )}
                                {a.text}
                                <span style={{ fontSize: 9, fontWeight: 700, letterSpacing: '0.06em', color: 'var(--orange)', textTransform: 'uppercase', marginLeft: 8 }}>Your line</span>
                              </td>
                              <td style={{ ...colSt('center'), color: 'var(--text-dim)', fontSize: 11 }}>added</td>
                              <td style={colSt('right')}>—</td>
                              <td style={colSt('right', true)}>{fmtP(a.amount)}</td>
                              <td style={colSt('right')}>—</td>
                            </tr>
                          ))}
                          {allowanceParts.map((p, i) => (
                            <tr key={`al-${i}`} style={{ opacity: 0.65 }}>
                              <td style={{ ...colSt('left'), fontStyle: 'italic' }}>{p.name}</td>
                              <td style={{ ...colSt('center'), color: 'var(--text-dim)', fontSize: 11, fontStyle: 'italic' }}>inspect</td>
                              <td style={colSt('right')}>—</td>
                              <td style={{ ...colSt('right'), fontStyle: 'italic' }}>~{fmtP(p.used)}</td>
                              <td style={colSt('right')}>—</td>
                            </tr>
                          ))}
                          {edited?.lampTypeCorrection && (
                            <tr>
                              <td colSpan={5} style={{ fontSize: 10, color: 'var(--orange)', padding: '5px 4px', borderTop: '1px solid var(--border-dim)' }}>
                                {edited.lampTypeCorrection.line}
                              </td>
                            </tr>
                          )}
                          {allowanceParts.length > 0 && (
                            <tr>
                              <td colSpan={5} style={{ fontSize: 10, color: 'var(--text-dim)', fontStyle: 'italic', padding: '5px 4px', borderTop: '1px solid var(--border-dim)' }}>
                                Italic rows: inspection allowance — confirm on inspection, not in repair total. See Inspection Flags for other excluded items.
                              </td>
                            </tr>
                          )}
                          {oemTotal != null && (
                            <tr>
                              <td colSpan={2} style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-dim)', padding: '7px 4px', borderTop: '2px solid var(--text-dim)' }}>Repair total</td>
                              <td style={{ fontSize: 12, color: 'var(--text-dim)', textAlign: 'right', padding: '7px 4px', borderTop: '2px solid var(--text-dim)' }}>
                                <div>{fmtP(oemTotal)}</div>
                                <div style={{ fontSize: 9, marginTop: 1 }}>New</div>
                              </td>
                              <td style={{ padding: '7px 4px', borderTop: '2px solid var(--text-dim)' }}></td>
                              <td style={{ fontSize: 13, fontWeight: 700, color: 'var(--orange)', textAlign: 'right', padding: '7px 4px', borderTop: '2px solid var(--text-dim)' }}>
                                <div>{fmtP(shTotal)}</div>
                                <div style={{ fontSize: 9, color: 'var(--text-dim)', fontWeight: 400, marginTop: 1 }}>Bid (S/H)</div>
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                      {/* batch 127 — the §6 addendum under the parts table (wording approved by Vincent 14 Sep). One owner
                          (lib/labour.mjs) via the edit view; shown only while the labour line is in the total. */}
                      {edited?.labourDisplay && parts.some(p => p._codeLabour && !p._struck) && (
                        <div style={{ fontSize: 10.5, color: 'var(--text-dim)', marginTop: 6, lineHeight: 1.5 }}>
                          {edited.labourDisplay.addendum}
                        </div>
                      )}
                    </div>
                  );
                })()}
                {/* Buyer ledger edits (batch 105) — strike a costed line you can confirm is sound, or add
                    your own from the inspection. Reversible; recomputes the whole report live; saved to
                    the PDF. Never shown on a Cat A/B hard stop. */}
                {ledgerEditable && (
                  <div className="field-row">
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                      <div className="field-key" style={{ marginBottom: 0 }}>Adjust This Ledger</div>
                      <button type="button" onClick={() => setEditMode(m => !m)}
                        style={{ padding: '5px 12px', fontSize: 12, fontWeight: 700, background: editMode ? 'var(--orange)' : 'transparent', border: '1.5px solid var(--orange)', borderRadius: 8, color: editMode ? '#fff' : 'var(--orange)', cursor: 'pointer' }}>
                        {editMode ? 'Done' : 'Adjust ledger'}
                      </button>
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--text-dim)', marginTop: 4, lineHeight: 1.5 }}>
                      Press <b>Adjust ledger</b> and every line gets its own <b>Change</b> and <b>Remove</b> buttons. <b>Change</b> switches a panel between repair and replace — re-priced from our parts grid — or takes your own figure instead. <b>Remove</b> takes a line out if you can confirm it is sound on inspection, and you can add a line we couldn&apos;t see. The repair total, margins, break-even and bid ceilings all update. Nothing is deleted: removed lines stay visible and <b>↺ Undo</b> restores our figure.
                    </div>
                    {editMode && (
                      <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                          <input id="ledger-add-line" type="text" value={addDraft.text} onChange={e => setAddDraft(d => ({ ...d, text: e.target.value }))}
                            placeholder="Add a line (e.g. Rear crossmember)"
                            style={{ flex: 1, minWidth: 0, background: 'var(--bg3)', border: '1px solid var(--border-dim)', borderRadius: 8, padding: '8px 10px', color: 'var(--text)', fontSize: 13, fontFamily: "'Barlow', sans-serif", outline: 'none' }} />
                          <input type="text" inputMode="numeric" value={addDraft.amount} onChange={e => setAddDraft(d => ({ ...d, amount: e.target.value }))}
                            placeholder="£"
                            style={{ width: 80, background: 'var(--bg3)', border: '1px solid var(--border-dim)', borderRadius: 8, padding: '8px 10px', color: 'var(--text)', fontSize: 13, fontFamily: "'Barlow', sans-serif", outline: 'none' }} />
                          <button type="button" onClick={handleAddLine} disabled={!addDraft.text.trim() || !String(addDraft.amount).replace(/[^0-9.]/g, '')}
                            style={{ padding: '8px 14px', fontSize: 13, fontWeight: 700, background: 'var(--orange)', border: 'none', borderRadius: 8, color: '#fff', cursor: 'pointer', opacity: (!addDraft.text.trim() || !String(addDraft.amount).replace(/[^0-9.]/g, '')) ? 0.45 : 1 }}>Add</button>
                        </div>
                        {edited.warnings?.length > 0 && edited.warnings.map((w, i) => (
                          <div key={i} style={{ fontSize: 11, color: '#f5c842', lineHeight: 1.5 }}>{w}</div>
                        ))}
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                          <button type="button" onClick={handleSaveEdits} disabled={editSaving}
                            style={{ padding: '9px 16px', fontSize: 13, fontWeight: 800, background: 'var(--orange)', border: 'none', borderRadius: 8, color: '#fff', cursor: 'pointer', opacity: editSaving ? 0.6 : 1 }}>
                            {editSaving ? 'Saving…' : 'Save changes'}
                          </button>
                          <span style={{ fontSize: 11, color: 'var(--text-dim)' }}>
                            {editStrikes.length} struck · {editAdds.length} added · {editAmends.length} edited{editLampType ? ` · lamp type: ${lampTypeLabel(editLampType)}` : ''}
                          </span>
                        </div>
                        {/* Labour follows the ledger (Vincent's ruling, 8 Sep): striking a body panel now
                            removes its panel-work labour too. A line the buyer adds carries the figure HE
                            chose, so it earns no labour on top — say so rather than let him wonder. */}
                        <div style={{ marginTop: 8, fontSize: 11, color: 'var(--text-dim)', lineHeight: 1.5 }}>
                          Striking a body panel also removes its share of the labour. A line you add is
                          used exactly as you price it — no labour is added on top.
                        </div>
                      </div>
                    )}
                    {editNotice && (
                      <div style={{ marginTop: 8, fontSize: 12, color: 'var(--text)', background: 'rgba(245,200,66,0.08)', border: '1px solid rgba(245,200,66,0.3)', borderRadius: 8, padding: '8px 10px', lineHeight: 1.5 }}>
                        {editNotice}
                      </div>
                    )}
                  </div>
                )}
                {/* Parts Sourcing — shoppable affiliate links over the costed basket (AEP-style).
                    Additive: costed figures above are unchanged. Disclosure is mandatory + visible. */}
                {assessment._partsSourcing?.links?.length > 0 && (() => {
                  const { disclosure } = assessment._partsSourcing;
                  // batch 117: through the edit layer — a link whose every ledger row is struck shows struck through, with no link.
                  const links = editedSourcingLinks(assessment._partsSourcing.links, edited);
                  return (
                    <div className="field-row">
                      <div className="field-key">
                        Parts Sourcing
                        <span style={{ display: 'block', fontSize: 11, color: 'var(--text-dim)', fontWeight: 400, textTransform: 'none', letterSpacing: 0, marginTop: 2 }}>
                          Your repair estimate is itemised above. These are live eBay UK listings to buy the same parts — a convenience only; eBay prices vary and don&apos;t change the estimate.
                        </span>
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
                        {links.map((l, i) => (
                          <div key={i} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 10, ...(l._struck ? { opacity: 0.5 } : {}) }}>
                            <span style={{ fontSize: 13, color: 'var(--text)', ...(l._struck ? { textDecoration: 'line-through' } : {}) }}>
                              <span style={{ fontWeight: 600 }}>{l.part}</span>
                              <span style={{ fontSize: 9, fontWeight: 700, letterSpacing: '0.06em', color: '#4ade80', textTransform: 'uppercase', marginLeft: 8 }}>{l.feedLabel}</span>
                            </span>
                            {l._struck ? (
                              <span style={{ fontSize: 11, color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>struck from your ledger</span>
                            ) : (
                              <a href={l.url} target="_blank" rel="nofollow sponsored noopener noreferrer"
                                 style={{ fontSize: 12, fontWeight: 700, color: 'var(--orange)', whiteSpace: 'nowrap', textDecoration: 'none' }}>
                                Find on eBay →
                              </a>
                            )}
                          </div>
                        ))}
                      </div>
                      <div style={{ fontSize: 10, color: 'var(--text-dim)', lineHeight: 1.5, marginTop: 10, fontStyle: 'italic' }}>
                        {disclosure}
                      </div>
                    </div>
                  );
                })()}
                {/* Key Cost Drivers — code-assembled driver list (_kcdParts, 4d) + optional model
                    judgement colour (claim-bound; may drop to empty → drivers stand alone). */}
                {(assessment._kcdParts?.length > 0 || assessment['Key Cost Drivers']) ? (
                  <div className="field-row" key="Key Cost Drivers">
                    <div className="field-key">Key Cost Drivers</div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      {assessment['Key Cost Drivers'] && (
                        <div className="field-val">{assessment['Key Cost Drivers']}</div>
                      )}
                      {(assessment._kcdParts || []).map((d0, i) => {
                        const d = repriceStoredEntry(d0, lampRepriced.get(d0._rowKey));   // batch 114 lamp-type correction
                        const struck = struckKeys.has(d._rowKey);
                        return (
                          <div className="field-val" key={i} style={struck ? { textDecoration: 'line-through', opacity: 0.5 } : undefined}>{d.prose}</div>
                        );
                      })}
                      {(edited?.addedRows || []).map((a, i) => (
                        <div className="field-val" key={`kadd-${a.id || i}`}>{a.text} — your line: £{Number(a.amount).toLocaleString('en-GB')}</div>
                      ))}
                    </div>
                  </div>
                ) : null}
                {/* Damage Breakdown — per-part cards (AEP-style): Visible (costed) / Related / Inferred */}
                {assessment._damageCards?.length > 0 && (() => {
                  // batch 143 T2: an uncostable £0 not-visible line is Inspection Flags + checklist only, never here.
                  const cards = assessment._damageCards.filter(c => !c._notVisibleFloor).map(c => repriceStoredEntry(c, lampRepriced.get(c._rowKey)));   // batch 114
                  const g = (v) => v != null ? `£${Number(v).toLocaleString('en-GB')}` : '—';
                  const oc = { Visible: '#4ade80', Related: '#b8860b', Inferred: '#888' };
                  return (
                    <div className="field-row">
                      <div className="field-key">
                        Damage Breakdown
                        <span style={{ display: 'block', fontSize: 11, color: 'var(--text-dim)', fontWeight: 400, textTransform: 'none', letterSpacing: 0, marginTop: 2 }}>
                          Per-part — Visible (costed) · Related / Inferred (£0 until confirmed)
                        </span>
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
                        {cards.map((c, i) => { const struck = struckKeys.has(c._rowKey); return (
                          <div key={i} style={{ borderLeft: `3px solid ${oc[c.origin] || '#888'}`, paddingLeft: 10, ...(struck ? { textDecoration: 'line-through', opacity: 0.5 } : {}) }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 }}>
                              <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>
                                {c.part}
                                <span style={{ fontSize: 9, fontWeight: 700, letterSpacing: '0.08em', color: oc[c.origin] || '#888', textTransform: 'uppercase', marginLeft: 8 }}>{c.origin}</span>
                                {c.severity ? <span style={{ fontSize: 10, color: 'var(--text-dim)', marginLeft: 6 }}>{c.severity}</span> : null}
                              </span>
                              <span style={{ fontSize: 13, fontWeight: 700, whiteSpace: 'nowrap' }}>
                                {(c._structFloor || c._fromFigure) ? `from ${g(c.cost)}` : (c.cost ? g(c.cost) : '£0')}<span style={{ fontSize: 10, color: 'var(--text-dim)', fontWeight: 400 }}>{c.action ? ` · ${c.action}` : ''}</span>
                              </span>
                            </div>
                            {c.note ? <div style={{ fontSize: 11, color: 'var(--text-dim)', lineHeight: 1.5, marginTop: 2 }}>{c.note}</div> : null}
                          </div>
                        ); })}
                      </div>
                    </div>
                  );
                })()}
                {/* Inspection Flags — structured per-part flags (model + gate-generated), weight high→low */}
                {(() => {
                  const flags = withoutAnsweredLampDisclosure(buildBuyerFlags(assessment), edited);   // batch 114
                  if (!flags.length) return null;
                  const wc = { high: '#c0392b', medium: '#b8860b', low: '#888' };
                  return (
                    <div className="field-row">
                      <div className="field-key">Inspection Flags</div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 4 }}>
                        {flags.map((f, i) => (
                          <div key={i}>
                            <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, marginBottom: 2 }}>
                              <span style={{ fontSize: 9, fontWeight: 700, letterSpacing: '0.08em', color: wc[f.weight] || '#888', textTransform: 'uppercase' }}>
                                {f.weight}
                              </span>
                              <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>{f.partName}</span>
                            </div>
                            <div style={{ fontSize: 12, color: 'var(--text-dim)', lineHeight: 1.5 }}>{f.reason}</div>
                            {/* batch 175: prose describes damage to an uncosted panel — pre-fill the add-line control with it. */}
                            {f._proseDamageUncosted && ledgerEditable && (
                              <button type="button"
                                onClick={() => { setEditMode(true); setAddDraft({ text: f.partName, amount: '' }); document.getElementById('ledger-add-line')?.scrollIntoView({ behavior: 'smooth', block: 'center' }); }}
                                style={{ marginTop: 4, padding: 0, fontSize: 12, fontWeight: 700, background: 'none', border: 'none', color: 'var(--orange)', cursor: 'pointer' }}>
                                Add to ledger →
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })()}
                {assessment._dashLine && (
                  <div className="field-row">
                    <div className="field-key">Dashboard</div>
                    <div className="field-val">{assessment._dashLine}</div>
                  </div>
                )}
                {['Red Flags', 'Alternative Damage Scenario', 'Airbags'].map(field => (
                  assessment[field] ? (
                    <div className="field-row" key={field}>
                      <div className="field-key">{field}</div>
                      <div className="field-val">{assessment[field]}</div>
                    </div>
                  ) : null
                ))}
              </div>
            </div>

            {/* Valuation & Bidding section */}
            <div className="section">
              <div className="section-title">Valuation &amp; Bidding</div>
              <div className="section-body">
                {/* Brego live market valuation matrix */}
                {(() => {
                  const fmtGbp = (v) => v != null ? `£${Number(v).toLocaleString('en-GB')}` : '—';
                  const monthYear = new Date().toLocaleString('en-GB', { month: 'long', year: 'numeric' });
                  const headSt = { fontSize: 11, fontFamily: "'Barlow Condensed', sans-serif", fontWeight: 700, letterSpacing: '0.08em', color: 'var(--text-dim)', textTransform: 'uppercase', textAlign: 'right', paddingBottom: 4 };
                  const cellSt = (highlight) => ({ fontSize: 14, fontWeight: highlight ? 800 : 500, color: highlight ? '#4ade80' : 'var(--text)', textAlign: 'right', padding: '6px 0', borderTop: '1px solid var(--border-dim)' });
                  const rowLabelSt = { fontSize: 12, fontFamily: "'Barlow Condensed', sans-serif", fontWeight: 700, letterSpacing: '0.08em', color: 'var(--text-dim)', textTransform: 'uppercase', padding: '6px 0', borderTop: '1px solid var(--border-dim)' };
                  if (bregoData) {
                    const src = bregoData._mileageSource;
                    const srcLabel = src === 'copart_listed' ? 'Copart listing'
                      : src === 'listing_odometer' ? 'Copart listing (parsed)'
                      : src === 'dvsa_mot' ? 'DVSA last MOT'
                      : src === 'photo_odometer' ? 'Odometer read from photos'
                      : src === 'age_estimate' ? 'Age-based estimate'
                      : src === 'age_anomaly' ? 'Age-based estimate (no data found)'
                      : 'default (50k)';
                    return (
                      <div className="field-row">
                        <div className="field-key">
                          Live Market Valuation
                          <span style={{ display: 'block', fontSize: 11, color: 'var(--text-dim)', fontFamily: "'Barlow', sans-serif", textTransform: 'none', letterSpacing: 0, fontWeight: 400, marginTop: 2 }}>
                            Live data · {monthYear} · {Number(bregoData._mileageUsed).toLocaleString('en-GB')} miles ({srcLabel})
                          </span>
                        </div>
                        <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: 8 }}>
                          <thead>
                            <tr>
                              <th style={{ ...headSt, textAlign: 'left' }}> </th>
                              <th style={headSt}>Low</th>
                              <th style={headSt}>Average</th>
                              <th style={headSt}>High</th>
                            </tr>
                          </thead>
                          <tbody>
                            <tr>
                              <td style={rowLabelSt}>Retail</td>
                              <td style={cellSt(false)}>{fmtGbp(bregoData.retail_low_valuation)}</td>
                              <td style={cellSt(true)}>{fmtGbp(bregoData.retail_average_valuation)}</td>
                              <td style={cellSt(false)}>{fmtGbp(bregoData.retail_high_valuation)}</td>
                            </tr>
                            <tr>
                              <td style={rowLabelSt}>Trade</td>
                              <td style={cellSt(false)}>{fmtGbp(bregoData.trade_low_valuation)}</td>
                              <td style={cellSt(true)}>{fmtGbp(bregoData.trade_average_valuation)}</td>
                              <td style={cellSt(false)}>{fmtGbp(bregoData.trade_high_valuation)}</td>
                            </tr>
                          </tbody>
                        </table>
                        {vehicleDetails?.estimatedRetail && (
                          <div style={{ marginTop: 10, fontSize: 12, color: 'var(--text-dim)', borderTop: '1px solid var(--border-dim)', paddingTop: 8 }}>
                            Copart ERV: <span style={{ color: 'var(--text)', fontWeight: 600 }}>{fmtCopartErv(vehicleDetails.estimatedRetail)}</span> — vendor-type interpretation in assessment above
                          </div>
                        )}
                        {(src === 'age_estimate' || src === 'age_anomaly') && (
                          <div style={{ marginTop: 6, fontSize: 12, color: '#f87171', fontWeight: 600, lineHeight: 1.5 }}>
                            ⚠️ ESTIMATED mileage — actual figure NOT confirmed.{' '}
                            {src === 'age_anomaly' ? 'Vehicle is over 4 years old with no listing, photo, or DVSA mileage available. ' : ''}
                            Valuation, exit value, and margin all depend on this assumed figure.{' '}
                            Confirm actual mileage before bidding.
                          </div>
                        )}
                        {vehicleDetails?.photoMileageFlag && (
                          <div style={{ marginTop: 6, fontSize: 12, color: '#f5c842' }}>
                            ⚠️ {vehicleDetails.photoMileageFlag}
                          </div>
                        )}
                        {/* batch 252 C1/C2: a probable dash misread prints where the flag prints — never alongside it */}
                        {!vehicleDetails?.photoMileageFlag && vehicleDetails?.photoOdometerMisread && (
                          <div style={{ marginTop: 6, fontSize: 12, color: '#f5c842' }}>
                            ⚠️ {vehicleDetails.photoOdometerMisread}
                          </div>
                        )}
                      </div>
                    );
                  }
                  // batch 138 item 1: no valuation → Copart fees at SalvageGuide's predicted bids (fees only; margin "—").
                  const fmt2 = (v) => v == null ? '—' : '£' + Number(v).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
                  const bidFees = assessment._predictedBidFees;
                  const bidFeesVat = Array.isArray(bidFees) && bidFees.some((r) => r.hammerVat > 0);
                  return (
                    <>
                      <div className="field-row">
                        <div className="field-key">Live Market Valuation</div>
                        <div className="field-val" style={{ color: 'var(--text-dim)' }}>{NO_VALUATION_NOTE}</div>
                      </div>
                      {assessment._predictedBidFees?.length > 0 && (
                        <div className="field-row">
                          <div className="field-key">Copart fees at SalvageGuide&apos;s predicted bids</div>
                          <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: 8 }}>
                            <thead>
                              <tr>
                                <th style={{ ...headSt, textAlign: 'left' }}>Hammer</th>
                                {bidFeesVat && <th style={headSt}>Hammer VAT</th>}
                                <th style={headSt}>Copart fees</th>
                                <th style={headSt}>Margin</th>
                              </tr>
                            </thead>
                            <tbody>
                              {bidFees.map((r, i) => (
                                <tr key={i}>
                                  <td style={{ ...cellSt(false), textAlign: 'left' }}>
                                    <span style={{ display: 'block', fontSize: 11, color: 'var(--text-dim)', fontWeight: 400 }}>{r.label}</span>
                                    {fmt2(r.hammer)}
                                  </td>
                                  {bidFeesVat && <td style={cellSt(false)}>{r.hammerVat > 0 ? fmt2(r.hammerVat) : '—'}</td>}
                                  <td style={cellSt(false)}>{fmt2(r.totalIncVat)}</td>
                                  <td style={{ ...cellSt(false), color: 'var(--text-dim)' }}>—</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </>
                  );
                })()}
                {assessment['Realistic Exit Value'] && (
                  <div className="field-row">
                    <div className="field-key">Realistic Exit Value</div>
                    <div className="field-val" style={{ fontFamily: "'Barlow Condensed', sans-serif", fontSize: 18, fontWeight: 800 }}>{assessment['Realistic Exit Value']}</div>
                  </div>
                )}
                {(assessment['Margin Calculation'] || assessment._marginScenarios?.length > 0) && (
                  <div className="field-row">
                    <div className="field-key">Margin Calculation</div>
                    {assessment['Margin Calculation'] && (
                      <div className="field-val" style={{ marginBottom: assessment._marginScenarios?.length > 0 ? 10 : 0 }}>{assessment['Margin Calculation']}</div>
                    )}
                    {(() => {
                      const scenarios = edited.marginScenarios;   // margins shifted by −delta; rungs unchanged
                      if (!scenarios?.length) return null;
                      const carExit   = scenarios[0].exit_value;
                      const carRepair = scenarios[0].repair;
                      const hasVat    = scenarios.some(s => s.hammerVat > 0);
                      const hasMargin = scenarios.some(s => s.margin !== null);
                      const fmtGbp    = (v) => {
                        if (v == null) return '—';
                        const n = Number(v);
                        const abs = Math.abs(n).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
                        return (n < 0 ? '-' : '') + '£' + abs;
                      };
                      const headSt    = { fontSize: 11, fontFamily: "'Barlow Condensed', sans-serif", fontWeight: 700, letterSpacing: '0.08em', color: 'var(--text-dim)', textTransform: 'uppercase', textAlign: 'right', paddingBottom: 4 };
                      const cellSt    = (bold, color) => ({ fontSize: 13, fontWeight: bold ? 800 : 500, color: color || 'var(--text)', textAlign: 'right', padding: '5px 0', borderTop: '1px solid var(--border-dim)' });
                      const lblRowSt  = { fontSize: 12, fontFamily: "'Barlow Condensed', sans-serif", fontWeight: 700, letterSpacing: '0.08em', color: 'var(--text-dim)', textTransform: 'uppercase' };
                      return (
                        <div style={{ marginTop: 4 }}>
                          {(carExit != null || carRepair != null) && (
                            <div style={{ marginBottom: 8 }}>
                              {carExit != null && (
                                <div style={{ display: 'flex', justifyContent: 'space-between', padding: '4px 0', borderBottom: '1px solid var(--border-dim)' }}>
                                  <span style={lblRowSt}>Exit value</span>
                                  <span style={{ fontSize: 13, fontWeight: 800, color: '#4ade80' }}>{fmtGbp(carExit)}</span>
                                </div>
                              )}
                              {carRepair != null && (
                                <div style={{ display: 'flex', justifyContent: 'space-between', padding: '4px 0', borderBottom: '1px solid var(--border-dim)' }}>
                                  <span style={lblRowSt}>Repair cost</span>
                                  <span style={{ fontSize: 13, fontWeight: 500, color: '#f87171' }}>{fmtGbp(carRepair)}</span>
                                </div>
                              )}
                            </div>
                          )}
                          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                            <thead>
                              <tr>
                                <th style={{ ...headSt, textAlign: 'left' }}>Hammer</th>
                                {hasVat && <th style={headSt}>Hammer VAT</th>}
                                <th style={headSt}>Copart fees</th>
                                {hasMargin && <th style={headSt}>Margin</th>}
                              </tr>
                            </thead>
                            <tbody>
                              {scenarios.map((s, i) => (
                                <tr key={i}>
                                  <td style={{ ...cellSt(false), textAlign: 'left' }}>{fmtGbp(s.hammer)}</td>
                                  {hasVat && <td style={cellSt(false, s.hammerVat > 0 ? '#f87171' : 'var(--text-dim)')}>{s.hammerVat > 0 ? fmtGbp(s.hammerVat) : '—'}</td>}
                                  <td style={cellSt(false, '#f87171')}>{fmtGbp(s.totalIncVat)}</td>
                                  {hasMargin && (
                                    <td style={cellSt(true, s.margin == null ? 'var(--text-dim)' : s.margin >= 0 ? '#4ade80' : '#f87171')}>
                                      {s.margin !== null ? fmtGbp(s.margin) : '—'}
                                    </td>
                                  )}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      );
                    })()}
                  </div>
                )}
                {assessment._salvageGuide && (() => {
                  const sg = edited.salvageGuide;   // divergence recomputed against the edited break-even
                  const fmtGbp = (v) => v != null ? `£${Number(v).toLocaleString('en-GB')}` : '—';
                  return (
                    <div className="field-row">
                      <div className="field-key">
                        Market Cross-Check
                        <span style={{ display: 'block', fontSize: 11, color: 'var(--text-dim)', fontWeight: 400, textTransform: 'none', letterSpacing: 0, marginTop: 2 }}>
                          SalvageGuide — independent auction market data
                        </span>
                      </div>
                      <div className="field-val">
                        <div style={{ fontWeight: 700 }}>
                          Predicted bid {fmtGbp(sg.bidLow)} – {fmtGbp(sg.bidHigh)}{sg.bidAvg != null ? ` (avg ${fmtGbp(sg.bidAvg)})` : ''}
                        </div>
                        {(sg.retailLow != null && sg.retailHigh != null) && (
                          <div style={{ fontSize: 12, color: 'var(--text-dim)', marginTop: 4 }}>
                            Market retail ref {fmtGbp(sg.retailLow)} – {fmtGbp(sg.retailHigh)}
                          </div>
                        )}
                        {sg.divergence === true && (
                          <div style={{ marginTop: 8, padding: '10px 12px', background: 'rgba(245,200,66,0.08)', border: '1.5px solid rgba(245,200,66,0.3)', borderRadius: 8, fontSize: 12, color: '#f5c842', lineHeight: 1.6 }}>
                            {sg.breakEvenSource === 'extrapolated'
                              ? "Our estimated break-even sits above the market's predicted range — worth a closer look before you bid."
                              : 'Our assessment and the market data disagree here — worth a closer look before you bid.'}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })()}
                {assessment._bidPredictionUnavailable && (
                  <div className="field-row">
                    <div className="field-key">
                      Market Cross-Check
                      <span style={{ display: 'block', fontSize: 11, color: 'var(--text-dim)', fontWeight: 400, textTransform: 'none', letterSpacing: 0, marginTop: 2 }}>
                        SalvageGuide — independent auction market data
                      </span>
                    </div>
                    <div className="field-val">
                      <div style={{ padding: '10px 12px', background: 'rgba(245,200,66,0.08)', border: '1.5px solid rgba(245,200,66,0.3)', borderRadius: 8, fontSize: 12, color: '#f5c842', lineHeight: 1.6 }}>
                        The independent market bid prediction could not be run for this vehicle: its salvage
                        category (&ldquo;{assessment._bidPredictionUnavailable.rawCategory}&rdquo;) was not one we
                        could match to a standard salvage category, so this cross-check was skipped. Nothing has
                        been guessed. Every other figure in this report is unaffected.
                      </div>
                    </div>
                  </div>
                )}
                {assessment._investmentBlock && (() => {
                  const ib = edited.investmentBlock;   // rebuild ceiling + breakeven-band mid recomputed
                  const g = (v) => v != null ? `£${Number(v).toLocaleString('en-GB')}` : '—';
                  const range = (o) => o ? `${g(o.low)} – ${g(o.high)}${o.mid != null ? ` (avg ${g(o.mid)})` : ''}` : '—';
                  const salvageBasis = ib.asIsSalvage?.basis === 'salvageguide'
                    ? 'SalvageGuide predicted bid'
                    : ib.asIsSalvage?.basis === 'breakeven-band'
                      ? 'estimated around break-even hammer'
                      : null;
                  const Row = ({ label, val, note }) => (
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '3px 0' }}>
                      <span style={{ color: 'var(--text-dim)' }}>{label}{note ? <span style={{ display: 'block', fontSize: 10.5, opacity: 0.8 }}>{note}</span> : null}</span>
                      <span style={{ fontWeight: 700, whiteSpace: 'nowrap' }}>{val}</span>
                    </div>
                  );
                  const ceil = ib.bidCeilings || {};
                  return (
                    <div className="field-row">
                      <div className="field-key">
                        Investment Analysis
                        <span style={{ display: 'block', fontSize: 11, color: 'var(--text-dim)', fontWeight: 400, textTransform: 'none', letterSpacing: 0, marginTop: 2 }}>
                          Indicative values &amp; bid ceilings (UK Cat A/B/S/N framing)
                        </span>
                      </div>
                      <div className="field-val">
                        {ib.asIsClean && <Row label="Undamaged retail" val={range(ib.asIsClean)} />}
                        {ib.afterRepairValue != null && <Row label="After repair (Cat-adjusted)" val={g(ib.afterRepairValue)} />}
                        {ib.asIsSalvage && <Row label="As it stands (unrepaired)" note={salvageBasis} val={range(ib.asIsSalvage)} />}
                        {ib.partOut && <Row label="Breaking value" val={range(ib.partOut)} />}
                        {(ceil.rebuild || ceil.flip || ceil.partsOut) && (
                          <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid rgba(255,255,255,0.08)' }}>
                            <div style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.5, color: 'var(--text-dim)', marginBottom: 4 }}>Max bid ceilings</div>
                            {ceil.rebuild && <Row label="Repair & resell" note={ceil.rebuild.assumption} val={g(ceil.rebuild.value)} />}
                            {ceil.flip && <Row label="Sell on as it stands" note={ceil.flip.assumption} val={g(ceil.flip.value)} />}
                            {ceil.partsOut && <Row label="Break for parts" note={ceil.partsOut.assumption} val={g(ceil.partsOut.value)} />}
                          </div>
                        )}
                        <div style={{ fontSize: 10.5, color: 'var(--text-dim)', marginTop: 8, lineHeight: 1.5 }}>
                          Indicative estimates from market data and the code-owned parts grid — not a guaranteed valuation.{ib.confidence ? ` Confidence: ${String(ib.confidence).replace(/[.\s]+$/, '')}.` : ''}
                        </div>
                      </div>
                    </div>
                  );
                })()}
                {/* batch 144 U2 (Vincent, 16 Sep): the Bid Directive block is REMOVED. Its only
                    content was the Cat N/U directive, now deleted — the inspection flags below
                    already list the unknowns it pointed at, one by one. */}
                {assessment['Bidder Note'] && (
                  <div className="field-row">
                    <div className="field-key">Bidder Note</div>
                    <div className="field-val">{assessment['Bidder Note']}</div>
                  </div>
                )}
                {/* batch 142 R1 (Vincent, 16 Sep — INFORM, DO NOT DECIDE): the Recommended Action
                    verdict is GONE — heading, A/B/C tier label and the model's reason sentence.
                    The engine no longer asks the model to author it (config/assessmentEngine.js),
                    so this is not an output scrub. assessment['Recommended Action'] is still STORED
                    and still carries the Cat A/B legal stop, which reaches the buyer on Realistic
                    Exit Value and Red Flags. */}
              </div>
            </div>

            {/* WhatsApp Inspection Checklist — full section only when the booking window is open */}
            {checklist.length > 0 && !isChecklistSuppressed(bookingState) && (
              <div className="checklist-section">
                <div className="checklist-header">
                  <span className="checklist-header-left">WhatsApp Inspection Checklist</span>
                  <span className="checklist-header-right">£10 · {bookingHeaderSuffix()}</span>
                </div>
                {/* 4f C-6 booking reminder — line computed off-render in the effect above. */}
                {bookingLine && (
                  <div style={{ fontSize: 12, color: 'var(--text-dim)', padding: '6px 0 0', lineHeight: 1.5 }}>{bookingLine}</div>
                )}
                <div className="checklist-body">
                  {checklist.map((item, i) => (
                    <div className="checklist-item" key={i}>
                      <span className="checklist-num">{i + 1}</span>
                      <span>{item}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Sale-passed / window-closed: the warning REPLACES the whole section. Gated on the
                code-owned state ALONE — never on model output (checklist length). */}
            {isChecklistSuppressed(bookingState) && (
              <div className="checklist-section">
                <div style={{ fontSize: 13, color: '#f5c842', fontWeight: 600, padding: '12px 16px', lineHeight: 1.5 }}>
                  {checklistWarning(bookingState)}
                </div>
              </div>
            )}

            {/* batch 136 task C1 (permanent: code owns every buyer-facing word): the raw model response NEVER renders.
                This block used to dump the whole of assessment._raw — Part Verdicts, the model's own prices, "Option B" —
                whenever the Visible Damage Summary was empty (HV25ODX 15 Sep; SD72HXH 11 Sep on production). An empty
                section is now simply omitted; the PDF follows the same rule (no refill from _raw). */}

            {status === 'success' && assessment && !showComparison && (
              <div className="compare-bar">
                <div className="compare-bar-title">⚖ Compare Lots</div>
                {savedLot && savedLot.identifier !== identifier ? (
                  <>
                    <div className="compare-bar-saved">Saved: {savedLot.identifier} — {[savedLot.vehicleDetails?.make, savedLot.vehicleDetails?.model, savedLot.vehicleDetails?.year].filter(Boolean).join(' ')}</div>
                    <button className="btn-compare" onClick={() => setShowComparison(true)}>Compare with {savedLot.identifier}</button>
                    <button className="btn-save" onClick={handleSaveForComparison}>Replace saved lot with {identifier}</button>
                  </>
                ) : (
                  <button className="btn-save" onClick={handleSaveForComparison}>
                    {savedLot?.identifier === identifier ? '✓ This lot is saved' : `Save ${identifier} for comparison`}
                  </button>
                )}
              </div>
            )}

            {showComparison && savedLot && (
              <div className="comparison-view">
                <div className="comparison-title">⚖ LOT COMPARISON</div>
                <table className="compare-table">
                  <thead>
                    <tr>
                      <th style={{width:'30%'}}>Field</th>
                      <th style={{width:'35%'}}>{savedLot.identifier}</th>
                      <th style={{width:'35%'}}>{identifier}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[
                      ['Category', savedLot.vehicleDetails?.category, vehicleDetails?.category],
                      ['Odometer', savedLot.vehicleDetails?.odometer ? savedLot.vehicleDetails.odometer + ' mi' : '-', vehicleDetails?.odometer ? vehicleDetails.odometer + ' mi' : '-'],
                      ['Run Condition', savedLot.vehicleDetails?.runCondition, vehicleDetails?.runCondition],
                      ['Primary Damage', savedLot.vehicleDetails?.primaryDamage, vehicleDetails?.primaryDamage],
                      ['Repair', savedLot.assessment?._partsReconciliation?.parts_sum ? `£${Number(savedLot.assessment._partsReconciliation.parts_sum).toLocaleString('en-GB')}` : '-', assessment?._partsReconciliation?.parts_sum ? `£${Number(assessment._partsReconciliation.parts_sum).toLocaleString('en-GB')}` : '-'],
                      ['Exit Value', savedLot.assessment?.['Realistic Exit Value']?.split('.')[0] + '.', assessment?.['Realistic Exit Value']?.split('.')[0] + '.'],
                      ['Airbags', savedLot.assessment?.['Airbags'] ? savedLot.assessment['Airbags'].split('.')[0] + '.' : '—', assessment?.['Airbags'] ? assessment['Airbags'].split('.')[0] + '.' : '—'],
                      ['Confidence', savedLot.assessment?.['Confidence Level']?.split('\n')[0], assessment?.['Confidence Level']?.split('\n')[0]],
                    ].map(([field, val1, val2]) => (
                      <tr key={field}>
                        <td><div className="compare-field">{field}</div></td>
                        <td>{val1 || '-'}</td>
                        <td>{val2 || '-'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <button className="btn-save" style={{marginTop: 12, width: '100%'}} onClick={() => setShowComparison(false)}>← Back to Assessment</button>
                <button className="btn-save" style={{marginTop: 8, width: '100%', color: '#f87171', borderColor: 'rgba(248,113,113,0.3)'}} onClick={handleClearSaved}>Clear saved lot</button>
              </div>
            )}

            {/* batch 117 — unsaved ledger edits at download time: say so, let the buyer choose. Never auto-saved. */}
            {pdfUnsavedPrompt && (
              <div role="alert" style={{ border: '1.5px solid var(--orange)', borderRadius: 10, padding: '10px 12px', marginBottom: 10, fontSize: 13, color: 'var(--text)', lineHeight: 1.5 }}>
                You have unsaved changes to this ledger. The PDF is built from your saved report, so it would not include them.
                <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                  <button type="button" disabled={editSaving || pdfLoading}
                    onClick={async () => { if (await handleSaveEdits()) handleDownloadPdf({ ignoreUnsaved: true }); }}
                    style={{ padding: '7px 12px', fontSize: 12, fontWeight: 800, background: 'var(--orange)', border: 'none', borderRadius: 8, color: '#fff', cursor: 'pointer' }}>
                    Save my changes, then download
                  </button>
                  <button type="button" disabled={pdfLoading} onClick={() => handleDownloadPdf({ ignoreUnsaved: true })}
                    style={{ padding: '7px 12px', fontSize: 12, fontWeight: 700, background: 'transparent', border: '1.5px solid var(--orange)', borderRadius: 8, color: 'var(--orange)', cursor: 'pointer' }}>
                    Download without them
                  </button>
                  <button type="button" onClick={() => setPdfUnsavedPrompt(false)}
                    style={{ padding: '7px 12px', fontSize: 12, background: 'transparent', border: '1px solid var(--border-dim)', borderRadius: 8, color: 'var(--text-dim)', cursor: 'pointer' }}>
                    Cancel
                  </button>
                </div>
              </div>
            )}
            <div className="actions">
              <button className="btn-pdf" onClick={() => handleDownloadPdf()} disabled={pdfLoading}>
                {pdfLoading ? 'Generating PDF...' : '⬇ Download Assessment Report'}
              </button>
              <button className="btn-new" onClick={() => router.push('/salvage')}>
                + New Assessment
              </button>
              {rerunCount !== null && rerunCount < 1 && !photosExpired ? (
                <button className="btn-rerun" onClick={handleRerun}>
                  ↺ Re-run Assessment (1 free re-run remaining)
                </button>
              ) : rerunCount >= 1 ? (
                <div className="rerun-used">Re-run already used</div>
              ) : null}
              {/* 24-hour retention notice — Vincent approved this wording as written (batch 42). Accurate:
                  the row survives as our record, but the customer is 410'd after 24h (assess gates on
                  images_purged_at), so nothing customer-facing outlives the window. */}
              <div className="rerun-note" style={{ fontSize: 12, color: 'var(--text-dim, #8a8a8a)', marginTop: 8, textAlign: 'center', lineHeight: 1.4 }}>
                {PHOTO_WINDOW_NOTE /* batch 271 1: one owner (lib/photoWindow.mjs) — the re-run refusal answers with the same words */}
              </div>
            </div>

            <TrustpilotReviewCollector heading="Was your salvage report useful?" />

            <p className="footer-note">
              <span style={{ color: 'var(--text)', fontWeight: 700 }}>Official DVLA &amp; DVSA data.</span><br />
              AI-generated guidance only. Not a professional repair quote. {REPAIR_FIGURE_FOOTER} Hidden, secondary, or unphotographed damage may increase actual costs.<br />
              MotorQuoter is not affiliated with Copart, CAP or HPI. &nbsp;<a href="/terms">Terms &amp; Conditions</a> &nbsp;·&nbsp; <a href="/privacy">Privacy Policy</a>
            </p>

            {FEEDBACK_URL && (
              <p className="footer-note">
                <a href={FEEDBACK_URL} target="_blank" rel="noopener noreferrer">{FEEDBACK_STRINGS.web}</a>
              </p>
            )}
          </>
        )}
      </div>
    </>
  );
}
