// Whether a model's thinking can be turned off comes from the command's row when it says, for the picker and the request.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT, type Model } from "@earendil-works/pi-roam/v1";
import type { ModelId } from "@earendil-works/pi-roam/v1/providers";
import { ids, kindServer } from "@earendil-works/pi-roam/v1/testing";
import { getSupportedThinkingLevels } from "@earendil-works/pi-roam/v1/worker";
import { ClaudeModels } from "../contract.ts";
import {
	type DiscoveredClaudeModel,
	modelFromDiscovery,
	resolveModelCapabilities,
	setAnthropicModels,
	supportsDisabledThinking,
} from "../cli/model-catalog.ts";
import { buildExtraBody } from "../cli/transcript.ts";
import { offered } from "../server.ts";
import claudeServer, { Cli } from "../server.ts";
import { fakeApi, says, user } from "./fake-api.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(TEST_DIR, "fake-claude.mjs");
const DATA = JSON.parse(
	readFileSync(join(TEST_DIR, "../node_modules/@earendil-works/pi-ai/dist/providers/data/anthropic.json"), "utf8"),
) as Record<string, Record<string, Model<"anthropic-messages">>>;
const ORIGINAL = structuredClone(Object.values(DATA["anthropic-messages"]!));
const models = () => structuredClone(ORIGINAL);

const HAIKU: DiscoveredClaudeModel = {
	value: "haiku",
	resolvedModel: "claude-haiku-5-5",
	displayName: "Haiku 5.5",
	description: "Fastest for quick answers",
	supportsEffort: true,
	supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
	supportsAdaptiveThinking: true,
	supportsThinkingOff: false,
};
const SONNET: DiscoveredClaudeModel = {
	value: "claude-sonnet-5",
	resolvedModel: "claude-sonnet-5",
	displayName: "Sonnet 5",
	description: "Most efficient for simpler tasks",
	supportsEffort: true,
	supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
	supportsAdaptiveThinking: true,
	supportsThinkingOff: true,
};
const HAIKU45: DiscoveredClaudeModel = {
	value: "claude-haiku-4-5-20251001",
	resolvedModel: "claude-haiku-4-5-20251001",
	displayName: "Haiku 4.5",
	description: "Fastest for quick answers",
	supportsThinkingOff: true,
};
const DEFAULT: DiscoveredClaudeModel = {
	value: "default",
	resolvedModel: "claude-opus-5-6[1m]",
	displayName: "Default (recommended)",
	description: "Opus 5.6 with 1M context",
	supportsEffort: true,
	supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
	supportsAdaptiveThinking: true,
};
const without = (row: DiscoveredClaudeModel, field: "supportsThinkingOff"): DiscoveredClaudeModel => {
	const copy = { ...row };
	delete copy[field];
	return copy;
};
type Sent = {
	messages: Array<{ output_config?: { effort: string } }>;
	thinking?: Record<string, unknown>;
	output_config?: Record<string, unknown>;
};

