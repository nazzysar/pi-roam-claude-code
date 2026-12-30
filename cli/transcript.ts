import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  getInitialSystemMessage,
  getSystemMessageText,
  renderSystemMessageUpdate,
  type AssistantMessage,
  type ImageContent,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type SystemMessage,
  type TextContent,
  type Tool,
  type ToolResultMessage,
} from "@earendil-works/pi-roam/v1/worker";
import {
  clampEffortLevel,
  resolveModelCapabilities,
  type EffortLevel,
  type ModelCapabilities,
} from "./model-catalog.ts";
import { isVisibleAnswer, type NativeContentBlock, type NativeFrame, type NativeMessage } from "./native-types.ts";

export const TOOL_PREFIX = "mcp__pi__";
export const NATIVE_REPLAY_DIAGNOSTIC = "claude-code.native-assistant.v1";
export const NATIVE_TOOL_CHANGES_BETA = "inline-tools-2026-09-15";

const DEFAULT_THINKING_BUDGETS: Record<string, number> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 32768,
  max: 32768,
};

const CHARS_PER_TOKEN = 3.5;
const ESTIMATED_IMAGE_CHARS = 4800;
const CONTEXT_SAFETY_TOKENS = 4096;
const CONTEXT_SAFETY_RATIO = 0.15;
const MIN_OUTPUT_WITH_RATIO_MARGIN = 32768;
const MIN_MAX_TOKENS = 1;

const DEFERRED_TOOL_PLACEHOLDER = {
  name: "__pi_deferred_placeholder__",
  description: "Reserved placeholder. Never available. Never call this.",
  input_schema: { type: "object", properties: {}, required: [] },
  defer_loading: true,
};

export interface NativeSystemInjection {
  /** Insert immediately before this zero-based assistant message, or at the request tail. */
  beforeAssistant: number | null;
  content: Array<Record<string, unknown>>;
}

/**
 * For each replayed answer, the system messages the plugin sent right before it, which later requests keep there.
 * `undefined`: not recorded, as before 0.2.1, which sent Claude Code's own there.
 */
export type CarriedSystemMessages = Array<Record<string, unknown>[] | undefined>;

export interface NativeTranscriptPlan {
  requestTools: Array<Record<string, unknown>>;
  systemInjections: NativeSystemInjection[];
}

interface CarriedSystem {
  initialSystemMessages?: unknown[];
  /** System messages of the plugin's own (effort, a new date) sent right before this answer. */
  precedingSystemMessages?: Record<string, unknown>[];
}

/** What versions before 0.3.0 kept with an answer: all of it a second time. */
interface FullCarrier extends CarriedSystem {
  version: 1;
  message: NativeMessage;
  projection: AssistantProjection;
}

/** What is kept with an answer to send it again as it came: only what the answer itself doesn't hold. */
interface SlimCarrier extends CarriedSystem {
  version: 2;
  /** Of the answer's projection: one edited since doesn't get its thinking back. */
  digest: string;
  /** The API's own fields of a block (`caller`), by the block's index. */
  extra?: Array<[index: number, fields: Record<string, unknown>]>;
  /** All blocks, where the answer doesn't make them again. */
  content?: NativeContentBlock[];
  /** The request described its tools as versions before 0.3.0 did (`usesLegacyTools`). */
  legacyTools?: true;
  /** The tool results right before this answer went out with images from their error results. */
  errorImages?: true;
}

type ReplayCarrier = FullCarrier | SlimCarrier;

interface AssistantProjection {
  text: string;
  toolCalls: Array<{ id: string; name: string; input: Record<string, unknown> }>;
}

function sanitizeSurrogates(text: string): string {
  return text.replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
}

function nativeToolUseId(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  return cleaned || "toolu";
}

/**
 * Like pi-ai's transformMessages: skip aborted or errored assistant turns and
 * their results, and answer any tool call left without a result.
 */
