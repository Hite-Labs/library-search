import { AsyncLocalStorage } from 'node:async_hooks';
import { NextRequest, NextResponse } from 'next/server';
import {
  getClientByMemberstackId,
  getGettingStarted,
  getClientWithEnrollments,
  getSessionLogs,
  getClientContentByKind,
  getCohortForPortal,
  listLivePromos,
  getActiveChallenge,
  type Challenge,
  type Enrollment,
  type ContentItem,
  type Promo,
  type Client,
} from '@/lib/db';
import { isLibraryLapsed } from '@/lib/library-access';
import { getPresignedGetUrl } from '@/lib/r2';
import { listDeliveredCustomAudios } from '@/lib/custom-audios';
import { splitActionItems } from '@/lib/action-items';
import {
  verifyMemberToken,
  getMemberPlanState,
  planIdFor,
  isPlanKey,
  type PlanKey,
  type PlanFlags,
} from '@/lib/memberstack';
import { challengeAccess } from '@/lib/challenge-days';
import { env } from '@/lib/env';
import { isPreviewToken, verifyPreviewToken } from '@/lib/portal-preview';

export const runtime = 'nodejs';

/**
 * How long a member's media URL stays playable.
 *
 * Twelve hours, not the one hour `getPresignedGetUrl` defaults to, and the reason is the
 * same one the whole coaching player exists for: these are long recordings people fall
 * asleep to. A one-hour signature 403s on a seek in the middle of the night with no recovery
 * path inside an <audio> element — the library already learned this, which is why public
 * library items are served unsigned (see the note in docs/portal-field-reference.md). These
 * are private, so unsigned is not available and a longer window is the answer.
 *
 * WHAT THIS COSTS, stated plainly: a URL copied out of devtools, or lifted from the download
 * link that already exists on every recording, stays playable for twelve hours instead of
 * one. That is a change in degree, not in kind. A presigned URL was always shareable the
 * moment it was issued, and an hour is already long enough to download the file in full.
 * What presigning actually defends against is enumeration — guessing at other members'
 * recordings — and URLs living forever in logs and referrers. Both are unchanged.
 *
 * What does the real gating here is unchanged too: a URL is only ever minted for a verified
 * Memberstack token holder, for their own content, and locked cohort sessions are never
 * presigned at all (see isSessionLocked below — that reasoning is now MORE load-bearing, not
 * less, since a leaked locked URL would live twelve times longer).
 *
 * The alternative was a streaming route that re-checks the token per range request, so the
 * link could not be shared at all. Considered and declined on cost: it puts all media
 * traffic through a 1GB droplet that already OOMs on a build. Recorded here so the next
 * person knows it was weighed rather than missed.
 *
 * NOTE: the window is counted from when the portal payload is BUILT, not from when playback
 * starts. Open the portal in the morning and press play at 10pm and twelve hours is not
 * enough. The fix if that ever bites is for portal.js to re-fetch and hand the frame a fresh
 * src — but only while stopped, since changing src mid-playback restarts the track.
 */
const PLAYBACK_URL_TTL_SECONDS = 12 * 60 * 60;

/**
 * How long the media links in THIS response should work.
 *
 * Twelve hours for a member, as above. For an admin preview, only as long as the preview
 * token has left: that token travels in a URL, and a link that outlived it by half a day
 * would turn "a 15-minute preview" into 12 hours of access to someone's recordings for
 * anyone who caught sight of the URL. Carried per request rather than as a parameter so
 * that no signing call, present or future, can be missed.
 */
const previewSecondsLeft = new AsyncLocalStorage<number>();
function playbackTtl(): number {
  return Math.min(PLAYBACK_URL_TTL_SECONDS, previewSecondsLeft.getStore() ?? PLAYBACK_URL_TTL_SECONDS);
}

/**
 * The individual payload as sent when the member isn't entitled to (or has no) coaching.
 * Built per-request rather than as a frozen constant so calendar_url can carry the global
 * booking link: someone with no pack still sees a working "book a session" CTA, which is
 * the one action we actually want from them.
 */
