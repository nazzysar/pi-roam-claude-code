import * as http from "node:http";
import * as https from "node:https";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { proxyAgent } from "./env.ts";
import type { AnthropicStreamEvent, NativeMessage } from "./native-types.ts";

function copy<T>(value: T): T {
  return structuredClone(value);
}

/**
 * A finished call's input, `{}` where its text is no JSON object: cut off by the token limit, or malformed. That is an
 * answer, not a failed request. Pi reads the same text itself (`EventTranslator`) and says what was wrong with it.
 */
function toolInput(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export class AnthropicCapture {
  message?: NativeMessage;
  complete = false;
  /** Error reported inside an otherwise successful (HTTP 200) event stream. */
  error?: string;
  /** The `error.type` of that stream error, such as `overloaded_error`. */
  errorType?: string;
  private pending = "";
  private readonly decoder = new TextDecoder();
  private readonly nativeToContent = new Map<number, number>();
  private readonly argumentsByIndex = new Map<number, string>();

  private readonly onEvent?: (event: AnthropicStreamEvent) => void;

  constructor(onEvent?: (event: AnthropicStreamEvent) => void) {
    this.onEvent = onEvent;
  }

  feed(chunk: Uint8Array): void {
    this.pending += this.decoder.decode(chunk, { stream: true });
    this.consumeFrames();
  }

  finish(): void {
    this.pending += this.decoder.decode();
    this.consumeFrames();
    if (this.pending.trim()) {
      const trailing = this.pending;
      this.pending = "";
      this.consumeFrame(trailing);
    }
  }

  private consumeFrames(): void {
    for (;;) {
      const match = /\r?\n\r?\n/u.exec(this.pending);
      if (!match) return;
      const frame = this.pending.slice(0, match.index);
      this.pending = this.pending.slice(match.index + match[0].length);
      this.consumeFrame(frame);
    }
  }

  private consumeFrame(frame: string): void {
    const data = frame
      .split(/\r?\n/u)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (!data || data === "[DONE]") return;
    const event = JSON.parse(data) as AnthropicStreamEvent;
    this.apply(event);
    this.onEvent?.(event);
  }

  private blockAt(nativeIndex: number) {
    const contentIndex = this.nativeToContent.get(nativeIndex);
    if (contentIndex === undefined) return undefined;
    return this.message?.content[contentIndex];
  }

  private apply(event: AnthropicStreamEvent): void {
    switch (event.type) {
      case "message_start":
        this.message = copy(event.message);
        if (!Array.isArray(this.message.content)) this.message.content = [];
        this.nativeToContent.clear();
        this.argumentsByIndex.clear();
        break;
      case "content_block_start":
        if (this.message) {
          const existing = this.nativeToContent.get(event.index);
          if (existing !== undefined) {
            this.message.content[existing] = copy(event.content_block);
          } else {
            const contentIndex = this.message.content.length;
            this.nativeToContent.set(event.index, contentIndex);
            this.message.content.push(copy(event.content_block));
          }
        }
        break;
      case "content_block_delta": {
        const block = this.blockAt(event.index);
        if (!block) break;
        const delta = event.delta;
        if (delta.type === "text_delta" && block.type === "text") block.text += delta.text;
        else if (delta.type === "thinking_delta" && block.type === "thinking") block.thinking += delta.thinking;
        else if (delta.type === "signature_delta" && block.type === "thinking") {
          block.signature = (block.signature ?? "") + delta.signature;
        } else if (delta.type === "input_json_delta" && block.type === "tool_use") {
          this.argumentsByIndex.set(event.index, (this.argumentsByIndex.get(event.index) ?? "") + delta.partial_json);
        }
        break;
      }
      case "content_block_stop": {
        const block = this.blockAt(event.index);
        if (block?.type === "tool_use" && this.argumentsByIndex.has(event.index)) {
          block.input = toolInput(this.argumentsByIndex.get(event.index) ?? "");
          this.argumentsByIndex.delete(event.index);
        }
        break;
      }
      case "message_delta":
        if (this.message) {
          Object.assign(this.message, event.delta);
          if (Array.isArray(event.input_transformations)) this.message.input_transformations = copy(event.input_transformations);
          if (event.usage) this.message.usage = { ...this.message.usage, ...event.usage } as NativeMessage["usage"];
        }
        break;
      case "message_stop":
        this.complete = !!this.message?.stop_reason;
        break;
      case "error": {
        const { type, message } = event.error ?? {};
        this.errorType = type;
        this.error = [type, message].filter(Boolean).join(": ") || "unknown stream error";
        break;
      }
    }
  }
}

/** An HTTP response's status and headers, as pi-ai's `onResponse` gets them. */
export interface RelayResponse {
  status: number;
  headers: Record<string, string>;
}

interface Destroyable {
  destroy(error?: Error): void;
}

const STRIPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "proxy-authorization",
  "proxy-connection",
  "accept-encoding",
]);