function pairToolCalls(messages: Message[]): Message[] {
  const output: Message[] = [];
  const pending = new Map<string, string>();
  const close = () => {
    for (const [id, name] of pending) {
      output.push({
        role: "toolResult",
        toolCallId: id,
        toolName: name,
        content: [{ type: "text", text: "No result provided" }],
        isError: true,
        timestamp: Date.now(),
      });
    }
    pending.clear();
  };
  for (const message of messages) {
    if (message.role === "toolResult") {
      if (pending.delete(message.toolCallId)) output.push(message);
      continue;
    }
    if (message.role !== "system") close();
    if (message.role === "assistant") {
      if (message.stopReason === "error" || message.stopReason === "aborted") continue;
      for (const block of message.content) if (block.type === "toolCall") pending.set(block.id, block.name);
    }
    output.push(message);
  }
  close();
  return output;
}

// Use the same short name in the inventory and replay, independent of tool order.
function wireToolName(name: string): string {
  if (/^[A-Za-z0-9_-]{1,50}$/u.test(name)) return name;
  const digest = createHash("sha256").update(name).digest("hex").slice(0, 8);
  return `${name.replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, 41)}_${digest}`;
}

export function prepareMessages(messages: Message[], model: Model<any>): Message[] {
  const toolCallIds = new Map<string, string>();
  // Some providers count their calls anew in each answer. Claude Code drops a call whose ID the history had before.
  const taken = new Set<string>();
  const take = (message: AssistantMessage) => {
    for (const block of message.content) if (block.type === "toolCall") taken.add(block.id);
    return message;
  };
  return pairToolCalls(messages).map((message) => {
    if (message.role === "toolResult") {
      const id = toolCallIds.get(message.toolCallId);
      return id && id !== message.toolCallId ? { ...message, toolCallId: id } : message;
    }
    if (message.role !== "assistant") return message;
    toolCallIds.clear();
    if (message.provider === model.provider && message.api === model.api && message.model === model.id) {
      return take(message);
    }
    // Reserve original IDs first so a normalized call cannot take a later
    // sibling's valid ID. Result order need not match call order.
    const used = new Set(message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : [])));
    let suffix = 0;
    function distinctToolUseId(raw: string): string {
      const mapped = toolCallIds.get(raw);
      if (mapped !== undefined) return mapped;
      const base = nativeToolUseId(raw);
      let id = base;
      while (taken.has(id) || (id !== raw && used.has(id))) {
        const tail = `_${++suffix}`;
        id = base.slice(0, 64 - tail.length) + tail;
      }
      used.add(id);
      toolCallIds.set(raw, id);
      return id;
    }
    return take({
      ...message,
      diagnostics: message.diagnostics?.filter((item) => item.type !== NATIVE_REPLAY_DIAGNOSTIC),
      content: message.content.flatMap((block): AssistantMessage["content"] => {
        // Like pi-ai, drop thinking from other models: signatures only validate
        // for their own model, and replaying it as text reads as visible reply.
        if (block.type === "thinking") return [];
        if (block.type === "text") return [{ type: "text", text: block.text }];
        const id = distinctToolUseId(block.id);
        const { thoughtSignature, ...toolCall } = block;
        return [{ ...toolCall, id }];
      }),
    });
  });
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function assistantProjection(message: AssistantMessage): AssistantProjection {
  const text = message.content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();
  const toolCalls = message.content
    .filter((block) => block.type === "toolCall")
    .map((block) => ({ id: block.id, name: block.name, input: clone(block.arguments) as Record<string, unknown> }));
  return { text, toolCalls };
}

function isReplayCarrier(value: unknown): value is ReplayCarrier {
  if (!value || typeof value !== "object") return false;
  const carrier = value as Partial<ReplayCarrier>;
  if (carrier.version === 2) return typeof carrier.digest === "string";
  return carrier.version === 1 && !!carrier.message && !!carrier.projection;
}

function projectionDigest(message: AssistantMessage): string {
  return createHash("sha256").update(JSON.stringify(assistantProjection(message))).digest("base64url").slice(0, 22);
}

