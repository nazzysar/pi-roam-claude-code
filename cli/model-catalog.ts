import type { Model } from "@earendil-works/pi-roam/v1";

export const PROVIDER_ID = "claude-code";
export const API_ID = "claude-code-stream-json";

export type ClaudeCodeModel = Model<typeof API_ID>;
export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export interface DiscoveredClaudeModel {
  value: string;
  resolvedModel?: string;
  displayName: string;
  description: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: EffortLevel[];
  supportsAdaptiveThinking?: boolean;
  supportsThinkingOff?: boolean;
  supportsFastMode?: boolean;
  supportsAutoMode?: boolean;
}

export interface ModelCapabilities {
  readonly nativeRoute: string;
  readonly supportsAdaptiveThinking: boolean;
  readonly supportsEffort: boolean;
  readonly supportedEffortLevels: readonly EffortLevel[] | undefined;
  readonly supportsDisabledThinking: boolean;
  readonly supportsNativeToolChanges: boolean;
  /** Whether effort can change per message, so the cached top-level value stays fixed. */
  readonly supportsEffortMarkers: boolean;
  /** pi-ai's definition of the model's output limit and context window; absent where it has none. */
  readonly maxTokens: number | undefined;
  readonly contextWindow: number | undefined;
}

// pi-ai's Anthropic definitions, given by whoever loaded that provider (`setAnthropicModels`).
const BUILTIN_ANTHROPIC_MODELS: Record<string, Model<"anthropic-messages">> = {};

export function setAnthropicModels(models: readonly Model<"anthropic-messages">[]): void {
  for (const key of Object.keys(BUILTIN_ANTHROPIC_MODELS)) delete BUILTIN_ANTHROPIC_MODELS[key];
  for (const model of models) BUILTIN_ANTHROPIC_MODELS[model.id] = model;
  // The API refuses `thinking: disabled` for it from Claude Code, which pi-ai's definition doesn't say.
  const sonnet = BUILTIN_ANTHROPIC_MODELS["claude-sonnet-5"];
  if (sonnet) {
    BUILTIN_ANTHROPIC_MODELS[sonnet.id] = {
      ...sonnet,
      thinkingLevelMap: { ...sonnet.thinkingLevelMap, off: null },
    };
  }
  for (const info of FALLBACK_DISCOVERY) modelFromDiscovery(info);
}

const NATIVE_ROUTE_BY_ID = new Map<string, string>();
const NATIVE_TOOL_CHANGES_BY_ID = new Map<string, boolean>();
const ADAPTIVE_THINKING_BY_ID = new Map<string, boolean>();
const EFFORT_BY_ID = new Map<string, boolean>();
const EFFORT_LEVELS_BY_ID = new Map<string, readonly EffortLevel[]>();
const DISABLED_THINKING_BY_ID = new Map<string, boolean>();

const EFFORT_SCALE: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

const FALLBACK_DISCOVERY: DiscoveredClaudeModel[] = [
  {
    value: "default",
    resolvedModel: "claude-opus-5-5[1m]",
    displayName: "Default (recommended)",
    description: "Opus 5.5 with 1M context · Best for everyday, complex tasks",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    supportsAdaptiveThinking: true,
    supportsFastMode: true,
    supportsAutoMode: true,
  },
  {
    value: "opus[1m]",
    resolvedModel: "claude-opus-5-5[1m]",
    displayName: "Opus (1M context)",
    description: "Opus 5.5 with 1M context · Best for everyday, complex tasks",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    supportsAdaptiveThinking: true,
    supportsFastMode: true,
    supportsAutoMode: true,
  },
  {
    value: "claude-fable-5-1[1m]",
    resolvedModel: "claude-fable-5-1",
    displayName: "Fable",
    description: "Fable 5.1 · Most capable for the hardest and longest-running tasks",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    supportsAdaptiveThinking: true,
    supportsAutoMode: true,
  },
  {
    value: "sonnet",
    resolvedModel: "claude-sonnet-5",
    displayName: "Sonnet",
    description: "Sonnet 5 · Efficient for routine tasks",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    supportsAdaptiveThinking: true,
    supportsAutoMode: true,
  },
  {
    value: "haiku",
    resolvedModel: "claude-haiku-4-5-20251001",
    displayName: "Haiku",
    description: "Haiku 4.5 · Fastest for quick answers",
  },
];