function emptyIndividual() {
  return {
    client: {
      goal: '',
      total_sessions: null,
      sessions_done: null,
      next_session_at: null,
      program_type: null,
      calendar_url: env.NEXT_PUBLIC_BOOKING_URL || null,
    },
    sessions: [],
    recordings: [],
    files: [],
    custom_audios: [] as PortalCustomAudio[],
  };
}

interface PortalCustomAudio {
  id: string;
  title: string;
  description: string | null;
  delivered_at: string | null;
  stream_url: string;
  file_type: 'audio' | 'video';
}

/**
 * Custom audios Lindsay made for this person (CC-14), newest first, each with a fresh signed
 * URL. Keyed by client, not enrollment — a buyer usually has no coaching pack — so it rides
 * on every path that has a client, including the no-enrollment one. The key is never sent.
 */
async function portalCustomAudios(clientId: string): Promise<PortalCustomAudio[]> {
  // An optional extra must never take the rest of the portal down with it — neither a
  // signing hiccup nor a deploy that lands before db/intake.sql has been applied.
  try {
    return await buildPortalCustomAudios(clientId);
  } catch (err) {
    console.error('[portal] custom audios unavailable:', err);
    return [];
  }
}

async function buildPortalCustomAudios(clientId: string): Promise<PortalCustomAudio[]> {
  const rows = await listDeliveredCustomAudios(clientId);
  return Promise.all(
    rows.map(async (a) => ({
      id: a.id,
      title: a.title,
      description: a.description || null,
      delivered_at: a.delivered_at,
      stream_url: await getPresignedGetUrl(a.r2_key as string, playbackTtl()),
      file_type: a.media_type,
    })),
  );
}

// ── CORS ─────────────────────────────────────────────────────────────────────
// The Webflow portal calls this cross-origin with an Authorization header, which
// triggers a preflight. next.config headers() can't reflect a per-request Origin,
// so we set CORS here against an allowlist: the configured portal origin plus any
// *.webflow.io (staging). A non-allowlisted Origin simply gets no ACAO header.
function portalOrigin(): string | null {
  if (!env.NEXT_PUBLIC_PORTAL_LOGIN_URL) return null;
  try {
    return new URL(env.NEXT_PUBLIC_PORTAL_LOGIN_URL).origin;
  } catch {
    return null;
  }
}

function isAllowedOrigin(origin: string | null): boolean {
  if (!origin) return false;
  if (origin === portalOrigin()) return true;
  try {
    const host = new URL(origin).hostname;
    return host === 'webflow.io' || host.endsWith('.webflow.io');
  } catch {
    return false;
  }
}

function corsHeaders(origin: string | null): Record<string, string> {
  const headers: Record<string, string> = { Vary: 'Origin' };
  if (isAllowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin as string;
    headers['Access-Control-Allow-Methods'] = 'GET, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization';
  }
  return headers;
}

// Preflight for the token-bearing cross-origin GET.
export function OPTIONS(req: NextRequest) {
  return new NextResponse(null, { status: 204, headers: corsHeaders(req.headers.get('origin')) });
}

// Pick the enrollment the portal reflects: the active individual pack, else the most
// recent individual one, else the most recent enrollment of any kind. (enrollments are
// already sorted created_at DESC by getClientWithEnrollments.)
function pickEnrollment(enrollments: Enrollment[]): Enrollment | null {
  const individual = enrollments.filter((e) => e.program_type === 'individual');
  return (
    individual.find((e) => e.status === 'active') ??
    individual[0] ??
    enrollments[0] ??
    null
  );
}

