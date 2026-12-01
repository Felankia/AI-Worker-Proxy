// =============================================================================
// Google Generative AI native passthrough
// =============================================================================
// Transparent proxy for the native Google Generative Language REST API
// (`generateContent`, `streamGenerateContent`, `countTokens`, `embedContent`, ...).
//
// Design rule: the request body is NEVER parsed, rewritten or re-serialized. The
// only things this module touches are:
//   1. the target URL (strip the `/google` mount prefix, swap in the alias model)
//   2. the API key (proxy token -> real key, in header and/or `?key=`)
//   3. hop-by-hop / auth headers that must not reach upstream
//
// Because nothing is translated, native features (function calling, thought
// signatures, parallel calls, grounding metadata, safety ratings, inline data,
// SSE `alt=sse`, the raw JSON array stream) all behave exactly as upstream.

import { Env, ProviderConfig } from '../types';
import { Router } from '../router';
import { isRetryableError, shouldRotateKey } from '../utils/error-handler';

const DEFAULT_GOOGLE_BASE_URL = 'https://generativelanguage.googleapis.com';

/** Matches the `/models/<id>` segment of a Generative Language REST path. */
const MODEL_SEGMENT = /\/models\/([^/:?]+)/;

/** Headers that must not be forwarded to the upstream Google API. */
const STRIPPED_REQUEST_HEADERS = new Set([
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'host',
  'connection',
  'keep-alive',
  'proxy-authorization',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'cookie',
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-ray',
  'cf-visitor',
  'cf-worker',
  'x-forwarded-for',
  'x-forwarded-proto',
  'x-real-ip',
]);

/** Response headers we must not replay: fetch already decoded the body for us. */
const STRIPPED_RESPONSE_HEADERS = new Set([
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'set-cookie',
]);

export interface GoogleNativeTarget {
  /** Upstream origin, no trailing slash. */
  baseUrl: string;
  /** Model id to send upstream (route model when aliased, otherwise the path model). */
  model?: string;
  /** Real API key values, in priority order. */
  apiKeys: string[];
  /** Route name that produced this target, for logging. */
  route?: string;
}

// =============================================================================
// Model / key resolution
// =============================================================================

/**
 * Strip a leading `models/` from a client-supplied model id. Google SDKs accept
 * both `gemini-2.5-flash` and `models/gemini-2.5-flash`; the REST path already
 * supplies the `models/` segment, so keeping the prefix would double it.
 */
export function normalizeModelName(model: string): string {
  const trimmed = model.trim();
  return trimmed.startsWith('models/') ? trimmed.slice('models/'.length) : trimmed;
}

/** All google-backed entries found in routes.json, in declaration order. */
function collectGoogleConfigs(router: Router): Array<{ route: string; config: ProviderConfig }> {
  const found: Array<{ route: string; config: ProviderConfig }> = [];
  const routes = router.getRoutes();
  for (const [route, providers] of Object.entries(routes)) {
    if (!Array.isArray(providers)) continue;
    for (const config of providers) {
      if (config.provider === 'google') {
        found.push({ route, config });
      }
    }
  }
  return found;
}

/**
 * Resolve the API key values referenced by a provider config.
 * `GOOGLE_NATIVE_API_KEYS` (comma-separated env var *names*) takes precedence so
 * that a raw `gemini-*` model can be proxied without declaring a route for it.
 */
function resolveApiKeys(config: ProviderConfig | undefined, env: Env): string[] {
  const explicit = (env.GOOGLE_NATIVE_API_KEYS || '')
    .split(',')
    .map((name: string) => name.trim())
    .filter(Boolean);
  const names = explicit.length > 0 ? explicit : (config?.apiKeys ?? []);

  const keys: string[] = [];
  for (const name of names) {
    const value = env[name];
    if (typeof value === 'string' && value.length > 0) {
      keys.push(value);
    } else {
      console.warn(`[GoogleNative] API key not found in env: ${name}`);
    }
  }
  return keys;
}

