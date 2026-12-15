import { z } from 'zod';

export const LoginSchema = z.object({
  password: z.string().min(1),
});

export const PresignSchema = z.object({
  filename: z.string().min(1),
  contentType: z.string().min(1),
  mediaType: z.enum(['audio', 'video', 'pdf']),
});

export const AnalyzeSchema = z.object({
  publicUrl: z.string().url(),
  mediaType: z.enum(['audio', 'video', 'pdf']),
  // Sent when retrying only the AI step: the transcript is already in hand, so the
  // recording isn't transcribed (and paid for) a second time.
  transcript: z.string().min(1).optional(),
});

export const FinalizeUploadSchema = z.object({
  r2Key: z.string().min(1),
  publicUrl: z.string().url(),
  title: z.string().min(1),
  description: z.string().min(1),
  mediaType: z.enum(['audio', 'video', 'pdf']),
  useCases: z.string(),
  modality: z.string(),
  moodTags: z.string(),
  durationSeconds: z.number().int().nonnegative().nullable(),
  transcript: z.string().nullable(),
});

export const SuggestSchema = z.object({
  title: z.string().min(1),
  description: z.string().min(1),
});

export const SearchSchema = z.object({
  query: z.string().min(1).max(500),
  // .nullish(), not .optional(): the widget sends `memberstackUserId: null` whenever it
  // has no member yet — its state initialises to null and JSON.stringify preserves that,
  // so the field is present-and-null rather than absent. `.optional()` accepts undefined
  // only, so every search from a logged-out visitor (and any search racing Memberstack's
  // postMessage) was rejected with "Invalid request" before it reached the handler.
  //
  // The value is advisory in any case: route.ts derives access from the verified JWT and
  // ignores this field for entitlement decisions.
  memberstackUserId: z.string().nullish(),
});

// ── Client management ────────────────────────────────────────────────────────

// programType decides which enrollment(s) are created and which Memberstack plan(s)
// the member is given. 'cohort' and 'both' need a cohortId to enrol into.
export const CreateClientSchema = z
  .object({
    firstName: z.string().min(1),
    lastName: z.string().default(''),
    email: z.string().email(),
    goal: z.string().default(''),
    totalSessions: z.number().int().positive().default(6),
    programType: z.enum(['individual', 'cohort', 'both']).default('individual'),
    cohortId: z.string().uuid().optional(),
  })
  .refine((d) => d.programType === 'individual' || Boolean(d.cohortId), {
    message: 'Pick a cohort when the program type is cohort or both',
  });

export const AddEnrollmentSchema = z.object({
  goal: z.string().default(''),
  totalSessions: z.number().int().positive().default(6),
  programType: z.enum(['individual', 'cohort']).default('individual'),
});

export const UpdateEnrollmentSchema = z.object({
  goal: z.string().optional(),
  status: z.enum(['active', 'paused', 'complete']).optional(),
  nextSessionAt: z.string().datetime().nullable().optional(),
  totalSessions: z.number().int().positive().optional(),
  calendarUrl: z.string().optional(),
});

export const SessionLogSchema = z.object({
  notes: z.string().default(''),
  nextActions: z.string().default(''),
  coachActions: z.string().default(''),
  sessionDate: z.string().datetime().optional(),
});

// Attach a recording to a client, two modes:
// (a) attach an existing content_items row by contentId (e.g. from the upload flow)
// (b) paste an existing R2 link → create a new private client recording row
export const AttachRecordingSchema = z
  .object({
    sessionLabel: z.string().nullable().default(null),
    enrollmentId: z.string().uuid().nullable().default(null),
    // 'recording' = session Zoom calls; 'file' = standalone Resources (EFT/hypno audio, PDFs).
    kind: z.enum(['recording', 'file']).default('recording'),
    description: z.string().default(''),
    // mode (a)
    contentId: z.string().uuid().optional(),
    // mode (b)
    title: z.string().min(1).optional(),
    publicUrl: z.string().url().optional(),
    r2Key: z.string().min(1).optional(),
    mediaType: z.enum(['audio', 'video', 'pdf']).optional(),
  })
  .refine(
    (d) => d.contentId || (d.title && d.publicUrl && d.r2Key && d.mediaType),
    { message: 'Provide either contentId, or title + publicUrl + r2Key + mediaType' },
  );