const ALIASES: Record<string, string> = {
  sonnet: "claude-sonnet-5",
  haiku: "claude-haiku-4-5-20251001",
  "claude-haiku-4-5": "claude-haiku-4-5-20251001",
  opus: "claude-opus-5-5",
  fable: "claude-fable-5-1",
};

function withoutContextSuffix(model: string): string {
  return model.replace(/\[1m\]$/u, "");
}

function withoutDateSuffix(model: string): string {
  return model.replace(/-\d{8}$/u, "");
}

export function canonicalModelId(info: DiscoveredClaudeModel): string {
  if (info.value === "default") return "default";
  return withoutContextSuffix(info.resolvedModel || ALIASES[withoutContextSuffix(info.value)] || info.value);
}

/** The newest model pi-ai knows of `id`'s family (`claude-opus-…`): what a newer one most likely has. */
function newestOfFamily(id: string): Model<"anthropic-messages"> | undefined {
  const family = /^claude-[a-z]+-/u.exec(id)?.[0];
  if (!family) return undefined;
  return Object.values(BUILTIN_ANTHROPIC_MODELS)
    .filter((model) => model.id.startsWith(family))
    .sort((a, b) => b.id.localeCompare(a.id, "en", { numeric: true }))[0];
}

/** "Claude Opus 5.6" for `claude-opus-5-6`, as pi-ai names its models. */
function nameOf(id: string): string {
  const [, family = "", version = ""] = /^claude-([a-z]+)-(\d+(?:-\d{1,2}(?!\d))?)/u.exec(id) ?? [];
  return family ? `Claude ${family[0]!.toUpperCase()}${family.slice(1)} ${version.replace("-", ".")}` : id;
}

function lookupBuiltin(builtinId: string): Model<"anthropic-messages"> | undefined {
  if (!builtinId) return undefined;
  const exact = BUILTIN_ANTHROPIC_MODELS[builtinId];
  if (exact) return exact;
  // Dated snapshots of known models (e.g. `claude-sonnet-4-6-20260219`) share their base model's limits and pricing.
  const undated = withoutDateSuffix(builtinId);
  if (undated !== builtinId && BUILTIN_ANTHROPIC_MODELS[undated]) {
    return BUILTIN_ANTHROPIC_MODELS[undated];
  }
  // A model newer than pi-ai's list has its family's limits, prices and abilities until pi-ai knows it. An older one, which
  // pi-ai dropped, has not.
  const newest = newestOfFamily(builtinId);
  if (newest && builtinId.localeCompare(newest.id, "en", { numeric: true }) > 0) {
    return { ...newest, name: nameOf(builtinId) };
  }
  return undefined;
}

function builtinEffortLevels(builtin: Model<"anthropic-messages"> | undefined): readonly EffortLevel[] | undefined {
  if (!builtin || builtin.compat?.forceAdaptiveThinking !== true) return undefined;
  const map = builtin.thinkingLevelMap;
  if (!map) return ["low", "medium", "high"];
  const levels = EFFORT_SCALE.filter((level) => {
    if (!(level in map)) return level === "low" || level === "medium" || level === "high";
    return map[level] !== null && map[level] !== undefined;
  });
  return levels.length > 0 ? levels : undefined;
}

/** The map the picker reads: `off: null` hides Off, and the row decides whether it is offered. */
function thinkingLevelMapFor(
  map: ClaudeCodeModel["thinkingLevelMap"],
  supportsThinkingOff: boolean | undefined,
  reasoning: boolean,
): ClaudeCodeModel["thinkingLevelMap"] {
  if (supportsThinkingOff === undefined || !reasoning) return map;
  if (supportsThinkingOff === false) return { ...map, off: null };
  if (!map || !("off" in map)) return map;
  const { off: _off, ...rest } = map;
  return rest;
}