describe("thinking off from the command's row", () => {
	it("shows Off in the picker when the row allows it and hides it when the row refuses it", () => {
		setAnthropicModels(models());
		const haiku = modelFromDiscovery(HAIKU);
		assert.deepEqual(getSupportedThinkingLevels(haiku), ["low", "medium", "high", "xhigh", "max"]);
		const sonnet = modelFromDiscovery(SONNET);
		assert.equal(getSupportedThinkingLevels(sonnet).includes("off"), true);
		assert.equal("off" in (sonnet.thinkingLevelMap ?? {}), false);
		// A model pi-ai doesn't know gets the same map from its fallback definition.
		const unknown: DiscoveredClaudeModel = {
			value: "mystery",
			resolvedModel: "mystery-1",
			displayName: "Mystery",
			description: "Mystery",
			supportsEffort: true,
			supportedEffortLevels: ["low", "medium", "high"],
			supportsAdaptiveThinking: true,
			supportsThinkingOff: false,
		};
		assert.equal(getSupportedThinkingLevels(modelFromDiscovery(unknown)).includes("off"), false);
		assert.equal(
			getSupportedThinkingLevels(modelFromDiscovery({ ...unknown, supportsThinkingOff: true })).includes("off"),
			true,
		);
		// A model that doesn't reason is unchanged.
		const plain = modelFromDiscovery({ ...unknown, supportsEffort: false, supportsAdaptiveThinking: false });
		assert.equal(plain.reasoning, false);
		assert.deepEqual(plain.thinkingLevelMap, { low: "low", medium: "medium", high: "high" });
		assert.deepEqual(getSupportedThinkingLevels(plain), ["off"]);
		assert.deepEqual(getSupportedThinkingLevels(modelFromDiscovery(HAIKU45)), getSupportedThinkingLevels(modelFromDiscovery(without(HAIKU45, "supportsThinkingOff"))));
	});

	it("leaves the picker as before for rows without the field", () => {
		setAnthropicModels(models());
		const haiku = modelFromDiscovery(without(HAIKU, "supportsThinkingOff"));
		assert.equal(getSupportedThinkingLevels(haiku).includes("off"), true);
		const sonnet = modelFromDiscovery(without(SONNET, "supportsThinkingOff"));
		assert.equal(getSupportedThinkingLevels(sonnet).includes("off"), false);
	});

	it("sends adaptive thinking at the lowest effort for Haiku 5.5 and disabled thinking for Sonnet 5", async (t) => {
		setAnthropicModels(models());
		const api = await fakeApi(t);
		await api.ask([user("hi")], says("ok"), {}, HAIKU);
		const haiku = api.bodies[0] as unknown as Sent;
		assert.deepEqual(haiku.thinking, {
			type: "adaptive",
			block_binding: { prefix_mismatch_behavior: "drop_block" },
		});
		assert.deepEqual(haiku.output_config, { effort: "low" });
		assert.deepEqual(
			haiku.messages.flatMap((message) => message.output_config?.effort ?? []),
			["low"],
		);
		assert.match(api.betas[0]!, /mid-conversation-output-config/);

		await api.ask([user("hi")], says("ok"), {}, SONNET);
		const sonnet = api.bodies.at(-1) as unknown as Sent;
		assert.deepEqual(sonnet.thinking, { type: "disabled" });
		assert.equal("output_config" in sonnet, false);
		assert.deepEqual(
			sonnet.messages.flatMap((message) => message.output_config?.effort ?? []),
			[],
		);
	});

	it("leaves the request as before for rows without the field", () => {
		setAnthropicModels(models());
		const haikuRow = without(HAIKU, "supportsThinkingOff");
		const haiku = resolveModelCapabilities("claude-haiku-5-5", haikuRow);
		assert.equal(haiku.supportsDisabledThinking, true);
		assert.deepEqual(buildExtraBody("claude-haiku-5-5", [], {}, haiku).thinking, { type: "disabled" });

		const sonnetRow = without(SONNET, "supportsThinkingOff");
		const sonnet = resolveModelCapabilities("claude-sonnet-5", sonnetRow);
		assert.equal(sonnet.supportsDisabledThinking, false);
		const body = buildExtraBody("claude-sonnet-5", [], {}, sonnet);
		assert.deepEqual(body.thinking, { type: "adaptive" });
		assert.deepEqual(body.output_config, { effort: "low" });
	});

	it("follows the default row's own value", async (t) => {
		setAnthropicModels(models());
		const allowed = modelFromDiscovery({ ...DEFAULT, supportsThinkingOff: true });
		assert.equal(getSupportedThinkingLevels(allowed).includes("off"), true);
		const refused = modelFromDiscovery({ ...DEFAULT, supportsThinkingOff: false });
		assert.equal(getSupportedThinkingLevels(refused).includes("off"), false);

		const api = await fakeApi(t);
		await api.ask([user("hi")], says("ok"), {}, { ...DEFAULT, supportsThinkingOff: true });
		const disabled = api.bodies[0] as unknown as Sent;
		assert.deepEqual(disabled.thinking, { type: "disabled" });
		assert.equal("output_config" in disabled, false);

		await api.ask([user("hi")], says("ok"), {}, { ...DEFAULT, supportsThinkingOff: false });
		const adaptive = api.bodies.at(-1) as unknown as Sent;
		assert.equal(adaptive.thinking?.type, "adaptive");
		assert.deepEqual(adaptive.output_config, { effort: "low" });
	});

	it("keeps the per-id caches in step with the row", () => {
		setAnthropicModels(models());
		modelFromDiscovery(HAIKU);
		assert.equal(supportsDisabledThinking("claude-haiku-5-5"), false);
		assert.equal(resolveModelCapabilities("claude-haiku-5-5").supportsDisabledThinking, false);

		modelFromDiscovery(SONNET);
		assert.equal(supportsDisabledThinking("claude-sonnet-5"), true);
		assert.equal(resolveModelCapabilities("claude-sonnet-5").supportsDisabledThinking, true);

		modelFromDiscovery({ ...DEFAULT, supportsThinkingOff: true });
		assert.equal(supportsDisabledThinking("default"), true);
		assert.equal(resolveModelCapabilities("default").supportsDisabledThinking, true);
		modelFromDiscovery({ ...DEFAULT, supportsThinkingOff: false });
		assert.equal(supportsDisabledThinking("default"), false);
	});

	it("leaves pi-ai's definitions unmutated", () => {
		const definitions = models();
		setAnthropicModels(definitions);
		modelFromDiscovery(HAIKU);
		modelFromDiscovery(SONNET);
		modelFromDiscovery({ ...SONNET, supportsThinkingOff: false });
		modelFromDiscovery({ ...DEFAULT, supportsThinkingOff: true });
		assert.deepEqual(definitions, ORIGINAL);
	});

	it("keeps supportsThinkingOff through the server's stored models", async (t) => {
		const folder = await mkdtemp(join(tmpdir(), "pi-cc-thinking-off-"));
		const before = { ...process.env };
		Object.assign(process.env, { PI_CLAUDE_CODE_COMMAND: FAKE_CLAUDE, FAKE_CLAUDE: folder });
		const root = new URL("..", import.meta.url).pathname;
		const server = await kindServer({ name: "roamtools.claude-code", root, server: claudeServer }, ClaudeModels, BACKGROUND_CONTEXT);
		t.after(async () => {
			await server.close();
			process.env = before;
			await rm(folder, { recursive: true, force: true });
		});
		const session = ids.session("s1");
		const workspace = await server.workspace(session);
		const provider = await server.thingIn(workspace, "Claude");
		const maker = await server.person("maker");
		const at = { kind: "person", person: maker.person } as const;
		await server.role(workspace, provider, at, "admin");
		await server.holding(maker, workspace, provider, async (ref, ctx) => {
			await (ref as unknown as { refreshModels(args: object, ctx: unknown): Promise<unknown> }).refreshModels({}, ctx);
		});
		type Listed = {
			models: {
				watch(ctx: unknown): Promise<{
					value: { rows: Array<{ model: string; thinkingLevels: string[] }> };
					stop(): Promise<void>;
				}>;
			};
		};
		const rows = await server.holding(maker, workspace, provider, async (ref) => {
			const list = await (ref as unknown as Listed).models.watch(BACKGROUND_CONTEXT);
			const value = list.value;
			await list.stop();
			return value.rows;
		});
		const levelsOf = (id: string) => rows.find((row) => row.model === id)?.thinkingLevels;
		assert.equal(levelsOf("claude-haiku-5-5")?.includes("off"), false);
		assert.equal(levelsOf("claude-sonnet-5")?.includes("off"), true);
		const definitionOf = (model: string) =>
			server.host.root(
				async (ctx) => {
					const cli = await ctx.get(Cli, {});
					return (await cli.definition({ model: model as ModelId }, ctx)) as {
						compat?: { discovered?: { supportsThinkingOff?: boolean } };
					} | null;
				},
				BACKGROUND_CONTEXT,
				{ principal: { kind: "server" } },
			);
		assert.equal((await definitionOf("claude-haiku-5-5"))?.compat?.discovered?.supportsThinkingOff, false);
		assert.equal((await definitionOf("claude-sonnet-5"))?.compat?.discovered?.supportsThinkingOff, true);
	});
});

// Keep the offered helper exercised for the stored shape as well.
describe("offered models", () => {
	it("uses supportsThinkingOff from stored rows", () => {
		setAnthropicModels(models());
		const rows = [{ ...HAIKU }, { ...SONNET }] as unknown as Parameters<typeof offered>[0]["models"];
		const offeredModels = offered({ models: rows });
		const haiku = offeredModels.find((model) => model.id === "claude-haiku-5-5")!;
		const sonnet = offeredModels.find((model) => model.id === "claude-sonnet-5")!;
		assert.equal(getSupportedThinkingLevels(haiku).includes("off"), false);
		assert.equal(getSupportedThinkingLevels(sonnet).includes("off"), true);
	});
});