// ── Cohorts ──────────────────────────────────────────────────────────────────

export const CreateCohortSchema = z.object({
  name: z.string().min(1),
  description: z.string().default(''),
  goal: z.string().default(''),
  totalSessions: z.number().int().positive().default(4),
  telegramUrl: z.string().optional(),
  startDate: z.string().datetime().nullable().optional(),
  endDate: z.string().datetime().nullable().optional(),
  sessionCadence: z.enum(['weekly', 'biweekly']).optional(),
});

export const UpdateCohortSchema = z.object({
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  goal: z.string().optional(),
  status: z.enum(['active', 'complete', 'archived']).optional(),
  totalSessions: z.number().int().positive().optional(),
  currentSession: z.number().int().nonnegative().optional(),
  zoomUrl: z.string().optional(),
  telegramUrl: z.string().optional(),
  startDate: z.string().datetime().nullable().optional(),
  endDate: z.string().datetime().nullable().optional(),
  sessionCadence: z.enum(['weekly', 'biweekly']).optional(),
});

export const CohortSessionSchema = z.object({
  title: z.string().default(''),
  sessionDate: z.string().datetime().nullable().default(null),
  sortOrder: z.number().int().default(0),
  promptText: z.string().default(''),
});

export const UpdateCohortSessionSchema = z.object({
  title: z.string().optional(),
  sessionDate: z.string().datetime().nullable().optional(),
  sortOrder: z.number().int().optional(),
  promptText: z.string().optional(),
});

export const GenerateScheduleSchema = z.object({
  startDate: z.string().datetime(),
  cadence: z.enum(['weekly', 'biweekly']),
  totalSessions: z.number().int().positive(),
  // Replace the cohort's existing dated rows instead of adding a second set. Defaults to
  // false: replacing deletes rows that content_items may point at, so the caller has to ask
  // for it deliberately.
  replaceExisting: z.boolean().default(false),
});

// Two modes, mirroring AttachRecordingSchema:
// (a) pick an existing person by clientId
// (b) create/dedupe from name + email
// name/email are optional so mode (a) can omit them entirely; the refine enforces that
// one complete mode is present.
export const AddCohortMemberSchema = z
  .object({
    clientId: z.string().uuid().optional(),
    name: z.string().min(1).optional(),
    email: z.string().email().optional(),
    goal: z.string().default(''),
  })
  .refine((d) => d.clientId || (d.name && d.email), {
    message: 'Provide either clientId, or name + email',
  });

// The three cohort content shapes are distinguished by which columns are set, so both
// scoping fields are optional and default to null (see db/schema.sql:135-143):
//   cohortSessionId set          → that session's files
//   both null                    → cohort-wide, every member sees it
//   clientId set                 → private to that member within the cohort (my_files)
export const CohortContentSchema = z.object({
  title: z.string().min(1),
  publicUrl: z.string().url(),
  r2Key: z.string().min(1),
  mediaType: z.enum(['audio', 'video', 'pdf']),
  cohortSessionId: z.string().uuid().nullable().default(null),
  clientId: z.string().uuid().nullable().default(null),
});

// ── Library (public content browser) ─────────────────────────────────────────