/**
 * The promo codes this member qualifies for.
 *
 * The rule is Lindsay's: show an offer only when the member does NOT already hold that
 * plan. One rule covers the whole matrix — individual members see cohort and membership
 * offers, cohort members see individual, and so on.
 *
 * Each entry carries the pages it may appear on. That second half of the decision is made
 * in the BROWSER rather than here, because only the browser knows which page it is on — the
 * portal is several Webflow pages sharing one script and one API call. So this sends a
 * member's whole allowed set and portal.js narrows it to the page in front of them.
 *
 * Sending codes for pages they aren't looking at leaks nothing: a code is an opaque string
 * with no copy attached, and the ownership filter below has already removed anything they
 * shouldn't be sold. The rule itself — which plan a promo targets — still never leaves here.
 *
 * Only codes go to the browser, never the rule behind them. The promo's words and images
 * are authored in Webflow; portal.js reveals the elements whose data-promo attribute is in
 * this list and hides the rest. That keeps the reveal decision here, on the server, which
 * matters because the browser's plan detection deliberately disagrees with this one —
 * $memberstackDom's payload can't be verified from the repo, so portal.js treats `active`
 * as disqualifying only when explicitly false (see public/portal.js, gateAndLoad).
 *
 * Deliberately generous about what counts as "doesn't hold it": a null plan state (we
 * couldn't look it up), an unset env id, or an unrecognised plan key all mean the promo
 * shows. Over-showing an upsell wastes an impression; under-showing one silently costs a
 * sale, and only the second failure is invisible.
 */
function visiblePromoCodes(
  promos: Promo[],
  planState: PlanFlags | null,
  challengeRun: Challenge | null,
): Array<{ code: string; pages: string[] }> {
  // Has the active run stopped taking new people? Worked out once rather than per promo.
  //
  // No run, or a run with no start date, means nothing is closed — a promo that follows the
  // window keeps showing, because "no challenge is scheduled" is not "the challenge is
  // full". The same for an unparseable schedule: this only ever WITHDRAWS an offer, so
  // every uncertain case leaves it up, matching the fail-generous rule below.
  const joiningClosed = challengeRun ? challengeAccess(challengeRun).join_closed : false;

  return promos
    .filter((p) => {
      // Selling a group challenge to someone arriving with five days left is what the
      // cutoff exists to prevent — and it only prevents it if the offer disappears too.
      if (p.follows_challenge_window && joiningClosed) return false;

      const key = p.hide_if_has;
      if (!key || !isPlanKey(key)) return true;
      return planState?.[key] !== true;
    })
    .map((p) => ({ code: p.code, pages: p.pages ?? [] }));
}

/**
 * The portal-safe challenge object for a member who holds the challenge plan.
 *
 * `unlocked_days` is the entire point: the day content lives in Webflow, so the server never
 * holds it and cannot leak it. All it does is say which day numbers this member may see, and
 * portal.js reveals those blocks.
 *
 * The `state` field carries WHY there is no content, and that distinction is the whole
 * design. The challenge is the front door to the membership, not a product that expires:
 *
 *   'running'     — the run is open: days are unlocking, or all 21 have dropped and the
 *                   catch-up window is still running. `days_remaining` says how much is left.
 *   'not_started' — the run is scheduled but day 1 hasn't dropped
 *   'finished'    — this run is over and access has closed
 *   'none'        — the plan is held but there is no run configured at all
 *
 * These four are exhaustive — there is deliberately no 'join_closed' state. Arriving too
 * late to JOIN is not a state an existing member can be in (see the cutoff note below), so
 * it ships as a boolean on 'running' instead. A Webflow block built for it would never show.
 *
 * Note that 'running' spans the whole open window, not just the 21 days of content: with
 * open_for_days 45 it covers the 24 catch-up days after the last drop too. "The content is
 * finished but I still have access" is 'running', not 'finished'.
 *
 * Only 'running' carries days. The other three still return an object, deliberately: an
 * account here is permanent and nothing is ever revoked, so someone who just spent 21 days
 * with Lindsay must land on "that run has finished — here's what's next" rather than a blank
 * panel. That moment is the best upsell in the product, and returning null would waste it.
 *
 * Note the shape is not the DB shape (telegram_url → telegram_link), matching how
 * buildCohortObject renames on the way out. The portal contract is its own thing.
 */
