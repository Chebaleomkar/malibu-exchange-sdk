import { AbortError, ApiError, MalibuError, TimeoutError } from "./errors.js";
import { isPlainObject } from "./jcs.js";
import { KeyRing, type PublicKeyEntry } from "./keys.js";
import { SseDecoder, type SseEvent } from "./sse.js";
import type {
  AnthropicMessagesResponse,
  AnthropicStreamEvent,
  ChatCompletionChunk,
  ChatCompletionRequest,
  ChatCompletionResponse,
  MarketSummary,
  MessagesRequest,
} from "./types.js";

/** Production base URL of Malibu Exchange. */
export const DEFAULT_BASE_URL = "https://exchange.malibu.tech";
/** Default `anthropic-version` header sent to `POST /v1/messages`. */
export const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";
/** Default `ClientOptions.timeoutMs`. */
const DEFAULT_TIMEOUT_MS = 60_000;
/** Longest delay `setTimeout` accepts; it fires after 1 ms for anything larger. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/** Minimal fetch response shape needed by the client (works with Node's fetch or any wrapper). */
export interface FetchLikeResponse {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  body: AsyncIterable<Uint8Array | string> | null;
}

/** Minimal fetch function type accepted by `ClientOptions.fetch`. */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<FetchLikeResponse>;

/** Per-call limits accepted by every request method. */
export interface CallOptions {
  /** Overrides `ClientOptions.timeoutMs` for this call; `null` disables the timeout. */
  timeoutMs?: number | null;
  /** Cancels the call, or the stream it returned, with an `AbortError`. */
  signal?: AbortSignal;
}

/** Per-request headers and options. Unset fields are omitted from the request. */
export interface RequestOptions extends CallOptions {
  /** `X-CE-Pin-Offer`: pin the request to one offer id. */
  pinOffer?: string;
  /** `X-CE-Free-Only`: only $0 promo offers may serve the request. */
  freeOnly?: boolean;
  /** `X-CE-Tag`: request tag (max 64 chars). */
  tag?: string;
  /** `Idempotency-Key`: idempotency key. */
  idempotencyKey?: string;
  /** `X-PAYMENT`: stateless x402 payment payload. */
  payment?: string;
  /** `X-CE-Explain: true` when set to `true`. */
  explain?: boolean;
  /** `anthropic-version` header for `/v1/messages` (defaults to `2023-06-01`). */
  anthropicVersion?: string;
  /** `anthropic-beta` header for `/v1/messages`. */
  anthropicBeta?: string;
}

/** Options for constructing a client. */
export interface ClientOptions {
  /** Buyer API key; sent as `Authorization: Bearer <key>`. */
  apiKey?: string;
  /** API root; defaults to `https://exchange.malibu.tech`. */
  baseUrl?: string;
  /** Default request options applied to every call. */
  defaultOptions?: Omit<RequestOptions, keyof CallOptions>;
  /** Override the fetch implementation (defaults to global `fetch`). */
  fetch?: FetchLike;
  /**
   * Time limit in milliseconds for each call, including the response body; defaults to 60000.
   * For streams it limits the wait for the headers and then for each chunk, not the total duration.
   * `null` disables the timeout.
   */
  timeoutMs?: number | null;
}

/** Response headers exposed by the exchange on inference calls. */
export interface ResponseMeta {
  jobId?: string;
  buyerLimitNanos?: string;
  effectiveMaxTokens?: string;
  remainingBalanceNanos?: string;
  ignoredFields: string[];
}

function headerValue(headers: FetchLikeResponse["headers"], name: string): string | undefined {
  const value = headers.get(name);
  return value === null ? undefined : value;
}

