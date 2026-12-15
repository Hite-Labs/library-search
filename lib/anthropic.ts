import Anthropic from '@anthropic-ai/sdk';
import { env } from './env';
import { getSql } from './db';
import { notifyLindsay } from './notify';

/**
 * The model every Claude call in the app uses, unless ANTHROPIC_MODEL overrides it.
 *
 * An alias with no date on the end, on purpose. The previous value was a dated snapshot
 * (`claude-sonnet-4-5-20250929`); Anthropic retired it on 2026-11-30 and every call began
 * answering 404 — uploads lost their auto-filled details and search lost its summary, with
 * nothing but a log line to say so. See `chat` below for what happens the next time.
 */
const DEFAULT_MODEL = 'claude-sonnet-5-5';
const CONFIGURED_MODEL = env.ANTHROPIC_MODEL ?? DEFAULT_MODEL;

/** Where a self-chosen replacement is remembered, so it survives a restart. */
const SETTING_KEY = 'anthropic_model';

/**
 * Was 1024, then 4096. Current models think before answering and that thinking counts
 * against this limit even though its text never comes back, so the room has to cover both.
 * Running out mid-JSON fails the parse rather than the request, and output is billed per
 * token used, not per token allowed.
 */
const MAX_TOKENS = 16000;

let _anthropic: Anthropic | null = null;
function getClient(): Anthropic {
  if (!_anthropic) _anthropic = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  return _anthropic;
}

// ── Which model to call ──────────────────────────────────────────────────────────────────

let _activeModel: string | null = null;

/**
 * The configured model, or the replacement the app picked for it after a retirement.
 *
 * A stored replacement only applies while it still names the configured model as the one it
 * replaced. Once the code or ANTHROPIC_MODEL moves on, the stale row is ignored rather than
 * quietly pinning the app to whatever was newest on the day of the last retirement.
 */
async function activeModel(): Promise<string> {
  if (_activeModel) return _activeModel;
  let model = CONFIGURED_MODEL;
  try {
    const rows = await getSql()`SELECT value FROM app_settings WHERE key = ${SETTING_KEY}`;
    const saved = rows[0]?.value as { model?: unknown; replaces?: unknown } | undefined;
    if (saved && saved.replaces === CONFIGURED_MODEL && typeof saved.model === 'string') {
      model = saved.model;
    }
  } catch (err) {
    // No table yet, or the database is unreachable: the configured model is still right.
    console.warn('[anthropic] could not read the saved model, using the configured one:', err);
  }
  // Not a plain assignment: a switch may have finished while the read above was in flight,
  // and its choice must not be overwritten by the model it just replaced.
  _activeModel ??= model;
  return _activeModel;
}

const FAMILIES = ['sonnet', 'opus', 'haiku'] as const;

function familyOf(modelId: string): string | null {
  return FAMILIES.find((f) => new RegExp(`(^|-)${f}(-|$)`).test(modelId)) ?? null;
}

/**
 * Models to try in place of a retired one, best first: the newest of the same family, then
 * the newest of the other families. Asked of the API at the moment it is needed, so the
 * answer is whatever exists that day rather than a list that goes stale in this file.
 */
async function replacementCandidates(retired: string): Promise<string[]> {
  const models: { id: string; created_at: string }[] = [];
  for await (const m of getClient().models.list()) {
    if (m.id !== retired) models.push({ id: m.id, created_at: m.created_at });
  }
  models.sort((a, b) => b.created_at.localeCompare(a.created_at));

  const own = familyOf(retired);
  const order = own ? [own, ...FAMILIES.filter((f) => f !== own)] : [...FAMILIES];
  return order
    .map((family) => models.find((m) => familyOf(m.id) === family)?.id)
    .filter((id): id is string => Boolean(id));
}