function buildChallengeObject(run: Challenge | null) {
  const base = {
    name: run?.name ?? '',
    description: run?.description ?? '',
    telegram_link: run?.telegram_url || null,
    total_days: run?.total_days ?? 0,
    unlocked_days: [] as number[],
    current_day: null as number | null,
    starts_at: run?.start_date ?? null,
    closes_at: null as string | null,
    days_remaining: null as number | null,
  };

  if (!run) return { ...base, state: 'none' as const };
  if (!run.start_date) return { ...base, state: 'not_started' as const };

  const access = challengeAccess(run);
  // days_remaining rides along on every dated state, but it only MEANS anything on 'running'.
  // On 'not_started' it counts to the close of a run that hasn't begun — a real number, and a
  // nonsense sentence ("available for 59 days" before day 1). That block shows starts_at
  // instead; see docs/webflow-build-list.md §3c. Left in rather than nulled so the field is
  // one unconditional thing in the contract, not a state-dependent maybe.
  const withDates = {
    ...base,
    closes_at: access.closes_at,
    days_remaining: access.days_remaining,
  };

  if (access.closed) return { ...withDates, state: 'finished' as const };
  if (!access.started) return { ...withDates, state: 'not_started' as const };

  // The run is live and carries its days. The join cutoff deliberately does NOT gate this.
  //
  // Access is evaluated per request, with no record of when anyone joined, so the cutoff
  // cannot tell a newcomer from someone who has been here since day 1. Withholding days
  // once it passes would eject the entire group mid-run — the exact opposite of the intent,
  // which is only ever to stop NEW people buying into a run they've mostly missed.
  //
  // So the cutoff belongs on the sales side: it drives whether the challenge is still on
  // offer (a promo that retires itself, or Memberstack closing the purchase), not whether
  // an existing member sees their own content. `join_closed` is reported so the dashboard
  // and the promo can act on it, and is never used to take anything away.
  return {
    ...withDates,
    unlocked_days: access.unlocked,
    current_day: access.current_day,
    join_closed: access.join_closed,
    state: 'running' as const,
  };
}

/**
 * Is this cohort session still locked? Mirrors isCohortSessionLocked in public/portal.js —
 * and is now the authoritative copy. The script's version stays as presentation (it decides
 * which DOM row to show); this one decides what we actually SEND.
 *
 * That split matters: the browser check only ever hid a row, so every locked session's
 * playable URL was still in the JSON. Anyone could open devtools on day one and play the
 * final session. Same class of flaw as the plan gating fixed earlier — "hidden" is not
 * "not sent".
 *
 * A session is locked until its own date passes, UNLESS the cohort's end date has passed,
 * which unlocks the whole archive. Fails closed: a missing or unparseable date stays locked.
 */
function isSessionLocked(
  sessionDate: string | null,
  cohortEndDate: string | null,
): boolean {
  const now = Date.now();

  if (cohortEndDate) {
    const end = new Date(cohortEndDate).getTime();
    if (!isNaN(end) && now >= end) return false;
  }

  if (!sessionDate) return true;
  const unlock = new Date(sessionDate).getTime();
  if (isNaN(unlock)) return true;

  return now < unlock;
}