/** The blocks `carrier` was kept for; none when `message` was edited since. */
function carriedContent(carrier: ReplayCarrier, message: AssistantMessage): NativeContentBlock[] | undefined {
  if (carrier.version === 1) {
    return projectionsEqual(assistantProjection(message), carrier.projection) ? clone(carrier.message.content) : undefined;
  }
  if (carrier.digest !== projectionDigest(message)) return undefined;
  if (carrier.content) return clone(carrier.content);
  const blocks = canonicalAssistantContent(message);
  for (const [index, fields] of carrier.extra ?? []) Object.assign(blocks[index] ?? {}, clone(fields));
  return blocks;
}

/**
 * Whether `messages` go on from an answer whose request described its tools as versions before 0.3.0 did. The model's
 * saved thinking and the cached prompt hold only while the tools stay the same, so such a history keeps that form.
 */
export function usesLegacyTools(messages: Message[]): boolean {
  for (const message of messages.toReversed()) {
    const carrier = message.role === "assistant" ? replayCarrier(message) : undefined;
    if (carrier) return carrier.version === 1 || carrier.legacyTools === true;
  }
  return false;
}

function replayCarrier(message: AssistantMessage): ReplayCarrier | undefined {
  const diagnostic = message.diagnostics?.find((item) => item.type === NATIVE_REPLAY_DIAGNOSTIC);
  const candidate = diagnostic?.details?.carrier;
  return isReplayCarrier(candidate) ? candidate : undefined;
}

export function getInitialSystemMessages(messages: Message[]): unknown[] | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role !== "assistant") continue;
    const value = replayCarrier(message)?.initialSystemMessages;
    if (value) return clone(value);
  }
  return undefined;
}

/**
 * The plugin's own system messages of earlier turns, each before the answer it was sent for. A model with preserved
 * thinking refuses or drops thinking once anything before it is added, moved or removed.
 */
export function getCarriedSystemMessages(messages: Message[]): CarriedSystemMessages {
  return messages.flatMap((message) =>
    message.role === "assistant" && assistantContent(message).length > 0
      ? [clone(replayCarrier(message)?.precedingSystemMessages)]
      : [],
  );
}

function projectionsEqual(left: AssistantProjection, right: AssistantProjection): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function imageBlock(block: ImageContent): Record<string, unknown> {
  return {
    type: "image",
    source: { type: "base64", media_type: block.mimeType, data: block.data },
  };
}

function userContent(content: string | (TextContent | ImageContent)[]): unknown[] {
  // Claude Code drops blank text blocks from user messages, so one kept here
  // would have no counterpart in its request.
  if (typeof content === "string") return content.trim() ? [{ type: "text", text: sanitizeSurrogates(content) }] : [];
  return content
    .filter((block) => block.type !== "text" || block.text.trim())
    .map((block) =>
      block.type === "text" ? { type: "text", text: sanitizeSurrogates(block.text) } : imageBlock(block),
    );
}

const ERROR_TOOL_IMAGE_PLACEHOLDER = "(image attached after the tool results)";

/** An error result's text with its images replaced, as pi-ai sends it: one placeholder per run of images. */
function errorResultText(content: ToolResultMessage["content"]): string {
  const parts: string[] = [];
  let previousWasPlaceholder = false;
  for (const block of content) {
    if (block.type === "image") {
      if (!previousWasPlaceholder) parts.push(ERROR_TOOL_IMAGE_PLACEHOLDER);
      previousWasPlaceholder = true;
      continue;
    }
    parts.push(block.text);
    previousWasPlaceholder = block.text === ERROR_TOOL_IMAGE_PLACEHOLDER;
  }
  return sanitizeSurrogates(parts.join("\n"));
}

function toolResultContent(message: ToolResultMessage, sendErrorImages: boolean): string | unknown[] {
  const hasImages = message.content.some((block) => block.type === "image");
  // Claude Code flattens an error tool result to one text string and drops its
  // images, so Pi's blocks would no longer line up with the request it sends.
  if (message.isError && hasImages && sendErrorImages) return errorResultText(message.content);
  if (!hasImages || message.isError) {
    return sanitizeSurrogates(
      message.content
        .filter((block): block is TextContent => block.type === "text")
        .map((block) => block.text)
        .join("\n"),
    );
  }
  return message.content.map((block) =>
    block.type === "text" ? { type: "text", text: sanitizeSurrogates(block.text) } : imageBlock(block),
  );
}

