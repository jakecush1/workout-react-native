// Which AI answers for this person: the free built-in coach, or their own account with a provider.
// A linked API key is stored only on this phone and leaves this module only as request headers
// for the few AI endpoints (see aiHeaders).
import { createStore } from "./store";
import { tokenStorage } from "./tokenStorage";

export type AiProviderId = "anthropic" | "openai" | "gemini" | "groq" | "openrouter";

/** Wording for every provider the app knows how to link. The server decides which of them are offered. */
export const PROVIDER_COPY: Record<AiProviderId, { title: string; blurb: string; keyUrl: string; placeholder: string }> = {
  anthropic: { title: "Claude", blurb: "Needs a Claude API key with credit on it (from $5). A Claude subscription can't be signed into here, but Max, Ultra and Team plans include some API credit each month.", keyUrl: "https://platform.claude.com/keys/api-keys", placeholder: "sk-ant-..." },
  openai: { title: "ChatGPT (OpenAI)", blurb: "Needs an OpenAI API key with prepaid credit (from $5). A ChatGPT subscription doesn't include it.", keyUrl: "https://platform.openai.com/api-keys", placeholder: "sk-..." },
  gemini: { title: "Google Gemini", blurb: "Free with a Google account: create a key in Google AI Studio. On the free plan Google may use your chats to improve its products.", keyUrl: "https://aistudio.google.com/apikey", placeholder: "AIza..." },
  groq: { title: "Groq", blurb: "Free account, no card needed. Fast, with small per-minute limits.", keyUrl: "https://console.groq.com/keys", placeholder: "gsk_..." },
  openrouter: { title: "OpenRouter", blurb: "One account for many models. The free ones allow about 50 requests a day.", keyUrl: "https://openrouter.ai/keys", placeholder: "sk-or-..." },
};

const IDS = Object.keys(PROVIDER_COPY) as AiProviderId[];

export function isAiProviderId(id: string | null): id is AiProviderId {
  return IDS.includes(id as AiProviderId);
}

/** What the server accepts as a key: 8 to 512 printable ASCII characters, no spaces. Anything else can't travel in a header. */
export function looksLikeApiKey(key: string) {
  return /^[\x21-\x7E]{8,512}$/.test(key);
}

interface AiSettingsState {
  loaded: boolean;
  /** The active provider. null means the free built-in coach. */
  provider: AiProviderId | null;
  keys: Partial<Record<AiProviderId, string>>;
  /** Goes up on every change, so queries that depend on these settings refetch. */
  revision: number;
}

const store = createStore<AiSettingsState>({ loaded: false, provider: null, keys: {}, revision: 0 });

// One entry per value. SecureStore only allows letters, digits, ".", "-" and "_" in entry names.
const PROVIDER_ENTRY = "ai-provider";
const keyEntry = (id: AiProviderId) => `ai-key-${id}`;

function update(provider: AiProviderId | null, keys: AiSettingsState["keys"]) {
  store.set((s) => ({ loaded: true, provider, keys, revision: s.revision + 1 }));
}

let loading: Promise<void> | null = null;

/** Reads the saved settings, once. Never rejects: if the Keychain can't be read we carry on with the free coach. */
export function loadAiSettings() {
  loading ??= (async () => {
    const keys: AiSettingsState["keys"] = {};
    let provider: AiProviderId | null = null;
    try {
      for (const id of IDS) {
        const key = await tokenStorage.get(keyEntry(id));
        if (key) keys[id] = key;
      }
      const saved = await tokenStorage.get(PROVIDER_ENTRY);
      if (isAiProviderId(saved) && keys[saved]) provider = saved;
    } catch {
      // Keep whatever was read before the failure.
    }
    update(provider, keys);
  })();
  return loading;
}

// Every change below waits for the first load, so a slow load can never overwrite a newer change.

/** Saves a key (verify it first) and makes that provider the active one. */
export async function linkProvider(id: AiProviderId, key: string) {
  await loadAiSettings();
  await tokenStorage.set(keyEntry(id), key);
  await tokenStorage.set(PROVIDER_ENTRY, id);
  update(id, { ...store.get().keys, [id]: key });
}

/** Switches to a linked provider, or back to the free built-in coach with null. */
export async function selectProvider(id: AiProviderId | null) {
  await loadAiSettings();
  const current = store.get();
  if (current.provider === id || (id && !current.keys[id])) return;
  await (id ? tokenStorage.set(PROVIDER_ENTRY, id) : tokenStorage.remove(PROVIDER_ENTRY));
  update(id, store.get().keys);
}

/** Deletes a provider's key. If it was the active provider, the free built-in coach takes over. */
export async function unlinkProvider(id: AiProviderId) {
  await loadAiSettings();
  // The key goes first: an "active provider" entry without a key is ignored on the next load.
  await tokenStorage.remove(keyEntry(id));
  if (store.get().provider === id) await tokenStorage.remove(PROVIDER_ENTRY);
  const { provider, keys } = store.get();
  const rest = { ...keys };
  delete rest[id];
  update(provider === id ? null : provider, rest);
}

/** Wipes everything on sign-out, so the next account on this phone can't use this person's key. Never rejects. */
export async function clearAiSettings() {
  await loadAiSettings();
  // Memory first: from here on no request can carry the key, even if the Keychain misbehaves.
  update(null, {});
  for (const entry of [PROVIDER_ENTRY, ...IDS.map(keyEntry)]) {
    try {
      await tokenStorage.remove(entry);
    } catch {
      // Keep going and remove as much as possible.
    }
  }
}

/** Headers for the AI endpoints. Empty while the free built-in coach is selected. */
export function aiHeaders(): Record<string, string> {
  const { provider, keys } = store.get();
  const key = provider ? keys[provider] : undefined;
  return provider && key ? aiHeadersFor(provider, key) : {};
}

/** Headers for a key that isn't saved yet, to verify it before linking. */
export function aiHeadersFor(id: AiProviderId, key: string): Record<string, string> {
  return { "X-AI-Provider": id, "X-AI-Key": key };
}

/** For screens: which provider is active and which ones are linked. The keys themselves stay in this module. */
export function useAiSettings() {
  const { loaded, provider, keys, revision } = store.use();
  return { loaded, provider, revision, linked: IDS.filter((id) => !!keys[id]) };
}