// Build the portal-safe cohort object for a member (single active cohort), or null.
// Sessions are numbered oldest=1 (matching the individual sessions projection), each with
// its discussion prompt and files carrying fresh signed GET URLs (never the raw R2 url).
async function buildCohortObject(memberstackId: string) {
  const data = await getCohortForPortal(memberstackId);
  if (!data) return null;
  const { cohort, memberGoal, sessions, filesBySession, cohortFiles, myFiles } = data;

  // Shared projection for a cohort file card (portal-safe: signed URL, never the r2 key).
  // uploaded_at is created_at (when it was added to the dashboard), matching the
  // individual side's recorded_at/uploaded_at — not a date the document itself claims.
  const toPortalFile = async (f: ContentItem) => ({
    title: f.title,
    description: f.description || null,
    uploaded_at: f.created_at,
    public_url: await getPresignedGetUrl(f.r2_key, playbackTtl()),
    file_type: f.media_type,
  });

  // getCohortSessions orders by sort_order/session_date; number oldest=1 for display.
  const [portalSessions, portalCohortFiles, portalMyFiles] = await Promise.all([
    Promise.all(
      sessions.map(async (s, i) => {
        // One recording per session: the newest playable (audio/video) file attached to it.
        // `kind` can't be used to pick it — insertCohortContent never sets that column, so
        // every cohort row carries the 'recording' default. filesBySession is already
        // created_at DESC, so the first match is the most recent upload. PDFs are never
        // the recording; they stay in files[] as attachments alongside any older media.
        const sessionFiles = filesBySession.get(s.id) ?? [];
        const recording = sessionFiles.find((f) => f.media_type !== 'pdf') ?? null;

        // Locked sessions ship NO media — no signed recording URL, no file list. Presigning
        // a locked recording is what leaked it: the URL is playable by anyone who reads the
        // response, whatever the UI shows. That is now a twelve-hour window rather than an
        // hour (see PLAYBACK_URL_TTL_SECONDS), so this guard carries more weight than when
        // it was written, not less — do not relax it.
        //
        // title and prompt_text are deliberately still sent. The portal already displays
        // them on locked cards ("Session 5 — Boundaries"), which reads as intended design
        // rather than an oversight, and withholding them would silently change what members
        // see. If those should be hidden too, this is the one place to change.
        const locked = isSessionLocked(s.session_date, cohort.end_date);

        return {
          session_number: i + 1,
          session_date: s.session_date,
          title: s.title,
          prompt_text: s.prompt_text,
          locked,
          recording_url:
            locked || !recording ? null : await getPresignedGetUrl(recording.r2_key, playbackTtl()),
          file_type: locked || !recording ? null : recording.media_type,
          files: locked ? [] : await Promise.all(sessionFiles.map(toPortalFile)),
        };
      }),
    ),
    Promise.all(cohortFiles.map(toPortalFile)),
    Promise.all(myFiles.map(toPortalFile)),
  ]);

  return {
    id: cohort.id,
    name: cohort.name,
    zoom_link: cohort.zoom_url,
    telegram_link: cohort.telegram_url,
    end_date: cohort.end_date,
    // Group progress, advanced manually by the coach — the cohort counterpart of the
    // individual pack's sessions_done / total_sessions.
    sessions_done: cohort.current_session,
    total_sessions: cohort.total_sessions,
    sessions: portalSessions,
    files: portalCohortFiles,
    my_files: portalMyFiles,
    member_goal: memberGoal,
  };
}

/**
 * The plan flags the SERVER used, echoed to the browser.
 *
 * portal.js does its own plan detection from $memberstackDom, and the two deliberately
 * disagree in one direction — the client trusts `active` only when explicitly false, because
 * that SDK's payload cannot be verified from the repo. That disagreement is harmless while
 * both read the same account.
 *
 * PORTAL_PRETEND_PLANS breaks exactly that assumption: it changes what the server believes
 * and cannot reach the browser, so a tester appears to hold nothing in the data and
 * everything in the chrome — tabs and panels open on a payload with nothing in them. Sending
 * the flags closes it, and costs nothing in normal operation because they simply agree.
 *
 * Not a security boundary in either direction: gating already happens server-side, and this
 * only tells the browser which panels to bother showing.
 */
function planFlagsForClient(planState: PlanFlags | null): Record<string, boolean> | null {
  if (!planState) return null;
  return { ...planState };
}

/**
 * Where this member stands with the audio library, for the library page (public/embed.js).
 *
 *   member  — holds the membership: paid SYS Society, or a coaching client's free included plan
 *   lapsed  — a coaching client whose included access ended within the last N days; the page
 *             shows them a different pitch (#library-lapsed) instead of the normal one
 *   none    — everyone else
 *
 * null when the plan lookup failed, so the page falls back to its own check as it did before.
 * A lapsed lookup that fails reads as `none`: the normal pitch is never wrong, just less apt.
 */
