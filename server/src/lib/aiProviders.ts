// Which AI provider answers a request.
//
// There are two sources:
//   app   the built-in default, configured through the server's environment and free for everyone.
//         Every configured provider is returned, in priority order, so a request can fall through
//         to the next one when the first is rate limited or down:
//           ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN)  -> Claude
//           OPENAI_BASE_URL + OPENAI_MODEL               -> any OpenAI-compatible server ("Custom")
//           GROQ_API_KEY                                 -> Groq free tier
//           GEMINI_API_KEY                               -> Google Gemini free tier
//           OPENROUTER_API_KEY                           -> OpenRouter free models
//           Ollama                                       -> detected at localhost:11434 (free + local)
//   user  a person's own account, sent with the request in the X-AI-Provider and X-AI-Key headers.
//         The key is used for that one upstream call and is never stored or logged.
//
// The environment is read at call time, not at import, so settings can change under a running
// server (the tests rely on this).

import type { Request } from "express";
import { HttpError } from "./http.js";

export type ProviderSource = "app" | "user";
export type TokenParam = "max_tokens" | "max_completion_tokens";

interface ProviderBase {
  /** Catalog id: one of the linkable ids, or "custom" / "ollama" for app-only providers. */
  id: string;
  /** Display name, used in labels and in messages shown to people. */
  name: string;
  model: string;
  source: ProviderSource;
}

/** Claude, called through the official SDK. */
export interface AnthropicProvider extends ProviderBase {
  kind: "anthropic";
  /** Set only for a person's own key. The app-level key stays in the environment, where the SDK reads it. */
  apiKey?: string;
}

/** Anything that speaks the OpenAI-compatible /chat/completions shape. */
export interface OpenAiProvider extends ProviderBase {
  kind: "openai";
  baseUrl: string;
  apiKey: string;
  /** What this server calls the output-token limit. Swapped automatically if it turns out wrong. */
  tokenParam: TokenParam;
  /** Extra request fields for this provider. Dropped again if the server rejects them. */
  extraBody?: Record<string, unknown>;
}

export type Provider = AnthropicProvider | OpenAiProvider;

/** What people see, for example "Gemini (gemini-4-hydrogen)". */
export const labelOf = (provider: Provider) => `${provider.name} (${provider.model})`;

/** An environment value, with empty and blank strings counted as unset. */
function env(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

const withoutTrailingSlash = (url: string) => url.replace(/\/+$/, "");

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

interface CatalogBase {
  id: string;
  name: string;
  modelEnv: string;
  model: string;
}
type CatalogRow =
  // The SDK picks its own base URL and honours ANTHROPIC_BASE_URL by itself.
  | (CatalogBase & { kind: "anthropic" })
  | (CatalogBase & { kind: "openai"; baseUrlEnv: string; baseUrl: string; tokenParam?: TokenParam; extraBody?: Record<string, unknown> });

// The hosted defaults below are all reasoning models. For a short coaching answer a little thinking
// is plenty, and it keeps free-tier token allowances from being spent on reasoning. A server that
// doesn't know the field gets one retry without it (see openaiChat).
const LIGHT_REASONING = { reasoning_effort: "low" };

// Providers a person can link with their own key, in the order the app lists them. Base URL and
// model come from this table (or the server's environment), never from the request: otherwise the
// server could be pointed at arbitrary hosts.
const LINKABLE_ROWS: CatalogRow[] = [
  { id: "anthropic", name: "Claude", kind: "anthropic", modelEnv: "ANTHROPIC_MODEL", model: "claude-opus-5-5" },
  {
    id: "openai",
    name: "OpenAI",
    kind: "openai",
    baseUrlEnv: "LINKED_OPENAI_BASE_URL",
    baseUrl: "https://api.openai.com/v1",
    modelEnv: "LINKED_OPENAI_MODEL",
    // OpenAI's lowest-cost current model (checked 2026-12-10; the gpt-5 family is being shut down).
    model: "gpt-6-luna",
    // OpenAI's current models reject max_tokens.
    tokenParam: "max_completion_tokens",
    extraBody: LIGHT_REASONING,
  },
  {
    id: "gemini",
    name: "Gemini",
    kind: "openai",
    baseUrlEnv: "GEMINI_BASE_URL",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    modelEnv: "GEMINI_MODEL",
    // On Google's free tier (checked 2026-12-10); gemini-2.5-flash is deprecated.
    model: "gemini-4-hydrogen",
    extraBody: LIGHT_REASONING,
  },
  {
    id: "groq",
    name: "Groq",
    kind: "openai",
    baseUrlEnv: "GROQ_BASE_URL",
    baseUrl: "https://api.groq.com/openai/v1",
    modelEnv: "GROQ_MODEL",
    // On Groq's free tier (checked 2026-12-10); the Llama 3.3 model is now enterprise-only.
    model: "openai/gpt-oss-120b",
    extraBody: LIGHT_REASONING,
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    kind: "openai",
    baseUrlEnv: "OPENROUTER_BASE_URL",
    baseUrl: "https://openrouter.ai/api/v1",
    modelEnv: "OPENROUTER_MODEL",
    // OpenRouter's router over whichever free models exist today, so it doesn't go stale when one is retired.
    model: "openrouter/free",
  },
];

/** For the status endpoint: what the app may offer under "use your own AI account". */
export const LINKABLE: { id: string; name: string }[] = LINKABLE_ROWS.map(({ id, name }) => ({ id, name }));

const rowFor = (id: string) => LINKABLE_ROWS.find((row) => row.id === id);

function fromRow(row: CatalogRow, source: ProviderSource, apiKey?: string): Provider {
  const base = { id: row.id, name: row.name, model: env(row.modelEnv) ?? row.model, source };
  if (row.kind === "anthropic") return { ...base, kind: "anthropic", ...(apiKey ? { apiKey } : {}) };
  return {
    ...base,
    kind: "openai",
    baseUrl: withoutTrailingSlash(env(row.baseUrlEnv) ?? row.baseUrl),
    apiKey: apiKey ?? "none",
    tokenParam: row.tokenParam ?? "max_tokens",
    ...(row.extraBody ? { extraBody: row.extraBody } : {}),
  };
}

// ---------------------------------------------------------------------------
// App-level providers (the free built-in default)
// ---------------------------------------------------------------------------

// Hosted free tiers that need nothing but a key, in priority order.
const APP_KEYS: { id: string; keyEnv: string }[] = [
  { id: "groq", keyEnv: "GROQ_API_KEY" },
  { id: "gemini", keyEnv: "GEMINI_API_KEY" },
  { id: "openrouter", keyEnv: "OPENROUTER_API_KEY" },
];

const ollamaUrl = () => withoutTrailingSlash(env("OLLAMA_URL") ?? "http://localhost:11434");

// Probing Ollama on every request would be wasteful; cache the answer briefly.
let ollamaCache: { at: number; url: string; model: string | null } | null = null;

async function detectOllama(): Promise<string | null> {
  const pinned = env("OLLAMA_MODEL");
  if (pinned) return pinned;
  const url = ollamaUrl();
  if (ollamaCache && ollamaCache.url === url && Date.now() - ollamaCache.at < 60_000) return ollamaCache.model;
  let model: string | null = null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1000);
  try {
    const res = await fetch(`${url}/api/tags`, { signal: controller.signal });
    if (res.ok) {
      const data = (await res.json()) as { models?: { name: string }[] };
      model = data.models?.[0]?.name ?? null;
    }
  } catch {
    model = null; // not running
  } finally {
    clearTimeout(timer);
  }
  ollamaCache = { at: Date.now(), url, model };
  return model;
}