// Every field is optional — PATCH semantics, omitted fields are left untouched.
// modality and durationSeconds are explicitly nullable so they can be cleared.
//
// mediaType is deliberately NOT editable: it determines the R2 key prefix, which
// Webflow url field the media lands in (audio-url vs video-url), and which player
// branch renders. Changing it would desynchronise all three from the object that's
// actually stored, so a mis-typed file gets re-uploaded rather than edited.
export const UpdateLibraryItemSchema = z.object({
  title: z.string().min(1).optional(),
  description: z.string().optional(),
  useCases: z.string().optional(),
  modality: z.string().nullable().optional(),
  moodTags: z.string().optional(),
  durationSeconds: z.number().int().nonnegative().nullable().optional(),
  // Getting Started curation. null clears the flag; the route handles the
  // one-Primary-at-a-time swap. Separate from the fields above because none of these
  // three feed the search embedding — see the route for why that matters.
  gettingStarted: z.enum(['primary', 'secondary']).nullable().optional(),
  gettingStartedOrder: z.number().int().nonnegative().optional(),
  hiddenFromSearch: z.boolean().optional(),
});

export type LoginInput = z.infer<typeof LoginSchema>;
export type PresignInput = z.infer<typeof PresignSchema>;
export type AnalyzeInput = z.infer<typeof AnalyzeSchema>;
export type FinalizeUploadInput = z.infer<typeof FinalizeUploadSchema>;
export type SuggestInput = z.infer<typeof SuggestSchema>;
export type SearchInput = z.infer<typeof SearchSchema>;
export type UpdateLibraryItemInput = z.infer<typeof UpdateLibraryItemSchema>;

// ── Promos ───────────────────────────────────────────────────────────────────

// A promo row is an access rule, not content: the block itself is authored in Webflow and
// matched to this row by `code` (the element's data-promo attribute).
//
// The code shape is constrained because it ends up inside an attribute selector in
// portal.js — `[data-promo="..."]`. Restricting it here, at the boundary, is what lets the
// client match on it without escaping concerns. It also keeps codes typeable: Lindsay has
// to reproduce this string exactly in Webflow.
const PROMO_CODE = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9-]+$/, 'Use lowercase letters, numbers and hyphens only');

// hideIfHas is a plain string, not an enum of plan keys: the plan registry lives in
// lib/plan-keys.ts and a Zod enum here would have to be kept in lockstep with it. An
// unknown key can't match a held plan, so the promo simply shows to everyone — the safe
// direction for an upsell, and the same reasoning as the DB column having no CHECK.
// pages is an array of plain strings, not a Zod enum of PROMO_PAGES, for the same reason
// hideIfHas isn't one: the registry lives in lib/promo-pages.ts and an enum here would have
// to be kept in lockstep with it. The failure direction is safe either way — an unknown page
// key matches no wrapper in Webflow, so the promo simply doesn't show.
//
// No `clearPages` flag is needed alongside it, unlike the nullable columns below: an empty
// array is itself the "shows nowhere" value, so [] already says what clearing would say.
const PROMO_PAGES_FIELD = z.array(z.string().max(64)).max(20);

export const PromoCreateSchema = z.object({
  code: PROMO_CODE,
  hideIfHas: z.string().nullable().optional(),
  pages: PROMO_PAGES_FIELD.optional(),
  followsChallengeWindow: z.boolean().optional(),
  note: z.string().optional(),
  startsAt: z.string().datetime().nullable().optional(),
  endsAt: z.string().datetime().nullable().optional(),
});

// PATCH semantics — every field optional. The clear* flags exist because omitting a field
// already means "leave it alone", so there would otherwise be no way to empty a nullable
// column (un-schedule a promo, or widen a plan-targeted one back to everyone).
export const PromoUpdateSchema = z.object({
  code: PROMO_CODE.optional(),
  hideIfHas: z.string().nullable().optional(),
  pages: PROMO_PAGES_FIELD.optional(),
  followsChallengeWindow: z.boolean().optional(),
  note: z.string().optional(),
  active: z.boolean().optional(),
  startsAt: z.string().datetime().nullable().optional(),
  endsAt: z.string().datetime().nullable().optional(),
  clearHideIfHas: z.boolean().optional(),
  clearStartsAt: z.boolean().optional(),
  clearEndsAt: z.boolean().optional(),
});