/** The caption and images pi-ai puts after all tool results for an error result with images. */
function errorImagesBlocks(message: ToolResultMessage): unknown[] {
  const images = message.content.filter((block): block is ImageContent => block.type === "image");
  return [
    { type: "text", text: `Images from the error result of tool call ${message.toolCallId} (${message.toolName}):` },
    ...images.map(imageBlock),
  ];
}

function canonicalAssistantContent(message: AssistantMessage): NativeContentBlock[] {
  const blocks: NativeContentBlock[] = [];
  for (const block of message.content) {
    if (block.type === "text" && block.text.trim()) {
      blocks.push({ type: "text", text: sanitizeSurrogates(block.text) });
    } else if (block.type === "thinking" && block.thinkingSignature) {
      if (block.redacted) {
        blocks.push({ type: "redacted_thinking", data: block.thinkingSignature });
      } else {
        blocks.push({
          type: "thinking",
          thinking: sanitizeSurrogates(block.thinking),
          signature: block.thinkingSignature,
        });
      }
    } else if (block.type === "toolCall") {
      blocks.push({
        type: "tool_use",
        id: block.id,
        name: `${TOOL_PREFIX}${wireToolName(block.name)}`,
        input: clone(block.arguments) as Record<string, unknown>,
      });
    }
  }
  return blocks;
}

/**
 * Claude Code leaves an answer that shows nothing (only thinking, blank text or its own placeholder) out of a replayed
 * history and joins the user messages around it, so Pi's history must too. Which ones it leaves out depends on its
 * version; one that Pi never sends lines up with each.
 */
function assistantContent(message: AssistantMessage): NativeContentBlock[] {
  const blocks = nativeAssistantContent(message);
  return isVisibleAnswer(blocks) ? blocks : [];
}

function nativeAssistantContent(message: AssistantMessage): NativeContentBlock[] {
  const carrier = replayCarrier(message);
  const carried = carrier && carriedContent(carrier, message);
  if (carried) return carried;

  // A changed projection must not restore stale signed thinking. For messages
  // produced by this provider without a carrier (for example an old session),
  // canonical signed blocks are still the best available replay.
  if (carrier) {
    return canonicalAssistantContent({
      ...message,
      content: message.content.filter((block) => block.type !== "thinking"),
    });
  }
  return canonicalAssistantContent(message);
}

function hasErrorImages(message: ToolResultMessage): boolean {
  return message.isError && message.content.some((block) => block.type === "image");
}

/**
 * Whether the results before `from` go out with the images of failed ones: as the next answer sent had them. One of an
 * earlier version was signed without them, and its carrier doesn't say so; without a carrier nothing was signed.
 */
function nextAnswerSendsErrorImages(messages: Message[], from: number): boolean {
  for (let index = from; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role !== "assistant") continue;
    if (message.stopReason === "error" || message.stopReason === "aborted") continue;
    if (assistantContent(message).length === 0) continue;
    const carrier = replayCarrier(message);
    return !carrier || (carrier.version === 2 && carrier.errorImages === true);
  }
  return true;
}

/** Whether the final user frame of `messages` sends images from an error tool result. */
export function sendsErrorImages(messages: Message[]): boolean {
  let start = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role === "assistant" && assistantContent(message).length > 0) {
      start = index + 1;
      break;
    }
  }
  return messages.slice(start).some((message) => message.role === "toolResult" && hasErrorImages(message));
}

