// AI features: plan generation, coach chat and checking a linked account.
//
// Who answers is decided in aiProviders.ts: the built-in providers from the server's environment,
// tried in order, or the account a person linked in the app. Claude is called through the official
// SDK. Everything else speaks the OpenAI-compatible /chat/completions shape, which Groq, Gemini,
// OpenRouter, OpenAI and Ollama all support.
//
// Every failure leaves this module as an AiError: a stable code plus a message that is safe to
// show to the person. What the provider actually said (status, body, request ids) only goes to the
// server log, with anything key-shaped redacted.

import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { EXERCISE_LIBRARY, allowedEquipment } from "../data/exercises.js";
import { labelOf, resolveAppProviders, type AnthropicProvider, type OpenAiProvider, type Provider } from "./aiProviders.js";
import { assignWeekdays } from "./schedule.js";
import type { PlanDraft, Questionnaire } from "./types.js";

export {
  LINKABLE,
  labelOf,
  parseUserCredential,
  providerLabel,
  providersForRequest,
  resolveAppProviders,
  resolveProvider,
} from "./aiProviders.js";
export type { Provider } from "./aiProviders.js";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type AiErrorCode =
  | "ai_auth"
  | "ai_billing"
  | "ai_rate_limit"
  | "ai_model"
  | "ai_bad_request"
  | "ai_timeout"
  | "ai_unavailable"
  | "ai_bad_output";

interface Wording {
  /** HTTP status to answer with. Never 401 or 403: the app signs the person out on those. */
  status: number;
  /** For a person's own account, and for the built-in coach when `app` is not set. */
  user: (name: string) => string;
  /** For the built-in coach, where talking about "your API key" would make no sense. */
  app?: string;
}

const MISCONFIGURED = "The built-in AI coach isn't configured correctly. Try again later.";

const WORDING: Record<AiErrorCode, Wording> = {
  ai_auth: {
    status: 400,
    user: (name) => `${name} rejected your API key. Check it in Profile > AI coach.`,
    app: MISCONFIGURED,
  },
  ai_billing: {
    status: 400,
    user: (name) => `Your ${name} account is out of credit or has no billing set up.`,
    app: "The built-in AI coach has run out of quota. Try again later, or link your own AI account in Profile > AI coach.",
  },
  ai_rate_limit: {
    status: 429,
    user: (name) => `Your ${name} account is being rate limited. Wait a minute and try again.`,
    app: "The free AI coach is busy right now. Try again in a minute, or link your own AI account in Profile > AI coach.",
  },
  ai_model: {
    status: 400,
    user: (name) => `Your ${name} account can't use the model this app needs.`,
    app: MISCONFIGURED,
  },
  ai_bad_request: { status: 400, user: (name) => `${name} couldn't process that request.` },
  ai_timeout: { status: 502, user: (name) => `${name} took too long to answer. Try again.` },
  ai_unavailable: { status: 502, user: (name) => `${name} is having problems right now. Try again in a moment.` },
  ai_bad_output: { status: 502, user: (name) => `${name} returned an answer we couldn't use. Try again.` },
};

/** A failed AI call: a stable code, the HTTP status to answer with, and a message fit to show the person. */
export class AiError extends Error {
  readonly status: number;

  constructor(
    readonly code: AiErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "AiError";
    this.status = WORDING[code].status;
  }
}
/** The old name, kept so existing imports keep working. */
export { AiError as AiPlanError };