/** Every built-in provider that is configured, in the order they should be tried. */
export async function resolveAppProviders(): Promise<Provider[]> {
  const providers: Provider[] = [];

  if (env("ANTHROPIC_API_KEY") || env("ANTHROPIC_AUTH_TOKEN")) providers.push(fromRow(rowFor("anthropic")!, "app"));

  const customUrl = env("OPENAI_BASE_URL");
  const customModel = env("OPENAI_MODEL");
  if (customUrl && customModel) {
    providers.push({
      kind: "openai",
      id: "custom",
      name: "Custom",
      model: customModel,
      source: "app",
      baseUrl: withoutTrailingSlash(customUrl),
      apiKey: env("OPENAI_API_KEY") ?? "none",
      tokenParam: "max_tokens",
    });
  }

  for (const { id, keyEnv } of APP_KEYS) {
    const key = env(keyEnv);
    if (key) providers.push(fromRow(rowFor(id)!, "app", key));
  }

  const ollamaModel = await detectOllama();
  if (ollamaModel) {
    providers.push({
      kind: "openai",
      id: "ollama",
      name: "Ollama",
      model: ollamaModel,
      source: "app",
      baseUrl: `${ollamaUrl()}/v1`,
      apiKey: "ollama",
      tokenParam: "max_tokens",
      // Thinking models otherwise spend the whole token budget reasoning and answer with nothing
      // (measured locally: 30 s and an empty reply became 1 s and a real one). Models that don't
      // think accept the field, and servers that reject it get a retry without it.
      extraBody: { reasoning_effort: "none" },
    });
  }

  return providers;
}

/** The first built-in provider, if any. This is what /health reports. */
export async function resolveProvider(): Promise<Provider | null> {
  return (await resolveAppProviders())[0] ?? null;
}

export async function providerLabel(): Promise<string | null> {
  const provider = await resolveProvider();
  return provider ? labelOf(provider) : null;
}

// ---------------------------------------------------------------------------
// A person's own provider, from the request headers
// ---------------------------------------------------------------------------

// Printable ASCII without spaces, 8 to 512 characters: loose enough for every provider's key
// format, tight enough to keep junk out of an outgoing Authorization header.
const KEY_SHAPE = /^[\x21-\x7e]{8,512}$/;

/**
 * Read the X-AI-Provider / X-AI-Key headers. Returns null when the request carries neither (the
 * built-in providers apply) and throws a 400 when they are malformed. Never a 401 or 403: the app
 * signs the person out on those.
 */
export function parseUserCredential(req: Request): { provider: Provider } | null {
  const id = req.get("x-ai-provider")?.trim() ?? "";
  const key = req.get("x-ai-key") ?? "";
  if (!id && !key) return null;

  const row = rowFor(id);
  if (!row) throw new HttpError(400, "Unknown AI provider.", "ai_bad_provider");
  if (!KEY_SHAPE.test(key)) {
    throw new HttpError(400, "That API key doesn't look right. Check it in Profile > AI coach.", "ai_bad_key");
  }
  return { provider: fromRow(row, "user", key) };
}

/**
 * The providers to try for this request. A person's own account is used alone: their request
 * never falls back to the built-in default, and never the other way round.
 */
export async function providersForRequest(req: Request): Promise<Provider[]> {
  const user = parseUserCredential(req);
  return user ? [user.provider] : resolveAppProviders();
}