function responseMeta(headers: FetchLikeResponse["headers"]): ResponseMeta {
  const meta: ResponseMeta = { ignoredFields: [] };
  const jobId = headerValue(headers, "x-ce-job-id");
  if (jobId !== undefined) meta.jobId = jobId;
  const buyerLimit = headerValue(headers, "x-ce-buyer-limit-nanos");
  if (buyerLimit !== undefined) meta.buyerLimitNanos = buyerLimit;
  const effectiveMax = headerValue(headers, "x-ce-effective-max-tokens");
  if (effectiveMax !== undefined) meta.effectiveMaxTokens = effectiveMax;
  const remaining = headerValue(headers, "x-ce-remaining-balance-nanos");
  if (remaining !== undefined) meta.remainingBalanceNanos = remaining;
  const ignored = headerValue(headers, "x-ce-ignored-fields");
  if (ignored !== undefined) {
    meta.ignoredFields = ignored
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
  }
  return meta;
}

function mergeOptions(base: RequestOptions, call: RequestOptions): RequestOptions {
  const merged: RequestOptions = {};
  const pinOffer = call.pinOffer ?? base.pinOffer;
  if (pinOffer !== undefined) merged.pinOffer = pinOffer;
  const freeOnly = call.freeOnly ?? base.freeOnly;
  if (freeOnly !== undefined) merged.freeOnly = freeOnly;
  const tag = call.tag ?? base.tag;
  if (tag !== undefined) merged.tag = tag;
  const idempotencyKey = call.idempotencyKey ?? base.idempotencyKey;
  if (idempotencyKey !== undefined) merged.idempotencyKey = idempotencyKey;
  const payment = call.payment ?? base.payment;
  if (payment !== undefined) merged.payment = payment;
  const explain = call.explain ?? base.explain;
  if (explain !== undefined) merged.explain = explain;
  const anthropicVersion = call.anthropicVersion ?? base.anthropicVersion;
  if (anthropicVersion !== undefined) merged.anthropicVersion = anthropicVersion;
  const anthropicBeta = call.anthropicBeta ?? base.anthropicBeta;
  if (anthropicBeta !== undefined) merged.anthropicBeta = anthropicBeta;
  return merged;
}