async function rememberReplacement(retired: string, model: string): Promise<void> {
  _activeModel = model;
  console.warn(`[anthropic] model ${retired} is no longer available; switched to ${model}`);
  try {
    await getSql()`
      INSERT INTO app_settings (key, value, updated_at)
      VALUES (${SETTING_KEY}, ${JSON.stringify({ model, replaces: CONFIGURED_MODEL })}::jsonb, now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  } catch (err) {
    // Still switched for this process; the next restart just repeats the switch.
    console.error('[anthropic] could not save the replacement model:', err);
  }
  await notifyLindsay(
    `Heads up: the AI model the library uses (${retired}) is no longer available, so the app switched ` +
      `itself to ${model}. Everything is still working. Please let Russell know so he can check it.`,
    '/library',
  );
}

// ── The call ─────────────────────────────────────────────────────────────────────────────

/**
 * One request. `plain` drops every optional setting and sends only what all models accept,
 * which is what a model this code has never heard of is most likely to take.
 */
function send(model: string, userMessage: string, systemPrompt: string, plain: boolean) {
  return getClient().messages.create({
    model,
    max_tokens: MAX_TOKENS,
    // These are short tagging and summary jobs, and the search summary is waited on.
    ...(plain || _plainOnly.has(model) ? {} : { output_config: { effort: 'low' as const } }),
    system: [
      {
        type: 'text',
        text: systemPrompt,
        cache_control: { type: 'ephemeral' },
      },
    ],
    messages: [{ role: 'user', content: userMessage }],
  });
}

/** Models that turned the optional settings down once; they get the plain request from then on. */
const _plainOnly = new Set<string>();

let _switching: Promise<Anthropic.Message> | null = null;

/**
 * A switch that failed, kept for a few minutes. Without it every request that follows would
 * repeat the whole lookup-and-try sequence — and search, which calls this, is open to anyone.
 */
let _switchFailure: { error: unknown; until: number } | null = null;
const SWITCH_RETRY_AFTER_MS = 5 * 60_000;

/** "This model can't be used", as opposed to "the service is having a bad moment". */
function isModelUnusable(err: unknown): boolean {
  return (
    err instanceof Anthropic.NotFoundError ||
    err instanceof Anthropic.BadRequestError ||
    err instanceof Anthropic.PermissionDeniedError
  );
}

/**
 * The configured model is gone. Find the newest one that answers, use it for this request,
 * and remember it. Callers never see the retirement — the request that hit it still returns.
 */
async function switchModelAndSend(
  retired: string,
  userMessage: string,
  systemPrompt: string,
): Promise<Anthropic.Message> {
  let candidates: string[];
  try {
    candidates = await replacementCandidates(retired);
  } catch (err) {
    throw new Error(
      `The AI model this app uses (${retired}) has been retired, and looking up a replacement ` +
        `failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let lastError: unknown;
  for (const model of candidates) {
    try {
      const response = await send(model, userMessage, systemPrompt, true);
      await rememberReplacement(retired, model);
      return response;
    } catch (err) {
      // Only step down the list when this model itself is the problem. An overload or a
      // timeout says nothing about the model, and moving on would save a pricier or weaker
      // one as the permanent replacement because of one bad minute.
      if (!isModelUnusable(err)) throw err;
      lastError = err;
      console.error(`[anthropic] replacement ${model} did not work:`, err);
    }
  }
  throw new Error(
    `The AI model this app uses (${retired}) has been retired and no replacement worked` +
      (lastError instanceof Error ? `: ${lastError.message}` : '.') +
      ' Set ANTHROPIC_MODEL to a current model.',
  );
}

async function createMessage(userMessage: string, systemPrompt: string): Promise<Anthropic.Message> {
  const model = await activeModel();
  try {
    return await send(model, userMessage, systemPrompt, false);
  } catch (err) {
    if (err instanceof Anthropic.NotFoundError) {
      // A retired model answers 404. Several requests can hit it at once; switch once.
      if (_activeModel && _activeModel !== model) {
        // Another request switched while this one was in flight; ask again on the new model.
        return send(_activeModel, userMessage, systemPrompt, true);
      }
      if (_switchFailure && Date.now() < _switchFailure.until) throw _switchFailure.error;
      if (_switching) {
        // Join the switch already under way. If it fails, this fails with the same error.
        await _switching;
        return send(_activeModel ?? model, userMessage, systemPrompt, true);
      }
      _switching = switchModelAndSend(model, userMessage, systemPrompt);
      try {
        const response = await _switching;
        _switchFailure = null;
        return response;
      } catch (switchErr) {
        _switchFailure = { error: switchErr, until: Date.now() + SWITCH_RETRY_AFTER_MS };
        throw switchErr;
      } finally {
        _switching = null;
      }
    }
    if (err instanceof Anthropic.BadRequestError && !_plainOnly.has(model)) {
      // Most likely a setting this model doesn't take (an override, or a replacement the
      // app chose itself). The plain request is the one every model accepts.
      console.warn(`[anthropic] ${model} rejected the request, retrying it plain:`, err.message);
      const response = await send(model, userMessage, systemPrompt, true);
      // It was the settings, not the request: skip them for this model from now on.
      _plainOnly.add(model);
      return response;
    }
    throw err;
  }
}

export async function chat(
  userMessage: string,
  systemPrompt: string,
): Promise<string> {
  const response = await createMessage(userMessage, systemPrompt);

  // Find the text, rather than assuming it is the first block.
  //
  // `response.content[0]` used to be read directly, which threw
  // "Cannot read properties of undefined (reading 'type')" whenever the array came
  // back empty — a real failure that surfaced to the uploader as a TypeError naming
  // no cause. Content can legitimately be empty (a refusal, or a stop before any
  // block is emitted), and when thinking is on the first block isn't the text one.
  const text = response.content.find((b) => b.type === 'text');
  if (text) return text.text;

  // No text to return. Say why, using what the response actually reports, so the
  // next failure is diagnosable from the uploader's error message alone.
  //
  // The case that prompted this: a subliminal recording, whose affirmations sit under
  // a masking layer. The transcriber can't hear them cleanly and emits a mix of English
  // and hallucinated Khmer/Georgian script, and a safety classifier declines the garbled
  // result — stop_reason "refusal", zero content blocks. Nothing to do with the content
  // itself, which is why the message below points at the transcript rather than implying
  // the recording is the problem.
  if (response.stop_reason === 'refusal') {
    throw new Error(
      'Claude declined to analyse this transcript. This usually means the transcript ' +
        'came back garbled rather than anything being wrong with the recording — ' +
        'subliminal or heavily-masked audio transcribes as nonsense. ' +
        'Fill the description and tags in by hand.',
    );
  }

  const kinds = response.content.map((b) => b.type).join(', ') || 'none';
  throw new Error(
    `Claude returned no text (stop_reason: ${response.stop_reason ?? 'unknown'}, ` +
      `content blocks: ${kinds}). ` +
      (response.stop_reason === 'max_tokens'
        ? `The reply hit the ${MAX_TOKENS}-token limit before finishing.`
        : 'Retrying usually clears this; if it repeats, the input is likely the cause.'),
  );
}