/**
 * Decide where a native Google request should go.
 *
 * Lookup order for the model in the URL path:
 *   1. an exact route name in routes.json backed by a `google` provider (alias)
 *   2. a route whose google provider already points at that model id
 *   3. the raw path model itself, using the default google credentials
 *
 * Returns `undefined` when the request carries no model (e.g. `GET /v1beta/models`).
 */
export function resolveGoogleTarget(
  router: Router,
  pathModel: string | undefined,
  env: Env
): GoogleNativeTarget {
  const googleConfigs = collectGoogleConfigs(router);
  const requested = pathModel ? normalizeModelName(pathModel) : undefined;

  // 1. Alias declared in routes.json
  if (requested) {
    const alias = googleConfigs.find((entry) => entry.route === requested);
    if (alias) {
      return {
        baseUrl: normalizeBaseUrl(alias.config.baseUrl),
        model: normalizeModelName(alias.config.model),
        apiKeys: resolveApiKeys(alias.config, env),
        route: alias.route,
      };
    }

    // 2. Already a concrete upstream model id
    const direct = googleConfigs.find(
      (entry) => normalizeModelName(entry.config.model) === requested
    );
    if (direct) {
      return {
        baseUrl: normalizeBaseUrl(direct.config.baseUrl),
        model: requested,
        apiKeys: resolveApiKeys(direct.config, env),
        route: direct.route,
      };
    }
  }

  // 3. Default credentials for any other native Google endpoint
  const fallback = googleConfigs[0];
  const apiKeys = resolveApiKeys(fallback?.config, env);
  if (apiKeys.length === 0) {
    throw new GoogleProxyError(
      500,
      'No Google API keys configured. Set GOOGLE_NATIVE_API_KEYS=GOOGLE_KEY_1 ' +
        'or add a google provider to routes.json.',
      'FAILED_PRECONDITION'
    );
  }

  return {
    baseUrl: normalizeBaseUrl(fallback?.config.baseUrl),
    model: requested,
    apiKeys,
    route: fallback?.route,
  };
}

function normalizeBaseUrl(baseUrl?: string): string {
  const value = (baseUrl || DEFAULT_GOOGLE_BASE_URL).trim();
  return value.endsWith('/') ? value.slice(0, -1) : value;
}

// =============================================================================
// Request forwarding
// =============================================================================

export interface GoogleProxyOptions {
  /** Path after the `/google` mount prefix, e.g. `/v1beta/models/x:generateContent`. */
  upstreamPath: string;
  /** Query params from the client request (mutated copy, `key` removed). */
  searchParams: URLSearchParams;
  /** Model id taken from the URL path, if any. */
  pathModel?: string;
  /** True for streaming endpoints — no response timeout, body is piped through. */
  streaming: boolean;
}