function buildHeaders(
  apiKey: string | undefined,
  options: RequestOptions,
  anthropic: boolean,
  accept: string,
  hasBody: boolean,
): Record<string, string> {
  const headers: Record<string, string> = { Accept: accept };
  if (hasBody) {
    headers["Content-Type"] = "application/json";
  }
  if (apiKey !== undefined) {
    headers["Authorization"] = `Bearer ${apiKey}`;
  }
  if (options.pinOffer !== undefined) {
    headers["X-CE-Pin-Offer"] = options.pinOffer;
  }
  if (options.freeOnly !== undefined) {
    headers["X-CE-Free-Only"] = options.freeOnly ? "true" : "false";
  }
  if (options.tag !== undefined) {
    headers["X-CE-Tag"] = options.tag;
  }
  if (options.idempotencyKey !== undefined) {
    headers["Idempotency-Key"] = options.idempotencyKey;
  }
  if (options.payment !== undefined) {
    headers["X-PAYMENT"] = options.payment;
  }
  if (options.explain === true) {
    headers["X-CE-Explain"] = "true";
  }
  if (anthropic) {
    headers["anthropic-version"] = options.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION;
    if (options.anthropicBeta !== undefined) {
      headers["anthropic-beta"] = options.anthropicBeta;
    }
  }
  return headers;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function buildApiError(response: FetchLikeResponse, limit: CallLimit): Promise<ApiError> {
  const status = response.status;
  let body = "";
  try {
    body = await limit.race(() => response.text());
  } catch (error) {
    if (limit.failure !== undefined) throw limit.failure;
    // Keep an empty body when the error response could not be read.
  }

  let apiCode: string | undefined;
  let message = body.trim().length > 0 ? body : `HTTP ${status}`;
  try {
    const parsed = JSON.parse(body) as unknown;
    if (isPlainObject(parsed) && isPlainObject(parsed["error"])) {
      const errorObj = parsed["error"];
      const code = errorObj["code"];
      const errorText = errorObj["message"];
      if (typeof code === "string") {
        apiCode = code;
      }
      if (typeof errorText === "string" && errorText.length > 0) {
        message = errorText;
      }
    }
  } catch {
    // Body is not JSON; fall back to the raw text above.
  }
  return new ApiError(status, message, { apiCode, body });
}

/** Release the connection of a response that will not be read. */
async function discardBody(response: FetchLikeResponse): Promise<void> {
  try {
    await response.body?.[Symbol.asyncIterator]().return?.();
  } catch {
    // A `fetch` override may already have read or locked the body.
  }
}

type FetchInit = Parameters<FetchLike>[1];

function checkTimeout(timeoutMs: number | null): number | null {
  if (timeoutMs !== null && !(typeof timeoutMs === "number" && timeoutMs > 0 && timeoutMs <= MAX_TIMEOUT_MS)) {
    throw new RangeError(`timeoutMs must be null or a number above 0 and at most ${MAX_TIMEOUT_MS}`);
  }
  return timeoutMs;
}

/** Applies `timeoutMs` and the caller's `signal` to one call, even if a `fetch` override ignores its signal. */
class CallLimit {
  /** Set once the call has timed out or been aborted. */
  failure: TimeoutError | AbortError | undefined;
  /** Current request, for error messages. */
  what = "request";
  private readonly controller = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private rejectPending: ((error: unknown) => void) | undefined;

  constructor(
    private readonly timeoutMs: number | null,
    private readonly callerSignal: AbortSignal | undefined,
  ) {
    callerSignal?.addEventListener("abort", this.onAbort);
    if (callerSignal?.aborted) this.onAbort();
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  startTimer(): void {
    this.stopTimer();
    if (this.timeoutMs === null || this.failure !== undefined) return;
    this.timer = setTimeout(
      () => this.fail(new TimeoutError(`${this.what} timed out after ${this.timeoutMs} ms`)),
      this.timeoutMs,
    );
    this.timer.unref?.();
  }

  stopTimer(): void {
    clearTimeout(this.timer);
  }

  /** Settle with `work`, or reject with `failure` as soon as there is one. */
  race<T>(work: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.failure !== undefined) {
        reject(this.failure);
        return;
      }
      this.rejectPending = reject;
      Promise.resolve(work()).then(resolve, reject);
    });
  }

  close(): void {
    this.stopTimer();
    this.callerSignal?.removeEventListener("abort", this.onAbort);
  }

  private readonly onAbort = (): void => {
    this.fail(new AbortError(`${this.what} aborted`, { cause: this.callerSignal?.reason }));
  };

  private fail(error: TimeoutError | AbortError): void {
    this.failure = error;
    this.close();
    this.rejectPending?.(error);
    this.controller.abort(error);
  }
}

/** Typed client for the Malibu Exchange HTTP API. */
export class MalibuClient {
  private readonly baseUrl: string;
  private readonly authKey: string | undefined;
  private readonly defaultOptions: RequestOptions;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number | null;

  constructor(options: ClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.authKey = options.apiKey;
    this.defaultOptions = options.defaultOptions ?? {};
    const fetchImpl =
      options.fetch ??
      (typeof globalThis.fetch === "function"
        ? (globalThis.fetch.bind(globalThis) as unknown as FetchLike)
        : undefined);
    if (fetchImpl === undefined) {
      throw new MalibuError("http", "global fetch is not available; Node.js 20+ is required");
    }
    this.fetchImpl = fetchImpl;
    this.timeoutMs = checkTimeout(options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.timeoutMs);
  }

  /** Unauthenticated client (enough for markets and key endpoints). */
  static anonymous(options: Omit<ClientOptions, "apiKey"> = {}): MalibuClient {
    return new MalibuClient(options);
  }

  /** Base URL this client talks to. */
  baseUrlValue(): string {
    return this.baseUrl;
  }

  private startCall(options: CallOptions | undefined): CallLimit {
    const timeoutMs = options?.timeoutMs === undefined ? this.timeoutMs : checkTimeout(options.timeoutMs);
    const limit = new CallLimit(timeoutMs, options?.signal);
    limit.startTimer();
    return limit;
  }

