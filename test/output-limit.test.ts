// The output limit each request asks for: the model's own, shrunk near a full context window, and stable across turns.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Model } from "@earendil-works/pi-roam/v1";
import type { AssistantMessage, Message } from "@earendil-works/pi-roam/v1/worker";
import {
	API_ID,
	modelFromDiscovery,
	PROVIDER_ID,
	resolveModelCapabilities,
	setAnthropicModels,
	type DiscoveredClaudeModel,
} from "../cli/model-catalog.ts";
import { buildExtraBody } from "../cli/transcript.ts";
import { fakeApi, READ, says, system, user, type Answer } from "./fake-api.ts";

const BUILTINS: Model<"anthropic-messages">[] = [
	{
		id: "claude-opus-5-6",
		name: "Claude Opus 5.6",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		thinkingLevelMap: { minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max", off: null },
		compat: { forceAdaptiveThinking: true, supportsMidConvoToolChanges: true, supportsMidConvoEffort: true },
		input: ["text", "image"],
		cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
		contextWindow: 1_000_000,
		maxTokens: 128_000,
	},
	{
		id: "claude-sonnet-5",
		name: "Claude Sonnet 5",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		thinkingLevelMap: { xhigh: "xhigh", max: "max" },
		compat: { forceAdaptiveThinking: true },
		input: ["text", "image"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 1_000_000,
		maxTokens: 128_000,
	},
	{
		id: "claude-fable-5-1",
		name: "Claude Fable 5.1",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		thinkingLevelMap: { max: "max" },
		compat: { forceAdaptiveThinking: true },
		input: ["text", "image"],
		cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
		contextWindow: 1_000_000,
		maxTokens: 128_000,
	},
	{
		id: "claude-haiku-4-5-20251001",
		name: "Claude Haiku 4.5",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
		contextWindow: 200_000,
		maxTokens: 64_000,
	},
];

setAnthropicModels(BUILTINS);

const HAIKU: DiscoveredClaudeModel = {
	value: "haiku",
	resolvedModel: "claude-haiku-4-5-20251001",
	displayName: "Haiku",
	description: "Haiku 4.5",
};
const OPUS: DiscoveredClaudeModel = {
	value: "opus",
	resolvedModel: "claude-opus-5-6",
	displayName: "Opus 5.6",
	description: "Opus 5.6",
	supportsEffort: true,
	supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
	supportsAdaptiveThinking: true,
};
const SONNET: DiscoveredClaudeModel = {
	value: "sonnet",
	resolvedModel: "claude-sonnet-5",
	displayName: "Sonnet 5",
	description: "Sonnet 5",
	supportsEffort: true,
	supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
	supportsAdaptiveThinking: true,
};
const FABLE: DiscoveredClaudeModel = {
	value: "claude-fable-5-1[1m]",
	resolvedModel: "claude-fable-5-1",
	displayName: "Fable 5.1",
	description: "Fable 5.1",
	supportsEffort: true,
	supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
	supportsAdaptiveThinking: true,
};
const UNKNOWN: DiscoveredClaudeModel = {
	value: "mystery",
	resolvedModel: "claude-mystery-1",
	displayName: "Mystery",
	description: "Mystery",
};

const assistantWithUsage = (totalTokens: number, timestamp: number): Message =>
	({
		role: "assistant",
		content: [{ type: "text", text: "done" }],
		api: API_ID,
		provider: PROVIDER_ID,
		model: "claude-haiku-4-5-20251001",
		usage: {
			input: totalTokens,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp,
	}) as Message;

describe("output limit", () => {
	it("sends each known model's own limit when Pi sets none", () => {
		for (const [row, limit, window] of [
			[HAIKU, 64_000, 200_000],
			[OPUS, 128_000, 1_000_000],
			[SONNET, 128_000, 1_000_000],
			[FABLE, 128_000, 1_000_000],
		] as const) {
			const model = modelFromDiscovery(row);
			const caps = resolveModelCapabilities(model.id, row);
			assert.equal(caps.maxTokens, limit, model.id);
			assert.equal(caps.contextWindow, window, model.id);
			assert.equal(buildExtraBody(model.id, [], {}, caps).max_tokens, limit, model.id);
		}
	});

	it("sends the model limit in the request body, for Haiku and Opus alike", async (t) => {
		const api = await fakeApi(t);
		for (const [row, limit] of [
			[HAIKU, 64_000],
			[OPUS, 128_000],
		] as const) {
			const message = await api.ask([system(READ), user("go")], says("ok"), {}, row);
			assert.equal(message.stopReason, "stop", message.errorMessage);
			assert.equal(api.bodies.at(-1)!.max_tokens, limit, row.resolvedModel);
		}
	});

	it("keeps an explicit maxTokens as it is", async (t) => {
		const api = await fakeApi(t);
		const caps = resolveModelCapabilities("claude-haiku-4-5-20251001", HAIKU);
		assert.equal(buildExtraBody("claude-haiku-4-5-20251001", [], { maxTokens: 40000 }, caps).max_tokens, 40000);
		await api.ask([system(READ), user("go")], says("ok"), { maxTokens: 1234 }, HAIKU);
		assert.equal(api.bodies[0]!.max_tokens, 1234);
	});

	it("sends none for a model pi-ai has no definition for", async (t) => {
		const api = await fakeApi(t);
		const model = modelFromDiscovery(UNKNOWN);
		assert.equal(model.maxTokens, 64_000, "the fallback keeps its guessed catalog limit");
		const caps = resolveModelCapabilities(model.id, UNKNOWN);
		assert.equal(caps.maxTokens, undefined);
		assert.equal(caps.contextWindow, undefined);
		assert.equal("max_tokens" in buildExtraBody(model.id, [], {}, caps), false);
		await api.ask([system(READ), user("go")], says("ok"), {}, UNKNOWN);
		assert.equal("max_tokens" in api.bodies[0]!, false);
	});

	it("shrinks near a full window in coarse steps, and ignores usage a newer message displaced", () => {
		const caps = resolveModelCapabilities("claude-haiku-4-5-20251001", HAIKU);
		const limitFor = (messages: Message[]) =>
			buildExtraBody("claude-haiku-4-5-20251001", [], {}, caps, messages).max_tokens as number;

		const nearFull = [
			system(READ),
			user("hi"),
			assistantWithUsage(190_000, 2),
			user("next"),
		];
		const shrunk = limitFor(nearFull);
		assert.equal(shrunk, 4000);
		// Still the same after a small change: max_tokens is part of the warm process's fingerprint.
		assert.equal(limitFor([...nearFull.slice(0, 3), user("next with a few more words")]), shrunk);
		assert.equal(limitFor([system(READ), user("hi"), assistantWithUsage(190_100, 2), user("next")]), shrunk);

		// A newer message before the answer means its usage described a prefix that is gone.
		const displaced = [system(READ), { ...user("hi"), timestamp: 5 }, assistantWithUsage(190_000, 2), user("next")];
		assert.equal(limitFor(displaced), 64_000);

		// Without usage, everything counts, including tools.
		const withTools: Message[] = [
			{
				role: "system",
				content: "sys",
				toolsAdded: [
					{ name: "big", description: "d".repeat(500_000), parameters: { type: "object", properties: {} } as never },
				],
				timestamp: 1,
			},
			user("go"),
		];
		assert.equal(limitFor(withTools), 32000);

		// Very little room still asks for something.
		const full = [system(READ), user("hi"), assistantWithUsage(250_000, 2), user("next")];
		assert.equal(limitFor(full), 1);
	});

	it("halves the limit down as a large window fills, changing it only a handful of times", () => {
		const caps = resolveModelCapabilities("claude-opus-5-6", OPUS);
		let previous: number | undefined;
		let changes = 0;
		for (let input = 700_000; input <= 990_000; input += 3_000) {
			const history = [system(READ), user("hi"), assistantWithUsage(input, 2), user("next")];
			const limit = buildExtraBody("claude-opus-5-6", [], {}, caps, history).max_tokens as number;
			assert.ok(input + limit <= 1_000_000, `input ${input} + max_tokens ${limit} exceeds the window`);
			if (previous !== undefined && limit !== previous) changes += 1;
			previous = limit;
		}
		assert.ok(changes <= 7, `max_tokens changed ${changes} times`);
	});

	it("keeps the same value and reuses the warm process across turns while the step holds", async (t) => {
		const api = await fakeApi(t);
		const big: Answer = (response, send) => {
			response.writeHead(200, { "content-type": "text/event-stream", "request-id": "req_fake" });
			const usage = { input_tokens: 185_000, output_tokens: 0, cache_read_input_tokens: 5000 };
			send({
				type: "message_start",
				message: { id: "msg", model: "claude-haiku-4-5-20251001", role: "assistant", content: [], usage },
			});
			send({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
			send({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } });
			send({ type: "content_block_stop", index: 0 });
			send({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } });
			send({ type: "message_stop" });
			response.end();
		};
		const options = { sessionId: "limit-stable" };
		const history: Message[] = [system(READ), user("one")];
		const first = await api.ask(history, big, options, HAIKU);
		assert.equal(first.stopReason, "stop", first.errorMessage);
		assert.equal(api.bodies.at(-1)!.max_tokens, 64_000);
		assert.equal(await api.starts(), 1);

		history.push(first, user("two"));
		const second = await api.ask(history, big, options, HAIKU);
		assert.equal(second.stopReason, "stop", second.errorMessage);
		assert.equal(api.bodies.at(-1)!.max_tokens, 4000);
		assert.equal(await api.starts(), 2, "the changed max_tokens starts a new process");

		history.push(second, user("three, a little longer"));
		const third = await api.ask(history, big, options, HAIKU);
		assert.equal(third.stopReason, "stop", third.errorMessage);
		assert.equal(api.bodies.at(-1)!.max_tokens, 4000);
		assert.equal(await api.starts(), 2, "the same max_tokens reuses the warm process");
	});

	it("keeps Haiku's thinking budgets below max_tokens", async (t) => {
		const api = await fakeApi(t);
		const caps = resolveModelCapabilities("claude-haiku-4-5-20251001", HAIKU);
		for (const [level, budget] of [
			["low", 2048],
			["medium", 8192],
			["high", 16384],
		] as const) {
			const body = buildExtraBody("claude-haiku-4-5-20251001", [], { reasoning: level }, caps);
			assert.equal(body.max_tokens, 64_000);
			assert.deepEqual(body.thinking, { type: "enabled", budget_tokens: budget });
		}
		const custom = buildExtraBody(
			"claude-haiku-4-5-20251001",
			[],
			{ reasoning: "high", thinkingBudgets: { high: 40000 } },
			caps,
		);
		assert.equal(custom.max_tokens, 64_000);
		assert.deepEqual(custom.thinking, { type: "enabled", budget_tokens: 40000 });

		const nearFull = [system(READ), user("hi"), assistantWithUsage(190_000, 2), user("next")];
		const shrunk = buildExtraBody(
			"claude-haiku-4-5-20251001",
			[],
			{ reasoning: "high", thinkingBudgets: { high: 40000 } },
			caps,
			nearFull,
		);
		assert.equal(shrunk.max_tokens, 4000);
		assert.deepEqual(shrunk.thinking, { type: "enabled", budget_tokens: 2976 });

		const noRoom = buildExtraBody(
			"claude-haiku-4-5-20251001",
			[],
			{ reasoning: "high" },
			caps,
			[system(READ), user("hi"), assistantWithUsage(250_000, 2), user("next")],
		);
		assert.equal(noRoom.max_tokens, 1);
		assert.deepEqual(noRoom.thinking, { type: "disabled" });

		await api.ask([system(READ), user("go")], says("ok"), { reasoning: "high" }, HAIKU);
		const sent = api.bodies[0]!;
		assert.equal(sent.max_tokens, 64_000);
		assert.deepEqual(sent.thinking, { type: "enabled", budget_tokens: 16384 });
	});
});