/** Keep anything key-shaped out of the server log, and the entry on one line. */
function redact(text: string, secret?: string): string {
  // The exact key of this request first, in case it has a shape the patterns below don't know.
  const withoutSecret = secret && secret.length >= 8 ? text.split(secret).join("[key]") : text;
  return withoutSecret
    .replace(/Bearer\s+[^\s"',;]+/gi, "Bearer [key]")
    .replace(/(?<![A-Za-z0-9])(?:sk-|gsk_|AIza)[\w*.-]+/g, "[key]")
    .replace(/\s+/g, " ")
    .slice(0, 600);
}

const tag = (p: Provider, what: string) => `[ai] ${labelOf(p)} (${p.source}) ${what}`;

/** Log what the provider really said for the operator, and return the clean error for the person. */
function fail(p: Provider, what: string, code: AiErrorCode, detail: string): AiError {
  console.error(`${tag(p, what)}: ${code} - ${redact(detail, p.apiKey)}`);
  const wording = WORDING[code];
  return new AiError(code, p.source === "app" && wording.app ? wording.app : wording.user(p.name));
}

/** A failure we can't pin on the provider (most likely a bug on our side): log it, answer generically. */
function unexpected(e: unknown, where: string, secret?: string): AiError {
  console.error(`${where}: unexpected - ${redact(e instanceof Error ? (e.stack ?? e.message) : String(e), secret)}`);
  return new AiError("ai_unavailable", "The AI coach couldn't answer right now. Try again in a moment.");
}

/** Whatever an AI call threw, as an AiError. Routes answer with new HttpError(e.status, e.message, e.code). */
export const toAiError = (e: unknown): AiError => (e instanceof AiError ? e : unexpected(e, "[ai]"));

// ---------------------------------------------------------------------------
// Fallback chain
// ---------------------------------------------------------------------------

// Failures that say more about the provider than about the request, so the next one may do better.
const TRY_NEXT: ReadonlySet<AiErrorCode> = new Set([
  "ai_rate_limit",
  "ai_billing",
  "ai_auth",
  "ai_model",
  "ai_timeout",
  "ai_unavailable",
  "ai_bad_output",
]);

// How long one request may take in total, every provider and every retry included. The app stops
// waiting for a chat after 120 s and for a plan after 180 s, so the answer (or the rule-based plan
// that replaces a failed AI plan) has to be on its way before that.
const TIME_LIMITS = {
  chat: { env: "AI_CHAT_TIMEOUT_MS", ms: 100_000 },
  plan: { env: "AI_PLAN_TIMEOUT_MS", ms: 150_000 },
  verify: { env: "AI_VERIFY_TIMEOUT_MS", ms: 30_000 },
} as const;
type Task = keyof typeof TIME_LIMITS;

/** Read per call, like the rest of the configuration, so the tests can shorten it. */
function timeLimit(task: Task): number {
  const { env: name, ms } = TIME_LIMITS[task];
  const set = Number(process.env[name]);
  return Number.isFinite(set) && set > 0 ? set : ms;
}

// While another provider is waiting behind it, one attempt may use this share of the time that is
// left, so a provider that hangs can't use up the whole wait.
const SHARE_WHEN_NOT_LAST = 0.7;
// With less than this left, another attempt isn't worth starting.
const MIN_ATTEMPT_MS = 1_000;

/**
 * Run a call against each provider in order until one answers, inside the time limit for the task.
 * Each call is handed the moment by which it must be over. When no provider answers, the first
 * provider's failure is the one reported: it is the one the server is primarily set up for.
 */
async function firstSuccessful<T>(
  providers: Provider[],
  task: Task,
  run: (provider: Provider, deadline: number) => Promise<T>,
): Promise<{ value: T; provider: Provider }> {
  const end = Date.now() + timeLimit(task);
  let first: AiError | null = null;
  for (const [index, provider] of providers.entries()) {
    const left = end - Date.now();
    if (first && left < MIN_ATTEMPT_MS) break;
    const share = index === providers.length - 1 ? 1 : SHARE_WHEN_NOT_LAST;
    try {
      return { value: await run(provider, Date.now() + left * share), provider };
    } catch (e) {
      const error = e instanceof AiError ? e : unexpected(e, tag(provider, task), provider.apiKey);
      first ??= error;
      if (!TRY_NEXT.has(error.code)) break;
    }
  }
  throw first ?? new Error("No AI provider is configured.");
}

/** What is left until a deadline, for the log. */
const seconds = (ms: number) => `${Math.max(0, Math.round(ms / 100) / 10)} s`;

// ---------------------------------------------------------------------------
// OpenAI-compatible chat call (Groq, Gemini, OpenRouter, OpenAI, Ollama, ...)
// ---------------------------------------------------------------------------

type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

interface ChatOptions {
  /** Which feature is calling, for the server log. */
  what: string;
  maxTokens: number;
  /** When the whole call has to be over (epoch ms), however many requests it takes. */
  deadline: number;
  /** Ask for JSON in this shape, trying stricter response formats first and degrading gracefully. */
  jsonSchema?: Record<string, unknown>;
  /** For checking a key: any HTTP 200 will do, even an empty answer. */
  allowEmpty?: boolean;
}

// However often a reply comes back cut off, never ask for more than this.
const MAX_TOKENS_CAP = 16_000;

// The smallest output allowance still worth sending a request for.
const MIN_USEFUL_TOKENS = 512;

/**
 * Groq's free tier caps tokens per minute and counts the output allowance we ask for, so a long
 * prompt plus a generous max_tokens is refused outright ("... Limit 8000, Requested 11532 ...")
 * however idle the account is. Returns a smaller allowance that fits, or null when the refusal is
 * something else or the prompt alone is too big.
 */
function budgetThatFits(body: string, maxTokens: number): number | null {
  const match = /Limit\s+(\d+),\s*Requested\s+(\d+)/i.exec(body);
  if (!match) return null;
  const over = Number(match[2]) - Number(match[1]);
  if (!(over > 0)) return null;
  // Their count is an estimate, so leave a little slack.
  const fits = maxTokens - over - 200;
  return fits >= MIN_USEFUL_TOKENS ? fits : null;
}

// What servers answer with when they can't do the requested response_format.
const FORMAT_REFUSED = new Set([400, 404, 415, 422, 501]);

// A 400 that is really about the model: retired, renamed, or not open to this account. Groq
// answers a retired model with 400 "model_decommissioned" and OpenRouter an unknown id with
// 400 "... is not a valid model ID". Kept narrow, because most other 400s are about the request.
const MODEL_GONE =
  /model_decommissioned|decommissioned|model_not_found|model_not_active|model_terms_required|not a valid model|invalid model|unknown model|no such model|model[^"]{0,80}?does(?:n't| not) exist/i;

/** Sort an HTTP failure into one of our codes. */
function classify(status: number, body: string): AiErrorCode {
  if (status === 401 || status === 403) return "ai_auth";
  if (status === 402) return "ai_billing";
  if (status === 429) {
    // Groq and OpenAI end their rate-limit messages with a link to the billing page, so the
    // machine-readable code (or a per-minute limit) outranks the prose.
    if (/rate_limit_exceeded|per[ _-]?minute/i.test(body)) return "ai_rate_limit";
    return /quota|billing|credit|insufficient/i.test(body) ? "ai_billing" : "ai_rate_limit";
  }
  if (status === 404 || status === 410) return "ai_model";
  if (status === 413) return "ai_rate_limit"; // Groq: the request is bigger than the per-minute token allowance
  if (status === 408 || status >= 500) return "ai_unavailable";
  // Gemini answers a bad key with 400 "API key not valid" rather than 401.
  if (status === 400 && /api key not valid|api_key_invalid|invalid_api_key/i.test(body)) return "ai_auth";
  if (status === 400 && MODEL_GONE.test(body)) return "ai_model";
  if (status >= 400) return "ai_bad_request";
  return "ai_unavailable";
}

// A failure that is clearly about the model, so no other response_format will fix it. Any other
// 404 while asking for JSON is more likely a server that doesn't know the format we asked for.
const isMissingModel = (status: number, body: string) =>
  status === 410 ||
  (status === 400 && MODEL_GONE.test(body)) ||
  (status === 404 &&
    /model_not_found|model[\s\S]{0,120}?(not found|does(n't| not) exist|no such|not available)|(not found|no such|unknown)[\s\S]{0,40}?model/i.test(body));

const refusesExtraBody = (body: string, extraBody: Record<string, unknown>) =>
  /does not support thinking/i.test(body) || Object.keys(extraBody).some((key) => body.includes(key));

/** Reasoning that leaked into the answer text. */
function stripThinking(text: string): string {
  return (
    text
      .replace(/<think>[\s\S]*?<\/think>/gi, "")
      // A closing tag with no opening one: the chat template opened the block for the model.
      .replace(/^[\s\S]*?<\/think>/i, "")
      // A leading block that never closes: the reply was cut off mid-thought, so nothing is left.
      .replace(/^\s*<think>[\s\S]*$/i, "")
      .trim()
  );
}

/** The answer text and why the model stopped, or null when the body isn't a chat completion. */
function readAnswer(body: string): { text: string; finishReason: string | null } | null {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return null;
  }
  const choice = (data as { choices?: { message?: { content?: unknown }; finish_reason?: unknown }[] } | null)?.choices?.[0];
  if (!choice || typeof choice !== "object") return null;
  const content = choice.message?.content;
  // Usually a string. Some servers send an array of parts instead.
  const raw =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((part: unknown) => (typeof (part as { text?: unknown } | null)?.text === "string" ? (part as { text: string }).text : "")).join("")
        : "";
  return { text: stripThinking(raw), finishReason: typeof choice.finish_reason === "string" ? choice.finish_reason : null };
}

/** One POST to /chat/completions. Resolves with whatever the server said, whatever the status. */
async function postChat(p: OpenAiProvider, body: Record<string, unknown>, opts: ChatOptions): Promise<{ status: number; text: string }> {
  const waitMs = opts.deadline - Date.now();
  // An earlier request of this call used up the time: asking again could not finish.
  if (waitMs < 100) throw fail(p, opts.what, "ai_timeout", "no time left to ask again");
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, waitMs);
  try {
    const res = await fetch(`${p.baseUrl}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${p.apiKey}` },
      body: JSON.stringify(body),
    });
    // Reading the body is part of the wait: a server can send headers and then stall.
    return { status: res.status, text: await res.text() };
  } catch (e) {
    if (timedOut) throw fail(p, opts.what, "ai_timeout", `no answer within ${seconds(waitMs)}`);
    const cause = e instanceof Error && e.cause instanceof Error ? ` (${e.cause.message})` : "";
    throw fail(p, opts.what, "ai_unavailable", `request failed: ${e instanceof Error ? e.message : String(e)}${cause}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Chat with an OpenAI-compatible server and return the answer text. Servers disagree on the
 * details, so a request that is refused for a fixable reason is adjusted and sent again, each
 * adjustment at most once.
 */
async function openaiChat(p: OpenAiProvider, messages: ChatMessage[], opts: ChatOptions): Promise<string> {
  // Strictest first. The last entry is always plain text, so a refused format always has a successor.
  const formats: unknown[] = opts.jsonSchema
    ? [{ type: "json_schema", json_schema: { name: "workout_plan", schema: opts.jsonSchema } }, { type: "json_object" }, undefined]
    : [undefined];
  let tokenParam = p.tokenParam;
  let extraBody = p.extraBody;
  let maxTokens = opts.maxTokens;
  let swappedTokenParam = false;
  let raisedBudget = false;
  let loweredBudget = false;

  for (;;) {
    const responseFormat = formats[0];
    const { status, text } = await postChat(
      p,
      { model: p.model, messages, [tokenParam]: maxTokens, ...extraBody, ...(responseFormat ? { response_format: responseFormat } : {}) },
      opts,
    );

    if (status === 400) {
      // Newer OpenAI models only take max_completion_tokens, many other servers only max_tokens.
      if (!swappedTokenParam && text.includes(tokenParam)) {
        tokenParam = tokenParam === "max_tokens" ? "max_completion_tokens" : "max_tokens";
        swappedTokenParam = true;
        continue;
      }
      if (extraBody && refusesExtraBody(text, extraBody)) {
        extraBody = undefined;
        continue;
      }
    }

    if ((status === 413 || status === 429) && !loweredBudget) {
      const fits = budgetThatFits(text, maxTokens);
      if (fits) {
        maxTokens = fits;
        loweredBudget = true;
        continue;
      }
    }

    if (status < 200 || status >= 300) {
      const code = classify(status, text);
      const firm = code === "ai_auth" || code === "ai_billing" || code === "ai_rate_limit" || isMissingModel(status, text);
      if (responseFormat && FORMAT_REFUSED.has(status) && !firm) {
        formats.shift();
        continue;
      }
      throw fail(p, opts.what, code, `HTTP ${status}: ${text}`);
    }

    const answer = readAnswer(text);
    if (!answer) throw fail(p, opts.what, "ai_bad_output", `HTTP ${status} but not a chat completion: ${text}`);
    if (answer.text || opts.allowEmpty) return answer.text;

    // A thinking model can spend the whole budget reasoning and stop before it says anything.
    if (answer.finishReason === "length" && !raisedBudget && !loweredBudget && maxTokens < MAX_TOKENS_CAP) {
      maxTokens = Math.min(maxTokens * 4, MAX_TOKENS_CAP);
      raisedBudget = true;
      continue;
    }
    throw fail(p, opts.what, "ai_bad_output", `empty answer (finish_reason ${answer.finishReason ?? "unknown"}, ${maxTokens} tokens)`);
  }
}

// ---------------------------------------------------------------------------
// Claude, through the official SDK
// ---------------------------------------------------------------------------

const CLIENT_DEFAULTS = { timeout: 120_000, maxRetries: 1 };

// Lets the API hand a request the model declines to a fallback model, inside the same call.
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
// The models that support it. Others are called without the field, on the regular endpoint.
const HAS_SERVER_FALLBACK = /^claude-(fable|mythos)-5|^claude-opus-5|^claude-sonnet-5-5/;

// The built-in client takes its credentials from the environment. It is rebuilt when they change,
// so a running server picks up a new key without a restart.
let appClient: { builtFrom: string; client: Anthropic } | null = null;

function anthropicClient(p: AnthropicProvider): Anthropic {
  if (p.apiKey) {
    // A person's own key gets a client of its own, so a server-side ANTHROPIC_AUTH_TOKEN can never
    // be mixed into their request. The key travels in X-Api-Key, as in Anthropic's HTTP reference,
    // with the Authorization header the SDK would also derive from it switched off: one credential
    // on the wire. It goes to Anthropic itself, never to the ANTHROPIC_BASE_URL the built-in coach
    // may be pointed at: a gateway set up for the server's own key has no business seeing people's.
    return new Anthropic({
      ...CLIENT_DEFAULTS,
      apiKey: p.apiKey,
      authToken: null,
      baseURL: process.env.LINKED_ANTHROPIC_BASE_URL?.trim() || "https://api.anthropic.com",
      defaultHeaders: { "X-Api-Key": p.apiKey, Authorization: null },
    });
  }
  const builtFrom = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"].map((name) => process.env[name] ?? "").join("\n");
  if (appClient?.builtFrom !== builtFrom) appClient = { builtFrom, client: new Anthropic(CLIENT_DEFAULTS) };
  return appClient.client;
}

/** Sort an SDK failure into one of our codes, most specific class first. */
function anthropicCode(e: InstanceType<typeof Anthropic.APIError>): AiErrorCode {
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return "ai_auth";
  // The monthly spend cap arrives as a 429, but waiting a minute won't lift it.
  if (e instanceof Anthropic.EnforcedSpendLimitReachedError) return "ai_billing";
  if (e instanceof Anthropic.RateLimitError) return "ai_rate_limit";
  if (e instanceof Anthropic.NotFoundError) return "ai_model";
  if (e instanceof Anthropic.BadRequestError) {
    // An empty credit balance is a plain invalid_request_error: the message is the only signal.
    return /credit balance|billing/i.test(`${e.apiMessage ?? ""} ${e.message}`) ? "ai_billing" : "ai_bad_request";
  }
  // Our own deadline (see viaSdk) cut the call short.
  if (e instanceof Anthropic.APIUserAbortError) return "ai_timeout";
  if (e instanceof Anthropic.APIConnectionTimeoutError || e instanceof Anthropic.RequestTimeoutError) return "ai_timeout";
  if (e instanceof Anthropic.APIConnectionError) return "ai_unavailable";
  if (e.status === 402 || e.type === "billing_error") return "ai_billing";
  return e.status !== undefined && e.status >= 500 ? "ai_unavailable" : "ai_bad_request";
}

/** Per-request settings that keep an SDK call inside its deadline. Pass them on to the SDK method. */
interface SdkLimits {
  timeout: number;
  signal: AbortSignal;
}

/**
 * Run an SDK call that has to be over by the deadline, turning what the API answered into an
 * AiError. Anything else passes through.
 */
async function viaSdk<T>(p: AnthropicProvider, what: string, deadline: number, call: (client: Anthropic, limits: SdkLimits) => Promise<T>): Promise<T> {
  const waitMs = deadline - Date.now();
  if (waitMs < 100) throw fail(p, what, "ai_timeout", "no time left to ask");
  try {
    // The SDK repeats a request that timed out or was answered with a 429 or 5xx, each time with a
    // full timeout of its own. The signal ends the call as a whole, retries and waits included.
    return await call(anthropicClient(p), { timeout: waitMs, signal: AbortSignal.timeout(waitMs) });
  } catch (e) {
    if (!(e instanceof Anthropic.APIError)) throw e;
    if (e instanceof Anthropic.APIUserAbortError) throw fail(p, what, "ai_timeout", `no answer within ${seconds(waitMs)}`);
    // e.message already starts with the HTTP status when there was a response.
    const cause = e.cause instanceof Error ? `, cause: ${e.cause.message}` : "";
    throw fail(p, what, anthropicCode(e), `${e.message}${cause}${e.requestID ? ` (request ${e.requestID})` : ""}`);
  }
}

// ---------------------------------------------------------------------------
// Plan generation
// ---------------------------------------------------------------------------

const SYSTEM_PROMPT = `You are an experienced certified strength and conditioning coach who designs training plans for a workout-tracking app.

Design a plan that fits the person's goal, experience, schedule, equipment and session length. Principles:
- Respect the session length: roughly 8-10 minutes per strength exercise including rest; count run durations directly.
- Beginners: fewer exercises, simple compound movements, moderate volume. Advanced: more volume and variety.
- Train each major muscle group at least twice a week when the schedule allows; balance pushing and pulling.
- Give extra attention to any focus muscle groups without neglecting the rest.
- Weight loss: higher reps, short rests, and conditioning or cardio finishers. Endurance: build the plan around runs (easy, intervals, tempo, long run) plus supportive strength work.
- Order each day with the most demanding compound lifts first.
- Only choose exercises from the provided library, using their exact ids. Never pick exercises that need equipment the person doesn't have.

Field conventions:
- reps is a short string such as "8", "8-12", "10/leg", "AMRAP" or "30s". For timed or cardio work use reps "1" and set durationSec.
- durationSec is seconds per set for timed work (planks, runs, intervals), otherwise null.
- distanceKm is an optional target distance for runs, otherwise null.
- weekday uses 0=Sunday ... 6=Saturday. Spread training days out sensibly and use the person's preferred days when given; otherwise null.
- Keep notes short and practical (cues, pacing, progression). Use an empty string when there is nothing to add.
- The description should be 1-2 sentences telling the person what the plan does and how to progress it.`;

function buildSchema(exerciseIds: [string, ...string[]], daysPerWeek: number) {
  return z.object({
    name: z.string().describe("Short, motivating plan name (max ~40 characters)"),
    description: z.string(),
    days: z
      .array(
        z.object({
          name: z.string().describe("Day label, e.g. 'Push', 'Long Run', 'Full Body A'"),
          weekday: z.number().int().nullable(),
          notes: z.string(),
          exercises: z.array(
            z.object({
              exerciseId: z.enum(exerciseIds),
              sets: z.number().int(),
              reps: z.string(),
              restSec: z.number().int(),
              durationSec: z.number().int().nullable(),
              distanceKm: z.number().nullable(),
              notes: z.string(),
            }),
          ),
        }),
      )
      .describe(`Exactly ${daysPerWeek} training days`),
  });
}

// Reading replies is permissive: ids are plain strings and values may arrive loose; we repair after.
// Models write numbers as text, text as numbers, and null (or nothing) where they have nothing to
// say, so each value is read for what it plainly means and anything else gets a sensible default.
// Plain coercion won't do: it turns null into the text "null" and into 0 sets.
const looseNumber = (fallback: number) =>
  z
    .unknown()
    .optional()
    .transform((value) => {
      const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
      return Number.isFinite(n) ? n : fallback;
    });
const looseText = (fallback: string) =>
  z
    .unknown()
    .optional()
    .transform((value) => (typeof value === "string" ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : fallback));

const looseExercise = z.object({
  exerciseId: z.string(),
  sets: looseNumber(3),
  reps: looseText("10"),
  restSec: looseNumber(90),
  durationSec: z.coerce.number().nullish().catch(null),
  distanceKm: z.coerce.number().nullish().catch(null),
  notes: z.string().catch(""),
});
const looseDay = z.object({
  name: z.string().catch("Workout"),
  weekday: z.number().int().nullish().catch(null),
  notes: z.string().catch(""),
  // Row by row: one odd entry (a "rest" line without an exercise id, say) must not cost the whole day.
  exercises: z
    .array(z.unknown())
    .catch([])
    .transform((rows) =>
      rows.flatMap((row) => {
        const read = looseExercise.safeParse(row);
        return read.success ? [read.data] : [];
      }),
    ),
});
const looseSchema = z.object({
  name: z.string().catch("My AI Plan"),
  description: z.string().catch(""),
  days: z.array(looseDay),
});
type LoosePlan = z.infer<typeof looseSchema>;

/** The provider answered, but not with a plan we can use. Reported as ai_bad_output for that provider. */
class UnusablePlan extends Error {}

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export interface UserContext {
  name: string;
  age: number | null;
  sex: string | null;
  heightCm: number | null;
  weightKg: number | null;
}

function buildPrompts(q: Questionnaire, user: UserContext) {
  const allowed = allowedEquipment(q.equipment);
  const library = EXERCISE_LIBRARY.filter((e) => allowed.has(e.equipment));
  const libraryText = library
    .map((e) => `${e.id} | ${e.name} | ${e.type.toLowerCase()} | ${e.primaryMuscle} | ${e.equipment}`)
    .join("\n");

  const profile = [
    `Name: ${user.name}`,
    user.age ? `Age: ${user.age}` : null,
    user.sex ? `Sex: ${user.sex.toLowerCase()}` : null,
    user.heightCm ? `Height: ${Math.round(user.heightCm)} cm` : null,
    user.weightKg ? `Weight: ${Math.round(user.weightKg)} kg` : null,
  ]
    .filter(Boolean)
    .join("\n");

  const request = [
    `Goal: ${q.goal.replace("_", " ").toLowerCase()}`,
    `Experience: ${q.experience.toLowerCase()}`,
    `Training days per week: ${q.daysPerWeek}`,
    `Session length: about ${q.sessionMinutes} minutes`,
    `Equipment: ${q.equipment.replace("_", " ").toLowerCase()}`,
    `Focus muscle groups: ${q.focusMuscles.length ? q.focusMuscles.join(", ") : "none in particular"}`,
    `Preferred days: ${q.preferredWeekdays.length ? q.preferredWeekdays.map((d) => WEEKDAY_NAMES[d]).join(", ") : "no preference"}`,
    q.notes ? `Other notes from the person (injuries, preferences): ${q.notes}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  return { library, libraryText, profile, request };
}

/** Pull the first JSON object out of a model reply (tolerates code fences and chatter). */
function extractJson(text: string): unknown {
  const cleaned = text.replace(/```(?:json)?/g, "");
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end <= start) throw new UnusablePlan("no JSON object in the reply");
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    throw new UnusablePlan("the reply is not valid JSON (possibly cut off)");
  }
}

/** Read a plan out of a model reply, tolerating loose types. Exercises that aren't in the library are dropped. */
function readPlan(text: string, knownIds: Set<string>): LoosePlan {
  const parsed = looseSchema.safeParse(extractJson(text));
  if (!parsed.success) throw new UnusablePlan("the plan is in the wrong shape");
  return {
    ...parsed.data,
    days: parsed.data.days.map((d) => ({ ...d, exercises: d.exercises.filter((e) => knownIds.has(e.exerciseId)) })),
  };
}

/** Clamp numbers, trim strings and fix weekdays on whatever the model returned. */
function sanitizeDraft(out: LoosePlan, q: Questionnaire): PlanDraft {
  const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(n)));
  const days = out.days
    .map((d) => ({
      name: (d.name || "Workout").slice(0, 60),
      weekday: d.weekday != null && d.weekday >= 0 && d.weekday <= 6 ? d.weekday : null,
      notes: (d.notes ?? "").slice(0, 1000),
      exercises: d.exercises.slice(0, 30).map((e) => ({
        exerciseId: e.exerciseId,
        sets: clamp(e.sets, 1, 20),
        reps: (e.reps || "10").slice(0, 20),
        restSec: clamp(e.restSec, 0, 900),
        durationSec: e.durationSec && e.durationSec > 0 ? clamp(e.durationSec, 1, 6 * 3600) : null,
        distanceKm: e.distanceKm && e.distanceKm > 0 ? Math.min(e.distanceKm, 500) : null,
        notes: (e.notes ?? "").slice(0, 500),
      })),
    }))
    .filter((d) => d.exercises.length > 0)
    // Any days beyond what the person asked for are left out.
    .slice(0, q.daysPerWeek);
  if (days.length === 0) throw new UnusablePlan("the plan has no usable exercises");
  // Too few days is not the plan that was asked for: let the next provider, or the rule-based
  // generator, have a go instead of handing over a shorter week without a word.
  if (days.length < q.daysPerWeek) throw new UnusablePlan(`the plan has ${days.length} usable days, ${q.daysPerWeek} were asked for`);

  // Fill in any missing or duplicate weekdays with a sensible default schedule.
  const weekdays = days.map((d) => d.weekday);
  const picked = weekdays.filter((w): w is number => w !== null);
  if (new Set(picked).size !== picked.length || weekdays.some((w) => w === null)) {
    const fallback = assignWeekdays(days.length, q.preferredWeekdays);
    days.forEach((d, i) => (d.weekday = fallback[i]));
  }

  return {
    name: (out.name || "My AI Plan").slice(0, 80),
    description: (out.description ?? "").slice(0, 2000),
    goal: q.goal,
    source: "AI",
    days,
  };
}

/**
 * Ask the AI for a plan. Uses the given providers (see providersForRequest), or the built-in ones.
 * Resolves with the provider that actually wrote the plan.
 */
export async function generatePlanWithAI(
  q: Questionnaire,
  user: UserContext,
  providers?: Provider[],
): Promise<{ draft: PlanDraft; provider: Provider }> {
  const { library, libraryText, profile, request } = buildPrompts(q, user);
  const ids = library.map((e) => e.id) as [string, ...string[]];
  const knownIds = new Set<string>(ids);
  const schema = buildSchema(ids, q.daysPerWeek);
  const libraryBlock = `Exercise library (id | name | type | primary muscle | equipment):\n${libraryText}`;
  const userMessage = `Profile:\n${profile}\n\nWhat they asked for:\n${request}\n\nCreate their weekly plan.`;

  const viaClaude = async (p: AnthropicProvider, deadline: number): Promise<LoosePlan> => {
    const params = {
      model: p.model,
      max_tokens: 16000,
      system: [
        { type: "text" as const, text: SYSTEM_PROMPT },
        { type: "text" as const, text: libraryBlock, cache_control: { type: "ephemeral" as const } },
      ],
      messages: [{ role: "user" as const, content: userMessage }],
    };
    // The schema still constrains what the model may write. Reading the reply is done with our own
    // lenient parser, because the SDK's strict one throws on a reply that was cut off or declined,
    // before stop_reason can be looked at.
    const parse = (content: string) => {
      try {
        return readPlan(content, knownIds);
      } catch {
        return null;
      }
    };
    const response = await viaSdk(p, "plan", deadline, async (client, limits) =>
      HAS_SERVER_FALLBACK.test(p.model)
        ? await client.beta.messages.parse(
            {
              ...params,
              betas: [FALLBACK_BETA],
              fallbacks: "default",
              output_config: { effort: "medium", format: { ...betaZodOutputFormat(schema), parse } },
            },
            limits,
          )
        : await client.messages.parse({ ...params, output_config: { effort: "medium", format: { ...zodOutputFormat(schema), parse } } }, limits),
    );
    if (response.stop_reason === "refusal") throw new UnusablePlan("the model declined to create this plan");
    if (response.stop_reason === "max_tokens") throw new UnusablePlan("the reply was cut off at max_tokens");
    if (!response.parsed_output) throw new UnusablePlan("no readable plan in the reply");
    return response.parsed_output;
  };

  // Open models: ask for JSON, then validate + repair hard.
  const viaOpenModel = async (p: OpenAiProvider, deadline: number): Promise<LoosePlan> => {
    const system = [
      SYSTEM_PROMPT,
      `\n${libraryBlock}`,
      `\nRespond with ONLY a single JSON object, no markdown and no commentary, shaped exactly like:
{"name": string, "description": string, "days": [{"name": string, "weekday": number|null, "notes": string, "exercises": [{"exerciseId": string, "sets": number, "reps": string, "restSec": number, "durationSec": number|null, "distanceKm": number|null, "notes": string}]}]}
Every exerciseId must be copied exactly from the library above. Create exactly ${q.daysPerWeek} days.`,
    ].join("\n");
    const raw = await openaiChat(p, [{ role: "system", content: system }, { role: "user", content: userMessage }], {
      what: "plan",
      maxTokens: 8000,
      deadline,
      jsonSchema: z.toJSONSchema(schema) as Record<string, unknown>,
    });
    return readPlan(raw, knownIds);
  };

  const { value, provider } = await firstSuccessful(providers ?? (await resolveAppProviders()), "plan", async (p, deadline) => {
    try {
      return sanitizeDraft(p.kind === "anthropic" ? await viaClaude(p, deadline) : await viaOpenModel(p, deadline), q);
    } catch (e) {
      throw e instanceof UnusablePlan ? fail(p, "plan", "ai_bad_output", e.message) : e;
    }
  });
  return { draft: value, provider };
}

// ---------------------------------------------------------------------------
// Coach chat
// ---------------------------------------------------------------------------

const COACH_SYSTEM = `You are the friendly in-app coach of a workout tracking app. You help with training questions: technique, how to progress, substituting exercises, motivation, simple nutrition basics, recovery and soreness.

Rules:
- Be concise: a few short sentences or a short list. This is a phone chat, not an essay.
- Use the person's profile and plan below to personalize advice, and use their preferred units.
- You can suggest edits to their plan, but tell them to make changes in the Plans tab (you can't edit it yourself).
- No medical diagnoses. For pain (not normal soreness), injuries or health conditions, advise seeing a professional.
- Stay on fitness topics; politely steer other topics back to training.`;

const REFUSAL_REPLY = "Sorry, I can't help with that one. Anything else about your training?";

type CoachMessage = { role: "user" | "assistant"; content: string };

/** How many of the most recent messages the model is shown. Bounds the size of the prompt. */
export const COACH_HISTORY = 20;

/**
 * The end of the conversation, starting at something the person said. Cutting an alternating
 * history to an even length would open it with a coach reply, and Claude refuses a conversation
 * that doesn't start with the user.
 */
function recentTurns(messages: CoachMessage[]): CoachMessage[] {
  let recent = messages.slice(-COACH_HISTORY);
  while (recent[0]?.role === "assistant") recent = recent.slice(1);
  return recent;
}

async function claudeChat(p: AnthropicProvider, system: string, messages: CoachMessage[], deadline: number): Promise<string> {
  // Thinking is always on for current models and counts against max_tokens, so leave it room.
  const params = { model: p.model, max_tokens: 4096, output_config: { effort: "low" as const }, system, messages };
  const response = await viaSdk(p, "chat", deadline, async (client, limits) =>
    HAS_SERVER_FALLBACK.test(p.model)
      ? await client.beta.messages.create({ ...params, betas: [FALLBACK_BETA], fallbacks: "default" }, limits)
      : await client.messages.create(params, limits),
  );
  if (response.stop_reason === "refusal") return REFUSAL_REPLY;
  let text = "";
  for (const block of response.content) {
    if (block.type === "text") text += block.text;
  }
  text = text.trim();
  // Typically stop_reason "max_tokens": the budget went on thinking and no answer was written.
  if (!text) throw fail(p, "chat", "ai_bad_output", `no text in the reply (stop_reason ${response.stop_reason ?? "unknown"})`);
  return text;
}

/**
 * Answer a coach chat. Uses the given providers (see providersForRequest), or the built-in ones.
 * Resolves with the provider that actually answered.
 */
export async function coachChat(
  context: string,
  messages: CoachMessage[],
  providers?: Provider[],
): Promise<{ reply: string; provider: Provider }> {
  const system = `${COACH_SYSTEM}\n\n${context}`;
  const turns = recentTurns(messages);
  if (turns.length === 0) throw new AiError("ai_bad_request", "There is no question for the coach to answer.");
  const { value, provider } = await firstSuccessful(providers ?? (await resolveAppProviders()), "chat", (p, deadline) =>
    p.kind === "anthropic"
      ? claudeChat(p, system, turns, deadline)
      : openaiChat(p, [{ role: "system", content: system }, ...turns], { what: "chat", maxTokens: 2048, deadline }),
  );
  return { reply: value, provider };
}

// ---------------------------------------------------------------------------
// Checking a linked account
// ---------------------------------------------------------------------------

const VERIFY_PROMPT = "Reply with the single word: ready";

/** Make one minimal real request to prove the account works for chat. Throws an AiError when it doesn't. */
export async function verifyProvider(provider: Provider): Promise<void> {
  await firstSuccessful([provider], "verify", async (p, deadline) => {
    if (p.kind === "anthropic") {
      // Any HTTP 200 counts: with thinking on, 64 tokens may not leave room for visible text.
      // No retry and a short time limit, because someone is waiting on a form for this one request.
      await viaSdk(p, "verify", deadline, (client, limits) =>
        client.messages.create(
          { model: p.model, max_tokens: 64, output_config: { effort: "low" }, messages: [{ role: "user", content: VERIFY_PROMPT }] },
          { ...limits, maxRetries: 0 },
        ),
      );
    } else {
      await openaiChat(p, [{ role: "user", content: VERIFY_PROMPT }], { what: "verify", maxTokens: 256, deadline, allowEmpty: true });
    }
  });
}