const STRIPPED_RESPONSE_HEADERS = new Set(["connection", "transfer-encoding", "server", "date"]);

/**
 * Describe a relay failure without losing what Node puts outside `message`:
 * connection errors carry their reason in `code`, and a connection attempt to
 * every address of a host fails with an `AggregateError` that has no message.
 */
export function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) return "UnknownError";
  let text = error.message ? `${error.name}: ${error.message}` : error.name;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && !text.includes(code)) text += ` (${code})`;
  if (error instanceof AggregateError && error.errors.length > 0) {
    text += ` [${error.errors.map(describeFailure).join("; ")}]`;
  }
  return text;
}

const TRANSPORT_ERROR_CODES = new Set(["ECONNRESET", "ECONNABORTED", "EPIPE", "ETIMEDOUT"]);

/** A socket or TLS failure, as opposed to an answer from the server. */
function isTransportError(error: unknown): boolean {
  if (error instanceof AggregateError && error.errors.length > 0) {
    return error.errors.some(isTransportError);
  }
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "";
  return (
    TRANSPORT_ERROR_CODES.has(code) ||
    code.startsWith("ERR_SSL_") ||
    /socket hang up|SSL routines/u.test(String(error))
  );
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class TurnRelay {
  /** The waits before each retry of a request that failed in transport before Claude Code got a byte of the response. */
  static transportRetryDelaysMs = [250, 1_000, 2_000];

  capture: AnthropicCapture;
  used = false;
  denied = 0;
  status?: number;
  requestId?: string;
  failure?: string;
  /** The upstream request failed before Anthropic sent a response status. */
  upstreamFailed = false;
  errorBody = Buffer.alloc(0);
  requestBody?: Buffer;
  /** When Anthropic last sent anything, its pings included (`performance.now()`); 0: not yet. */
  lastActivity = 0;

  private readonly upstream: URL;
  private readonly prefix = `/turn/${randomBytes(32).toString("base64url")}`;
  private readonly server: http.Server;
  private readonly sockets = new Set<Destroyable>();
  private readonly active = new Set<Promise<void>>();
  private cancelled = false;
  private closed = false;
  private turnAbort = new AbortController();
  private baseUrl?: string;
  /** A request gets the one that was set when it came in, not when its body was read. */
  transformRequest?: (body: Buffer) => Buffer | Promise<Buffer>;
  /** Told of the turn's response before its body is read. */
  onResponse?: (response: RelayResponse) => void | Promise<void>;
  private requestBetas: string[] = [];

  private readonly timeoutMs: number;
  private readonly env: Record<string, string | undefined>;

  constructor(
    upstream = "https://api.anthropic.com",
    timeoutMs = 180_000,
    onEvent?: (event: AnthropicStreamEvent) => void,
    transformRequest?: (body: Buffer) => Buffer | Promise<Buffer>,
    requestBetas: string[] = [],
    /** Whose proxy settings the request to Anthropic follows. */
    env: Record<string, string | undefined> = {},
  ) {
    this.timeoutMs = timeoutMs;
    this.env = env;
    this.upstream = new URL(upstream);
    const loopback = ["127.0.0.1", "::1", "localhost"].includes(this.upstream.hostname);
    if (
      (this.upstream.protocol !== "https:" && !(this.upstream.protocol === "http:" && loopback)) ||
      this.upstream.username ||
      this.upstream.password ||
      this.upstream.search ||
      this.upstream.hash
    ) {
      throw new Error("Claude Code upstream must be HTTPS or a loopback HTTP fixture");
    }
    this.capture = new AnthropicCapture(onEvent);
    this.transformRequest = transformRequest;
    this.requestBetas = requestBetas;
    this.server = http.createServer((request, response) => {
      const operation = this.handle(request, response).finally(() => this.active.delete(operation));
      this.active.add(operation);
    });
  }

  /** Arm the persistent relay for one new Claude turn. */
  beginTurn(
    onEvent?: (event: AnthropicStreamEvent) => void,
    transformRequest?: (body: Buffer) => Buffer | Promise<Buffer>,
    requestBetas: string[] = [],
    onResponse?: (response: RelayResponse) => void | Promise<void>,
  ): void {
    if (this.closed) throw new Error("Claude Code turn relay is closed");
    if (this.active.size > 0) throw new Error("Claude Code turn relay still has an active request");
    this.capture = new AnthropicCapture(onEvent);
    this.used = false;
    this.denied = 0;
    this.status = undefined;
    this.requestId = undefined;
    this.failure = undefined;
    this.upstreamFailed = false;
    this.errorBody = Buffer.alloc(0);
    this.requestBody = undefined;
    this.transformRequest = transformRequest;
    this.requestBetas = requestBetas;
    this.onResponse = onResponse;
    this.lastActivity = 0;
    this.cancelled = false;
    this.turnAbort = new AbortController();
  }

  /** Beta features the rewritten body turned out to need; for `transformRequest`, before the headers are made. */
  requireBetas(betas: string[]): void {
    this.requestBetas = [...this.requestBetas, ...betas];
  }

  /** Disarm the current turn without closing the worker-scoped HTTP server. */
  finishTurn(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.turnAbort.abort();
    for (const socket of this.sockets) socket.destroy(new Error("Claude Code request aborted"));
    this.sockets.clear();
    this.server.closeAllConnections?.();
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      this.server.once("error", onError);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", onError);
        resolve();
      });
    });
    const address = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${address.port}${this.prefix}`;
    return this.baseUrl;
  }

  /** What Anthropic said was wrong, after its error's type, by which Pi tells a request that is too large. */
  errorText(): string {
    if (this.capture.error) return this.capture.error;
    const text = this.errorBody.toString("utf8");
    try {
      const { error } = JSON.parse(text) as { error?: { type?: unknown; message?: unknown } };
      if (typeof error?.message !== "string") return text;
      return typeof error.type === "string" ? `${error.type}: ${error.message}` : error.message;
    } catch {
      return text;
    }
  }

  abort(): void {
    this.finishTurn();
  }

  async settled(): Promise<void> {
    await Promise.allSettled([...this.active]);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.abort();
    await new Promise<void>((resolve) => {
      if (!this.server.listening) return resolve();
      this.server.close(() => resolve());
    });
    await this.settled();
  }

  private async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method !== "POST" || requestUrl.pathname !== `${this.prefix}/v1/messages` || request.headers.origin) {
      response.writeHead(404).end();
      return;
    }

    if (this.cancelled || this.used) {
      this.denied += 1;
      const body = Buffer.from(
        JSON.stringify({
          type: "error",
          error: { type: "invalid_request_error", message: "PI_CLAUDE_CODE_TURN_RELAY_CONSUMED" },
        }),
      );
      response.writeHead(400, { "content-type": "application/json", "content-length": body.length }).end(body);
      return;
    }
    this.used = true;
    const transform = this.transformRequest;
    const turnSignal = this.turnAbort.signal;
    this.sockets.add(request);
    this.sockets.add(response);

    let upstreamRequest: http.ClientRequest | undefined;
    try {
      let body = await this.readBody(request);
      if (transform) body = await transform(body);
      this.requestBody = Buffer.from(body);
      if (this.cancelled) {
        if (!response.headersSent) response.writeHead(499).end();
        return;
      }

      const headers: http.OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(request.headers)) {
        if (!STRIPPED_REQUEST_HEADERS.has(name.toLowerCase()) && value !== undefined) headers[name] = value;
      }
      headers["accept-encoding"] = "identity";
      headers["content-length"] = body.length;
      if (this.requestBetas.length > 0) {
        const existing = Array.isArray(headers["anthropic-beta"])
          ? headers["anthropic-beta"].join(",")
          : String(headers["anthropic-beta"] ?? "");
        headers["anthropic-beta"] = [
          ...new Set([
            ...existing
              .split(",")
              .map((value) => value.trim())
              .filter(Boolean),
            ...this.requestBetas,
          ]),
        ].join(",");
      }

      const pathPrefix = this.upstream.pathname.replace(/\/$/u, "");
      const secure = this.upstream.protocol === "https:";
      const transport = secure ? https : http;
      // Only through a proxy's tunnel, which doesn't show it the login: plain HTTP goes to a loopback fixture alone.
      const agent = secure ? proxyAgent(this.env) : undefined;
      let upstreamResponse: http.IncomingMessage;
      for (let attempt = 0; ; attempt += 1) {
        const req = transport.request({
          protocol: this.upstream.protocol,
          hostname: this.upstream.hostname,
          port: this.upstream.port || undefined,
          method: "POST",
          path: `${pathPrefix}/v1/messages${requestUrl.search}`,
          headers,
          agent,
          timeout: this.timeoutMs,
        });
        upstreamRequest = req;
        // Node's `timeout` option only emits `"timeout"`; destroy the socket so stalled connections fail with ETIMEDOUT.
        req.once("timeout", () => {
          const timeoutError = Object.assign(new Error("Claude Code upstream request timed out"), {
            code: "ETIMEDOUT",
          });
          req.destroy(timeoutError);
        });
        this.sockets.add(req);
        try {
          upstreamResponse = await new Promise<http.IncomingMessage>((resolve, reject) => {
            req.once("response", resolve);
            req.once("error", reject);
            req.end(body);
          });
          break;
        } catch (error) {
          // Nothing reached Claude Code yet, so the same body can go again; an HTTP status never lands here.
          const delay = TurnRelay.transportRetryDelaysMs[attempt];
          if (this.cancelled || delay === undefined || !isTransportError(error)) throw error;
          this.sockets.delete(req);
          req.destroy();
          await abortableDelay(delay, turnSignal);
          if (this.cancelled) throw error;
        }
      }
      this.sockets.add(upstreamResponse);
      this.lastActivity = performance.now();
      this.status = upstreamResponse.statusCode;
      this.requestId =
        String(upstreamResponse.headers["request-id"] ?? upstreamResponse.headers["x-request-id"] ?? "") || undefined;

      const headersOf = Object.entries(upstreamResponse.headers).flatMap(([name, value]) =>
        value === undefined ? [] : [[name, Array.isArray(value) ? value.join(", ") : value] as const],
      );
      await this.onResponse?.({ status: upstreamResponse.statusCode ?? 0, headers: Object.fromEntries(headersOf) });

      const responseHeaders: http.OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(upstreamResponse.headers)) {
        if (!STRIPPED_RESPONSE_HEADERS.has(name.toLowerCase()) && value !== undefined) responseHeaders[name] = value;
      }
      responseHeaders.connection = "close";
      response.writeHead(upstreamResponse.statusCode ?? 502, responseHeaders);

      for await (const rawChunk of upstreamResponse) {
        this.lastActivity = performance.now();
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        if (this.status === 200) this.capture.feed(chunk);
        else if (this.errorBody.length < 65_536) {
          this.errorBody = Buffer.concat([this.errorBody, chunk]).subarray(0, 65_536);
        }
        if (!response.write(chunk)) await this.waitForDrain(response);
      }
      if (this.status === 200) this.capture.finish();
      response.end();
    } catch (error) {
      this.failure = describeFailure(error);
      this.upstreamFailed = upstreamRequest !== undefined && this.status === undefined && !this.cancelled;
      if (!response.headersSent) response.writeHead(this.cancelled ? 499 : 502).end();
      else response.destroy();
    } finally {
      if (upstreamRequest) this.sockets.delete(upstreamRequest);
      this.sockets.delete(request);
      this.sockets.delete(response);
      upstreamRequest?.destroy();
    }
  }

  private async waitForDrain(response: http.ServerResponse): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        response.off("drain", onDrain);
        response.off("close", onClose);
        response.off("error", onError);
      };
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onClose = () => {
        cleanup();
        reject(new Error("Claude Code disconnected from the turn relay"));
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      response.once("drain", onDrain);
      response.once("close", onClose);
      response.once("error", onError);
    });
  }

  private async readBody(request: http.IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const rawChunk of request) chunks.push(Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk));
    return Buffer.concat(chunks);
  }
}
