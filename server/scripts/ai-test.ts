// Black-box checks of the AI provider contract: npm run test:ai
//
// Covers linked accounts (X-AI-Provider / X-AI-Key), the built-in fallback chain, the error mapping,
// the thinking-model fixes and the per-user rate limits. Written from the spec, not from the code.
// The real app runs in this process against mock providers on throwaway local ports, so no real
// provider is called and no real key is needed. Users are created in the LOCAL database only and
// deleted at the end.
//
//   AI_TEST_VERBOSE=1         also print everything the server logs
//   AI_TEST_SKIP_TIMEOUT=1    skip the one case that has to sit through the app's 30 s verify timeout
//   AI_TEST_ONLY=plans,claude run only the groups whose name contains one of these words
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { inspect } from "node:util";

type Json = any; // bodies and mock payloads are untyped on purpose: this file only knows the HTTP contract

// The server's console output is captured further down, so keep the real printers for this report.
const out = console.log.bind(console);
const outErr = console.error.bind(console);

// ---------------------------------------------------------------------------------------------
// Safety: this script creates and deletes users, so it only ever runs against a local database.
// ---------------------------------------------------------------------------------------------
function databaseHost(): string {
  try {
    return new URL(process.env.DATABASE_URL ?? "").hostname;
  } catch {
    return "";
  }
}

function requireLocalDatabase(when: string) {
  const host = databaseHost();
  if (host === "localhost" || host === "127.0.0.1") return;
  outErr(`Refusing to run (${when}): DATABASE_URL must point at localhost or 127.0.0.1, but ${host ? `its host is "${host}"` : "it is missing or unreadable"}.`);
  outErr("This script registers and deletes users, so it only runs against the local Docker database (npm run db:start).");
  process.exit(1);
}
requireLocalDatabase("before starting");

// ---------------------------------------------------------------------------------------------
// Reporting. Every check prints one line; failures are collected so one run shows all of them.
// ---------------------------------------------------------------------------------------------
const VERBOSE = process.env.AI_TEST_VERBOSE === "1";
const SKIP_TIMEOUT = process.env.AI_TEST_SKIP_TIMEOUT === "1";
const ONLY = (process.env.AI_TEST_ONLY ?? "").split(",").map((part) => part.trim()).filter(Boolean);
const startedAt = Date.now();
let checks = 0;
let inGroup = "setup";
const failures: { group: string; msg: string }[] = [];
const skippedCases: string[] = [];
let skippedGroups = 0;

// Everything the server prints is captured: the report stays readable, a failed check can show what
// the server said about it, and the last group can prove that no key was ever logged.
const serverLog: { level: string; text: string }[] = [];
let logMark = 0;
let logShown = true;
for (const level of ["log", "info", "warn", "error", "debug"] as const) {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    serverLog.push({ level, text: args.map((a) => (typeof a === "string" ? a : inspect(a, { depth: 6, breakLength: Infinity }))).join(" ") });
    if (VERBOSE) original(...args);
  };
}

type Detail = string | false | null | undefined;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const clip = (text: string, max = 400) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max)}… (${line.length} chars)` : line;
};

// Every key this file sends starts like this, so one pattern finds a leak anywhere.
const FAKE_KEY = /sk-(?:ant-)?test-/;
/** Hides anything credential-shaped before it is printed, except the fake keys defined in this file. */
const safe = (text: string) =>
  text.replace(/Bearer\s+[^\s"',;]+|eyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]+|(?:sk-|gsk_|AIza)[\w*.-]{6,}/g, (found) => (FAKE_KEY.test(found) ? found : "[hidden]"));
const show = (value: unknown) => clip(safe(JSON.stringify(value) ?? String(value)));

function parseJson(text: string): Json {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** True when everything the spec lists is there with the right value; extra fields are allowed. */
function matches(actual: unknown, expected: unknown): boolean {
  if (expected === null || typeof expected !== "object") return actual === expected;
  if (actual === null || typeof actual !== "object") return false;
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length && expected.every((item, i) => matches(actual[i], item));
  }
  return Object.entries(expected).every(([key, value]) => matches((actual as Record<string, unknown>)[key], value));
}
const equal = (a: unknown, b: unknown) => matches(a, b) && matches(b, a);

function check(cond: unknown, msg: string, ...detail: Detail[]): boolean {
  checks++;
  if (cond) {
    out("  ✓ " + msg);
    return true;
  }
  out("  ✗ " + msg);
  for (const line of detail) if (line) out("      " + line);
  // What the server logged while handling the last request is usually the real reason.
  if (!logShown) {
    for (const entry of serverLog.slice(logMark).slice(-6)) out(`      server ${entry.level}: ${clip(safe(entry.text), 300)}`);
    logShown = true;
  }
  failures.push({ group: inGroup, msg });
  return false;
}

// ---------------------------------------------------------------------------------------------
// The contract, copied from the spec (sections 2 and 3).
// ---------------------------------------------------------------------------------------------
const MSG = {
  badProvider: "Unknown AI provider.",
  badKey: "That API key doesn't look right. Check it in Profile > AI coach.",
  nothingToVerify: "No AI account to check.",
  verifyLimit: "Too many attempts. Try again in a few minutes.",
  chatLimit: "You're sending messages very fast. Give it a minute.",
  notConfigured: "The AI coach isn't set up yet. You can link your own AI account in Profile > AI coach.",
  planNoAi: "AI isn't available right now, so we built a plan with our standard generator. You can link your own AI account in Profile > AI coach.",
  planInstead: " We built a plan with our standard generator instead.",
  planLimit: "You've generated a lot of AI plans in the last hour, so we built this one with our standard generator.",
  noQuestion: "Type a question for the coach first.",
  longQuestion: "That message is too long. Keep it under 4000 characters.",
  dailyPerson: "You've reached today's limit for the free AI coach. Try again tomorrow, or link your own AI account in Profile > AI coach.",
  dailyEveryone: "The free AI coach has reached its limit for today. Try again tomorrow, or link your own AI account in Profile > AI coach.",
  planDaily: "The free AI coach has reached its limit for today, so we built this plan with our standard generator. You can link your own AI account in Profile > AI coach.",
};

type Code = "ai_auth" | "ai_billing" | "ai_rate_limit" | "ai_model" | "ai_bad_request" | "ai_timeout" | "ai_unavailable" | "ai_bad_output";
const HTTP_STATUS: Record<Code, number> = {
  ai_auth: 400, ai_billing: 400, ai_rate_limit: 429, ai_model: 400, ai_bad_request: 400, ai_timeout: 502, ai_unavailable: 502, ai_bad_output: 502,
};

/** The 2.7 table: what the user reads for each code, for their own account or for the built-in coach. */
function friendly(code: Code, source: "user" | "app", name: string): string {
  const own: Record<Code, string> = {
    ai_auth: `${name} rejected your API key. Check it in Profile > AI coach.`,
    ai_billing: `Your ${name} account is out of credit or has no billing set up.`,
    ai_rate_limit: `Your ${name} account is being rate limited. Wait a minute and try again.`,
    ai_model: `Your ${name} account can't use the model this app needs.`,
    ai_bad_request: `${name} couldn't process that request.`,
    ai_timeout: `${name} took too long to answer. Try again.`,
    ai_unavailable: `${name} is having problems right now. Try again in a moment.`,
    ai_bad_output: `${name} returned an answer we couldn't use. Try again.`,
  };
  const builtIn: Partial<Record<Code, string>> = {
    ai_auth: "The built-in AI coach isn't configured correctly. Try again later.",
    ai_billing: "The built-in AI coach has run out of quota. Try again later, or link your own AI account in Profile > AI coach.",
    ai_rate_limit: "The free AI coach is busy right now. Try again in a minute, or link your own AI account in Profile > AI coach.",
    ai_model: "The built-in AI coach isn't configured correctly. Try again later.",
  };
  return source === "app" ? (builtIn[code] ?? own[code]) : own[code];
}

const CLAUDE = "Claude (claude-opus-5-5)";
const OPENAI = "OpenAI (gpt-test-mini)"; // the default OpenAI model is still a placeholder, so the tests set LINKED_OPENAI_MODEL
const GEMINI = "Gemini (gemini-4-hydrogen)";
const GROQ = "Groq (openai/gpt-oss-120b)";
const OPENROUTER = "OpenRouter (openrouter/free)";
const CUSTOM = "Custom (custom-test-model)";

// 3.1: the linkable providers, in the order the status endpoint has to list them.
const LINKED = [
  { id: "anthropic", name: "Claude", label: CLAUDE, key: "sk-ant-test-ok", model: "claude-opus-5-5", param: "max_tokens" },
  { id: "openai", name: "OpenAI", label: OPENAI, key: "sk-test-ok", model: "gpt-test-mini", param: "max_completion_tokens" },
  { id: "gemini", name: "Gemini", label: GEMINI, key: "sk-test-ok", model: "gemini-4-hydrogen", param: "max_tokens" },
  { id: "groq", name: "Groq", label: GROQ, key: "sk-test-ok", model: "openai/gpt-oss-120b", param: "max_tokens" },
  { id: "openrouter", name: "OpenRouter", label: OPENROUTER, key: "sk-test-ok", model: "openrouter/free", param: "max_tokens" },
] as const;
const LINKABLE = LINKED.map(({ id, name }) => ({ id, name }));
const NAME: Record<string, string> = Object.fromEntries(LINKED.map((p) => [p.id, p.name]));

// Pieces of the mocks' error bodies (and of a thinking block). None of them may ever reach the client.
const UPSTREAM_TEXT = [
  "mock-upstream", "Incorrect API key provided", "invalid_api_key", "exceeded your current quota", "insufficient_quota", "Rate limit reached",
  "rate_limit_exceeded", "Unsupported parameter", "structured output is unavailable", "does not support thinking", "Unrecognized request argument",
  "authentication_error", "invalid x-api-key", "credit balance", "rate_limit_error", "req_mock", "org-mock", "<think>", "secret plan",
  "decommissioned", "not a valid model",
];

// ---------------------------------------------------------------------------------------------
// Mock providers. Behaviour is chosen by the key the app sends, so one mock serves every case.
// ---------------------------------------------------------------------------------------------
interface Seen {
  mock: "openai" | "anthropic" | "ollama";
  route: string; // which base URL was hit: openai, gemini, groq, openrouter, custom, ollama or anthropic
  headers: IncomingHttpHeaders;
  key: string; // the credential the provider received ("" when none)
  body: Json;
  plan: boolean;
  answered: number; // HTTP status the mock answered with, 0 while it stays silent
}
const seen: Seen[] = [];
const mockProblems: string[] = []; // signs that the harness, not the app, got in the way
let upstreamBudget = 0;
let planDays: number | null = null; // how many days the current test asked for
let claudeAppMode = "ok"; // what the built-in Claude key does right now (see CLAUDE_APP_KEY)
let library: { id: string; cardio: boolean }[] = [];

const APP_KEY = "sk-test-ok-app"; // the built-in (server-side) key for the OpenAI-compatible mock
const HANG_KEY = "sk-test-hang";
// Never answers either. Unlike HANG_KEY it is not used by the long-running timeout case, so its calls show up in a case's own provider calls.
const STALL_KEY = "sk-test-stall";
const CLAUDE_STALL_KEY = "sk-ant-test-stall";
// The app's shared Claude client may keep the key it saw when it was created, so every built-in
// Claude case uses this one key and switches the mock's behaviour with claudeAppMode instead.
const CLAUDE_APP_KEY = "sk-ant-test-app";
const SERVER_AUTH_TOKEN = "sk-ant-test-server-token";
const UNKNOWN_EXERCISE = "mock-exercise-that-does-not-exist";
// Key-shaped strings a provider might repeat in an error body. 2.7: the server redacts them before it logs the body.
const KEY_SHAPED = {
  "Bearer token": "mockbearer0123456789abcdef0123456789",
  "gsk_ key": "gsk_mock0123456789abcdef0123456789abcdef0123",
  "AIza key": "AIzaMock0123456789abcdef0123456789abcde",
};
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

const note = (problem: string) => {
  if (!mockProblems.includes(problem)) mockProblems.push(problem);
};

/** Message content as text: a string, or an array of parts with text. */
const textOf = (content: Json): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((part: Json) => (typeof part === "string" ? part : String(part?.text ?? ""))).join("\n") : "";
const bearerOf = (headers: IncomingHttpHeaders) => /^Bearer\s+(.+)$/i.exec(String(headers.authorization ?? ""))?.[1]?.trim() ?? "";
const tokenLimit = (body: Json): unknown => body?.max_completion_tokens ?? body?.max_tokens;
const tokenParam = (body: Json) => ["max_tokens", "max_completion_tokens"].filter((name) => body?.[name] !== undefined).join("+") || "no token limit";
const formatOf = (q: Seen) => String(q.body?.response_format?.type ?? "none");

/**
 * Exercise ids found in the prompt's library text, strength exercises first. The prompt's layout is
 * not part of the contract, so this looks for the ids of the real library (GET /exercises) in it.
 */
function libraryIdsIn(prompt: string): string[] {
  const known = new Map(library.map((e) => [e.id, e]));
  const found = new Set<string>();
  for (const [token] of prompt.matchAll(/[a-z0-9]+(?:-[a-z0-9]+)*/g)) if (known.has(token)) found.add(token);
  const ids = [...found];
  const strength = ids.filter((id) => !known.get(id)?.cardio);
  return strength.length >= 4 ? strength : ids;
}