async function libraryAccessFor(
  planState: PlanFlags | null,
  client: Client | null,
): Promise<'member' | 'lapsed' | 'none' | null> {
  if (!planState) return null;
  if (planState.membership) return 'member';
  if (client && (await isLibraryLapsed(client).catch(() => false))) return 'lapsed';
  return 'none';
}

/**
 * Can someone still join the active challenge run right now?
 *
 * Sent separately from the challenge object because they serve opposite audiences: that
 * object is built only for members who already hold the plan, while this answers a question
 * only a NON-member asks. Reading it off the challenge would mean the join CTA could never
 * see it.
 *
 * No run, no start date, or an unparseable schedule all read as open. This only ever
 * WITHDRAWS the offer, so every uncertain case leaves it up — matching the promo rule, and
 * failing towards a sale rather than away from one.
 */
function joiningOpen(run: Challenge | null): boolean {
  if (!run) return true;
  try {
    return !challengeAccess(run).join_closed;
  } catch {
    return true;
  }
}

// GET /api/portal — Memberstack-gated, member-scoped, portal-safe client data.
// Verifies the _ms-mid token, resolves the client, and returns goal/progress + sessions
// (NEVER internal notes/coach_actions) + recordings with fresh signed URLs.
export async function GET(req: NextRequest) {
  const authHeader = req.headers.get('authorization');
  const token = authHeader ? authHeader.replace(/^Bearer\s+/i, '').trim() : '';

  // An admin's "view as this client" link carries a preview token instead of a member login
  // (lib/portal-preview.ts). It resolves to the same thing a real login does — one member
  // id — so the handler below runs unchanged and the admin is sent exactly what that member
  // would be, with media links cut down to the token's own remaining life.
  if (isPreviewToken(token)) {
    const preview = verifyPreviewToken(token);
    if (!preview) {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401, headers: corsHeaders(req.headers.get('origin')) },
      );
    }
    return previewSecondsLeft.run(preview.secondsLeft, () => respond(req, { id: preview.id }));
  }
  return respond(req, token ? await verifyMemberToken(token) : null);
}