export function prepareFrames(messages: Message[]): NativeFrame[] {
  const frames: NativeFrame[] = [];
  const append = (role: "user" | "assistant", blocks: unknown[], model?: string) => {
    if (blocks.length === 0) return;
    const previous = frames.at(-1);
    if (role === "user" && previous?.type === "user") {
      previous.message.content.push(...blocks);
    } else {
      frames.push({ type: role, message: { role, content: blocks, ...(model && { model }) } });
    }
  };

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role === "system") continue;

    if (message.role === "user") {
      append("user", userContent(message.content));
    } else if (message.role === "assistant") {
      // Claude Code strips signed thinking from replayed turns whose model it can't confirm.
      // Prefer the model that answered: aliases like "default" can't be confirmed and may move.
      append("assistant", assistantContent(message), message.responseModel ?? message.model);
    } else {
      // Consecutive tool results of a turn share one user frame; error-result images
      // follow all of them, before any user text that follows in the same frame.
      const results: ToolResultMessage[] = [];
      let end = index;
      while (end < messages.length) {
        const next = messages[end]!;
        if (next.role === "system") {
          end += 1;
          continue;
        }
        if (next.role !== "toolResult") break;
        results.push(next);
        end += 1;
      }
      const sendErrorImages = results.some(hasErrorImages) && nextAnswerSendsErrorImages(messages, end);
      const blocks: unknown[] = [];
      const errorImages: unknown[] = [];
      for (const result of results) {
        blocks.push({
          type: "tool_result",
          tool_use_id: result.toolCallId,
          content: toolResultContent(result, sendErrorImages),
          is_error: result.isError,
        });
        if (sendErrorImages && hasErrorImages(result)) {
          errorImages.push(...errorImagesBlocks(result));
        }
      }
      append("user", [...blocks, ...errorImages]);
      index = end - 1;
    }
  }

  const final = frames.at(-1);
  if (!final || final.type !== "user" || final.message.content.length === 0) {
    throw new Error("Claude Code history must end in a non-empty user or tool-result message");
  }

  for (let index = 0; index < frames.length - 1; index++) {
    if (frames[index]?.type === "user") frames[index]!.shouldQuery = false;
  }
  return frames;
}

function withoutNullVariant(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(withoutNullVariant);
  if (!schema || typeof schema !== "object") return schema;

  const input = schema as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) output[key] = withoutNullVariant(value);

  if (Array.isArray(output.type) && output.type.includes("null")) {
    const remaining = output.type.filter((value) => value !== "null");
    output.type = remaining.length === 1 ? remaining[0] : remaining;
  }

  if (Array.isArray(output.anyOf)) {
    const nonNull = output.anyOf.filter(
      (branch) => !(branch && typeof branch === "object" && (branch as Record<string, unknown>).type === "null"),
    );
    if (nonNull.length === 1 && nonNull.length !== output.anyOf.length) {
      const replacement = nonNull[0];
      delete output.anyOf;
      if (replacement && typeof replacement === "object") Object.assign(output, replacement);
    }
  }
  return output;
}

/** How versions before 0.3.0 described a tool's input; for the histories that began with it (`usesLegacyTools`). */
export function normalizeInputSchema(schema: unknown): Record<string, unknown> {
  const cleaned = withoutNullVariant(schema);
  const normalized: Record<string, unknown> =
    cleaned && typeof cleaned === "object" && !Array.isArray(cleaned)
      ? (cleaned as Record<string, unknown>)
      : {};
  for (const key of ["oneOf", "allOf", "anyOf"]) delete normalized[key];
  if (!normalized.type) normalized.type = "object";
  if (normalized.type === "object" && (!normalized.properties || typeof normalized.properties !== "object")) {
    normalized.properties = {};
  }
  return normalized;
}

/**
 * A tool's input as pi-ai's Anthropic adapter sends it: a value that may be null stays so, and definitions that properties
 * refer to stay. Anthropic refuses `oneOf`, `allOf` and `anyOf` at the top, so those are left out.
 */
function toolInputSchema(schema: unknown): Record<string, unknown> {
  const { properties, required, ...rest } = (schema ?? {}) as Record<string, unknown>;
  const kept = ["additionalProperties", "$schema", "$defs", "definitions"].filter((key) => rest[key] !== undefined);
  return {
    type: "object",
    properties: properties ?? {},
    required: required ?? [],
    ...Object.fromEntries(kept.map((key) => [key, rest[key]])),
  };
}

