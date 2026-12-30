import {
  calculateCost,
  collapseSystemMessages,
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  getInitialSystemMessage,
  getSystemMessageText,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type StopReason,
  type ToolCall,
  ToolCallArgumentsStream,
  type TranscriptContext,
} from "@earendil-works/pi-roam/v1/worker";
import { describeUsageCreditsRejection, type RateLimitInfo } from "./billing.ts";
import { runClaudeRequest } from "./claude-cli.ts";
import { resolveModelCapabilities, type DiscoveredClaudeModel } from "./model-catalog.ts";
import type {
  AnthropicStreamEvent,
  NativeContentBlock,
  NativeMessage,
  NativeStopDetails,
  NativeUsage,
} from "./native-types.ts";
import {
  buildExtraBody,
  getCarriedSystemMessages,
  getInitialSystemMessages,
  makeReplayDiagnostic,
  NATIVE_TOOL_CHANGES_BETA,
  prepareFrames,
  prepareMessages,
  prepareNativeTranscript,
  prepareTools,
  requestedEffort,
  sendsErrorImages,
  TOOL_PREFIX,
  usesLegacyTools,
} from "./transcript.ts";

function emptyUsage(): AssistantMessage["usage"] {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function mapStopReason(
  reason: string | null | undefined,
  stopDetails?: NativeStopDetails | null,
): {
  stopReason: StopReason;
  errorMessage?: string;
} {
  switch (reason) {
    case "end_turn":
    case "pause_turn":
    case "stop_sequence":
      return { stopReason: "stop" };
    case "max_tokens":
    case "model_context_window_exceeded":
      return { stopReason: "length" };
    case "tool_use":
      return { stopReason: "toolUse" };
    case "refusal":
      return {
        stopReason: "error",
        errorMessage: stopDetails?.explanation || "The model refused to complete the request",
      };
    case "sensitive":
      return { stopReason: "error", errorMessage: "Provider stopped with: sensitive" };
    case "schema_enforcement_failed":
      return {
        stopReason: "error",
        errorMessage:
          "Claude's output did not match a strict schema (schema_enforcement_failed); the request can be sent again",
      };
    default:
      return { stopReason: "error", errorMessage: `Unhandled Claude Code stop reason: ${reason ?? "missing"}` };
  }
}

function updateUsage(output: AssistantMessage, model: Model<any>, usage: Partial<NativeUsage> | undefined): void {
  if (!usage) return;
  if (typeof usage.input_tokens === "number") output.usage.input = usage.input_tokens;
  if (typeof usage.output_tokens === "number") output.usage.output = usage.output_tokens;
  if (typeof usage.cache_read_input_tokens === "number") output.usage.cacheRead = usage.cache_read_input_tokens;
  if (typeof usage.cache_creation_input_tokens === "number") output.usage.cacheWrite = usage.cache_creation_input_tokens;
  const oneHour = usage.cache_creation?.ephemeral_1h_input_tokens;
  if (typeof oneHour === "number") output.usage.cacheWrite1h = oneHour;
  const thinking = usage.output_tokens_details?.thinking_tokens;
  if (typeof thinking === "number") output.usage.reasoning = thinking;
  output.usage.totalTokens =
    output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
  calculateCost(model, output.usage);
}

function comparableContent(content: AssistantMessage["content"]): unknown[] {
  return content.map((block) => {
    if (block.type === "text") return { type: "text", text: block.text };
    if (block.type === "thinking") {
      return {
        type: "thinking",
        thinking: block.thinking,
        thinkingSignature: block.thinkingSignature || undefined,
        redacted: block.redacted,
      };
    }
    return { type: "toolCall", id: block.id, name: block.name, arguments: block.arguments };
  });
}

// Claude can name a tool that Pi never declared. Pi's agent loop answers that
// with a "not found" tool result the model can recover from, so the name passes
// through rather than failing the turn.
function piToolName(nativeName: string, piNames: Map<string, string>): string {
  const wireName = nativeName.startsWith(TOOL_PREFIX) ? nativeName.slice(TOOL_PREFIX.length) : nativeName;
  return piNames.get(wireName) ?? wireName;
}

function nativeContent(content: NativeContentBlock[], piNames: Map<string, string>): AssistantMessage["content"] {
  const converted: AssistantMessage["content"] = [];
  for (const block of content) {
    if (!block) continue;
    if (block.type === "text") {
      converted.push({ type: "text", text: block.text });
    } else if (block.type === "thinking") {
      converted.push({
        type: "thinking",
        thinking: block.thinking,
        thinkingSignature: block.signature || undefined,
      });
    } else if (block.type === "redacted_thinking") {
      converted.push({
        type: "thinking",
        thinking: "[Reasoning redacted]",
        thinkingSignature: block.data,
        redacted: true,
      });
    } else if (block.type === "tool_use") {
      converted.push({
        type: "toolCall",
        id: block.id,
        name: piToolName(block.name, piNames),
        arguments: block.input as never,
      });
    }
  }
  return converted;
}

class EventTranslator {
  private readonly nativeToContent = new Map<number, number>();
  /** The arguments of the calls still streaming in, by native index: never on the blocks, which partials show. */
  private readonly openArguments = new Map<number, ToolCallArgumentsStream>();
  private sawContentEvent = false;

  private readonly model: Model<any>;
  private readonly output: AssistantMessage;
  private readonly stream: AssistantMessageEventStream;
  private readonly piNames: Map<string, string>;

  constructor(
    model: Model<any>,
    output: AssistantMessage,
    stream: AssistantMessageEventStream,
    piNames: Map<string, string>,
  ) {
    this.model = model;
    this.output = output;
    this.stream = stream;
    this.piNames = piNames;
  }

  event(event: AnthropicStreamEvent): void {
    switch (event.type) {
      case "message_start":
        if (event.message.id) this.output.responseId = event.message.id;
        if (event.message.model && event.message.model !== this.model.id) this.output.responseModel = event.message.model;
        updateUsage(this.output, this.model, event.message.usage);
        break;
      case "content_block_start":
        this.startBlock(event.index, event.content_block);
        break;
      case "content_block_delta":
        this.delta(event.index, event.delta);
        break;
      case "content_block_stop":
        this.stopBlock(event.index);
        break;
      case "message_delta": {
        if (event.delta.stop_reason) {
          this.output.rawStopReason = event.delta.stop_reason;
          const mapped = mapStopReason(event.delta.stop_reason, event.delta.stop_details);
          this.output.stopReason = mapped.stopReason;
          this.output.errorMessage = mapped.errorMessage;
        }
        updateUsage(this.output, this.model, event.usage);
        break;
      }
    }
  }

  finish(
    message: NativeMessage,
    usage: NativeUsage,
    initialSystemMessages?: unknown[],
    precedingSystemMessages?: Record<string, unknown>[],
    legacyTools = false,
    errorImages = false,
  ): void {
    // A call that never ended has the arguments that came: an answer cut off inside it.
    for (const nativeIndex of [...this.openArguments.keys()]) this.stopBlock(nativeIndex);
    this.adoptArguments(message);
    const authoritative = nativeContent(message.content, this.piNames);
    // Replayed under the name the request offers, so the history never shows a bare name working.
    for (const block of message.content) {
      if (block?.type === "tool_use" && !block.name.startsWith(TOOL_PREFIX)) block.name = `${TOOL_PREFIX}${block.name}`;
    }
    if (!this.sawContentEvent) {
      this.emitComplete(authoritative);
    } else if (JSON.stringify(comparableContent(this.output.content)) !== JSON.stringify(comparableContent(authoritative))) {
      throw new Error("Claude Code final response differs from its incremental stream");
    }

    if (message.id) this.output.responseId = message.id;
    if (message.model && message.model !== this.model.id) this.output.responseModel = message.model;
    updateUsage(this.output, this.model, usage);
    this.output.rawStopReason = message.stop_reason ?? undefined;
    const mapped = mapStopReason(message.stop_reason, message.stop_details);
    this.output.stopReason = mapped.stopReason;
    this.output.errorMessage = mapped.errorMessage;
    this.output.diagnostics = [
      ...(this.output.diagnostics ?? []),
      makeReplayDiagnostic(message, this.output, initialSystemMessages, precedingSystemMessages, legacyTools, errorImages) as never,
    ];
    const transformations = message.input_transformations;
    if (Array.isArray(transformations) && transformations.length > 0) {
      // As pi-ai's Anthropic adapter reports them: thinking the API dropped or let through although its history changed.
      this.output.diagnostics.push({
        type: "anthropic_input_transformations",
        timestamp: Date.now(),
        details: { transformations: transformations.map(({ type, path, reason }) => ({ type, path, reason })) } as never,
      });
    }
  }

  /**
   * Gives `message`'s calls the arguments read as they streamed in, which is what Pi keeps: repaired where they could be,
   * none where they were cut off or malformed. The replay data then holds the same.
   */
  private adoptArguments(message: NativeMessage): void {
    const streamed = new Map(
      this.output.content.flatMap((block) => (block.type === "toolCall" ? [[block.id, block.arguments] as const] : [])),
    );
    for (const block of message.content) {
      const own = block?.type === "tool_use" ? streamed.get(block.id) : undefined;
      if (block?.type === "tool_use" && own !== undefined) block.input = own as Record<string, unknown>;
    }
  }

  private startBlock(nativeIndex: number, native: NativeContentBlock): void {
    this.sawContentEvent = true;
    const contentIndex = this.output.content.length;
    this.nativeToContent.set(nativeIndex, contentIndex);
    if (native.type === "text") {
      this.output.content.push({ type: "text", text: native.text ?? "" });
      this.stream.push({ type: "text_start", contentIndex, partial: this.output });
    } else if (native.type === "thinking") {
      this.output.content.push({
        type: "thinking",
        thinking: native.thinking ?? "",
        thinkingSignature: native.signature,
      });
      this.stream.push({ type: "thinking_start", contentIndex, partial: this.output });
    } else if (native.type === "redacted_thinking") {
      this.output.content.push({
        type: "thinking",
        thinking: "[Reasoning redacted]",
        thinkingSignature: native.data,
        redacted: true,
      });
      this.stream.push({ type: "thinking_start", contentIndex, partial: this.output });
    } else if (native.type === "tool_use") {
      this.output.content.push({
        type: "toolCall",
        id: native.id,
        name: piToolName(native.name, this.piNames),
        arguments: (native.input ?? {}) as ToolCall["arguments"],
      });
      this.openArguments.set(nativeIndex, new ToolCallArgumentsStream());
      this.stream.push({ type: "toolcall_start", contentIndex, partial: this.output });
    }
  }

  private delta(
    nativeIndex: number,
    delta: Extract<AnthropicStreamEvent, { type: "content_block_delta" }>["delta"],
  ): void {
    const contentIndex = this.nativeToContent.get(nativeIndex);
    if (contentIndex === undefined) return;
    const block = this.output.content[contentIndex];
    if (!block) return;

    if (delta.type === "text_delta" && block.type === "text") {
      block.text += delta.text;
      this.stream.push({ type: "text_delta", contentIndex, delta: delta.text, partial: this.output });
    } else if (delta.type === "thinking_delta" && block.type === "thinking") {
      block.thinking += delta.thinking;
      this.stream.push({ type: "thinking_delta", contentIndex, delta: delta.thinking, partial: this.output });
    } else if (delta.type === "signature_delta" && block.type === "thinking") {
      block.thinkingSignature = (block.thinkingSignature ?? "") + delta.signature;
    } else if (delta.type === "input_json_delta" && block.type === "toolCall") {
      const open = this.openArguments.get(nativeIndex);
      if (!open) return;
      // Partial arguments while the call streams in, as pi-ai's own providers give them. Each piece is read once.
      block.arguments = open.append(delta.partial_json);
      this.stream.push({ type: "toolcall_delta", contentIndex, delta: delta.partial_json, partial: this.output });
    }
  }

  private stopBlock(nativeIndex: number): void {
    const contentIndex = this.nativeToContent.get(nativeIndex);
    if (contentIndex === undefined) return;
    const block = this.output.content[contentIndex];
    if (!block) return;
    if (block.type === "text") {
      this.stream.push({ type: "text_end", contentIndex, content: block.text, partial: this.output });
    } else if (block.type === "thinking") {
      this.stream.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: this.output });
    } else {
      const open = this.openArguments.get(nativeIndex);
      this.openArguments.delete(nativeIndex);
      // Whole or not at all: arguments cut off or malformed are none, with `argumentsError`, and never run as they came.
      if (open?.text.trim()) Object.assign(block, open.finish());
      this.stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: this.output });
    }
  }

  private emitComplete(content: AssistantMessage["content"]): void {
    for (const source of content) {
      const contentIndex = this.output.content.length;
      if (source.type === "text") {
        this.output.content.push({ ...source });
        this.stream.push({ type: "text_start", contentIndex, partial: this.output });
        if (source.text) this.stream.push({ type: "text_delta", contentIndex, delta: source.text, partial: this.output });
        this.stream.push({ type: "text_end", contentIndex, content: source.text, partial: this.output });
      } else if (source.type === "thinking") {
        this.output.content.push({ ...source });
        this.stream.push({ type: "thinking_start", contentIndex, partial: this.output });
        if (source.thinking && !source.redacted) {
          this.stream.push({ type: "thinking_delta", contentIndex, delta: source.thinking, partial: this.output });
        }
        this.stream.push({ type: "thinking_end", contentIndex, content: source.thinking, partial: this.output });
      } else {
        this.output.content.push({ ...source });
        this.stream.push({ type: "toolcall_start", contentIndex, partial: this.output });
        const json = JSON.stringify(source.arguments);
        if (json) this.stream.push({ type: "toolcall_delta", contentIndex, delta: json, partial: this.output });
        this.stream.push({ type: "toolcall_end", contentIndex, toolCall: source, partial: this.output });
      }
    }
  }
}