function fallbackModel(info: DiscoveredClaudeModel, id: string): ClaudeCodeModel {
  const supported = info.supportedEffortLevels;
  const reasoning = info.supportsAdaptiveThinking === true || info.supportsEffort === true;
  const levels = supported?.length
    ? (Object.fromEntries(supported.map((level) => [level, level])) as ClaudeCodeModel["thinkingLevelMap"])
    : undefined;
  const thinkingLevelMap = thinkingLevelMapFor(levels, info.supportsThinkingOff, reasoning);
  return {
    id,
    name: `${info.displayName} (Claude Code)`,
    api: API_ID,
    provider: PROVIDER_ID,
    baseUrl: "process://claude-code",
    reasoning,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: /\b1M context\b/iu.test(info.description) ? 1_000_000 : 200_000,
    maxTokens: 64_000,
  };
}

function fromBuiltin(info: DiscoveredClaudeModel, id: string, builtin: Model<"anthropic-messages">): ClaudeCodeModel {
  const {
    api: _api,
    provider: _provider,
    baseUrl: _baseUrl,
    compat: _compat,
    promptCache: _promptCache,
    ...metadata
  } = builtin;
  const thinkingLevelMap = thinkingLevelMapFor(
    metadata.thinkingLevelMap,
    info.supportsThinkingOff,
    metadata.reasoning === true,
  );
  return {
    ...metadata,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    id,
    name: id === "default" ? `Default (${builtin.name})` : builtin.name,
    api: API_ID,
    provider: PROVIDER_ID,
    baseUrl: "process://claude-code",
  };
}

/** Resolve all request-time capabilities for `modelId` without mutating global caches. */
export function resolveModelCapabilities(
  modelId: string,
  discovered?: DiscoveredClaudeModel,
): ModelCapabilities {
  if (discovered) {
    const id = canonicalModelId(discovered);
    const builtinId = id === "default" ? withoutContextSuffix(discovered.resolvedModel || "") : id;
    const builtin = lookupBuiltin(builtinId);
    const adaptive = discovered.supportsAdaptiveThinking === true;
    const effort =
      discovered.supportsEffort === true ||
      (discovered.supportedEffortLevels?.length ?? 0) > 0 ||
      adaptive;
    const levels = discovered.supportedEffortLevels?.length
      ? discovered.supportedEffortLevels
      : builtinEffortLevels(builtin);
    return {
      nativeRoute: discovered.value,
      supportsAdaptiveThinking: adaptive,
      supportsEffort: effort,
      supportedEffortLevels: levels,
      // The command's row wins where it says; older ones leave it to pi-ai's `off: null`, and
      // unknown adaptive models are assumed newer and unable to disable thinking.
      supportsDisabledThinking:
        typeof discovered.supportsThinkingOff === "boolean"
          ? discovered.supportsThinkingOff
          : builtin
            ? builtin.thinkingLevelMap?.off !== null
            : !adaptive,
      supportsNativeToolChanges: builtin?.compat?.supportsMidConvoToolChanges === true,
      supportsEffortMarkers: adaptive && builtin?.compat?.supportsMidConvoEffort === true,
      maxTokens: builtin?.maxTokens,
      contextWindow: builtin?.contextWindow,
    };
  }
  const canonical = canonicalRoute(modelId);
  const builtin = lookupBuiltin(canonical);
  const adaptive = supportsAdaptiveThinking(modelId);
  const effort = supportsEffort(modelId);
  const levels =
    EFFORT_LEVELS_BY_ID.get(modelId) ?? EFFORT_LEVELS_BY_ID.get(canonical) ?? builtinEffortLevels(builtin);
  return {
    nativeRoute: nativeModel(modelId),
    supportsAdaptiveThinking: adaptive,
    supportsEffort: effort,
    supportedEffortLevels: levels,
    supportsDisabledThinking: supportsDisabledThinking(modelId),
    supportsNativeToolChanges: supportsNativeToolChanges(modelId),
    supportsEffortMarkers: adaptive && builtin?.compat?.supportsMidConvoEffort === true,
    maxTokens: builtin?.maxTokens,
    contextWindow: builtin?.contextWindow,
  };
}