export interface ToolManifestEntry {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export function prepareTools(tools: Tool[], legacy = false): {
  manifest: ToolManifestEntry[];
  nativeTools: Array<Record<string, unknown>>;
  /** Claude Code wire name (without `TOOL_PREFIX`) to the Pi tool name. */
  piNames: Map<string, string>;
} {
  const piNames = new Map<string, string>();
  const manifest: ToolManifestEntry[] = [];
  const nativeTools: Array<Record<string, unknown>> = [];

  for (const tool of tools) {
    const wireName = wireToolName(tool.name);
    if (piNames.has(wireName)) throw new Error(`Duplicate Claude Code tool name: ${wireName}`);
    piNames.set(wireName, tool.name);
    const description = tool.description ?? "";
    const schema = legacy ? normalizeInputSchema(tool.parameters) : toolInputSchema(tool.parameters);
    manifest.push({ name: wireName, description, inputSchema: schema });
    nativeTools.push({
      name: `${TOOL_PREFIX}${wireName}`,
      description,
      // Arguments come as they are written, not once a value is whole.
      ...(legacy ? {} : { eager_input_streaming: true }),
      input_schema: schema,
    });
  }
  return { manifest, nativeTools, piNames };
}

function nativeSystemBlocks(message: SystemMessage, legacyTools: boolean): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];
  const text = renderSystemMessageUpdate(message);
  if (text) blocks.push({ type: "text", text: sanitizeSurrogates(text) });
  // A tool comes with its definition: one under a name already there replaces it, and needs no removal.
  const added = message.toolsAdded ?? [];
  const redefined = new Set(added.map((tool) => tool.name));
  for (const tool of message.toolsRemoved ?? []) {
    if (redefined.has(tool.name)) continue;
    blocks.push({
      type: "tool_removal",
      tool: { type: "tool_reference", name: `${TOOL_PREFIX}${wireToolName(tool.name)}` },
    });
  }
  for (const definition of prepareTools(added, legacyTools).nativeTools) {
    blocks.push({ type: "tool_addition", tool: { type: "tool_definition", definition } });
  }
  return blocks;
}

/**
 * Build Anthropic's cache-preserving native representation of transcript tool changes.
 * The request's tool list holds the initial tools and the placeholder and never changes; later tools, redefinitions
 * included, arrive at their message. The placeholder keeps deferred-tool prompt scaffolding stable from the start.
 */
export function prepareNativeTranscript(
  messages: Message[],
  supported: boolean,
  legacyTools = false,
): NativeTranscriptPlan | undefined {
  const initial = getInitialSystemMessage(messages);
  const initialTools = initial?.toolsAdded ?? [];
  if (!supported || initialTools.length === 0) return undefined;

  const initialNative = prepareTools(initialTools, legacyTools).nativeTools;
  initialNative.at(-1)!.cache_control = { type: "ephemeral", ttl: "1h" };

  const systemInjections: NativeSystemInjection[] = [];
  let pending: Array<Array<Record<string, unknown>>> = [];
  let assistantOrdinal = 0;
  const flush = (beforeAssistant: number | null) => {
    for (const content of pending) systemInjections.push({ beforeAssistant, content });
    pending = [];
  };

  for (let index = 1; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role === "system") {
      const blocks = nativeSystemBlocks(message, legacyTools);
      if (blocks.length) pending.push(blocks);
    } else if (message.role === "assistant" && assistantContent(message).length > 0) {
      flush(assistantOrdinal);
      assistantOrdinal += 1;
    }
  }
  flush(null);

  return {
    requestTools: [...initialNative, structuredClone(DEFERRED_TOOL_PLACEHOLDER)],
    systemInjections,
  };
}

/** The effort a request asks for; none where the model has no effort or doesn't think. */
export function requestedEffort(
  options: SimpleStreamOptions | undefined,
  caps: ModelCapabilities,
): EffortLevel | undefined {
  if (options?.reasoning) {
    return caps.supportsAdaptiveThinking || caps.supportsEffort
      ? clampEffortLevel(options.reasoning, caps.supportedEffortLevels)
      : undefined;
  }
  // Models such as Opus 5.5 reject `disabled`; use the lowest adaptive effort instead.
  return caps.supportsDisabledThinking ? undefined : clampEffortLevel("low", caps.supportedEffortLevels);
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "undefined";
  } catch {
    return "[unserializable]";
  }
}

function estimateTextTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function estimateToolsTokens(tools: readonly unknown[] | undefined): number {
  if (!tools || tools.length === 0) return 0;
  return estimateTextTokens(safeJsonStringify(tools));
}

function estimateMessageTokens(message: Message): number {
  if (message.role === "system") {
    return (
      estimateTextTokens(getSystemMessageText(message)) +
      estimateToolsTokens(message.toolsAdded) +
      estimateToolsTokens(message.toolsRemoved)
    );
  }
  if (message.role === "user" || message.role === "toolResult") {
    const chars =
      typeof message.content === "string"
        ? message.content.length
        : message.content.reduce(
            (total, block) => total + (block.type === "text" ? block.text.length : ESTIMATED_IMAGE_CHARS),
            0,
          );
    return Math.ceil(chars / CHARS_PER_TOKEN);
  }
  let chars = 0;
  for (const block of message.content) {
    if (block.type === "text") chars += block.text.length;
    else if (block.type === "thinking") chars += block.thinking.length;
    else chars += block.name.length + safeJsonStringify(block.arguments).length;
  }
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/** pi-ai's estimateContextTokens: the last answer's usage plus what came after, or everything without usage. */
function contextTokens(messages: readonly Message[]): number {
  let latestPrefixTimestamp = Number.NEGATIVE_INFINITY;
  let usageInfo: { tokens: number; index: number } | undefined;
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role === "assistant") {
      const { usage } = message;
      const tokens = usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
      // A newer message inserted before this answer means its usage describes a prefix that is gone.
      if (
        message.timestamp >= latestPrefixTimestamp &&
        message.stopReason !== "aborted" &&
        message.stopReason !== "error" &&
        tokens > 0
      ) {
        usageInfo = { tokens, index };
      }
    }
    latestPrefixTimestamp = Math.max(latestPrefixTimestamp, message.timestamp);
  }
  if (usageInfo) {
    let trailing = 0;
    for (let index = usageInfo.index + 1; index < messages.length; index++) {
      trailing += estimateMessageTokens(messages[index]!);
    }
    return usageInfo.tokens + trailing;
  }
  let tokens = 0;
  for (const message of messages) tokens += estimateMessageTokens(message);
  return tokens;
}

/**
 * Like pi-ai's clampMaxTokensToContext, but halving the limit instead of using the exact room: max_tokens is part of
 * the warm process's fingerprint, so a growing context must change it only a few times, not on every turn.
 */
function clampMaxTokensToContext(
  contextWindow: number,
  messages: readonly Message[] | undefined,
  maxTokens: number,
): number {
  if (contextWindow <= 0) return Math.max(MIN_MAX_TOKENS, maxTokens);
  const input = messages ? contextTokens(messages) : 0;
  const margin = Math.max(CONTEXT_SAFETY_TOKENS, Math.ceil(input * CONTEXT_SAFETY_RATIO));
  let room = contextWindow - input - margin;
  if (room < MIN_OUTPUT_WITH_RATIO_MARGIN) {
    room = Math.min(MIN_OUTPUT_WITH_RATIO_MARGIN, contextWindow - input - CONTEXT_SAFETY_TOKENS);
  }
  let limit = Math.max(MIN_MAX_TOKENS, maxTokens);
  while (limit > room && limit > MIN_MAX_TOKENS) limit = Math.max(MIN_MAX_TOKENS, Math.floor(limit / 2));
  return limit;
}