// ── Challenges (21-day) ──────────────────────────────────────────────────────

// "HH:MM", 24-hour. Rejected at the boundary rather than defaulted silently: a typo here
// shifts every day's reveal for the whole run, so it should fail loudly at save time.
const REVEAL_TIME = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use 24-hour HH:MM, e.g. 06:00');

// Validated against the runtime's own zone database rather than a hardcoded list, so it
// stays correct as zones change. An invalid zone would otherwise make every day's unlock
// uncomputable and the whole challenge silently invisible.
const TIMEZONE = z.string().refine(
  (tz) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  },
  { message: 'Not a recognised timezone, e.g. America/New_York' },
);

export const CreateChallengeSchema = z.object({
  name: z.string().min(1),
  description: z.string().default(''),
  startDate: z.string().datetime().nullable().optional(),
  totalDays: z.number().int().positive().max(365).default(21),
  revealTime: REVEAL_TIME.default('06:00'),
  revealTimezone: TIMEZONE.default('America/New_York'),
  openForDays: z.number().int().positive().max(730).default(45),
  joinCutoffDays: z.number().int().nonnegative().max(730).default(10),
  telegramUrl: z.string().default(''),
});

export const UpdateChallengeSchema = z.object({
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  startDate: z.string().datetime().nullable().optional(),
  totalDays: z.number().int().positive().max(365).optional(),
  revealTime: REVEAL_TIME.optional(),
  revealTimezone: TIMEZONE.optional(),
  openForDays: z.number().int().positive().max(730).optional(),
  joinCutoffDays: z.number().int().nonnegative().max(730).optional(),
  telegramUrl: z.string().optional(),
  status: z.enum(['draft', 'active', 'complete', 'archived']).optional(),
});

// ── Suggestions ──────────────────────────────────────────────────────────────

// Public endpoint, so every field is bounded. The caps are generous enough not to truncate
// a real submission and small enough that the route cannot be used to write arbitrary
// volumes into the database.
export const SuggestionCreateSchema = z.object({
  source: z.enum(['no_match', 'idea']).default('no_match'),
  query: z.string().max(500).default(''),
  body: z.string().max(2000).default(''),
  // Not z.string().email(): the field is optional, and an empty string must pass. Validated
  // only when something was actually typed.
  email: z.string().max(200).default(''),
});

export const SuggestionUpdateSchema = z.object({
  status: z.enum(['new', 'reviewed', 'actioned', 'dismissed']),
});

// ── Coaching intake (CC-1) ───────────────────────────────────────────────────

// The body GHL's workflow webhook sends. Deliberately NOT strict about email: a payload that
// arrives without one is still stored (as `invalid`) so Lindsay hears about it, rather than
// being rejected where nobody would see it. Every field is length-capped — this is a public
// route, gated only by the shared secret.
export const IntakeWebhookSchema = z.object({
  type: z.literal('new_coaching_client'),
  ghl_contact_id: z.string().trim().min(1).max(100),
  first_name: z.string().trim().max(100).default(''),
  last_name: z.string().trim().max(100).default(''),
  email: z.string().trim().max(200).default(''),
});

export const TelegramSpaceRegisterSchema = z.object({
  // Group and supergroup ids are negative integers; accept them as text to keep all digits.
  chatId: z.string().trim().regex(/^-?\d{5,20}$/, 'A Telegram chat id is a (usually negative) number'),
});

// ── Custom audio (CC-13) ─────────────────────────────────────────────────────

export const CustomAudioCreateSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(1000).default(''),
});

export const CustomAudioUpdateSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().trim().max(1000).optional(),
  // Set after a (re)upload. The old object is deleted once the row points at the new one.
  r2Key: z.string().min(1).max(500).optional(),
  mediaType: z.enum(['audio', 'video']).optional(),
  status: z.enum(['in_progress', 'delivered']).optional(),
});