/** The Anthropic SDK moves the constraints the API cannot enforce into the description, as "{minimum: 0, maximum: 6}". */
function describedConstraints(description: unknown): Json {
  const found: Json = {};
  if (typeof description !== "string") return found;
  for (const key of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minLength", "maxLength", "minItems", "maxItems"]) {
    const m = new RegExp(`\\b${key}: (-?\\d+(?:\\.\\d+)?)`).exec(description);
    if (m) found[key] = Number(m[1]);
  }
  const options = /\benum: (\[[^\]]*\])/.exec(description);
  if (options) found.enum = parseJson(options[1]);
  return found;
}

const jsonTypeOf = (value: Json): string => (value == null ? "null" : Array.isArray(value) ? "array" : typeof value);
const typeFits = (type: string, value: Json) => type === jsonTypeOf(value) || (type === "integer" && typeof value === "number");
const resolveRef = (ref: string, root: Json): Json =>
  ref.replace(/^#\/?/, "").split("/").filter(Boolean).reduce((node: Json, part: string) => node?.[part], root);

/**
 * Shapes a value to a JSON schema the way a model with structured output does: required fields are
 * filled in, unknown ones dropped, numbers kept in range. Without it a schema the mock did not
 * expect would turn a correct app into a failed test.
 */
function fit(value: Json, schema: Json, root: Json, key = ""): Json {
  if (!schema || typeof schema !== "object") return value ?? null;
  if (typeof schema.$ref === "string") return fit(value, resolveRef(schema.$ref, root), root, key);
  const options: Json = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(options)) {
    const resolved: Json[] = options.map((o: Json) => (typeof o?.$ref === "string" ? resolveRef(o.$ref, root) : o));
    if (value == null && resolved.some((o) => o?.type === "null")) return null;
    const real = resolved.filter((o) => o?.type !== "null");
    return fit(value, real.find((o) => typeFits(String(o?.type), value)) ?? real[0] ?? resolved[0], root, key);
  }
  const s: Json = { ...describedConstraints(schema.description), ...schema };
  if ("const" in s) return s.const;
  const types: string[] = Array.isArray(s.type) ? s.type : typeof s.type === "string" ? [s.type] : [];
  if (value == null && types.includes("null")) return null;
  const real = types.filter((t) => t !== "null");
  const type = real.find((t) => typeFits(t, value)) ?? real[0] ?? (s.properties ? "object" : s.items ? "array" : undefined);
  switch (type) {
    case "object": {
      const from: Json = value && typeof value === "object" && !Array.isArray(value) ? value : {};
      const props: Record<string, Json> = s.properties ?? {};
      const required: string[] = Array.isArray(s.required) ? s.required : [];
      const result: Json = {};
      for (const [name, sub] of Object.entries(props)) {
        if (name in from) result[name] = fit(from[name], sub, root, name);
        else if (required.includes(name)) result[name] = fit(undefined, sub, root, name);
      }
      if (s.additionalProperties !== false) for (const name of Object.keys(from)) if (!(name in props)) result[name] = from[name];
      return result;
    }
    case "array": {
      let items: Json[] = Array.isArray(value) ? value.map((item: Json) => fit(item, s.items, root, key)) : [];
      while (items.length < Number(s.minItems ?? 0)) items.push(fit(items.length ? structuredClone(items[items.length - 1]) : undefined, s.items, root, key));
      if (typeof s.maxItems === "number") items = items.slice(0, s.maxItems);
      return items;
    }
    case "string": {
      let text = typeof value === "string" ? value : typeof value === "number" ? String(value) : /exercise/i.test(key) ? (library[0]?.id ?? "mock") : /reps/i.test(key) ? "10" : "Mock";
      if (Array.isArray(s.enum) && s.enum.length && !s.enum.includes(text)) text = String(s.enum[0]);
      if (typeof s.minLength === "number" && text.length < s.minLength) text = text.padEnd(s.minLength, ".");
      if (typeof s.maxLength === "number") text = text.slice(0, s.maxLength);
      return text;
    }
    case "integer":
    case "number": {
      const given = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
      let n: number = typeof given === "number" && Number.isFinite(given) ? given : /sets/i.test(key) ? 3 : /rest/i.test(key) ? 60 : 1;
      const min = s.minimum ?? (typeof s.exclusiveMinimum === "number" ? s.exclusiveMinimum + 1 : undefined);
      const max = s.maximum ?? (typeof s.exclusiveMaximum === "number" ? s.exclusiveMaximum - 1 : undefined);
      if (typeof min === "number" && n < min) n = min;
      if (typeof max === "number" && n > max) n = max;
      if (Array.isArray(s.enum) && s.enum.length && !s.enum.includes(n)) n = s.enum[0];
      return type === "integer" ? Math.round(n) : n;
    }
    case "boolean":
      return typeof value === "boolean" ? value : false;
    case "null":
      return null;
    default:
      return value ?? null;
  }
}

interface Prompt {
  body: Json;
  plan: boolean; // the system text contains "Exercise library"
  system: string;
}

/**
 * A valid plan: exercise ids come from the library text in the prompt, the day count from the request
 * (generate() passes it on, because how the prompt words it is not part of the contract either).
 */
interface PlanQuirks {
  unknownExercise?: boolean;
  /** More (or fewer) days than were asked for. */
  dayDelta?: number;
  /** Values left out or written as null, and rows that are not exercises at all. */
  oddRows?: boolean;
}

function mockPlan(c: Prompt, options: PlanQuirks = {}): Json {
  let ids = libraryIdsIn(c.system);
  if (ids.length === 0) {
    note("a plan prompt contained no exercise id the mock could recognise, so the mock plan used ids of its own");
    ids = library.length ? library.slice(0, 12).map((e) => e.id) : ["mock-missing-library"];
  }
  const days = Math.max(1, (planDays ?? 3) + (options.dayDelta ?? 0));
  const perDay = 4;
  const plan = {
    name: "Mock AI Plan",
    description: "Written by the mock model.",
    days: Array.from({ length: days }, (_, d) => ({
      name: `Mock Day ${d + 1}`,
      weekday: (d + 1) % 7,
      notes: "",
      exercises: Array.from({ length: perDay }, (_, i) => ({
        exerciseId: ids[(d * perDay + i) % ids.length], sets: 3, reps: "10", restSec: 60, durationSec: null, distanceKm: null, notes: "",
      })),
    })),
  };
  const schema = c.body?.response_format?.json_schema?.schema ?? c.body?.output_config?.format?.schema ?? c.body?.output_format?.schema;
  const fitted: Json = schema ? fit(plan, schema, schema) : plan;
  const firstDay = fitted?.days?.[0]?.exercises;
  if (options.unknownExercise) {
    if (Array.isArray(firstDay) && firstDay.length) firstDay.push({ ...firstDay[0], exerciseId: UNKNOWN_EXERCISE });
    else note("the mock could not add a made-up exercise to its plan, so the filtering check proved nothing");
  }
  if (options.oddRows) {
    if (Array.isArray(firstDay) && firstDay.length >= 2) {
      Object.assign(firstDay[0], { sets: null, reps: null, restSec: null });
      for (const field of ["sets", "reps", "restSec"]) delete firstDay[1][field];
      firstDay.push({ exerciseId: null, sets: 3, reps: "10" }, "rest day");
    } else note("the mock could not add odd rows to its plan, so the lenient-reading check proved nothing");
  }
  return fitted;
}

type Answer = "hang" | { status: number; json?: Json; text?: string };

/** POST <base>/chat/completions. `selector` is the bearer token, or "model:<name>" for Ollama, which has no key. */
function openAiAnswer(selector: string, c: Prompt): Answer {
  const { body } = c;
  const limit = Number(tokenLimit(body) ?? 0);
  const done = (content: Json, finish = "stop", extra: Json = {}): Answer => ({
    status: 200,
    json: {
      id: "chatcmpl-mock", object: "chat.completion", created: 1765000000, model: body?.model ?? "mock",
      choices: [{ index: 0, message: { role: "assistant", content, ...extra }, finish_reason: finish }],
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
    },
  });
  const fail = (status: number, error: Json): Answer => ({ status, json: { error } });
  const normal = (options: PlanQuirks = {}) => done(c.plan ? JSON.stringify(mockPlan(c, options)) : "Mock reply");
  const unsupported = (bad: string, good: string) =>
    fail(400, { message: `Unsupported parameter: '${bad}' is not supported with this model. Use '${good}' instead.`, type: "invalid_request_error", param: bad, code: "unsupported_parameter" });
  const thinking = { reasoning: "Let me think this through step by step before I answer." };

  if (selector.startsWith("sk-test-ok")) return normal();
  switch (selector) {
    // The behaviours the spec lists.
    case "sk-test-bad":
      return fail(401, { message: "Incorrect API key provided: sk-test-***bad.", type: "invalid_request_error", code: "invalid_api_key" });
    case "sk-test-quota":
      return fail(429, { message: "You exceeded your current quota, please check your plan and billing details.", type: "insufficient_quota", code: "insufficient_quota" });
    case "sk-test-rate":
      return fail(429, { message: "Rate limit reached for requests", type: "requests", code: "rate_limit_exceeded" });
    case "sk-test-down":
    case "model:mock-down":
      return fail(503, { message: "mock-upstream: the engine is overloaded right now", type: "server_error" });
    case "sk-test-newparam":
      return body?.max_tokens !== undefined ? unsupported("max_tokens", "max_completion_tokens") : normal();
    case "sk-test-oldparam":
      return body?.max_completion_tokens !== undefined ? unsupported("max_completion_tokens", "max_tokens") : normal();
    case "sk-test-think":
      return done("<think>secret plan</think>" + (c.plan ? JSON.stringify(mockPlan(c)) : "Visible answer"));
    case "sk-test-length":
      return limit < 4000 ? done("", "length", thinking) : done("Long answer");
    case "sk-test-noformat":
      return body?.response_format != null ? fail(501, { message: "structured output is unavailable" }) : normal();

    // Extra behaviours for the rest of the 2.7 table and of section 3.3.
    case "none": // a Custom provider without OPENAI_API_KEY sends the literal key "none"
    case "model:mock-llama":
      return normal();
    case "sk-test-noformat400":
      return body?.response_format != null ? fail(400, { message: "mock-upstream: response_format is not supported by this model", type: "invalid_request_error" }) : normal();
    case "sk-test-forbidden":
      return fail(403, { message: "mock-upstream: organization org-mock-4242 is not allowed to use this API", type: "permission_error" });
    case "sk-test-payment":
      return fail(402, { message: "mock-upstream: payment required, this account has no credits left", code: 402 });
    case "sk-test-nomodel":
      return fail(404, { message: "mock-upstream: the model does not exist or you do not have access to it", type: "invalid_request_error", code: "model_not_found" });
    case "sk-test-toolarge":
      return fail(413, { message: "mock-upstream: request too large for this model, reduce your message size", type: "tokens" });
    case "sk-test-badreq":
      return fail(400, { message: "mock-upstream: this request is not valid here", type: "invalid_request_error" });
    case "sk-test-408":
      return fail(408, { message: "mock-upstream: the request timed out upstream", type: "timeout" });
    case "sk-test-crash":
      return fail(500, {
        message: `mock-upstream: internal error, trace req_mock_7f3a (Authorization: Bearer ${KEY_SHAPED["Bearer token"]}, ${KEY_SHAPED["gsk_ key"]}, ${KEY_SHAPED["AIza key"]})`,
        type: "server_error",
      });
    case "sk-test-html":
      return { status: 200, text: "<html><body>mock-upstream: Bad Gateway</body></html>" };
    case "sk-test-empty":
      return done("", "length", thinking);
    case "sk-test-parts":
      return done([{ type: "text", text: "Part one." }, { type: "text", text: " Part two." }]);
    case "sk-test-openthink":
      return limit < 4000 ? done("<think>Still working out what to", "length") : done("<think>worked it out</think>Recovered answer");
    case "sk-test-noparam":
      return body?.max_tokens !== undefined ? unsupported("max_tokens", "max_completion_tokens") : unsupported("max_completion_tokens", "max_tokens");
    case "sk-test-unknownex":
      return normal({ unknownExercise: true });
    case "sk-test-garbage":
      return done(c.plan ? "I could not write a plan today, sorry." : "Mock reply");
    case HANG_KEY:
    case STALL_KEY:
      return "hang";
    // A model that was retired or never existed, answered with something other than a 404.
    case "sk-test-retired":
      return fail(400, { message: "mock-upstream: The model `mock-old` has been decommissioned and is no longer supported.", type: "invalid_request_error", code: "model_decommissioned" });
    case "sk-test-invalidmodel":
      return fail(400, { message: "mock-upstream: mock-old is not a valid model ID", code: 400 });
    case "sk-test-gone":
      return fail(410, { message: "mock-upstream: this model has been removed" });
    // Plans that don't follow the request.
    case "sk-test-fewdays":
      return normal({ dayDelta: -1 });
    case "sk-test-extradays":
      return normal({ dayDelta: 2 });
    case "sk-test-oddrows":
      return normal({ oddRows: true });
    case "model:mock-rejects-effort":
      return body?.reasoning_effort !== undefined ? fail(400, { message: "Unrecognized request argument supplied: reasoning_effort", type: "invalid_request_error" }) : normal();
    case "model:mock-no-thinking":
      return body?.reasoning_effort !== undefined ? fail(400, { message: '"mock-no-thinking" does not support thinking', type: "invalid_request_error" }) : normal();
    default:
      return fail(401, { message: "mock-upstream: unknown credential", type: "invalid_request_error", code: "invalid_api_key" });
  }
}