async function respond(req: NextRequest, verified: { id: string } | null) {
  const origin = req.headers.get('origin');
  const cors = corsHeaders(origin);

  // 1. The caller was identified in GET (same trusted-id pattern as /api/search).
  if (!verified) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: cors });
  }

  // 2. Getting Started — fetched here, ABOVE the client lookup, deliberately.
  //
  // It is the one part of this payload that isn't keyed to a client: the same curated
  // on-ramp for everyone, assembled by Lindsay out of public library content. Fetching
  // it before the lookup is what makes it reach the people it is actually for — a new
  // member has a Memberstack account but no `clients` row, so anything resolved after
  // that lookup lands only on the established-customer path.
  //
  // A valid token is still required. Getting Started is member-facing content, not a
  // public listing, so it stays behind the same 401 as everything else here.
  const gettingStarted = await getGettingStarted();

  // 3. Resolve the client linked to this member.
  //
  // No client record is NOT an error any more: a signed-up member who hasn't bought
  // anything has no row here, and they are exactly who the upsell exists for. Returning
  // 404 made the portal show "we couldn't find your coaching portal" to the person most
  // worth selling to. They now get an empty-but-valid payload plus promos.
  //
  // Still no data leak — everything below this point is keyed to a client id they don't
  // have, so there is nothing to return but the offers.
  const client = await getClientByMemberstackId(verified.id);
  if (!client) {
    // The challenge still has to be resolved on this path, and it is the only thing here
    // that can be. Someone who bought ONLY the challenge — never a coaching or cohort
    // client — has no clients row at all, so this is their normal path, not an edge case.
    // Returning null here would have meant they paid and saw nothing.
    //
    // Their plans are looked up for real, because for the challenge the plan is the
    // entitlement; there is no enrollment to fall back on.
    const [codesPlanState, livePromosOnly, runOnly] = await Promise.all([
      getMemberPlanState(verified.id),
      listLivePromos(),
      getActiveChallenge(),
    ]);
    const challengeOnly =
      codesPlanState?.challenge === true ? buildChallengeObject(runOnly) : null;

    // Promos still use a null plan state on purpose where the lookup failed: unknown
    // reads as "holds nothing", so they see every live offer, which is the right answer
    // for someone with no purchases.
    const codesOnly = visiblePromoCodes(livePromosOnly, codesPlanState, runOnly);
    return NextResponse.json(
      {
        ...emptyIndividual(),
        cohort: null,
        challenge: challengeOnly,
        getting_started: gettingStarted,
        promo_codes: codesOnly,
        plans: planFlagsForClient(codesPlanState),
        library_access: await libraryAccessFor(codesPlanState, null),
        challenge_joining_open: joiningOpen(runOnly),
      },
      { headers: cors },
    );
  }

  // 3. Entitlements + cohort + enrollments, together — the plan lookup is a network call to
  //    Memberstack, so it rides alongside the DB work rather than adding latency.
  //
  //    Plan state decides what we SEND, not just what the portal script chooses to show.
  //    Hiding a panel in the browser still shipped the data, so anyone reading the network
  //    response saw content they hadn't paid for.
  const [planState, cohortRaw, data, livePromos, challengeRun, customAudios] = await Promise.all([
    getMemberPlanState(verified.id),
    buildCohortObject(verified.id),
    getClientWithEnrollments(client.id),
    listLivePromos(),
    getActiveChallenge(),
    portalCustomAudios(client.id),
  ]);

  // A Memberstack plan can only REVOKE what the dashboard granted, never grant on its own.
  //
  // The DB is the source of truth for enrollment: `ensureMemberPlans` (lib/db.ts:456) fails
  // soft in four separate ways — Memberstack unconfigured, plan state unreadable, plan id
  // unset, or the attach call throwing — and each of those saves the enrollment with only a
  // warning. So a real cohort member can legitimately hold no Memberstack plan, and letting
  // the plan check veto their enrollment would empty the tab of someone who belongs there.
  //
  // Hence: revoke only on a POSITIVE, trustworthy "they don't hold it" —
  //   - planState === null            → unknown (unconfigured or unreachable) → keep access
  //   - plan id env var unset         → the flag is hardcoded false upstream, not measured,
  //                                     so it carries no information → keep access
  //   - flag false with an id present → genuinely lapsed or never attached → revoke
  //
  // getMemberPlanState filters cancelled/expired connections, so a lapsed member reads as
  // unentitled here — which is the intended behaviour for D5.
  function revoked(key: PlanKey): boolean {
    if (!planState) return false;
    if (!planIdFor(key)) return false;
    return planState[key] === false;
  }

  const cohort = revoked('cohort') ? null : cohortRaw;
  const libraryAccess = await libraryAccessFor(planState, client);

  // Uses planState directly rather than `revoked()`: revoked() answers "should we take
  // access away", which is intentionally conservative, whereas this asks the simpler
  // "do they have it right now".
  const promoCodes = visiblePromoCodes(livePromos, planState, challengeRun);

  // The challenge inverts the rule above, and the inversion is deliberate.
  //
  // Coaching and cohort access come from the DATABASE — an enrollment the dashboard
  // created — so a Memberstack plan may only revoke, never grant, and only on a positive
  // signal. The challenge has no enrollment at all: holding the plan IS the entitlement,
  // however it was obtained (bought outright, bundled with the audio membership, or added
  // to an existing client). So here the plan must GRANT, which means requiring a positive
  // `true` and failing closed on anything unknown.
  //
  // Concretely: unreadable plan state or an unset MEMBERSTACK_CHALLENGE_PLAN_ID means no
  // challenge. That is the safe direction for the only plan people pay for directly —
  // the opposite choice would hand the challenge to everyone the moment the env var went
  // missing.
  const challenge = planState?.challenge === true ? buildChallengeObject(challengeRun) : null;

  // 4. Pick the individual enrollment to reflect. A revoked member is treated exactly like
  //    one with no enrollment: an empty-but-valid payload, never a 403 — they stay signed in
  //    and see the upsell, which is the point.
  const enrollment = !revoked('individual') && data ? pickEnrollment(data.enrollments) : null;

  if (!enrollment) {
    // Promos ride on this path too — a member with no coaching pack is exactly who the
    // upsell is for, so returning them here is the whole point rather than an afterthought.
    return NextResponse.json(
      {
        ...emptyIndividual(),
        // Bought, not enrolled: a custom audio is theirs whatever programs they hold.
        custom_audios: customAudios,
        cohort,
        challenge,
        getting_started: gettingStarted,
        promo_codes: promoCodes,
        plans: planFlagsForClient(planState),
        library_access: libraryAccess,
        challenge_joining_open: joiningOpen(challengeRun),
      },
      { headers: cors },
    );
  }

  // 5. Sessions — portal-safe projection. Logs come back session_date DESC; number them
  //    so the OLDEST session = 1. Strip notes and coach_actions entirely.
  const logs = await getSessionLogs(enrollment.id);
  const total = logs.length;
  const sessions = logs.map((l, i) => ({
    session_date: l.session_date,
    next_actions: l.next_actions,
    // The same client actions as separate items, so the portal can show them as rows
    // instead of one run-on line. next_actions stays for older portal scripts.
    next_action_items: splitActionItems(l.next_actions),
    session_number: total - i, // DESC array → oldest gets 1
  }));

  // 6. Recordings (kind='recording') and files (kind='file') — fresh signed GET URLs
  //    (never the raw R2 url). file_type mirrors media_type so the portal renders each item
  //    without guessing from the URL extension (DS-08).
  const [rawRecordings, rawFiles] = await Promise.all([
    getClientContentByKind(client.id, 'recording'),
    getClientContentByKind(client.id, 'file'),
  ]);
  // recorded_at: content_items has no true "session recorded" date, so this is created_at
  // (when the recording was added). Accurate when uploaded near the session; for a bulk
  // backfill every card shows the same day. Swap in a real column later without renaming.
  const recordings = await Promise.all(
    rawRecordings.map(async (r) => ({
      title: r.title,
      session_label: r.session_label,
      recorded_at: r.created_at,
      public_url: await getPresignedGetUrl(r.r2_key, playbackTtl()),
      file_type: r.media_type,
    })),
  );
  // uploaded_at carries the same caveat as recorded_at above: it's created_at, i.e. when
  // the file was added to the dashboard, not a date the document itself claims.
  const files = await Promise.all(
    rawFiles.map(async (f) => ({
      title: f.title,
      description: f.description || null,
      uploaded_at: f.created_at,
      public_url: await getPresignedGetUrl(f.r2_key, playbackTtl()),
      file_type: f.media_type,
    })),
  );

  return NextResponse.json(
    {
      client: {
        goal: enrollment.goal,
        total_sessions: enrollment.total_sessions,
        sessions_done: enrollment.sessions_done,
        next_session_at: enrollment.next_session_at,
        program_type: enrollment.program_type,
        // Where the portal's "schedule a session" CTA should point. Per-enrollment link
        // first, else the global booking link — the same precedence the client view uses
        // (app/clients/[id]/detail-view.tsx:530), so the portal and the dashboard agree on
        // which link a given client gets. null → the script leaves Webflow's href alone.
        calendar_url: enrollment.calendar_url || env.NEXT_PUBLIC_BOOKING_URL || null,
      },
      sessions,
      recordings,
      files,
      custom_audios: customAudios,
      cohort,
      challenge,
      getting_started: gettingStarted,
      promo_codes: promoCodes,
      plans: planFlagsForClient(planState),
      library_access: libraryAccess,
      challenge_joining_open: joiningOpen(challengeRun),
    },
    { headers: cors },
  );
}
