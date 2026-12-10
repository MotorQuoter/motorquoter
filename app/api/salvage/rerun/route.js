import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { buildRerunSnapshot, withoutRerunMarkers, hasRerunMarkers } from '@/lib/rerunSnapshot.mjs';   // batch 270 1; batch 271 2
import { isPastPhotoWindow, PHOTO_WINDOW_NOTE } from '@/lib/photoWindow.mjs';   // batch 271 1

export const maxDuration = 300;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getSupabase() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY
  );
}

export async function POST(request) {
  let body;
  try { body = await request.json(); } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const { salvage_id, session_id, promo_token } = body;
  if (!salvage_id || !UUID_RE.test(String(salvage_id))) {
    return NextResponse.json({ error: 'Missing or invalid salvage_id' }, { status: 400 });
  }

  const supabase = getSupabase();

  const { data, error } = await supabase
    .from('salvage_sessions')
    .select('rerun_count, assessment, stripe_session_id, vehicle_details, image_paths, market, status, prior_assessment, created_at, images_purged_at')   // batch 270 1: + the delivered state; batch 271 1: + the photo window
    .eq('id', salvage_id)
    .single();

  if (error || !data) return NextResponse.json({ error: 'Session not found' }, { status: 404 });

  // Ownership: caller must supply a credential that matches the stored session record
  const ownsViaStripe = session_id && data.stripe_session_id && data.stripe_session_id === session_id;
  const ownsViaPromo  = promo_token && data.vehicle_details?.promoToken && data.vehicle_details.promoToken === promo_token;
  if (!ownsViaStripe && !ownsViaPromo) {
    return NextResponse.json({ error: 'Unauthorised' }, { status: 403 });
  }

  const currentCount = data.rerun_count ?? 0;
  if (currentCount >= 1) return NextResponse.json({ error: 'Re-run limit reached' }, { status: 403 });

  // batch 271 1 (Vincent, 10 Dec — BATCH 270 flag 2): no re-run once the photo window has passed (lib/photoWindow.mjs, the one
  // owner: images_purged_at, or created_at + PHOTO_RETENTION_HOURS — the purge's own rule). Refused BEFORE any write: the
  // re-run count, the snapshot and the status are untouched. The words are the page's retention note.
  if (isPastPhotoWindow(data)) {
    console.warn(`[RERUN] refused — photo window passed salvageId=${salvage_id} created_at=${data.created_at} images_purged_at=${data.images_purged_at ?? 'null'}`);
    return NextResponse.json({ error: PHOTO_WINDOW_NOTE, expired: true }, { status: 410 });
  }

  // Batch 103 §1 (Vincent): the free re-run must STOP destroying the paid report. Preserve the
  // assessment the buyer paid for into prior_assessment before blanking `assessment` for the
  // re-run. data.assessment is already in hand from the select above — no extra read.
  // Guard: if the current assessment is null (e.g. a prior aborted re-run left it blank), do NOT
  // overwrite an already-populated prior_assessment with null — keep the last good report.
  const update = { assessment: null, status: 'pending', rerun_count: currentCount + 1 };
  // batch 270 1: prior_assessment now carries the WHOLE delivered state (lib/rerunSnapshot.mjs — the one owner of the shape:
  // report, vehicle_details, image_paths, market, status, the earlier prior_assessment), written in this same update, so any
  // failed re-run can put the row back exactly as it was (lib/runLifecycle.mjs restoreDeliveredReport).
  if (data.assessment != null) update.prior_assessment = buildRerunSnapshot(data);
  // batch 270 4: a new re-run clears the "re-run did not complete" note left by an earlier failed one; batch 271 2: and the
  // submitted marker, so this re-run counts as submitted only once rerun-submit stamps it again.
  if (hasRerunMarkers(data.vehicle_details)) update.vehicle_details = withoutRerunMarkers(data.vehicle_details);

  // batch 136 task E: the re-run save is CHECKED. Before this batch the result was never read — a failed write still
  // answered { success: true } and sent the buyer to the re-run form against a session that had not been reset.
  const saved = await startRerunUpdate(supabase, salvage_id, update);
  if (!saved.ok) {
    console.error(`[RERUN SAVE FAILED] salvageId=${salvage_id} rows=${saved.rows} error=${JSON.stringify(saved.error)} — the session was NOT reset; the stored report is unchanged`);
    return NextResponse.json({ error: 'Re-run failed' }, { status: 500 });
  }

  return NextResponse.json({ success: true });
}

// Performs the re-run reset and reports whether it was stored: ok only when there was no error AND a row came back.
// `.select('id')` makes a write that matched no row visible (an update matching nothing is not an error in PostgREST);
// a network throw is caught and reported the same way.
export async function startRerunUpdate(supabase, salvageId, update) {
  try {
    const { data, error } = await supabase
      .from('salvage_sessions')
      .update(update)
      .eq('id', salvageId)
      .select('id');
    const rows = Array.isArray(data) ? data.length : 0;
    return { ok: !error && rows > 0, rows, error: error ?? null };
  } catch (err) {
    return { ok: false, rows: 0, error: { message: err?.message ?? String(err) } };
  }
}
