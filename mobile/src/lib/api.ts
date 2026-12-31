import Constants from "expo-constants";

/**
 * Where the API lives. Set EXPO_PUBLIC_API_URL for production builds.
 * In development we reuse the IP of the machine running Metro so a physical
 * iPhone on the same Wi-Fi can reach the API on port 4000.
 */
function resolveBaseUrl() {
  const fromEnv = process.env.EXPO_PUBLIC_API_URL;
  if (fromEnv) return fromEnv.replace(/\/$/, "");
  const host = Constants.expoConfig?.hostUri?.split(":")[0];
  return `http://${host ?? "localhost"}:4000`;
}

export const API_URL = resolveBaseUrl();

let authToken: string | null = null;
let onUnauthorized: (() => void) | null = null;

export function setAuthToken(token: string | null) {
  authToken = token;
}
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    /** Machine-readable reason from the server when it sends one, e.g. "ai_auth". */
    public code?: string,
  ) {
    super(message);
  }
}

export interface RequestOptions {
  /** Default 75 seconds: on a free host the server sleeps when idle and needs up to a minute to wake. */
  timeoutMs?: number;
  /** Extra headers for this one call. The AI endpoints use it for aiHeaders(); nothing is attached globally. */
  headers?: Record<string, string>;
}

async function request<T>(method: string, path: string, body?: unknown, { timeoutMs = 75_000, headers }: RequestOptions = {}): Promise<T> {
  const controller = new AbortController();
  // Remembered here because the error thrown for an aborted request isn't the same everywhere:
  // browsers call it an AbortError, the fetch built into the phone app doesn't.
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  let res: Response;
  try {
    res = await fetch(API_URL + path, {
      method,
      signal: controller.signal,
      headers: {
        // First, so a caller can never replace the auth header below.
        ...headers,
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, timedOut ? "The request timed out. Please try again." : __DEV__ ? `Can't reach the server at ${API_URL}. Is it running?` : "Can't reach RepRise. Check your internet connection and try again.");
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 401 && authToken) onUnauthorized?.();
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data?.error ?? `Request failed (${res.status})`, typeof data?.code === "string" ? data.code : undefined);
  return data as T;
}

export const api = {
  get: <T>(path: string, options?: RequestOptions) => request<T>("GET", path, undefined, options),
  /** The last argument is either a timeout in ms or an options object. */
  post: <T>(path: string, body?: unknown, options?: number | RequestOptions) =>
    request<T>("POST", path, body ?? {}, typeof options === "number" ? { timeoutMs: options } : options),
  put: <T>(path: string, body: unknown) => request<T>("PUT", path, body),
  del: <T = void>(path: string) => request<T>("DELETE", path),
};

export function errorMessage(e: unknown) {
  return e instanceof Error ? e.message : "Something went wrong";
}