export function buildExtraBody(
  modelId: string,
  nativeTools: Array<Record<string, unknown>>,
  options?: SimpleStreamOptions,
  capabilities?: ModelCapabilities,
  messages?: readonly Message[],
): Record<string, unknown> {
  const caps = capabilities ?? resolveModelCapabilities(modelId);
  const body: Record<string, unknown> = { tools: nativeTools };
  const requestedMaxTokens = options?.maxTokens ?? caps.maxTokens;
  if (requestedMaxTokens !== undefined) {
    body.max_tokens =
      caps.maxTokens !== undefined && caps.contextWindow !== undefined
        ? clampMaxTokensToContext(caps.contextWindow, messages, requestedMaxTokens)
        : requestedMaxTokens;
  }
  if (options?.toolChoice !== undefined && nativeTools.length > 0) body.tool_choice = { type: options.toolChoice };

  const effort = requestedEffort(options, caps);
  // With markers the level is set per message (`rewriteInitialRequest`). The top-level one is part of the cached prompt,
  // so it never changes; it is the lowest, as an organization may cap effort. As pi-ai does.
  const topLevelEffort = caps.supportsEffortMarkers ? clampEffortLevel("low", caps.supportedEffortLevels) : effort;
  // Pi's compaction and hooks change what thinking was signed after. The API then drops that thinking (reported in
  // `input_transformations`) instead of refusing every later request.
  const binding = caps.supportsEffortMarkers ? { block_binding: { prefix_mismatch_behavior: "drop_block" } } : {};

  if (options?.reasoning) {
    if (caps.supportsAdaptiveThinking) {
      body.thinking = { type: "adaptive", display: "summarized", ...binding };
      body.output_config = { effort: topLevelEffort };
    } else if (caps.supportsEffort) {
      body.output_config = { effort: topLevelEffort };
    } else {
      // Legacy non-adaptive, non-effort models (such as Haiku 4.5 and Opus 4.5) reject
      // `output_config.effort` and use budget-based extended thinking instead.
      const customBudget = options.thinkingBudgets?.[options.reasoning as keyof typeof options.thinkingBudgets];
      let budget =
        typeof customBudget === "number" && customBudget > 0
          ? customBudget
          : (DEFAULT_THINKING_BUDGETS[options.reasoning] ?? 8192);
      if (typeof body.max_tokens === "number") {
        if (body.max_tokens <= 1024) {
          body.thinking = { type: "disabled" };
          body.context_management = { edits: [] };
          return body;
        }
        budget = Math.min(budget, body.max_tokens - 1024);
      }
      body.thinking = { type: "enabled", budget_tokens: Math.max(1024, budget) };
    }
  } else if (!caps.supportsDisabledThinking) {
    body.thinking = { type: "adaptive", ...binding };
    body.output_config = { effort: topLevelEffort };
  } else {
    body.thinking = { type: "disabled" };
    // Native clear-thinking edits are invalid when thinking is disabled.
    body.context_management = { edits: [] };
  }
  return body;
}

/** The fields `block` has besides those of `made`; `undefined` when what both have differs. */
function extraFields(block: NativeContentBlock, made: NativeContentBlock | undefined): Record<string, unknown> | undefined {
  if (!made) return undefined;
  const own = made as Record<string, unknown>;
  if (Object.entries(own).some(([key, value]) => !isDeepStrictEqual(value, block[key]))) return undefined;
  return Object.fromEntries(Object.entries(block).filter(([key]) => !(key in own)));
}

export function makeReplayDiagnostic(
  message: NativeMessage,
  output: AssistantMessage,
  initialSystemMessages?: unknown[],
  precedingSystemMessages?: Record<string, unknown>[],
  legacyTools = false,
  errorImages = false,
) {
  const content = message.content.filter(Boolean);
  const made = canonicalAssistantContent(output);
  const extra = made.length === content.length ? content.map((block, index) => extraFields(block, made[index])) : [undefined];
  const same = extra.every((fields) => fields !== undefined);
  const fields = same ? extra.flatMap((each, index) => (Object.keys(each).length ? [[index, clone(each)] as const] : [])) : [];
  return {
    type: NATIVE_REPLAY_DIAGNOSTIC,
    timestamp: Date.now(),
    details: {
      carrier: {
        version: 2,
        digest: projectionDigest(output),
        ...(same ? {} : { content: clone(content) }),
        ...(fields.length ? { extra: fields } : {}),
        ...(legacyTools ? { legacyTools } : {}),
        ...(errorImages ? { errorImages: true } : {}),
        ...(initialSystemMessages ? { initialSystemMessages: clone(initialSystemMessages) } : {}),
        ...(precedingSystemMessages ? { precedingSystemMessages: clone(precedingSystemMessages) } : {}),
      },
    },
  };
}