export function normalizeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const usageCredits = describeUsageCreditsRejection(message);
  if (usageCredits) return usageCredits;
  if (/prompt is too long|context(?:_| )length|context window exceeded|too many input tokens/iu.test(message)) {
    return `context_length_exceeded: ${message}`;
  }
  return message;
}

export function streamClaudeCode(
  model: Model<any>,
  sourceContext: TranscriptContext,
  options?: SimpleStreamOptions & {
    onRateLimit?: (info: RateLimitInfo) => void;
    discovered?: DiscoveredClaudeModel;
    upstreamUrl?: string;
  },
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const output: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: emptyUsage(),
    stopReason: "pending",
    timestamp: Date.now(),
  };

  void (async () => {
    try {
      const caps = resolveModelCapabilities(model.id, options?.discovered);
      const context = { ...sourceContext, messages: prepareMessages(sourceContext.messages, model) };
      const legacyTools = usesLegacyTools(context.messages);
      const nativeTranscript = prepareNativeTranscript(context.messages, caps.supportsNativeToolChanges, legacyTools);
      const transcript = nativeTranscript ? context : collapseSystemMessages(context);
      const initialSystem = getInitialSystemMessage(transcript.messages);
      const systemPrompt = nativeTranscript
        ? initialSystem
          ? getSystemMessageText(initialSystem)
          : ""
        : getCurrentSystemPrompt(transcript.messages);
      const tools = getCurrentTools(transcript.messages);
      const frames = prepareFrames(transcript.messages);
      const errorImages = sendsErrorImages(transcript.messages);
      const initialSystemMessages = getInitialSystemMessages(transcript.messages);
      const preparedTools = prepareTools(tools, legacyTools);
      const extraBody = buildExtraBody(
        model.id,
        nativeTranscript?.requestTools ?? preparedTools.nativeTools,
        options,
        caps,
        context.messages,
      );
      const translator = new EventTranslator(model, output, stream, preparedTools.piNames);

      const { onPayload, onResponse, onProviderStreamEvent } = options ?? {};
      /** The observer's calls, one after the other; a failure of it fails the request, as in pi-ai's own adapter. */
      let observed: Promise<void> = Promise.resolve();
      const observe = (event: AnthropicStreamEvent) => {
        // As pi-ai: no pings, and errors as errors.
        if (!onProviderStreamEvent || (event.type as string) === "ping" || event.type === "error") return;
        observed = observed.then(() => onProviderStreamEvent(event, model));
        observed.catch(() => {});
      };

      stream.push({ type: "start", partial: output });
      const response = await runClaudeRequest({
        model: caps.nativeRoute,
        frames,
        systemPrompt,
        manifest: preparedTools.manifest,
        extraBody,
        signal: options?.signal,
        timeoutMs: options?.timeoutMs,
        env: options?.env,
        upstreamUrl: options?.upstreamUrl,
        initialSystemMessages,
        carriedSystemMessages: getCarriedSystemMessages(transcript.messages),
        effort: requestedEffort(options, caps),
        effortMarkers: caps.supportsEffortMarkers,
        nativeSystemInjections: nativeTranscript?.systemInjections,
        betas: nativeTranscript ? [NATIVE_TOOL_CHANGES_BETA] : undefined,
        sessionId: options?.cacheRetention === "none" ? undefined : options?.sessionId,
        cache: options?.cacheRetention !== "none",
        onPayload: onPayload && ((payload) => onPayload(payload, model)),
        onResponse: onResponse && ((answered) => onResponse(answered, model)),
        onEvent: (event) => {
          observe(event);
          translator.event(event);
        },
        onRateLimit: options?.onRateLimit,
      });
      await observed;
      translator.finish(
        response.message,
        response.usage,
        response.initialSystemMessages,
        response.precedingSystemMessages,
        legacyTools,
        errorImages,
      );
      output.providerThinkingLevel = response.effort;
      output.diagnostics = [
        ...(output.diagnostics ?? []),
        {
          type: "claude-code.turn-relay",
          timestamp: Date.now(),
          details: response.relay as never,
        },
        ...(response.rateLimit
          ? [
              {
                type: "claude-code.rate-limit",
                timestamp: Date.now(),
                details: response.rateLimit as never,
              },
            ]
          : []),
      ];

      if (output.stopReason === "error" || output.stopReason === "aborted" || output.stopReason === "pending") {
        throw new Error(output.errorMessage || `Claude Code ended with ${output.stopReason}`);
      }
      response.prime?.();
      stream.push({ type: "done", reason: output.stopReason, message: output });
      stream.end();
    } catch (error) {
      output.stopReason = options?.signal?.aborted ? "aborted" : "error";
      output.errorMessage = normalizeError(error);
      stream.push({ type: "error", reason: output.stopReason, error: output });
      stream.end();
    }
  })();

  return stream;
}
