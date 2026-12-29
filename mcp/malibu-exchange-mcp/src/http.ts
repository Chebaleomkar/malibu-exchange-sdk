/** Minimal read-only JSON HTTP helper used by the MCP tools. */

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  /** WHATWG ReadableStream body; when present it is read incrementally with a byte cap. */
  body?: { getReader(): ReadableStreamReaderLike } | null;
  text(): Promise<string>;
}

export interface ReadableStreamReaderLike {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(reason?: unknown): Promise<void>;
}

export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<FetchResponseLike>;

/** Default per-request timeout (milliseconds). */
export const DEFAULT_TIMEOUT_MS = 15_000;
/** Default maximum response body size (bytes). */
export const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export interface HttpLimits {
  /** Abort the request (including body download) after this many milliseconds. */
  timeoutMs?: number;
  /** Reject response bodies larger than this many bytes. */
  maxResponseBytes?: number;
}

/** Thrown when a request exceeds its timeout. */
export class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

/** Thrown when a response body exceeds the configured size cap. */
export class ResponseTooLargeError extends Error {
  readonly limit: number;

  constructor(message: string, limit: number) {
    super(message);
    this.name = "ResponseTooLargeError";
    this.limit = limit;
  }
}

export class HttpError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, message: string, body: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.body = body;
  }
}

function apiMessage(body: string): string {
  try {
    const value: unknown = JSON.parse(body);
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const error = (value as Record<string, unknown>)["error"];
      if (error !== null && typeof error === "object" && !Array.isArray(error)) {
        const message = (error as Record<string, unknown>)["message"];
        if (typeof message === "string" && message.length > 0) return message;
      }
      if (typeof error === "string" && error.length > 0) return error;
      const message = (value as Record<string, unknown>)["message"];
      if (typeof message === "string" && message.length > 0) return message;
    }
  } catch {
    // Non-JSON error body; fall through to the raw body.
  }
  const trimmed = body.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 400) : "(empty body)";
}

function positiveInt(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/** Parse a positive integer from an environment value, or return undefined. */
export function parsePositiveInt(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^[0-9]+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

async function readBoundedText(
  response: FetchResponseLike,
  path: string,
  maxBytes: number,
): Promise<string> {
  const tooLarge = () =>
    new ResponseTooLargeError(
      `GET ${path} response exceeds the ${maxBytes}-byte limit`,
      maxBytes,
    );
  const declared = response.headers?.get("content-length");
  if (declared !== undefined && declared !== null && /^[0-9]+$/.test(declared.trim())) {
    if (Number(declared.trim()) > maxBytes) {
      if (response.body) await response.body.getReader().cancel().catch(() => undefined);
      throw tooLarge();
    }
  }
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw tooLarge();
      }
      chunks.push(value);
    }
    const joined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      joined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(joined);
  }
  // Fallback for fetch implementations without a streaming body.
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) throw tooLarge();
  return text;
}

/** GET a JSON document from `${baseUrl}${path}` without any credentials. */
export async function getJson(
  baseUrl: string,
  path: string,
  fetchImpl?: FetchLike,
  limits: HttpLimits = {},
): Promise<unknown> {
  const impl = fetchImpl ??
    (typeof globalThis.fetch === "function"
      ? (globalThis.fetch.bind(globalThis) as unknown as FetchLike)
      : undefined);
  if (impl === undefined) {
    throw new Error("fetch is not available; Node.js 20+ is required");
  }
  const base = baseUrl.replace(/\/+$/, "");
  const url = `${base}${path}`;
  const timeoutMs = positiveInt(limits.timeoutMs, DEFAULT_TIMEOUT_MS);
  const maxBytes = positiveInt(limits.maxResponseBytes, DEFAULT_MAX_RESPONSE_BYTES);
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new TimeoutError(`GET ${path} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
  });
  let response: FetchResponseLike;
  let text: string;
  try {
    // Race against the deadline too, so a fetch implementation that ignores
    // the abort signal still cannot stall the tool call.
    const work = (async () => {
      const res = await impl(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      return { res, body: await readBoundedText(res, path, maxBytes) };
    })();
    work.catch(() => undefined);
    const result = await Promise.race([work, deadline]);
    response = result.res;
    text = result.body;
  } catch (error) {
    if (timedOut) throw new TimeoutError(`GET ${path} timed out after ${timeoutMs} ms`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    throw new HttpError(
      response.status,
      `GET ${path} failed with HTTP ${response.status}: ${apiMessage(text)}`,
      text,
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error(`GET ${path} returned invalid JSON: ${(error as Error).message}`);
  }
}