/** POST /v1/messages, the Anthropic Messages API as the official SDK calls it. */
function claudeAnswer(key: string, c: Prompt): { status: number; json: Json; headers: Record<string, string> } {
  const mode = key === CLAUDE_APP_KEY ? claudeAppMode : key.startsWith("sk-ant-test-") ? key.slice("sk-ant-test-".length) : "unknown";
  const message = (content: Json[], stop = "end_turn") => ({
    status: 200,
    headers: { "request-id": "req_mock_011CSHoEeqs5C35K2UUqR7Fy" },
    json: {
      id: "msg_mock_01", type: "message", role: "assistant", model: c.body?.model ?? "mock", content,
      stop_reason: stop, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 6 },
    },
  });
  // retry-after-ms keeps the SDK's automatic retry of a 429 or 5xx to a few milliseconds instead of half a second.
  const error = (status: number, type: string, text: string) => ({
    status,
    headers: { "request-id": "req_mock_011CSHoEeqs5C35K2UUqR7Fy", ...(status === 429 || status >= 500 ? { "retry-after-ms": "20" } : {}) },
    json: { type: "error", error: { type, message: text } },
  });
  switch (mode) {
    // The behaviours the spec lists.
    case "ok":
      return message([{ type: "text", text: c.plan ? JSON.stringify(mockPlan(c)) : "Mock Claude reply" }]);
    case "bad":
      return error(401, "authentication_error", "invalid x-api-key");
    case "credit":
      return error(400, "invalid_request_error", "Your credit balance is too low to access the Anthropic API.");
    case "rate":
      return error(429, "rate_limit_error", "mock-upstream: this request would exceed your account's rate limit");
    // Extra behaviours for the rest of the mapping in section 3.4.
    case "forbidden":
      return error(403, "permission_error", "mock-upstream: this API key is not allowed to use that resource");
    case "nomodel":
      return error(404, "not_found_error", "mock-upstream: model not found");
    case "badreq":
      return error(400, "invalid_request_error", "mock-upstream: this request is not valid here");
    case "overloaded":
      return error(529, "overloaded_error", "mock-upstream: Overloaded");
    case "empty":
      return message([]);
    case "maxtokens":
      return message([{ type: "thinking", thinking: "mock-upstream: still thinking when the budget ran out", signature: "mock-signature" }], "max_tokens");
    case "refusal":
      return message([], "refusal");
    default:
      return error(401, "authentication_error", "mock-upstream: unknown credential");
  }
}

function readBody(q: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    q.on("data", (chunk: Buffer) => chunks.push(chunk));
    q.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    q.on("error", reject);
  });
}

function reply(s: ServerResponse, status: number, json: Json, headers: Record<string, string> = {}) {
  s.writeHead(status, { "content-type": "application/json", ...headers });
  s.end(JSON.stringify(json));
}

/** A runaway retry loop in the app would hammer the mocks forever, so every API request gets a budget. */
function tooMany(key: string): boolean {
  if (key === HANG_KEY || --upstreamBudget >= 0) return false;
  note("the app made more than 12 provider calls for a single API request; the mock answered 401 from then on");
  return true;
}

function startOpenAiMock(mock: "openai" | "ollama"): Server {
  return createServer(async (q, s) => {
    try {
      const { pathname } = new URL(q.url ?? "/", "http://mock.local");
      const raw = await readBody(q);
      if (mock === "ollama" && q.method === "GET" && pathname === "/api/tags") {
        // Ollama's model list, for the app's auto-detection: it only offers a model while a test configures one.
        const model = process.env.OLLAMA_MODEL;
        return reply(s, 200, { models: model ? [{ name: model, model }] : [] });
      }
      if (q.method !== "POST" || !pathname.endsWith("/chat/completions")) {
        return reply(s, 404, { error: { message: `mock-upstream: nothing at ${q.method} ${pathname}` } });
      }
      const body = parseJson(raw);
      const messages: Json[] = Array.isArray(body?.messages) ? body.messages : [];
      const system = messages.filter((m) => m?.role === "system" || m?.role === "developer").map((m) => textOf(m?.content)).join("\n");
      const record: Seen = {
        mock, route: mock === "ollama" ? "ollama" : (pathname.split("/")[1] ?? ""), headers: q.headers, key: bearerOf(q.headers),
        body, plan: /exercise library/i.test(system), answered: 0,
      };
      seen.push(record);
      const answer: Answer = tooMany(record.key)
        ? { status: 401, json: { error: { message: "mock-upstream: too many provider calls for one API request" } } }
        : openAiAnswer(mock === "ollama" ? `model:${body?.model}` : record.key, { body, plan: record.plan, system });
      if (answer === "hang") return; // stays silent: the app has to give up by itself
      record.answered = answer.status;
      if (answer.text !== undefined) {
        s.writeHead(answer.status, { "content-type": "text/html" });
        s.end(answer.text);
      } else reply(s, answer.status, answer.json);
    } catch (e) {
      note(`the ${mock} mock crashed: ${e instanceof Error ? e.message : String(e)}`);
      if (!s.headersSent) reply(s, 500, { error: { message: "mock-upstream: the mock itself crashed" } });
    }
  });
}