/** Clamp a Pi thinking level to an Anthropic effort level supported by the model. */
export function clampEffortLevel(
  reasoning: string,
  supported: readonly EffortLevel[] | undefined,
): EffortLevel {
  const requested: EffortLevel =
    reasoning === "minimal"
      ? "low"
      : (EFFORT_SCALE.includes(reasoning as EffortLevel) ? (reasoning as EffortLevel) : "medium");
  if (!supported || supported.length === 0 || supported.includes(requested)) return requested;
  const requestedIndex = EFFORT_SCALE.indexOf(requested);
  for (let i = requestedIndex - 1; i >= 0; i -= 1) {
    if (supported.includes(EFFORT_SCALE[i]!)) return EFFORT_SCALE[i]!;
  }
  return supported[0]!;
}

/** Convert a Claude Code catalog row into Pi's built-in Anthropic naming and pricing. */
export function modelFromDiscovery(info: DiscoveredClaudeModel): ClaudeCodeModel {
  const id = canonicalModelId(info);
  const builtinId = id === "default" ? withoutContextSuffix(info.resolvedModel || "") : id;
  const builtin = lookupBuiltin(builtinId);
  const caps = resolveModelCapabilities(id, info);
  NATIVE_ROUTE_BY_ID.set(id, caps.nativeRoute);
  NATIVE_TOOL_CHANGES_BY_ID.set(id, caps.supportsNativeToolChanges);
  ADAPTIVE_THINKING_BY_ID.set(id, caps.supportsAdaptiveThinking);
  EFFORT_BY_ID.set(id, caps.supportsEffort);
  if (caps.supportedEffortLevels) EFFORT_LEVELS_BY_ID.set(id, caps.supportedEffortLevels);
  else EFFORT_LEVELS_BY_ID.delete(id);
  DISABLED_THINKING_BY_ID.set(id, caps.supportsDisabledThinking);
  return builtin ? fromBuiltin(info, id, builtin) : fallbackModel(info, id);
}

export function nativeModel(model: string): string {
  const direct = NATIVE_ROUTE_BY_ID.get(model);
  if (direct) return direct;
  if (model === "default") return model;
  const canonical = canonicalRoute(model);
  return model.endsWith("[1m]") ? `${canonical}[1m]` : canonical;
}

function canonicalRoute(model: string): string {
  const withoutSuffix = withoutContextSuffix(model);
  return ALIASES[withoutSuffix] ?? withoutSuffix;
}

/** Whether Claude Code reports adaptive thinking for this model. Unknown models are assumed to support it. */
export function supportsAdaptiveThinking(model: string): boolean {
  const canonical = canonicalRoute(model);
  const cached = ADAPTIVE_THINKING_BY_ID.get(model) ?? ADAPTIVE_THINKING_BY_ID.get(canonical);
  if (cached !== undefined) return cached;
  const builtin = lookupBuiltin(canonical);
  return builtin ? builtin.compat?.forceAdaptiveThinking === true : true;
}

/** Whether this model supports Anthropic's `output_config.effort` parameter. */
export function supportsEffort(model: string): boolean {
  const canonical = canonicalRoute(model);
  const cached = EFFORT_BY_ID.get(model) ?? EFFORT_BY_ID.get(canonical);
  if (cached !== undefined) return cached;
  const builtin = lookupBuiltin(canonical);
  return builtin ? builtin.compat?.forceAdaptiveThinking === true : true;
}

/** Whether the API accepts `thinking: { type: "disabled" }` for this model. */
export function supportsDisabledThinking(model: string): boolean {
  const canonical = canonicalRoute(model);
  const known = DISABLED_THINKING_BY_ID.get(model) ?? DISABLED_THINKING_BY_ID.get(canonical);
  if (known !== undefined) return known;
  const builtin = lookupBuiltin(canonical);
  return builtin ? builtin.thinkingLevelMap?.off !== null : !supportsAdaptiveThinking(model);
}

/** Whether Anthropic currently accepts native mid-conversation tool blocks for this route. */
export function supportsNativeToolChanges(model: string): boolean {
  const canonical = canonicalRoute(model);
  return (
    NATIVE_TOOL_CHANGES_BY_ID.get(model) ??
    NATIVE_TOOL_CHANGES_BY_ID.get(canonical) ??
    lookupBuiltin(canonical)?.compat?.supportsMidConvoToolChanges === true
  );
}