export async function handleGoogleNative(
  request: Request,
  env: Env,
  options: GoogleProxyOptions
): Promise<Response> {
  const router = new Router(env);
  const target = resolveGoogleTarget(router, options.pathModel, env);

  // The body is buffered only when a retry is actually possible (more than one
  // key); otherwise it is streamed straight through so large inline media does
  // not have to sit in Worker memory. GET/HEAD never carry a body.
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  const body = hasBody
    ? target.apiKeys.length > 1
      ? await request.arrayBuffer()
      : request.body
    : undefined;

  const requestHeaders = copyRequestHeaders(request.headers);
  const path = target.model
    ? rewriteModelInPath(options.upstreamPath, target.model)
    : options.upstreamPath;

  // The client authenticates with the proxy token (`?key=...` for curl/browser
  // clients). That value must never reach Google — the real key goes in the
  // `x-goog-api-key` header instead.
  const upstreamParams = new URLSearchParams(options.searchParams);
  upstreamParams.delete('key');
  const timeoutMs = Number(env.PROVIDER_TIMEOUT_MS) || undefined;

  let lastError: unknown = null;
  let lastStatus: number | undefined;

  for (let i = 0; i < target.apiKeys.length; i++) {
    const apiKey = target.apiKeys[i];
    const upstreamUrl = buildUpstreamUrl(target.baseUrl, path, upstreamParams);

    const headers = new Headers(requestHeaders);
    // Native client transports: header (SDK default) and `?key=` (curl/browser).
    headers.set('x-goog-api-key', apiKey);

    console.log(
      `[GoogleNative] ${request.method} ${path} -> key ${i + 1}/${target.apiKeys.length}` +
        (target.route ? ` (route=${target.route})` : '')
    );

    try {
      const signal = !options.streaming && timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;

      const upstream = await fetch(upstreamUrl, {
        method: request.method,
        headers,
        body,
        signal,
        redirect: 'follow',
        // Required by undici (Node, local tests) for streamed request bodies.
        // Cloudflare's runtime ignores it, so one code path serves both.
        duplex: 'half',
      } as RequestInit & { duplex: 'half' });

      if (upstream.ok) {
        return passThrough(upstream, request.url, target.baseUrl);
      }

      const errorText = await safeReadText(upstream);
      lastStatus = upstream.status;
      lastError = errorText || upstream.statusText;

      console.warn(
        `[GoogleNative] upstream ${upstream.status} ${upstream.statusText}: ${truncate(errorText)}`
      );

      if (shouldRotateGoogleKey(upstream.status, errorText) && i < target.apiKeys.length - 1) {
        continue;
      }

      // For the last key (or a non-retryable failure) hand back Google's own
      // error body verbatim — it carries `status`, `details` and reason codes
      // that native clients and SDK retry logic depend on.
      return passthroughError(upstream.status, errorText);
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[GoogleNative] request failed (key ${i + 1}):`, message);

      if (i < target.apiKeys.length - 1 && isRetryableError(error)) {
        continue;
      }
      return googleErrorResponse(502, `Upstream request failed: ${message}`, 'UNAVAILABLE');
    }
  }

  return googleErrorResponse(
    lastStatus ?? 502,
    `All Google API keys failed. Last error: ${lastError ?? 'unknown'}`,
    'UNAVAILABLE'
  );
}

function buildUpstreamUrl(baseUrl: string, path: string, searchParams: URLSearchParams): string {
  const query = searchParams.toString();
  return `${baseUrl}${path.startsWith('/') ? path : `/${path}`}${query ? `?${query}` : ''}`;
}

/**
 * Replace the model id inside `/models/<id>` so route aliases work for native
 * clients. Everything else in the path is left byte-for-byte identical.
 */
export function rewriteModelInPath(path: string, model: string): string {
  const match = MODEL_SEGMENT.exec(path);
  if (!match) return path;
  const start = match.index + '/models/'.length;
  const end = start + match[1].length;
  return `${path.slice(0, start)}${model}${path.slice(end)}`;
}

function copyRequestHeaders(source: Headers): Headers {
  const headers = new Headers();
  source.forEach((value, key) => {
    if (!STRIPPED_REQUEST_HEADERS.has(key.toLowerCase())) {
      headers.set(key, value);
    }
  });
  return headers;
}

/**
 * Stream the upstream response through untouched (works for SSE and JSON alike).
 *
 * The one rewrite: the Files API answers a resumable upload with an absolute
 * `x-goog-upload-url` that clients PUT to directly. Left as-is it would point at
 * googleapis.com and bypass the proxy (and its key rotation), so the origin is
 * remapped back onto this worker's `/google` mount.
 */
function passThrough(upstream: Response, requestUrl: string, upstreamBase: string): Response {
  const headers = new Headers();
  upstream.headers.forEach((value, key) => {
    if (!STRIPPED_RESPONSE_HEADERS.has(key.toLowerCase())) {
      headers.set(key, value);
    }
  });

  const uploadUrl = headers.get('x-goog-upload-url');
  if (uploadUrl) {
    headers.set('x-goog-upload-url', remapUploadUrl(uploadUrl, requestUrl, upstreamBase));
  }

  applyCors(headers);
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

/**
 * Rewrite an absolute upstream URL onto the proxy origin, keeping path, query
 * and the `upload_id` intact. Any `key` param is dropped — the proxy injects
 * the real key itself.
 */
export function remapUploadUrl(
  uploadUrl: string,
  requestUrl: string,
  upstreamBase: string
): string {
  let target: URL;
  try {
    target = new URL(uploadUrl, upstreamBase);
  } catch {
    return uploadUrl;
  }

  const base = new URL(upstreamBase);
  if (target.origin !== base.origin) return uploadUrl;

  const proxy = new URL(requestUrl);
  target.protocol = proxy.protocol;
  target.host = proxy.host;
  target.pathname = `/google${target.pathname}`;
  target.searchParams.delete('key');
  return target.toString();
}

// =============================================================================
// Errors
// =============================================================================

/** Google-shaped error, so native clients can parse the failures this proxy raises. */
export class GoogleProxyError extends Error {
  constructor(
    public statusCode: number,
    message: string,
    public status: string = 'INVALID_ARGUMENT'
  ) {
    super(message);
    this.name = 'GoogleProxyError';
  }
}

function googleErrorResponse(statusCode: number, message: string, status: string): Response {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  applyCors(headers);
  return new Response(
    JSON.stringify({
      error: { code: statusCode, message, status },
    }),
    { status: statusCode, headers }
  );
}

/**
 * Replay an upstream error body unchanged. Google already returns the canonical
 * `{ error: { code, message, status, details } }` envelope; re-wrapping it would
 * drop `details` (e.g. `API_KEY_INVALID`, `RESOURCE_EXHAUSTED` retry hints).
 */
function passthroughError(statusCode: number, errorText: string): Response {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  applyCors(headers);
  const body =
    errorText.trim().length > 0
      ? errorText
      : JSON.stringify({ error: { code: statusCode, message: `Upstream returned ${statusCode}` } });
  return new Response(body, { status: statusCode, headers });
}

export function isGoogleProxyError(error: unknown): error is GoogleProxyError {
  return error instanceof GoogleProxyError;
}

/**
 * Rotate keys on quota / capacity failures and on key problems. A malformed
 * request (400 INVALID_ARGUMENT) is deterministic — retrying it would only burn
 * every key in the pool.
 */
function shouldRotateGoogleKey(statusCode: number, errorText: string): boolean {
  if (statusCode === 401 || statusCode === 403) return true;
  if (errorText.includes('API_KEY_INVALID') || errorText.includes('API key not valid')) {
    return true;
  }
  return shouldRotateKey(statusCode, errorText);
}

async function safeReadText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

function truncate(text: string, max = 300): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, x-api-key, x-goog-api-key, x-goog-api-client',
  'Access-Control-Max-Age': '86400',
};

function applyCors(headers: Headers): void {
  for (const [key, value] of Object.entries(CORS_HEADERS)) {
    headers.set(key, value);
  }
}

// =============================================================================
// Path helpers (exported for tests)
// =============================================================================

/** Strip the `/google` mount prefix, keeping the rest of the path intact. */
export function stripMountPrefix(pathname: string): string {
  if (pathname === '/google') return '/';
  if (pathname.startsWith('/google/')) return pathname.slice('/google'.length);
  return pathname;
}

/** Extract `gemini-2.5-flash` from `/v1beta/models/gemini-2.5-flash:generateContent`. */
export function extractPathModel(pathname: string): string | undefined {
  const match = MODEL_SEGMENT.exec(pathname);
  return match ? decodeURIComponent(match[1]) : undefined;
}