function startClaudeMock(): Server {
  return createServer(async (q, s) => {
    try {
      const { pathname } = new URL(q.url ?? "/", "http://mock.local");
      const raw = await readBody(q);
      if (q.method !== "POST" || pathname !== "/v1/messages") {
        return reply(s, 404, { type: "error", error: { type: "not_found_error", message: `mock-upstream: nothing at ${q.method} ${pathname}` } });
      }
      const body = parseJson(raw);
      // The spec says x-api-key, but SDK 1.6 sends the API key as "Authorization: Bearer". Accept both.
      const key = String(q.headers["x-api-key"] ?? "") || bearerOf(q.headers);
      const system = textOf(body?.system);
      const record: Seen = { mock: "anthropic", route: "anthropic", headers: q.headers, key, body, plan: /exercise library/i.test(system), answered: 0 };
      seen.push(record);
      if (key === CLAUDE_STALL_KEY) return; // stays silent: the app has to give up by itself
      const answer = tooMany(key)
        ? { status: 401, headers: {}, json: { type: "error", error: { type: "authentication_error", message: "mock-upstream: too many provider calls for one API request" } } }
        : claudeAnswer(key, { body, plan: record.plan, system });
      record.answered = answer.status;
      if (body?.stream === true) note("the app asked Claude for a streamed answer; this mock only answers messages.create and messages.parse (3.4)");
      reply(s, answer.status, answer.json, answer.headers);
    } catch (e) {
      note(`the anthropic mock crashed: ${e instanceof Error ? e.message : String(e)}`);
      if (!s.headersSent) reply(s, 500, { type: "error", error: { type: "api_error", message: "mock-upstream: the mock itself crashed" } });
    }
  });
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A local address nothing listens on: "there is no Ollama here", and a provider that cannot be reached. */
async function unusedLocalUrl(): Promise<string> {
  const probe = createTcpServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

// ---------------------------------------------------------------------------------------------
// Talking to the app, and the expectations the cases are written with.
// ---------------------------------------------------------------------------------------------
interface ApiResult {
  status: number; // 0 when the app did not answer at all
  text: string;
  body: Json;
  upstream: Seen[]; // what the mock providers received because of this call
  ms: number;
}
interface CallOptions {
  as?: string | null; // whose session: defaults to the main throwaway user, null sends no Authorization
  ai?: readonly [provider: string, key: string]; // X-AI-Provider and X-AI-Key
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
}

let base = "";
let mainToken = "";
let calls = 0;
const audit = { unauthorized: [] as string[], leaks: [] as string[] };

/** What a response body must never contain: a key, or text that came from the provider. */
function leaksIn(text: string): string[] {
  const upstreamText = UPSTREAM_TEXT.find((piece) => text.includes(piece));
  return [FAKE_KEY.test(text) && "the body contains an API key", upstreamText !== undefined && `the body contains raw provider output ("${upstreamText}")`].filter(
    (problem): problem is string => typeof problem === "string",
  );
}

async function api(method: string, path: string, opts: CallOptions = {}): Promise<ApiResult> {
  const session = opts.as === undefined ? mainToken : opts.as;
  const headers: Record<string, string> = {
    ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
    ...(session ? { Authorization: `Bearer ${session}` } : {}),
    ...(opts.ai ? { "X-AI-Provider": opts.ai[0], "X-AI-Key": opts.ai[1] } : {}),
    ...opts.headers,
  };
  const mark = seen.length;
  upstreamBudget = 12;
  logMark = serverLog.length;
  logShown = false;
  const started = Date.now();
  let status = 0;
  let text = "";
  try {
    const res = await fetch(base + path, {
      method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined, signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
    });
    status = res.status;
    text = await res.text();
  } catch (e) {
    text = `(no response: ${e instanceof Error ? e.message : String(e)})`;
  }
  calls++;

  // Two rules hold for every response in the run, so they are checked here and reported at the end.
  const where = `${method} ${path}${headers["X-AI-Provider"] ? ` as ${headers["X-AI-Provider"]}` : ""} -> ${status}`;
  if (session && (status === 401 || status === 403)) audit.unauthorized.push(where);
  const sentKey = headers["X-AI-Key"] ?? "";
  for (const problem of leaksIn(text)) audit.leaks.push(`${where}: ${problem}`);
  if (sentKey.length >= 6 && !FAKE_KEY.test(sentKey) && text.includes(sentKey)) audit.leaks.push(`${where}: the body repeats the key that was sent`);

  return { status, text, body: parseJson(text), upstream: seen.slice(mark).filter((q) => q.key !== HANG_KEY), ms: Date.now() - started };
}

const nameKey = (key: string) => (key === "" ? "no credential" : /^sk-(ant-)?test-[\w-]+$/.test(key) || key === "none" ? key : "an unexpected credential");

function describeUpstream(requests: Seen[]): string {
  if (requests.length === 0) return "no provider was called";
  return requests
    .map((q) => {
      const parts = [`${q.route}[${nameKey(q.key)}]`, q.mock === "anthropic" ? `max_tokens=${q.body?.max_tokens}` : `${tokenParam(q.body)}=${tokenLimit(q.body)}`];
      if (q.body?.response_format) parts.push(`format=${formatOf(q)}`);
      return `${parts.join(" ")} -> ${q.answered || "no answer"}`;
    })
    .join("; ");
}

/** 2.7: what the user reads must not carry a status code, JSON or anything key-shaped. */
function messageProblems(message: unknown): string[] {
  if (typeof message !== "string" || !message) return ["there is no message"];
  const problems: string[] = [];
  if (/\b[1-5]\d\d\b/.test(message)) problems.push("the message contains what looks like an HTTP status code");
  if (/[{}[\]]|"\w+"\s*:/.test(message)) problems.push("the message contains JSON");
  if (/sk-|gsk_|AIza|Bearer /.test(message)) problems.push("the message contains something key-shaped");
  return problems;
}

/** Status and the listed body fields, compared with the spec. Extra fields in the body are fine. */
function expectBody(r: ApiResult, status: number, fields: Record<string, unknown>, label: string): boolean {
  const off = Object.keys(fields).filter((key) => !matches(r.body?.[key], fields[key]));
  if (r.status !== status) off.unshift("status");
  return check(
    off.length === 0, label,
    `expected: ${status} ${show(fields)}`,
    `actual:   ${r.status} ${clip(safe(r.text))}`,
    `differs in: ${off.join(", ")}`,
    `provider calls: ${describeUpstream(r.upstream)}`,
  );
}

/** An error answer: exact status, code and message, and nothing from the provider in the body. */
function expectError(r: ApiResult, status: number, code: string, error: string, label: string): boolean {
  const off = [r.status !== status && "status", r.body?.code !== code && "code", r.body?.error !== error && "message"].filter(Boolean);
  const problems = [...leaksIn(r.text), ...(r.body?.error === error ? messageProblems(error) : [])];
  return check(
    off.length === 0 && problems.length === 0, label,
    `expected: ${status} ${show({ error, code })}`,
    `actual:   ${r.status} ${clip(safe(r.text))}`,
    off.length > 0 && `differs in: ${off.join(", ")}`,
    ...problems,
    `provider calls: ${describeUpstream(r.upstream)}`,
  );
}

const expectAiError = (r: ApiResult, code: Code, source: "user" | "app", name: string, label: string) =>
  expectError(r, HTTP_STATUS[code], code, friendly(code, source, name), `${label} -> ${HTTP_STATUS[code]} ${code}`);

/** What the provider received. `find` returns every problem it sees; all of them are printed. */
function expectUpstream(r: ApiResult, label: string, find: (u: Seen[]) => Detail[]): boolean {
  const problems = find(r.upstream).filter(Boolean);
  return check(problems.length === 0, label, ...problems, `provider calls: ${describeUpstream(r.upstream)}`, `the API answered: ${r.status} ${clip(safe(r.text), 200)}`);
}

/**
 * POST /plans/generate always answers 200 { draft, notice }. `notice` null means "no fallback notice",
 * a string has to match exactly, undefined leaves it alone.
 */
function expectDraft(r: ApiResult, source: "AI" | "GENERATED", days: number, notice: string | null | undefined, label: string): boolean {
  const draft = r.body?.draft;
  const got = r.body?.notice;
  const known = new Set(library.map((e) => e.id));
  const ids: string[] = (draft?.days ?? []).flatMap((d: Json) => (d?.exercises ?? []).map((e: Json) => String(e?.exerciseId)));
  const strangers = known.size ? ids.filter((id) => !known.has(id)) : [];
  const problems: Detail[] = [
    r.status !== 200 && `status was ${r.status}: ${clip(safe(r.text), 200)}`,
    draft?.source !== source && `draft.source was ${show(draft?.source)}`,
    draft?.days?.length !== days && `the draft has ${show(draft?.days?.length)} days`,
    draft?.days?.some((d: Json) => !d?.exercises?.length) && "a day has no exercises",
    strangers.length > 0 && `exercise ids that are not in the library: ${strangers.slice(0, 3).join(", ")}`,
    notice === null && typeof got === "string" && /standard generator/i.test(got) && `unexpected fallback notice: ${show(got)}`,
    typeof notice === "string" && got !== notice && `notice was ${show(got)}`,
    ...(typeof notice === "string" && typeof got === "string" ? messageProblems(got).map((p) => p.replace("the message", "the notice")) : []),
    ...leaksIn(r.text),
  ].filter(Boolean);
  return check(
    problems.length === 0, label,
    `expected: 200 with draft.source "${source}", ${days} days and ${notice === null ? "no fallback notice" : notice === undefined ? "any notice" : `the notice ${show(notice)}`}`,
    ...problems,
    `provider calls: ${describeUpstream(r.upstream)}`,
  );
}

const CHAT = { messages: [{ role: "user", content: "How many rest days should I take?" }] };
const chat = (ai?: readonly [string, string], opts: CallOptions = {}) => api("POST", "/coach/chat", { body: CHAT, ...opts, ...(ai ? { ai } : {}) });

/** One plan request; tells the mock how many days were asked for, so its answer matches the request. */
function generate(days: number, opts: CallOptions & { useAI?: boolean } = {}) {
  planDays = days;
  const { useAI = true, ...rest } = opts;
  return api("POST", "/plans/generate", {
    ...rest, body: { goal: "BUILD_MUSCLE", daysPerWeek: days, equipment: "FULL_GYM", experience: "INTERMEDIATE", focusMuscles: [], sessionMinutes: 45, useAI },
  });
}

// ---------------------------------------------------------------------------------------------
// Environment. The app reads provider settings when a request arrives, so cases switch them here.
// ---------------------------------------------------------------------------------------------
const BASELINE: Record<string, string> = {}; // no built-in provider at all; filled in once the mocks listen
const env = (overrides: Record<string, string> = {}) => void Object.assign(process.env, BASELINE, overrides);

const PASSWORD = "password123";
const users: { email: string; token: string }[] = [];
const servers: Server[] = [];
let openAiUrl = "";
let ollamaUrl = "";
let deadUrl = "";
let timeoutCase: Promise<{ status: number; text: string; ms: number }> | null = null;

async function registerUser(label: string): Promise<string> {
  const email = `ai-test+${Date.now()}-${label}@example.com`;
  const reg = await api("POST", "/auth/register", { as: null, body: { email, password: PASSWORD, name: "AI Test" } });
  if (reg.status !== 201 || typeof reg.body?.token !== "string") throw new Error(`could not register ${email}: ${reg.status} ${clip(safe(reg.text), 200)}`);
  const token: string = reg.body.token;
  users.push({ email, token });
  // Same profile as the smoke test, so the coach has a normal onboarded user to talk about.
  await api("PUT", "/me", {
    as: token, body: { heightCm: 180, weightKg: 82, goal: "BUILD_MUSCLE", experience: "INTERMEDIATE", equipment: "FULL_GYM", daysPerWeek: 4, onboarded: true },
  });
  return token;
}

const wanted = (name: string) => ONLY.length === 0 || ONLY.some((part) => name.includes(part));

/** One named block of checks, started from "no built-in provider". A crash in it is reported and the run goes on. */
async function group(name: string, run: () => Promise<void>, always = false) {
  if (!always && !wanted(name)) {
    skippedGroups++;
    return;
  }
  inGroup = name;
  out(name);
  env();
  planDays = null;
  claudeAppMode = "ok";
  try {
    await run();
  } catch (e) {
    check(false, "the rest of this group did not run: the test hit an unexpected error", e instanceof Error ? String(e.stack ?? e.message).split("\n").slice(0, 4).join(" | ") : String(e));
  }
}

const TIMEOUT_GROUP = "timeout (2.7 ai_timeout)";

/**
 * The verify timeout is 30 s and cannot be shortened from outside, so this request is sent first and
 * collected at the end: the wait overlaps with every other case instead of adding to them.
 */
async function startTimeoutCase() {
  const started = Date.now();
  const pending = fetch(`${base}/coach/verify`, {
    method: "POST",
    headers: { Authorization: `Bearer ${mainToken}`, "X-AI-Provider": "openrouter", "X-AI-Key": HANG_KEY },
    signal: AbortSignal.timeout(50_000),
  }).then(
    async (res) => ({ status: res.status, text: await res.text(), ms: Date.now() - started }),
    (e: unknown) => ({ status: 0, text: `(no response: ${e instanceof Error ? e.message : String(e)})`, ms: Date.now() - started }),
  );
  timeoutCase = pending;
  // Wait until the provider has the request (or the app has answered already), so its record cannot
  // land in the middle of another case.
  let answered = false;
  void pending.then(() => (answered = true));
  for (let i = 0; i < 150 && !answered && !seen.some((q) => q.key === HANG_KEY); i++) await sleep(20);
}

// ---------------------------------------------------------------------------------------------
// The run.
// ---------------------------------------------------------------------------------------------
async function main() {
  const openAiMock = startOpenAiMock("openai");
  const ollamaMock = startOpenAiMock("ollama");
  const claudeMock = startClaudeMock();
  servers.push(openAiMock, ollamaMock, claudeMock);
  openAiUrl = await listen(openAiMock);
  ollamaUrl = await listen(ollamaMock);
  const claudeUrl = await listen(claudeMock);
  deadUrl = await unusedLocalUrl();

  // Empty strings, not deletions: dotenv leaves a variable alone once it is set, so nothing from
  // server/.env (real keys, a real endpoint) can slip in while the app loads. OLLAMA_URL points at
  // a port nothing listens on, so the Ollama running on this machine is never detected or called.
  Object.assign(BASELINE, {
    ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", ANTHROPIC_BASE_URL: claudeUrl, ANTHROPIC_MODEL: "",
    LINKED_ANTHROPIC_BASE_URL: claudeUrl,
    OPENAI_BASE_URL: "", OPENAI_MODEL: "", OPENAI_API_KEY: "",
    LINKED_OPENAI_BASE_URL: `${openAiUrl}/openai/v1`, LINKED_OPENAI_MODEL: "gpt-test-mini",
    GEMINI_API_KEY: "", GEMINI_BASE_URL: `${openAiUrl}/gemini/v1beta/openai`, GEMINI_MODEL: "",
    GROQ_API_KEY: "", GROQ_BASE_URL: `${openAiUrl}/groq/openai/v1`, GROQ_MODEL: "",
    OPENROUTER_API_KEY: "", OPENROUTER_BASE_URL: `${openAiUrl}/openrouter/api/v1`, OPENROUTER_MODEL: "",
    OLLAMA_URL: deadUrl, OLLAMA_MODEL: "",
    AI_RATE_LIMIT: "off", AI_DAILY_LIMIT: "", AI_DAILY_LIMIT_PER_PERSON: "",
    AI_CHAT_TIMEOUT_MS: "", AI_PLAN_TIMEOUT_MS: "", AI_VERIFY_TIMEOUT_MS: "",
  });
  const atImport: Record<string, string> = { ...BASELINE, ANTHROPIC_API_KEY: CLAUDE_APP_KEY }; // see CLAUDE_APP_KEY
  env(atImport);
  process.env.NODE_ENV = "test"; // app.ts turns its request log off in test mode

  const databaseUrl = process.env.DATABASE_URL;
  const { createApp } = await import("../src/app.js");
  // Loading the app may have loaded server/.env. Make sure it changed nothing before the first query.
  requireLocalDatabase("after loading the app");
  const changed = Object.keys(atImport).filter((key) => process.env[key] !== atImport[key]);
  if (process.env.DATABASE_URL !== databaseUrl || changed.length) {
    outErr(`Refusing to run: loading the app changed ${process.env.DATABASE_URL !== databaseUrl ? "DATABASE_URL" : changed.join(", ")}, so the test settings are not in force.`);
    process.exit(1);
  }
  env();

  const app = createApp();
  let appServer = createServer(app);
  base = await listen(appServer);
  if (base === deadUrl) {
    // The app landed on the one port that has to stay empty: move it.
    const moved = createServer(app);
    base = await listen(moved);
    await new Promise<void>((resolve) => appServer.close(() => resolve()));
    appServer = moved;
  }
  servers.push(appServer);

  out(`AI contract checks: app in this process, database at ${new URL(databaseUrl ?? "").host}, mock providers only`);
  out("setup");
  mainToken = await registerUser("main");
  check(true, "throwaway user registered in the local database");
  const exercises = await api("GET", "/exercises");
  library = (Array.isArray(exercises.body) ? exercises.body : [])
    .filter((e: Json) => typeof e?.id === "string")
    .map((e: Json) => ({ id: e.id as string, cardio: /cardio/i.test(`${e.primaryMuscle ?? ""} ${e.category ?? ""}`) }));
  check(library.length > 0, `exercise library loaded through the API (${library.length} exercises), for the mock model's plans`, `GET /exercises -> ${exercises.status} ${clip(safe(exercises.text), 200)}`);
  if (!SKIP_TIMEOUT && wanted(TIMEOUT_GROUP)) await startTimeoutCase();

  const custom = { OPENAI_BASE_URL: `${openAiUrl}/custom/v1`, OPENAI_MODEL: "custom-test-model" };
  const none = { available: false, provider: null };

  await group("status and health (2.3, 2.8)", async () => {
    let providerCalls = 0;
    const status = async (opts: CallOptions = {}) => {
      const r = await api("GET", "/coach/status", opts);
      providerCalls += r.upstream.length;
      return r;
    };

    let r = await status();
    expectBody(r, 200, { available: false, provider: null, source: null, app: none }, "nothing configured: not available, provider and source are null");
    expectBody(r, 200, { linkable: LINKABLE }, "lists the five linkable providers with their names, in order");

    env({ GROQ_API_KEY: APP_KEY });
    r = await status();
    expectBody(r, 200, { available: true, provider: GROQ, source: "app", app: { available: true, provider: GROQ }, linkable: LINKABLE }, `built-in provider: source "app", labelled "${GROQ}"`);

    env();
    r = await status({ ai: ["openai", "sk-test-ok"] });
    expectBody(r, 200, { available: true, provider: OPENAI, source: "user", app: none }, `user credential, no built-in provider: source "user", labelled "${OPENAI}", app unavailable`);

    env({ GROQ_API_KEY: APP_KEY });
    r = await status({ ai: ["anthropic", "sk-ant-test-ok"] });
    expectBody(r, 200, { available: true, provider: CLAUDE, source: "user", app: { available: true, provider: GROQ } }, "user credential next to a built-in provider: the user's provider answers, the built-in one stays under app");

    env();
    for (const p of LINKED) {
      r = await status({ ai: [p.id, p.key] });
      expectBody(r, 200, { available: true, provider: p.label, source: "user" }, `${p.id} key: labelled "${p.label}", source "user"`);
    }

    env({ GROQ_MODEL: "mock-groq-model", ANTHROPIC_MODEL: "claude-haiku-4-5" });
    r = await status({ ai: ["groq", "sk-test-ok"] });
    expectBody(r, 200, { provider: "Groq (mock-groq-model)" }, "GROQ_MODEL is read when the request arrives");
    r = await status({ ai: ["anthropic", "sk-ant-test-ok"] });
    expectBody(r, 200, { provider: "Claude (claude-haiku-4-5)" }, "ANTHROPIC_MODEL is read when the request arrives");

    // 3.1: the built-in providers in priority order. Each row drops the previous winner.
    const others = { GROQ_API_KEY: APP_KEY, GEMINI_API_KEY: APP_KEY, OPENROUTER_API_KEY: APP_KEY };
    const priority: [first: string, configured: string, vars: Record<string, string>][] = [
      [CLAUDE, "Claude, Custom, Groq, Gemini and OpenRouter", { ANTHROPIC_API_KEY: CLAUDE_APP_KEY, ...custom, ...others }],
      [CUSTOM, "Custom, Groq, Gemini and OpenRouter", { ...custom, ...others }],
      [GROQ, "Groq, Gemini and OpenRouter", others],
      [GEMINI, "Gemini and OpenRouter", { GEMINI_API_KEY: APP_KEY, OPENROUTER_API_KEY: APP_KEY }],
      [OPENROUTER, "OpenRouter alone", { OPENROUTER_API_KEY: APP_KEY }],
    ];
    for (const [first, configured, vars] of priority) {
      env(vars);
      r = await status();
      expectBody(r, 200, { available: true, provider: first, source: "app", app: { available: true, provider: first } }, `built-in priority: ${configured} configured -> "${first}" comes first`);
    }

    env({ OPENAI_BASE_URL: custom.OPENAI_BASE_URL });
    r = await status();
    expectBody(r, 200, { available: false, app: none }, "OPENAI_BASE_URL without OPENAI_MODEL is not a provider");
    env({ OPENAI_API_KEY: APP_KEY });
    r = await status();
    expectBody(r, 200, { available: false, app: none }, "OPENAI_API_KEY on its own is not a provider");

    check(providerCalls === 0, "status never calls a provider", `${providerCalls} provider calls were made by the status requests above`);

    env();
    r = await api("GET", "/health", { as: null });
    expectBody(r, 200, { ok: true, ai: false, provider: null }, "GET /health with nothing configured: { ok: true, ai: false, provider: null }");
    env({ GROQ_API_KEY: APP_KEY, GEMINI_API_KEY: APP_KEY });
    r = await api("GET", "/health", { as: null, ai: ["anthropic", "sk-ant-test-ok"] });
    expectBody(r, 200, { ok: true, ai: true, provider: GROQ }, "GET /health reports the first built-in provider only, whatever the credential headers say");
  });

  await group("credential headers (2.1)", async () => {
    env({ GROQ_API_KEY: APP_KEY }); // a healthy built-in provider must not rescue a bad credential
    const badProvider = (r: ApiResult, label: string) => expectError(r, 400, "ai_bad_provider", MSG.badProvider, `${label} -> 400 ai_bad_provider`);
    const badKey = (r: ApiResult, label: string) => expectError(r, 400, "ai_bad_key", MSG.badKey, `${label} -> 400 ai_bad_key`);
    const status = (opts: CallOptions) => api("GET", "/coach/status", opts);

    badProvider(await status({ ai: ["ollama", "sk-test-ok"] }), 'X-AI-Provider "ollama" (a provider, but not a linkable one)');
    badProvider(await status({ ai: ["chatgpt", "sk-test-ok"] }), 'X-AI-Provider "chatgpt"');
    badKey(await status({ headers: { "X-AI-Provider": "groq" } }), "provider without a key");
    badKey(await status({ ai: ["groq", ""] }), "empty key");
    badKey(await status({ ai: ["groq", "sk-1234"] }), "7 character key");
    badKey(await status({ ai: ["groq", "k".repeat(513)] }), "513 character key");
    badKey(await status({ ai: ["groq", "sk-test with space"] }), "key with a space in it");
    badKey(await status({ ai: ["groq", "sk-tést-0123456789"] }), "key with a character outside printable ASCII");
    expectBody(await status({ ai: ["groq", "sk-12345"] }), 200, { available: true, source: "user" }, "8 character key is accepted");
    expectBody(await status({ ai: ["groq", "k".repeat(512)] }), 200, { available: true, source: "user" }, "512 character key is accepted");

    // One shared parser: the other AI endpoints answer the same way, and never get as far as a provider.
    let r = await chat(["nope", "sk-test-ok"]);
    badProvider(r, "POST /coach/chat with an unknown provider");
    const reached = r.upstream.length;
    r = await generate(3, { ai: ["groq", "sk-test with space"] });
    badKey(r, "POST /plans/generate with a malformed key");
    badProvider(await api("POST", "/coach/verify", { ai: ["nope", "sk-test-ok"] }), "POST /coach/verify with an unknown provider");
    check(reached + r.upstream.length === 0, "a request with bad credential headers never reaches a provider", `provider calls: ${describeUpstream(r.upstream)}`);

    r = await status({ headers: { "X-AI-Key": "sk-test-ok" } });
    check(r.status !== 0 && r.status < 500 && r.status !== 401 && r.status !== 403, "a key without a provider is not answered with 401, 403 or a server error (the spec leaves 200 or 400 open)", `actual: ${r.status} ${clip(safe(r.text))}`);
  });

  await group("verify (2.4)", async () => {
    let r = await api("POST", "/coach/verify", { ai: ["groq", "sk-test-ok"] });
    expectBody(r, 200, { ok: true, provider: GROQ }, "OpenAI-compatible key that works -> 200 { ok: true, provider }");
    expectUpstream(r, "it made ONE small request to Groq with the user's key (256 tokens)", (u) => [
      u.length !== 1 && `expected exactly 1 provider call, saw ${u.length}`,
      u[0]?.route !== "groq" && `the request went to the "${u[0]?.route}" base URL`,
      u[0]?.key !== "sk-test-ok" && `the provider received ${nameKey(u[0]?.key ?? "")}`,
      u[0]?.body?.max_tokens !== 256 && `max_tokens was ${show(u[0]?.body?.max_tokens)}`,
    ]);

    r = await api("POST", "/coach/verify", { ai: ["openai", "sk-test-ok"] });
    expectBody(r, 200, { ok: true, provider: OPENAI }, "OpenAI key that works -> 200 { ok: true, provider }");
    expectUpstream(r, "OpenAI gets the limit as max_completion_tokens (256)", (u) => [
      u.length !== 1 && `expected exactly 1 provider call, saw ${u.length}`,
      u[0]?.body?.max_completion_tokens !== 256 && `max_completion_tokens was ${show(u[0]?.body?.max_completion_tokens)}`,
      u[0]?.body?.max_tokens !== undefined && "max_tokens was sent as well",
    ]);

    r = await api("POST", "/coach/verify", { ai: ["anthropic", "sk-ant-test-ok"] });
    expectBody(r, 200, { ok: true, provider: CLAUDE }, "Claude key that works -> 200 { ok: true, provider }");
    expectUpstream(r, "Claude verify is one messages.create: max_tokens 64, effort low, the fixed one-line prompt (3.4)", (u) => [
      u.length !== 1 && `expected exactly 1 provider call, saw ${u.length}`,
      u[0]?.key !== "sk-ant-test-ok" && `the provider received ${nameKey(u[0]?.key ?? "")}`,
      u[0]?.body?.max_tokens !== 64 && `max_tokens was ${show(u[0]?.body?.max_tokens)}`,
      u[0]?.body?.output_config?.effort !== "low" && `output_config.effort was ${show(u[0]?.body?.output_config?.effort)}`,
      !equal((u[0]?.body?.messages ?? []).map((m: Json) => ({ role: m?.role, content: textOf(m?.content) })), [{ role: "user", content: "Reply with the single word: ready" }]) &&
        `messages were ${show(u[0]?.body?.messages)}`,
    ]);
    r = await api("POST", "/coach/verify", { ai: ["anthropic", "sk-ant-test-empty"] });
    expectBody(r, 200, { ok: true, provider: CLAUDE }, "Claude verify counts any HTTP 200 as success, even with no text");

    r = await api("POST", "/coach/verify", { ai: ["groq", "sk-test-bad"] });
    expectAiError(r, "ai_auth", "user", "Groq", "rejected key (never 401)");
    check(r.upstream.length === 1, "a rejected key is tried once, not retried", `provider calls: ${describeUpstream(r.upstream)}`);
    expectAiError(await api("POST", "/coach/verify", { ai: ["anthropic", "sk-ant-test-bad"] }), "ai_auth", "user", "Claude", "rejected Claude key (never 401)");
    expectAiError(await api("POST", "/coach/verify", { ai: ["gemini", "sk-test-quota"] }), "ai_billing", "user", "Gemini", "account without quota");
    expectAiError(await api("POST", "/coach/verify", { ai: ["openrouter", "sk-test-down"] }), "ai_unavailable", "user", "OpenRouter", "provider down");

    env({ GROQ_API_KEY: APP_KEY });
    r = await api("POST", "/coach/verify");
    expectError(r, 400, "ai_bad_key", MSG.nothingToVerify, "no credential headers -> 400 ai_bad_key, even with a built-in provider");
    check(r.upstream.length === 0, "and the built-in provider is not what gets verified", `provider calls: ${describeUpstream(r.upstream)}`);

    r = await api("POST", "/coach/verify", { as: null, ai: ["groq", "sk-test-ok"] });
    check(r.status === 401 && r.upstream.length === 0, "verify needs a signed-in user: no session -> 401 before any provider call", `actual: ${r.status} ${clip(safe(r.text))}`);
  });

  await group("chat with a linked account (2.5)", async () => {
    env({ GROQ_API_KEY: APP_KEY }); // a built-in provider exists, and must not be the one that answers
    for (const p of LINKED) {
      if (p.id === "anthropic") continue; // Claude has its own group
      const question = `Question for ${p.id}: how many rest days should I take?`;
      const r = await chat([p.id, p.key], { body: { messages: [{ role: "user", content: question }] } });
      expectBody(r, 200, { reply: "Mock reply", provider: p.label, source: "user" }, `${p.id}: reply, provider "${p.label}", source "user"`);
      const other = p.param === "max_tokens" ? "max_completion_tokens" : "max_tokens";
      expectUpstream(r, `${p.id}: the provider saw the user's key (not the built-in one), model ${p.model} and ${p.param} 2048`, (u) => [
        u.length !== 1 && `expected exactly 1 provider call, saw ${u.length}`,
        u[0]?.route !== p.id && `the request went to the "${u[0]?.route}" base URL`,
        u[0]?.key !== p.key && `the provider received ${nameKey(u[0]?.key ?? "")}`,
        u[0]?.body?.model !== p.model && `model was ${show(u[0]?.body?.model)}`,
        u[0]?.body?.[p.param] !== 2048 && `${p.param} was ${show(u[0]?.body?.[p.param])}`,
        u[0]?.body?.[other] !== undefined && `${other} was sent as well`,
        !(u[0]?.body?.messages ?? []).some((m: Json) => m?.role === "user" && textOf(m?.content).includes(question)) && "the user's message was not passed on",
      ]);
    }
    // The linked OpenAI account has its own base URL; OPENAI_BASE_URL belongs to the built-in Custom provider.
    env(custom);
    const r = await chat(["openai", "sk-test-ok"]);
    expectUpstream(r, "a linked OpenAI key goes to LINKED_OPENAI_BASE_URL, never to the built-in OPENAI_BASE_URL", (u) => [
      r.status !== 200 && `the API answered ${r.status}`,
      u.length !== 1 && `expected exactly 1 provider call, saw ${u.length}`,
      u.some((q) => q.route !== "openai") && `the request went to the "${u.find((q) => q.route !== "openai")?.route}" base URL`,
    ]);
  });

  await group("chat with the built-in coach (2.5)", async () => {
    env({ GROQ_API_KEY: APP_KEY });
    let r = await chat();
    expectBody(r, 200, { reply: "Mock reply", provider: GROQ, source: "app" }, `built-in Groq answers: provider "${GROQ}", source "app"`);
    expectUpstream(r, "with the server's key and a 2048 token limit", (u) => [
      u.length !== 1 && `expected exactly 1 provider call, saw ${u.length}`,
      u[0]?.route !== "groq" && `the request went to the "${u[0]?.route}" base URL`,
      u[0]?.key !== APP_KEY && `the provider received ${nameKey(u[0]?.key ?? "")}`,
      u[0]?.body?.max_tokens !== 2048 && `max_tokens was ${show(u[0]?.body?.max_tokens)}`,
    ]);

    env(custom);
    r = await chat();
    expectBody(r, 200, { reply: "Mock reply", provider: CUSTOM, source: "app" }, `built-in Custom endpoint answers: provider "${CUSTOM}"`);
    expectUpstream(r, 'a Custom endpoint without OPENAI_API_KEY is called with the key "none"', (u) => [
      u.length !== 1 && `expected exactly 1 provider call, saw ${u.length}`,
      u[0]?.route !== "custom" && `the request went to the "${u[0]?.route}" base URL`,
      u[0]?.key !== "none" && `the provider received ${nameKey(u[0]?.key ?? "")}`,
      u[0]?.body?.model !== "custom-test-model" && `model was ${show(u[0]?.body?.model)}`,
    ]);
    env({ ...custom, OPENAI_API_KEY: APP_KEY });
    r = await chat();
    expectUpstream(r, "a Custom endpoint with OPENAI_API_KEY is called with that key", (u) => [r.status !== 200 && `the API answered ${r.status}`, u[0]?.key !== APP_KEY && `the provider received ${nameKey(u[0]?.key ?? "")}`]);

    env();
    r = await chat();
    expectError(r, 503, "ai_not_configured", MSG.notConfigured, "nothing configured -> 503 ai_not_configured");
    check(r.upstream.length === 0, "and no provider was called", `provider calls: ${describeUpstream(r.upstream)}`);
  });

  await group("upstream failures with a linked account (2.7, 3.3i)", async () => {
    env({ GROQ_API_KEY: APP_KEY }); // healthy built-in provider: it must never be the way out
    const rows: [provider: string, key: string, code: Code, what: string][] = [
      ["groq", "sk-test-bad", "ai_auth", "provider answers 401"],
      ["openai", "sk-test-forbidden", "ai_auth", "provider answers 403"],
      ["gemini", "sk-test-quota", "ai_billing", "provider answers 429 about quota"],
      ["openrouter", "sk-test-payment", "ai_billing", "provider answers 402"],
      ["groq", "sk-test-rate", "ai_rate_limit", "provider answers 429"],
      ["openai", "sk-test-toolarge", "ai_rate_limit", "provider answers 413"],
      ["gemini", "sk-test-nomodel", "ai_model", "provider answers 404"],
      ["openrouter", "sk-test-badreq", "ai_bad_request", "provider answers another 400"],
      ["groq", "sk-test-down", "ai_unavailable", "provider answers 503"],
      ["openai", "sk-test-crash", "ai_unavailable", "provider answers 500"],
      ["gemini", "sk-test-408", "ai_unavailable", "provider answers 408"],
      ["openrouter", "sk-test-empty", "ai_bad_output", "provider answers 200 with nothing in it, twice"],
    ];
    const errorsLoggedBefore = serverLog.filter((entry) => entry.level === "error").length;
    let usedBuiltIn = 0;
    for (const [provider, key, code, what] of rows) {
      const r = await chat([provider, key]);
      expectAiError(r, code, "user", NAME[provider], `${what} (${NAME[provider]})`);
      usedBuiltIn += r.upstream.filter((q) => q.key === APP_KEY).length;
    }
    check(usedBuiltIn === 0, "none of these fell back to the healthy built-in provider", `${usedBuiltIn} calls were made with the built-in key`);
    check(serverLog.filter((entry) => entry.level === "error").length > errorsLoggedBefore, "the raw provider failure is logged on the server with console.error");

    env({ OPENROUTER_BASE_URL: `${deadUrl}/api/v1` });
    expectAiError(await chat(["openrouter", "sk-test-ok"]), "ai_unavailable", "user", "OpenRouter", "provider cannot be reached at all");
    env();
    const r = await chat(["groq", "sk-test-html"]);
    check(
      r.status === 502 && ["ai_bad_output", "ai_unavailable"].includes(r.body?.code) && messageProblems(r.body?.error).length === 0 && leaksIn(r.text).length === 0,
      "provider answers 200 with a web page instead of JSON -> 502 with a clean message, not a server error",
      `actual: ${r.status} ${clip(safe(r.text))}`,
    );
  });

  await group("upstream failures of the built-in coach (2.7)", async () => {
    const rows: [key: string, code: Code][] = [
      ["sk-test-bad", "ai_auth"], ["sk-test-quota", "ai_billing"], ["sk-test-rate", "ai_rate_limit"], ["sk-test-nomodel", "ai_model"],
      ["sk-test-badreq", "ai_bad_request"], ["sk-test-down", "ai_unavailable"], ["sk-test-empty", "ai_bad_output"],
    ];
    for (const [key, code] of rows) {
      env({ GROQ_API_KEY: key });
      expectAiError(await chat(), code, "app", "Groq", `built-in Groq fails with ${code}: the built-in wording`);
    }
    env({ ...custom, OPENAI_API_KEY: "sk-test-down" });
    expectAiError(await chat(), "ai_unavailable", "app", "Custom", 'a failing Custom endpoint is called "Custom"');
  });

  await group("thinking models (B1, 3.3 d and e)", async () => {
    let r = await chat(["groq", "sk-test-length"]);
    expectBody(r, 200, { reply: "Long answer", source: "user" }, "an empty answer cut off by the token limit is retried with a bigger budget and answered");
    expectUpstream(r, "the retry happens once, with 4 times the limit (2048 -> 8192)", (u) => [
      u.length !== 2 && `expected 2 provider calls, saw ${u.length}`,
      u[0]?.body?.max_tokens !== 2048 && `the first max_tokens was ${show(u[0]?.body?.max_tokens)}`,
      u[1]?.body?.max_tokens !== 8192 && `the second max_tokens was ${show(u[1]?.body?.max_tokens)}`,
    ]);
    r = await chat(["openai", "sk-test-length"]);
    expectBody(r, 200, { reply: "Long answer" }, "the same recovery for OpenAI");
    expectUpstream(r, "where both attempts use max_completion_tokens (2048 -> 8192)", (u) => [
      u.length !== 2 && `expected 2 provider calls, saw ${u.length}`,
      !equal(u.map((q) => q.body?.max_completion_tokens), [2048, 8192]) && `max_completion_tokens was ${show(u.map((q) => q.body?.max_completion_tokens))}`,
    ]);
    r = await chat(["groq", "sk-test-empty"]);
    expectUpstream(r, "an answer that stays empty is retried exactly once", (u) => [u.length !== 2 && `expected 2 provider calls, saw ${u.length}`]);

    r = await chat(["groq", "sk-test-think"]);
    expectBody(r, 200, { reply: "Visible answer" }, "<think>...</think> is removed from the reply");
    r = await chat(["groq", "sk-test-openthink"]);
    expectBody(r, 200, { reply: "Recovered answer" }, "a <think> block that never closes counts as an empty answer, so it is retried too");
    r = await chat(["groq", "sk-test-parts"]);
    check(r.status === 200 && /Part one\./.test(r.body?.reply) && /Part two\./.test(r.body?.reply), "content sent as an array of text parts is read", `actual: ${r.status} ${clip(safe(r.text))}`);
  });

  await group("max_tokens / max_completion_tokens swap (3.3b)", async () => {
    const params = (u: Seen[]) => u.map((q) => tokenParam(q.body)).join(", ");
    let r = await chat(["groq", "sk-test-newparam"]);
    expectBody(r, 200, { reply: "Mock reply" }, "a model that rejects max_tokens is retried with max_completion_tokens");
    expectUpstream(r, "max_tokens first, then max_completion_tokens with the same limit", (u) => [
      params(u) !== "max_tokens, max_completion_tokens" && `parameters sent: ${params(u) || "none"}`,
      u[1]?.body?.max_completion_tokens !== 2048 && `the retry's limit was ${show(u[1]?.body?.max_completion_tokens)}`,
    ]);
    r = await chat(["openai", "sk-test-oldparam"]);
    expectBody(r, 200, { reply: "Mock reply" }, "a model that rejects max_completion_tokens is retried with max_tokens");
    expectUpstream(r, "max_completion_tokens first, then max_tokens with the same limit", (u) => [
      params(u) !== "max_completion_tokens, max_tokens" && `parameters sent: ${params(u) || "none"}`,
      u[1]?.body?.max_tokens !== 2048 && `the retry's limit was ${show(u[1]?.body?.max_tokens)}`,
    ]);
    r = await chat(["openai", "sk-test-newparam"]);
    expectUpstream(r, "OpenAI needs no retry for a model that wants max_completion_tokens", (u) => [r.status !== 200 && `the API answered ${r.status}`, u.length !== 1 && `expected 1 provider call, saw ${u.length}`]);
    r = await chat(["groq", "sk-test-oldparam"]);
    expectUpstream(r, "Groq needs no retry for a model that wants max_tokens", (u) => [r.status !== 200 && `the API answered ${r.status}`, u.length !== 1 && `expected 1 provider call, saw ${u.length}`]);
    r = await chat(["groq", "sk-test-noparam"]);
    expectAiError(r, "ai_bad_request", "user", "Groq", "a model that rejects both names");
    check(r.upstream.length === 2, "and the swap is tried once only", `provider calls: ${describeUpstream(r.upstream)}`);
  });

  await group("fallback chain (3.2)", async () => {
    const answeredBy = (label: string) => ({ reply: "Mock reply", provider: label, source: "app" });
    env({ GROQ_API_KEY: "sk-test-rate", GEMINI_API_KEY: APP_KEY });
    let r = await chat();
    expectBody(r, 200, answeredBy(GEMINI), "first built-in provider rate limited, second answers -> 200 with the second provider's label");
    expectUpstream(r, "the providers were tried in priority order: Groq, then Gemini", (u) => [u.map((q) => q.route).join(", ") !== "groq, gemini" && `order was: ${u.map((q) => q.route).join(", ") || "nothing"}`]);

    const movesOn: [key: string, code: Code][] = [["sk-test-quota", "ai_billing"], ["sk-test-bad", "ai_auth"], ["sk-test-nomodel", "ai_model"], ["sk-test-down", "ai_unavailable"], ["sk-test-empty", "ai_bad_output"]];
    for (const [key, code] of movesOn) {
      env({ GROQ_API_KEY: key, GEMINI_API_KEY: APP_KEY });
      expectBody(await chat(), 200, answeredBy(GEMINI), `the chain moves on after ${code}`);
    }

    env({ GROQ_API_KEY: "sk-test-badreq", GEMINI_API_KEY: APP_KEY });
    r = await chat();
    expectAiError(r, "ai_bad_request", "app", "Groq", "the chain does NOT move on after ai_bad_request");
    check(!r.upstream.some((q) => q.route === "gemini"), "and the second provider was not called", `provider calls: ${describeUpstream(r.upstream)}`);

    env({ GROQ_API_KEY: "sk-test-rate", GEMINI_API_KEY: "sk-test-down" });
    r = await chat();
    expectAiError(r, "ai_rate_limit", "app", "Groq", "every provider fails: the FIRST provider's error is reported");
    check(r.upstream.some((q) => q.route === "gemini"), "after the second provider was tried as well", `provider calls: ${describeUpstream(r.upstream)}`);

    env({ GROQ_API_KEY: "sk-test-rate", GEMINI_API_KEY: "sk-test-down", OPENROUTER_API_KEY: APP_KEY });
    expectBody(await chat(), 200, answeredBy(OPENROUTER), "three providers: the third answers when the first two fail");

    env({ GROQ_API_KEY: APP_KEY });
    r = await chat(["openai", "sk-test-rate"]);
    expectAiError(r, "ai_rate_limit", "user", "OpenAI", "a rate limited user key next to a healthy built-in provider");
    expectUpstream(r, "a user's provider never falls back to the built-in one", (u) => [
      u.some((q) => q.key === APP_KEY || q.route !== "openai") && "the built-in provider was called",
      u.length !== 1 && `expected exactly 1 provider call, saw ${u.length}`,
    ]);

    env({ GROQ_API_KEY: "sk-test-bad" });
    r = await chat(["gemini", "sk-test-ok"]);
    expectBody(r, 200, { reply: "Mock reply", provider: GEMINI, source: "user" }, "a working user key is used alone, next to a broken built-in provider");
    check(!r.upstream.some((q) => q.route === "groq"), "and the broken built-in provider was never called", `provider calls: ${describeUpstream(r.upstream)}`);
  });

  await group("plans (2.6, B2, B3)", async () => {
    let r = await generate(3, { ai: ["groq", "sk-test-ok"] });
    expectDraft(r, "AI", 3, null, 'plan with a linked key -> draft.source "AI"');
    expectUpstream(r, "the plan request carried the user's key, a json_schema response_format and an 8000 token limit", (u) => [
      u.length !== 1 && `expected exactly 1 provider call, saw ${u.length}`,
      u[0]?.key !== "sk-test-ok" && `the provider received ${nameKey(u[0]?.key ?? "")}`,
      u[0] && !u[0].plan && 'the system message did not contain "Exercise library"',
      u[0] && formatOf(u[0]) !== "json_schema" && `response_format was ${formatOf(u[0])}`,
      u[0]?.body?.max_tokens !== 8000 && `max_tokens was ${show(u[0]?.body?.max_tokens)}`,
    ]);
    r = await generate(4, { ai: ["openai", "sk-test-ok"] });
    expectDraft(r, "AI", 4, null, 'plan with a linked OpenAI key -> draft.source "AI"');
    expectUpstream(r, "OpenAI gets the plan budget as max_completion_tokens (8000)", (u) => [u[0]?.body?.max_completion_tokens !== 8000 && `max_completion_tokens was ${show(u[0]?.body?.max_completion_tokens)}`]);

    r = await generate(3, { ai: ["groq", "sk-test-noformat"] });
    expectDraft(r, "AI", 3, null, 'a provider that answers 501 to response_format still gives an "AI" plan (B2)');
    expectUpstream(r, "the formats were tried in order: json_schema, json_object, then none", (u) => [u.map(formatOf).join(", ") !== "json_schema, json_object, none" && `formats tried: ${u.map(formatOf).join(", ") || "nothing"}`]);

    r = await generate(3, { ai: ["groq", "sk-test-noformat400"] });
    expectDraft(r, "AI", 3, null, "and so does one that answers 400 to response_format");
    expectUpstream(r, "with the same order of formats", (u) => [u.map(formatOf).join(", ") !== "json_schema, json_object, none" && `formats tried: ${u.map(formatOf).join(", ") || "nothing"}`]);

    r = await generate(3, { ai: ["groq", "sk-test-bad"] });
    expectDraft(r, "GENERATED", 3, friendly("ai_auth", "user", "Groq") + MSG.planInstead, "a rejected key -> rule-based plan with a clean notice (B3)");
    check(r.upstream.length === 1, "and a rejected key is not tried again with another response format", `provider calls: ${describeUpstream(r.upstream)}`);
    r = await generate(4, { ai: ["openai", "sk-test-quota"] });
    expectDraft(r, "GENERATED", 4, friendly("ai_billing", "user", "OpenAI") + MSG.planInstead, "an account without quota -> rule-based plan, notice names the provider");
    r = await generate(3, { ai: ["gemini", "sk-test-nomodel"] });
    expectDraft(r, "GENERATED", 3, friendly("ai_model", "user", "Gemini") + MSG.planInstead, "a missing model -> rule-based plan with the ai_model wording");

    env({ GROQ_API_KEY: "sk-test-rate" });
    r = await generate(3);
    expectDraft(r, "GENERATED", 3, friendly("ai_rate_limit", "app", "Groq") + MSG.planInstead, "a failing built-in provider -> rule-based plan, notice in the built-in wording");

    env();
    r = await generate(3);
    expectDraft(r, "GENERATED", 3, MSG.planNoAi, "nothing configured -> rule-based plan with the notice from 2.6");
    check(r.upstream.length === 0, "and no provider was called", `provider calls: ${describeUpstream(r.upstream)}`);

    r = await generate(3, { ai: ["groq", "sk-test-ok"], useAI: false });
    expectDraft(r, "GENERATED", 3, undefined, "useAI false -> rule-based plan, even with a linked key");
    check(r.upstream.length === 0, "and no provider was called", `provider calls: ${describeUpstream(r.upstream)}`);

    env({ GROQ_API_KEY: APP_KEY });
    expectDraft(await generate(5), "AI", 5, null, 'plan with the built-in provider -> draft.source "AI"');
    env({ GROQ_API_KEY: "sk-test-rate", GEMINI_API_KEY: APP_KEY });
    expectDraft(await generate(3), "AI", 3, null, "the fallback chain applies to plans too: first provider rate limited, second writes the plan");

    env();
    r = await generate(3, { ai: ["groq", "sk-test-unknownex"] });
    expectDraft(r, "AI", 3, undefined, 'an exercise the model made up is filtered out and the plan is still "AI"');
    r = await generate(3, { ai: ["groq", "sk-test-garbage"] });
    expectDraft(r, "GENERATED", 3, friendly("ai_bad_output", "user", "Groq") + MSG.planInstead, "an answer that is not a plan -> rule-based plan with the ai_bad_output wording");
    r = await generate(3, { ai: ["groq", "sk-test-empty"] });
    expectDraft(r, "GENERATED", 3, friendly("ai_bad_output", "user", "Groq") + MSG.planInstead, "an empty plan answer -> rule-based plan with the ai_bad_output wording");
    expectUpstream(r, "after one retry whose limit is capped at 16000 (8000 x 4 would be 32000)", (u) => [!equal(u.map((q) => q.body?.max_tokens), [8000, 16000]) && `max_tokens per call: ${show(u.map((q) => q.body?.max_tokens))}`]);
  });

  await group("long conversations", async () => {
    // The app sends the conversation along with every question: user, coach, user, ... ending with the new question.
    const conversation = (length: number): Json[] =>
      Array.from({ length }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: `${i % 2 === 0 ? "Question" : "Answer"} ${i}` }));
    const passedOn = (q?: Seen): Json[] => (q?.body?.messages ?? []).filter((m: Json) => m?.role !== "system");
    const window = (u: Seen[], what: string) => {
      const sent = passedOn(u[0]);
      return [
        u.length !== 1 && `expected exactly 1 provider call, saw ${u.length}`,
        sent.length !== 19 && `${what}: ${sent.length} messages were passed on, expected the last 19`,
        sent[0]?.role !== "user" && `${what}: the conversation opened with the ${sent[0]?.role}`,
        textOf(sent[0]?.content) !== "Question 26" && `${what}: the first message was ${show(sent[0]?.content)}`,
        textOf(sent[sent.length - 1]?.content) !== "Question 44" && `${what}: the last message was ${show(sent[sent.length - 1]?.content)}`,
      ];
    };

    env({ GROQ_API_KEY: APP_KEY });
    let r = await chat(undefined, { body: { messages: conversation(45) } });
    expectBody(r, 200, { reply: "Mock reply" }, "the 23rd question of a conversation (45 messages) is answered, not refused");
    expectUpstream(r, "the provider is shown the most recent turns only, starting with something the person said", (u) => window(u, "built-in"));
    r = await chat(["anthropic", "sk-ant-test-ok"], { body: { messages: conversation(45) } });
    expectBody(r, 200, { reply: "Mock Claude reply" }, "the same conversation with a Claude key is answered");
    expectUpstream(r, "and Claude's conversation starts with the user too", (u) => window(u, "Claude"));
    r = await chat(undefined, { body: { messages: conversation(21) } });
    expectUpstream(r, "the 11th question (21 messages): the window never opens with a coach reply", (u) => [
      r.status !== 200 && `the API answered ${r.status}`,
      passedOn(u[0])[0]?.role !== "user" && `the conversation opened with the ${passedOn(u[0])[0]?.role}`,
    ]);

    const longReply = [{ role: "user", content: "Tell me everything." }, { role: "assistant", content: "x".repeat(9000) }, { role: "user", content: "And in short?" }];
    r = await chat(undefined, { body: { messages: longReply } });
    expectBody(r, 200, { reply: "Mock reply" }, "a conversation that holds a 9000-character coach reply is still answered");
    expectUpstream(r, "the long reply is cut to 4000 characters on its way to the provider", (u) => [
      textOf(passedOn(u[0])[1]?.content).length !== 4000 && `it was passed on with ${textOf(passedOn(u[0])[1]?.content).length} characters`,
    ]);

    r = await chat(undefined, { body: { messages: [{ role: "user", content: "y".repeat(4001) }] } });
    expectBody(r, 400, { error: MSG.longQuestion }, "a new question over 4000 characters -> 400 with a plain sentence");
    check(r.upstream.length === 0, "and no provider was called", `provider calls: ${describeUpstream(r.upstream)}`);
    r = await chat(undefined, { body: { messages: [{ role: "user", content: "   " }] } });
    expectBody(r, 400, { error: MSG.noQuestion }, "an empty question -> 400 with a plain sentence");
    r = await chat(undefined, { body: { messages: [{ role: "user", content: "Hi" }, { role: "assistant", content: "Hello" }] } });
    expectBody(r, 400, { error: MSG.noQuestion }, "a conversation that does not end with a question -> 400");
  });

  await group("retired models", async () => {
    const cases = [["sk-test-retired", '400 "model_decommissioned"'], ["sk-test-invalidmodel", '400 "not a valid model ID"'], ["sk-test-gone", "410"]] as const;
    for (const [key, what] of cases) {
      env({ GROQ_API_KEY: APP_KEY });
      expectAiError(await chat(["groq", key]), "ai_model", "user", "Groq", `linked account, ${what}`);
      env({ GROQ_API_KEY: key, GEMINI_API_KEY: APP_KEY });
      expectBody(await chat(), 200, { reply: "Mock reply", provider: GEMINI, source: "app" }, `built-in coach, ${what}: the chain moves on to the next provider`);
    }
    env();
    const r = await generate(3, { ai: ["groq", "sk-test-retired"] });
    expectDraft(r, "GENERATED", 3, friendly("ai_model", "user", "Groq") + MSG.planInstead, "a plan request to a retired model -> rule-based plan with the ai_model wording");
    check(r.upstream.length === 1, "and a retired model is not asked again with another response format", `provider calls: ${describeUpstream(r.upstream)}`);
  });

  await group("plans that don't follow the request", async () => {
    env();
    let r = await generate(3, { ai: ["groq", "sk-test-oddrows"] });
    expectDraft(r, "AI", 3, null, "rows that are not exercises are dropped without losing the day");
    const first: Json[] = r.body?.draft?.days?.[0]?.exercises ?? [];
    check(
      first.length === 4 && first.slice(0, 2).every((e) => e?.sets === 3 && e?.reps === "10" && e?.restSec === 90),
      "values the model left out or wrote as null get the defaults (3 sets of 10, 90 s rest)",
      `first day: ${show(first.map((e) => ({ sets: e?.sets, reps: e?.reps, restSec: e?.restSec })))}`,
    );
    r = await generate(3, { ai: ["groq", "sk-test-extradays"] });
    expectDraft(r, "AI", 3, null, "a plan with more days than were asked for is cut to the days asked for");
    r = await generate(4, { ai: ["groq", "sk-test-fewdays"] });
    expectDraft(r, "GENERATED", 4, friendly("ai_bad_output", "user", "Groq") + MSG.planInstead, "a plan with fewer days than were asked for -> rule-based plan with the ai_bad_output wording");
    env({ GROQ_API_KEY: "sk-test-fewdays", GEMINI_API_KEY: APP_KEY });
    r = await generate(4);
    expectDraft(r, "AI", 4, null, "with a second built-in provider, that one writes the plan instead");
    expectUpstream(r, "after the first provider was asked once", (u) => [u.map((q) => q.route).join(", ") !== "groq, gemini" && `order was: ${u.map((q) => q.route).join(", ") || "nothing"}`]);
  });

  await group("time limits", async () => {
    // Shortened, so the cases don't sit through the real 100 s (chat) and 150 s (plan).
    const within = (r: ApiResult, from: number, to: number, label: string) => check(r.ms >= from && r.ms <= to, label, `it took ${r.ms} ms`);

    env({ AI_CHAT_TIMEOUT_MS: "4000", GROQ_API_KEY: STALL_KEY, GEMINI_API_KEY: APP_KEY });
    let r = await chat();
    expectBody(r, 200, { reply: "Mock reply", provider: GEMINI, source: "app" }, "a built-in provider that never answers is given up on while there is still time for the next one");
    within(r, 2600, 3600, "it was given 70% of the 4 s limit, not all of it");

    env({ AI_CHAT_TIMEOUT_MS: "2000", GROQ_API_KEY: STALL_KEY, GEMINI_API_KEY: APP_KEY });
    r = await chat();
    expectAiError(r, "ai_timeout", "app", "Groq", "with too little time left for another attempt, the first provider's timeout is reported");
    check(!r.upstream.some((q) => q.route === "gemini"), "and the next provider is not started", `provider calls: ${describeUpstream(r.upstream)}`);
    within(r, 1200, 1900, "without waiting for the full limit");

    env({ AI_CHAT_TIMEOUT_MS: "2000" });
    r = await chat(["groq", STALL_KEY]);
    expectAiError(r, "ai_timeout", "user", "Groq", "a linked account that never answers a chat");
    within(r, 1800, 2800, "the answer comes at the time limit");

    r = await chat(["anthropic", CLAUDE_STALL_KEY]);
    expectAiError(r, "ai_timeout", "user", "Claude", "a Claude call that never answers");
    within(r, 1800, 2800, "the SDK's own retry of a timed-out request does not double the wait");
    check(r.upstream.length === 1, "and the request is sent once", `provider calls: ${describeUpstream(r.upstream)}`);

    env({ AI_PLAN_TIMEOUT_MS: "2000" });
    r = await generate(3, { ai: ["groq", STALL_KEY] });
    expectDraft(r, "GENERATED", 3, friendly("ai_timeout", "user", "Groq") + MSG.planInstead, "a plan request to a provider that never answers -> rule-based plan with the ai_timeout wording");
    within(r, 1800, 2900, "in time for the app, which waits longer than the limit");
  });

  await group("claude through the Anthropic SDK (3.4)", async () => {
    const ask = (key: string) => chat(["anthropic", key]);
    const betas = (q?: Seen) => String(q?.headers["anthropic-beta"] ?? "");

    let r = await ask("sk-ant-test-ok");
    expectBody(r, 200, { reply: "Mock Claude reply", provider: CLAUDE, source: "user" }, `chat with a Claude key: reply, provider "${CLAUDE}", source "user"`);
    expectUpstream(r, "the request carried the user's key, claude-opus-5-5, max_tokens 4096 and effort low", (u) => [
      u.length !== 1 && `expected exactly 1 provider call, saw ${u.length}`,
      u[0]?.key !== "sk-ant-test-ok" && `the provider received ${nameKey(u[0]?.key ?? "")}`,
      u[0]?.body?.model !== "claude-opus-5-5" && `model was ${show(u[0]?.body?.model)}`,
      u[0]?.body?.max_tokens !== 4096 && `max_tokens was ${show(u[0]?.body?.max_tokens)}`,
      u[0]?.body?.output_config?.effort !== "low" && `output_config.effort was ${show(u[0]?.body?.output_config?.effort)}`,
    ]);

    // Refusal fallbacks are a beta that only some models have: on for those, absent for the rest.
    const models: [model: string, fallbacks: boolean][] = [["claude-opus-5-5", true], ["claude-fable-5-2", true], ["claude-sonnet-5-5", true], ["claude-sonnet-5", false], ["claude-haiku-4-5", false]];
    for (const [model, fallbacks] of models) {
      env({ ANTHROPIC_MODEL: model });
      r = await ask("sk-ant-test-ok");
      expectUpstream(r, `${model}: refusal fallbacks ${fallbacks ? `sent (beta ${FALLBACK_BETA}, fallbacks "default")` : "left out, plain endpoint"}`, (u) => [
        r.status !== 200 && `the API answered ${r.status}`,
        r.body?.provider !== `Claude (${model})` && `provider was ${show(r.body?.provider)}`,
        u[0]?.body?.model !== model && `model was ${show(u[0]?.body?.model)}`,
        betas(u[0]).includes(FALLBACK_BETA) !== fallbacks && `anthropic-beta was ${show(betas(u[0]))}`,
        (u[0]?.body?.fallbacks === "default") !== fallbacks && `fallbacks was ${show(u[0]?.body?.fallbacks)}`,
      ]);
    }
    env();

    const rows: [key: string, code: Code, what: string][] = [
      ["sk-ant-test-bad", "ai_auth", "bad key (401 authentication_error)"],
      ["sk-ant-test-credit", "ai_billing", "low credit (400 about the credit balance)"],
      ["sk-ant-test-rate", "ai_rate_limit", "rate limit (429)"],
      ["sk-ant-test-forbidden", "ai_auth", "403 permission_error"],
      ["sk-ant-test-nomodel", "ai_model", "404 not_found_error"],
      ["sk-ant-test-badreq", "ai_bad_request", "any other 400"],
      ["sk-ant-test-overloaded", "ai_unavailable", "529 overloaded_error"],
      ["sk-ant-test-empty", "ai_bad_output", "200 without any text"],
      ["sk-ant-test-maxtokens", "ai_bad_output", 'stop_reason "max_tokens" before any text'],
    ];
    for (const [key, code, what] of rows) {
      r = await ask(key);
      expectAiError(r, code, "user", "Claude", what);
      if (key === "sk-ant-test-rate") check(r.upstream.length === 2, "the SDK client retries once (maxRetries 1): 2 calls for a 429", `provider calls: ${describeUpstream(r.upstream)}`);
    }
    r = await ask("sk-ant-test-refusal");
    check(r.status === 200 && typeof r.body?.reply === "string" && r.body.reply.trim().length > 0, 'stop_reason "refusal" -> 200 with the canned sentence as the reply', `actual: ${r.status} ${clip(safe(r.text))}`);

    env({ LINKED_ANTHROPIC_BASE_URL: deadUrl });
    expectAiError(await ask("sk-ant-test-ok"), "ai_unavailable", "user", "Claude", "Claude cannot be reached at all");
    env({ ANTHROPIC_BASE_URL: deadUrl });
    expectBody(await ask("sk-ant-test-ok"), 200, { reply: "Mock Claude reply", source: "user" }, "a linked Claude key goes to LINKED_ANTHROPIC_BASE_URL, never to the built-in ANTHROPIC_BASE_URL");
    env();

    r = await generate(3, { ai: ["anthropic", "sk-ant-test-ok"] });
    expectDraft(r, "AI", 3, null, 'plan with a Claude key -> draft.source "AI"');
    expectUpstream(r, "the plan request keeps structured output, effort medium, max_tokens 16000 and the cached library block", (u) => [
      u.length !== 1 && `expected exactly 1 provider call, saw ${u.length}`,
      u[0]?.body?.max_tokens !== 16000 && `max_tokens was ${show(u[0]?.body?.max_tokens)}`,
      u[0]?.body?.output_config?.effort !== "medium" && `output_config.effort was ${show(u[0]?.body?.output_config?.effort)}`,
      u[0]?.body?.output_config?.format?.type !== "json_schema" && `output_config.format.type was ${show(u[0]?.body?.output_config?.format?.type)}`,
      !(Array.isArray(u[0]?.body?.system) && u[0].body.system.some((block: Json) => block?.cache_control && /exercise library/i.test(String(block?.text)))) && "no system block with cache_control holds the exercise library",
    ]);
    r = await generate(3, { ai: ["anthropic", "sk-ant-test-bad"] });
    expectDraft(r, "GENERATED", 3, friendly("ai_auth", "user", "Claude") + MSG.planInstead, "plan with a rejected Claude key -> rule-based plan with a clean notice");

    // Built-in Claude. One key for all of these (see CLAUDE_APP_KEY); the mock's behaviour is switched instead.
    env({ ANTHROPIC_API_KEY: CLAUDE_APP_KEY });
    r = await chat();
    expectBody(r, 200, { reply: "Mock Claude reply", provider: CLAUDE, source: "app" }, 'built-in Claude answers with source "app"');
    claudeAppMode = "bad";
    expectAiError(await chat(), "ai_auth", "app", "Claude", "built-in Claude with a rejected key: the built-in wording");
    claudeAppMode = "rate";
    env({ ANTHROPIC_API_KEY: CLAUDE_APP_KEY, GROQ_API_KEY: APP_KEY });
    expectBody(await chat(), 200, { reply: "Mock reply", provider: GROQ, source: "app" }, "built-in Claude rate limited -> the chain moves on to Groq");
    claudeAppMode = "ok";

    env({ ANTHROPIC_AUTH_TOKEN: SERVER_AUTH_TOKEN });
    expectBody(await api("GET", "/coach/status"), 200, { app: { available: true, provider: CLAUDE } }, "ANTHROPIC_AUTH_TOKEN on its own switches the built-in Claude on");
    r = await ask("sk-ant-test-ok");
    expectUpstream(r, "a user's request never carries the server's ANTHROPIC_AUTH_TOKEN", (u) => [
      r.status !== 200 && `the API answered ${r.status}`,
      u.length !== 1 && `expected exactly 1 provider call, saw ${u.length}`,
      u[0]?.key !== "sk-ant-test-ok" && `the provider received ${nameKey(u[0]?.key ?? "")}`,
      JSON.stringify(u[0]?.headers ?? {}).includes(SERVER_AUTH_TOKEN) && "the server's token was sent along",
    ]);
  });

  await group("built-in ollama (3.3 c and g)", async () => {
    // The only group that points OLLAMA_URL at something: an in-process mock, never the real Ollama.
    const ollama = (model: string, more: Record<string, string> = {}) => env({ OLLAMA_URL: ollamaUrl, OLLAMA_MODEL: model, ...more });
    ollama("mock-llama");
    expectBody(await api("GET", "/coach/status"), 200, { available: true, provider: "Ollama (mock-llama)", source: "app" }, "OLLAMA_MODEL switches the built-in Ollama on");
    let r = await chat();
    expectBody(r, 200, { reply: "Mock reply", provider: "Ollama (mock-llama)", source: "app" }, 'built-in Ollama answers: provider "Ollama (mock-llama)"');
    expectUpstream(r, 'Ollama is asked with reasoning_effort "none"', (u) => [
      u.length !== 1 && `expected exactly 1 provider call, saw ${u.length}`,
      u[0] && u[0].mock !== "ollama" && "the request did not go to OLLAMA_URL",
      u[0]?.body?.reasoning_effort !== "none" && `reasoning_effort was ${show(u[0]?.body?.reasoning_effort)}`,
    ]);
    for (const model of ["mock-rejects-effort", "mock-no-thinking"]) {
      ollama(model);
      r = await chat();
      expectBody(r, 200, { reply: "Mock reply", provider: `Ollama (${model})` }, `${model}: a 400 about the extra body is retried and answered`);
      expectUpstream(r, `${model}: retried once, without reasoning_effort`, (u) => [
        u.length !== 2 && `expected 2 provider calls, saw ${u.length}`,
        u[0]?.body?.reasoning_effort === undefined && "the first call had no reasoning_effort",
        u[1]?.body?.reasoning_effort !== undefined && "the retry still had reasoning_effort",
      ]);
    }
    ollama("mock-down");
    expectAiError(await chat(), "ai_unavailable", "app", "Ollama", 'a failing Ollama is called "Ollama"');
    ollama("mock-llama", { GROQ_API_KEY: APP_KEY });
    expectBody(await api("GET", "/coach/status"), 200, { provider: GROQ }, "Ollama comes last in the built-in priority order");
  });

  await group("rate limits (2.4, 2.5, 2.6, 3.6)", async () => {
    try {
      delete process.env.AI_RATE_LIMIT; // every other group runs with AI_RATE_LIMIT=off
      const limited = await registerUser("limits");
      const other = await registerUser("other");
      const mine: CallOptions = { as: limited };

      // Requests that are refused for what they say must not use up the allowance.
      for (let i = 0; i < 3; i++) await chat(["groq", "sk-test-ok"], { ...mine, body: { messages: [{ role: "user", content: " " }] } });

      let allowed = 0;
      let refusal: ApiResult | null = null;
      for (let i = 0; i < 30; i++) {
        const r = await chat(["groq", "sk-test-ok"], mine);
        if (r.status === 200) allowed++;
        else refusal ??= r;
      }
      check(allowed === 30, "30 chat calls in a row are allowed (3 empty questions before them did not count)", `only ${allowed} of 30 were answered`, refusal && `first refusal: ${refusal.status} ${clip(safe(refusal.text))}`);
      let r = await chat(["groq", "sk-test-ok"], mine);
      expectError(r, 429, "too_many_requests", MSG.chatLimit, "the 31st chat call in the window -> 429 too_many_requests");
      check(r.upstream.length === 0, "and the refused call never reaches the provider", `provider calls: ${describeUpstream(r.upstream)}`);
      expectBody(await chat(["groq", "sk-test-ok"], { as: other }), 200, { reply: "Mock reply" }, "the limit is per user: another user can still chat");

      allowed = 0;
      refusal = null;
      for (let i = 0; i < 10; i++) {
        r = await api("POST", "/coach/verify", { ...mine, ai: ["groq", "sk-test-ok"] });
        if (r.status === 200) allowed++;
        else refusal ??= r;
      }
      check(allowed === 10, "10 verify calls are allowed (and the chat limit does not count against them)", `only ${allowed} of 10 were answered`, refusal && `first refusal: ${refusal.status} ${clip(safe(refusal.text))}`);
      expectError(await api("POST", "/coach/verify", { ...mine, ai: ["groq", "sk-test-ok"] }), 429, "too_many_requests", MSG.verifyLimit, "the 11th verify call -> 429 too_many_requests");

      let aiPlans = 0;
      for (let i = 0; i < 10; i++) if ((await generate(3, { ...mine, ai: ["groq", "sk-test-ok"] })).body?.draft?.source === "AI") aiPlans++;
      check(aiPlans === 10, "10 AI plans in an hour are allowed", `only ${aiPlans} of 10 came back as AI plans`);
      r = await generate(3, { ...mine, ai: ["groq", "sk-test-ok"] });
      expectDraft(r, "GENERATED", 3, MSG.planLimit, "the 11th AI plan does not fail: rule-based plan with the notice from 2.6");
      check(r.upstream.length === 0, "and the provider is not called for it", `provider calls: ${describeUpstream(r.upstream)}`);

      // The built-in coach also has a daily allowance, per person and for everybody together.
      const daily: CallOptions = { as: await registerUser("daily") };
      Object.assign(process.env, { GROQ_API_KEY: APP_KEY, AI_DAILY_LIMIT_PER_PERSON: "2" });
      for (let i = 0; i < 2; i++) expectBody(await chat(undefined, daily), 200, { source: "app" }, `built-in chat ${i + 1} of a daily allowance of 2 is answered`);
      r = await chat(undefined, daily);
      expectError(r, 429, "too_many_requests", MSG.dailyPerson, "the next built-in chat that day -> 429 too_many_requests");
      check(r.upstream.length === 0, "and the provider is not called for it", `provider calls: ${describeUpstream(r.upstream)}`);
      r = await generate(3, daily);
      expectDraft(r, "GENERATED", 3, MSG.planDaily, "a built-in AI plan past the allowance does not fail: rule-based plan with a notice");
      expectBody(await chat(["groq", "sk-test-ok"], daily), 200, { source: "user" }, "a linked account is not held to the built-in coach's allowance");
      Object.assign(process.env, { AI_DAILY_LIMIT_PER_PERSON: "", AI_DAILY_LIMIT: "2" });
      expectError(await chat(undefined, { as: other }), 429, "too_many_requests", MSG.dailyEveryone, "the allowance for everybody together: another person is refused once it is used up");

      process.env.AI_RATE_LIMIT = "off";
      expectBody(await chat(["groq", "sk-test-ok"], mine), 200, { reply: "Mock reply" }, "AI_RATE_LIMIT=off is read per call: the limited user can chat again");
    } finally {
      env();
    }
  });

  await group(TIMEOUT_GROUP, async () => {
    if (!timeoutCase) {
      skippedCases.push("the 30 s verify timeout (AI_TEST_SKIP_TIMEOUT=1)");
      out("  - skipped: AI_TEST_SKIP_TIMEOUT=1");
      return;
    }
    out("  … waiting for the app to give up on a provider that never answers (the verify timeout is 30 s, started with the first case)");
    const answer = await timeoutCase;
    const hung = seen.filter((q) => q.key === HANG_KEY);
    const r: ApiResult = { ...answer, body: parseJson(answer.text), upstream: hung };
    expectAiError(r, "ai_timeout", "user", "OpenRouter", "a provider that never answers a verify call");
    check(answer.ms >= 25_000 && answer.ms <= 40_000, `the app gave up after about 30 s (it took ${(answer.ms / 1000).toFixed(1)} s)`);
    check(hung.length === 1, "and it asked the silent provider once", `${hung.length} calls reached the provider`);
  });

  await group("secrets and status codes, over the whole run", async () => {
    check(audit.unauthorized.length === 0, `no signed-in request was answered with 401 or 403 (${calls} responses checked)`, ...audit.unauthorized.slice(0, 8));
    check(audit.leaks.length === 0, `no response body contained an API key or raw provider output (${calls} responses checked)`, ...audit.leaks.slice(0, 8));
    // 2.7: failures are logged, but only after redacting anything key-shaped. The mock's 401 body carries
    // "sk-test-***bad" for exactly this reason.
    const keyShaped = Object.entries(KEY_SHAPED);
    const logged = serverLog.filter((entry) => FAKE_KEY.test(entry.text) || keyShaped.some(([, value]) => entry.text.includes(value)));
    const tagged = (text: string) => keyShaped.reduce((line, [what, value]) => line.replaceAll(value, `<${what}>`), text.replace(/sk-(?:ant-)?test-[\w*.-]*/g, "<sk- key>"));
    check(
      logged.length === 0, `nothing the server logged contains an API key or an unredacted sk-, gsk_, AIza or Bearer string (${serverLog.length} log lines captured)`,
      ...logged.slice(0, 5).map((entry) => `server ${entry.level}: ${clip(tagged(entry.text), 240)}`),
    );
    check(mockProblems.length === 0, "the mock providers never had to step in", ...mockProblems);
  }, true);
}