  /** Run a non-streaming call under one limit, from the first request to the last body byte. */
  private async withLimit<T>(options: CallOptions | undefined, run: (limit: CallLimit) => Promise<T>): Promise<T> {
    const limit = this.startCall(options);
    try {
      return await run(limit);
    } finally {
      limit.close();
    }
  }

  private async sendRaw(
    limit: CallLimit,
    method: "GET" | "POST",
    path: string,
    body: unknown,
    options: RequestOptions | undefined,
    anthropic: boolean,
    accept: string,
  ): Promise<FetchLikeResponse> {
    const merged = options === undefined ? this.defaultOptions : mergeOptions(this.defaultOptions, options);
    const headers = buildHeaders(this.authKey, merged, anthropic, accept, body !== undefined);
    const init: FetchInit = { method, headers, signal: limit.signal };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
    }
    limit.what = `${method} ${path}`;
    try {
      return await limit.race(() => this.fetchImpl(`${this.baseUrl}${path}`, init));
    } catch (error) {
      if (limit.failure !== undefined) throw limit.failure;
      throw new MalibuError("http", `request failed: ${errorMessage(error)}`, { cause: error });
    }
  }

  private async sendOk(
    limit: CallLimit,
    method: "GET" | "POST",
    path: string,
    body: unknown,
    options: RequestOptions | undefined,
    anthropic: boolean,
    accept: string,
  ): Promise<FetchLikeResponse> {
    const response = await this.sendRaw(limit, method, path, body, options, anthropic, accept);
    if (!response.ok) {
      throw await buildApiError(response, limit);
    }
    return response;
  }

  private async decodeJson(limit: CallLimit, response: FetchLikeResponse, what: string): Promise<unknown> {
    let text: string;
    try {
      text = await limit.race(() => response.text());
    } catch (error) {
      if (limit.failure !== undefined) throw limit.failure;
      throw new MalibuError("http", `failed to read ${what} response: ${errorMessage(error)}`, {
        cause: error,
      });
    }
    try {
      return JSON.parse(text) as unknown;
    } catch (error) {
      throw new MalibuError("http", `failed to decode ${what} response JSON: ${errorMessage(error)}`, {
        cause: error,
      });
    }
  }

  private async decodeObject<T>(limit: CallLimit, response: FetchLikeResponse, what: string): Promise<T> {
    const body = await this.decodeJson(limit, response, what);
    if (!isPlainObject(body)) {
      throw new MalibuError("http", `${what} response must be a JSON object`);
    }
    return body as unknown as T;
  }

  private decodeKeys(body: unknown): PublicKeyEntry[] {
    if (!isPlainObject(body) || !Array.isArray(body["keys"])) {
      throw new MalibuError("http", 'expected a {"keys": [...]} key document');
    }
    return [...new KeyRing(body["keys"] as PublicKeyEntry[]).entries()];
  }

  /**
   * `GET /v1/exchange/public-keys`: live public verification keys.
   *
   * Falls back to [`wellKnownKeys`](#wellknownkeys) when that path answers
   * 404 (production serves the key ring at the spec-documented
   * `.well-known/keys.json`).
   */
  async publicKeys(options?: CallOptions): Promise<PublicKeyEntry[]> {
    return this.withLimit(options, async (limit) => {
      const response = await this.sendRaw(
        limit,
        "GET",
        "/v1/exchange/public-keys",
        undefined,
        undefined,
        false,
        "application/json",
      );
      if (response.status === 404) {
        void discardBody(response);
        return this.fetchWellKnownKeys(limit);
      }
      if (!response.ok) {
        throw await buildApiError(response, limit);
      }
      return this.decodeKeys(await this.decodeJson(limit, response, "public-keys"));
    });
  }

  /** `GET /v1/exchange/.well-known/keys.json`: active and historical keys. */
  async wellKnownKeys(options?: CallOptions): Promise<PublicKeyEntry[]> {
    return this.withLimit(options, (limit) => this.fetchWellKnownKeys(limit));
  }

  private async fetchWellKnownKeys(limit: CallLimit): Promise<PublicKeyEntry[]> {
    const response = await this.sendOk(
      limit,
      "GET",
      "/v1/exchange/.well-known/keys.json",
      undefined,
      undefined,
      false,
      "application/json",
    );
    return this.decodeKeys(await this.decodeJson(limit, response, "well-known keys"));
  }

  /** Fetch the live key document and return a [`KeyRing`]. */
  async keyRing(options?: CallOptions): Promise<KeyRing> {
    return new KeyRing(await this.publicKeys(options));
  }

  /** `GET /v1/exchange/markets`: public model summaries. */
  async markets(options?: CallOptions): Promise<MarketSummary[]> {
    return this.withLimit(options, async (limit) => {
      const response = await this.sendOk(
        limit,
        "GET",
        "/v1/exchange/markets",
        undefined,
        undefined,
        false,
        "application/json",
      );
      const body = await this.decodeJson(limit, response, "markets");
      if (!Array.isArray(body)) {
        throw new MalibuError("http", "markets response must be a JSON array");
      }
      return body as MarketSummary[];
    });
  }

  /** `POST /v1/chat/completions` (non-streaming). */
  async chatCompletion(
    request: ChatCompletionRequest,
    options?: RequestOptions,
  ): Promise<ChatCompletionResponse> {
    return (await this.chatCompletionWithMeta(request, options)).body;
  }

  /** `POST /v1/chat/completions` (non-streaming), also returning `X-CE-*` metadata. */
  async chatCompletionWithMeta(
    request: ChatCompletionRequest,
    options?: RequestOptions,
  ): Promise<{ meta: ResponseMeta; body: ChatCompletionResponse }> {
    return this.withLimit(options, async (limit) => {
      const response = await this.sendOk(
        limit,
        "POST",
        "/v1/chat/completions",
        request,
        options,
        false,
        "application/json",
      );
      const meta = responseMeta(response.headers);
      const body = await this.decodeObject<ChatCompletionResponse>(limit, response, "chat completion");
      return { meta, body };
    });
  }

  /**
   * `POST /v1/chat/completions` with `stream: true`.
   *
   * Resolves once the HTTP response is accepted; iterate `events` to consume
   * parsed SSE chunks until `[DONE]` or EOF.
   */
  async chatCompletionStream(
    request: ChatCompletionRequest,
    options?: RequestOptions,
  ): Promise<{ meta: ResponseMeta; events: AsyncGenerator<ChatCompletionChunk> }> {
    const streaming: ChatCompletionRequest = { ...request, stream: true };
    const { limit, response } = await this.openStream("/v1/chat/completions", streaming, options, false);
    const meta = responseMeta(response.headers);
    return { meta, events: this.parseChatStream(limit, response) };
  }

  /** `POST /v1/messages` (Anthropic-compatible, non-streaming). */
  async messages(
    request: MessagesRequest,
    options?: RequestOptions,
  ): Promise<AnthropicMessagesResponse> {
    return (await this.messagesWithMeta(request, options)).body;
  }

  /** `POST /v1/messages` (non-streaming), also returning `X-CE-*` metadata. */
  async messagesWithMeta(
    request: MessagesRequest,
    options?: RequestOptions,
  ): Promise<{ meta: ResponseMeta; body: AnthropicMessagesResponse }> {
    return this.withLimit(options, async (limit) => {
      const response = await this.sendOk(
        limit,
        "POST",
        "/v1/messages",
        request,
        options,
        true,
        "application/json",
      );
      const meta = responseMeta(response.headers);
      const body = await this.decodeObject<AnthropicMessagesResponse>(limit, response, "messages");
      return { meta, body };
    });
  }

  /**
   * `POST /v1/messages` with `stream: true`.
   *
   * Yields each SSE event with its parsed JSON `data` (or the raw string when
   * the data is not JSON).
   */
  async messagesStream(
    request: MessagesRequest,
    options?: RequestOptions,
  ): Promise<{ meta: ResponseMeta; events: AsyncGenerator<AnthropicStreamEvent> }> {
    const streaming: MessagesRequest = { ...request, stream: true };
    const { limit, response } = await this.openStream("/v1/messages", streaming, options, true);
    const meta = responseMeta(response.headers);
    return { meta, events: this.parseMessagesStream(limit, response) };
  }

  /** Send a streaming request; the returned limit stays open until `iterateEvents` ends. */
  private async openStream(
    path: string,
    request: unknown,
    options: RequestOptions | undefined,
    anthropic: boolean,
  ): Promise<{ limit: CallLimit; response: FetchLikeResponse }> {
    const limit = this.startCall(options);
    try {
      const response = await this.sendOk(limit, "POST", path, request, options, anthropic, "text/event-stream");
      limit.stopTimer();
      return { limit, response };
    } catch (error) {
      limit.close();
      throw error;
    }
  }

  private async *readChunks(limit: CallLimit, response: FetchLikeResponse): AsyncGenerator<Uint8Array | string> {
    let chunks: AsyncIterator<Uint8Array | string> | undefined;
    let reading = false;
    try {
      if (response.body === null) {
        throw new MalibuError("http", "streaming response has no body");
      }
      const iterator = (chunks = response.body[Symbol.asyncIterator]());
      while (true) {
        reading = true;
        limit.startTimer();
        const next = await limit.race(() => iterator.next());
        limit.stopTimer();
        if (next.done) {
          chunks = undefined;
          return;
        }
        reading = false;
        yield next.value;
      }
    } finally {
      limit.close();
      const closed = chunks?.return?.();
      // After a failure, closing the body can reject, or never finish if it ignores the signal.
      if (reading || limit.failure !== undefined) closed?.catch(() => {});
      else await closed;
    }
  }

  private async *iterateEvents(limit: CallLimit, response: FetchLikeResponse): AsyncGenerator<SseEvent> {
    const decoder = new TextDecoder("utf-8");
    const sse = new SseDecoder();
    for await (const chunk of this.readChunks(limit, response)) {
      const text =
        typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      for (const event of sse.push(text)) {
        if (limit.failure !== undefined) throw limit.failure;
        yield event;
      }
    }
    for (const event of sse.push(decoder.decode())) {
      yield event;
    }
    for (const event of sse.finish()) {
      yield event;
    }
  }

  private async *parseChatStream(
    limit: CallLimit,
    response: FetchLikeResponse,
  ): AsyncGenerator<ChatCompletionChunk> {
    for await (const event of this.iterateEvents(limit, response)) {
      const data = event.data.trim();
      if (data === "[DONE]") {
        return;
      }
      if (data.length === 0) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(data) as unknown;
      } catch (error) {
        throw new MalibuError("json", `invalid SSE chunk JSON: ${errorMessage(error)}`);
      }
      if (!isPlainObject(parsed)) {
        throw new MalibuError("json", "SSE chat chunk must be a JSON object");
      }
      yield parsed as unknown as ChatCompletionChunk;
    }
  }

  private async *parseMessagesStream(
    limit: CallLimit,
    response: FetchLikeResponse,
  ): AsyncGenerator<AnthropicStreamEvent> {
    for await (const event of this.iterateEvents(limit, response)) {
      const data = event.data.trim();
      if (data === "[DONE]") {
        return;
      }
      if (data.length === 0) {
        continue;
      }
      let parsed: unknown = data;
      try {
        parsed = JSON.parse(data) as unknown;
      } catch {
        // Keep raw text when the event data is not JSON.
      }
      const out: AnthropicStreamEvent = { data: parsed };
      if (event.event !== undefined) {
        out.event = event.event;
      }
      yield out;
    }
  }
}