async function cleanup() {
  inGroup = "cleanup";
  out("cleanup");
  env();
  for (const user of users) {
    const r = await api("DELETE", "/me", { as: user.token });
    const login = await api("POST", "/auth/login", { as: null, body: { email: user.email, password: PASSWORD } });
    check((r.status === 200 || r.status === 204) && login.status === 401, `throwaway user ${user.email} deleted`, `DELETE /me -> ${r.status} ${clip(safe(r.text), 200)}`, `signing in afterwards -> ${login.status}`);
  }
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  try {
    const { prisma } = await import("../src/lib/prisma.js");
    await prisma.$disconnect();
  } catch {
    // The app never loaded, so there is no connection to close.
  }
}

// An error thrown inside the app outside a request would otherwise end the run without a report or cleanup.
for (const event of ["unhandledRejection", "uncaughtException"] as const) {
  process.on(event, (reason: unknown) => {
    check(false, `${event} while the app was running`, reason instanceof Error ? String(reason.stack ?? reason.message).split("\n").slice(0, 4).join(" | ") : String(reason));
  });
}

try {
  await main();
} catch (e) {
  check(false, "the run stopped early", e instanceof Error ? String(e.stack ?? e.message).split("\n").slice(0, 6).join(" | ") : String(e));
} finally {
  await cleanup().catch((e: unknown) => check(false, "cleanup did not finish", String(e)));
}

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
out("");
if (skippedGroups) skippedCases.push(`${skippedGroups} groups not selected by AI_TEST_ONLY=${ONLY.join(",")}`);
if (skippedCases.length) out(`Skipped: ${skippedCases.join("; ")}.`);
if (failures.length === 0) {
  out(`All ${checks} AI checks passed (${calls} API calls, ${seen.length} mock provider calls, ${seconds} s).`);
} else {
  out(`${failures.length} of ${checks} AI checks FAILED (${calls} API calls, ${seen.length} mock provider calls, ${seconds} s):`);
  for (const failure of failures) out(`  ✗ [${failure.group}] ${failure.msg}`);
}
process.exit(failures.length === 0 ? 0 : 1);
