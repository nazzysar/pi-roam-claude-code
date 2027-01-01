import assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { epochOf, NO_TIME, type Model } from "@earendil-works/pi-roam/v1";
import type { AssistantMessage, Message, TranscriptContext } from "@earendil-works/pi-roam/v1/worker";
import { usageCreditsAllowed } from "../cli/billing.ts";
import {
	closeClaudeProcesses,
	conflictingEnvironment,
	discoverClaudeModels,
	getClaudeStatus,
	rewriteInitialRequest,
} from "../cli/claude-cli.ts";
import {
	API_ID,
	clampEffortLevel,
	modelFromDiscovery,
	nativeModel,
	PROVIDER_ID,
	resolveModelCapabilities,
	setAnthropicModels,
	type DiscoveredClaudeModel,
} from "../cli/model-catalog.ts";
import { streamClaudeCode } from "../cli/stream.ts";
import {
	buildExtraBody,
	NATIVE_REPLAY_DIAGNOSTIC,
	normalizeInputSchema,
	prepareFrames,
	prepareMessages,
	prepareNativeTranscript,
	prepareTools,
} from "../cli/transcript.ts";
import { AnthropicCapture, TurnRelay } from "../cli/turn-relay.ts";
import { emptyFolder, runFolder, sweepRunFolders } from "../folders.ts";
import { ClaudeMachine, ClaudeModels } from "../contract.ts";
import { messages } from "../messages.ts";
import { rowOf, withRow } from "../own.ts";
import { offered } from "../server.ts";
import { readingOf, standing, usageMeterReport } from "../usage.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(TEST_DIR, "fake-claude.mjs");

const BUILTIN_FIXTURES: Model<"anthropic-messages">[] = [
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
		promptCache: { short: 300, long: 3600 },
	},
	{
		id: "claude-opus-4-6",
		name: "Claude Opus 4.6",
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
		id: "claude-sonnet-4-6",
		name: "Claude Sonnet 4.6",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		thinkingLevelMap: { max: "max" },
		compat: { forceAdaptiveThinking: true },
		input: ["text", "image"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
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

setAnthropicModels(BUILTIN_FIXTURES);

after(async () => {
	await closeClaudeProcesses();
});

async function makeTempFakeDir(): Promise<string> {
	return mkdtemp(join(tmpdir(), "pi-cc-test-"));
}

async function collectStream(stream: ReturnType<typeof streamClaudeCode>): Promise<AssistantMessage> {
	let terminal: AssistantMessage | undefined;
	for await (const event of stream) {
		if (event.type === "done") terminal = event.message;
		if (event.type === "error") terminal = event.error;
	}
	assert.ok(terminal, "expected terminal stream event");
	return terminal;
}

describe("model catalog & capabilities", () => {
	it("matches dated snapshots of known older models instead of falling back to $0", () => {
		const dated: DiscoveredClaudeModel = {
			value: "claude-sonnet-4-6-20260219",
			resolvedModel: "claude-sonnet-4-6-20260219",
			displayName: "Sonnet 4.6",
			description: "Sonnet 4.6",
			supportsEffort: true,
			supportedEffortLevels: ["low", "medium", "high", "max"],
			supportsAdaptiveThinking: true,
		};
		const model = modelFromDiscovery(dated);
		assert.equal(model.contextWindow, 1_000_000);
		assert.equal(model.cost.input, 3);
		assert.equal(model.maxTokens, 128_000);
	});

	it("inherits family pricing and limits for newer unknown models", () => {
		const newer: DiscoveredClaudeModel = {
			value: "opus-next",
			resolvedModel: "claude-opus-5-9",
			displayName: "Opus 5.9",
			description: "Opus 5.9",
			supportsEffort: true,
			supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
			supportsAdaptiveThinking: true,
		};
		const model = modelFromDiscovery(newer);
		assert.equal(model.name, "Claude Opus 5.9");
		assert.equal(model.cost.input, 5);
		assert.equal(model.contextWindow, 1_000_000);
		assert.equal(model.promptCache, undefined);
	});

	it("deduplicates [1m] rows in offered() without overwriting the plain route", () => {
		const models = offered({
			models: [
				{
					value: "opus[1m]",
					resolvedModel: "claude-opus-5-6[1m]",
					displayName: "Opus 5.6 (1M)",
					description: "Opus 5.6 with 1M context",
					supportsEffort: true,
					supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
					supportsAdaptiveThinking: true,
				},
				{
					value: "opus",
					resolvedModel: "claude-opus-5-6",
					displayName: "Opus 5.6",
					description: "Opus 5.6",
					supportsEffort: true,
					supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
					supportsAdaptiveThinking: true,
				},
			],
		});
		assert.equal(models.length, 1);
		assert.equal(models[0]!.id, "claude-opus-5-6");
		assert.equal(nativeModel("claude-opus-5-6"), "opus");
	});

	it("clamps effort levels cleanly to model capabilities", () => {
		assert.equal(clampEffortLevel("minimal", ["low", "medium", "high"]), "low");
		assert.equal(clampEffortLevel("xhigh", ["low", "medium", "high", "max"]), "high");
		assert.equal(clampEffortLevel("max", ["low", "medium", "high"]), "high");
		assert.equal(clampEffortLevel("xhigh", ["low", "medium", "high", "xhigh", "max"]), "xhigh");
	});
});

describe("transcript & buildExtraBody", () => {
	it("uses budget-based thinking without output_config for non-effort models (Haiku 4.5)", () => {
		const haikuRow: DiscoveredClaudeModel = {
			value: "haiku",
			resolvedModel: "claude-haiku-4-5-20251001",
			displayName: "Haiku",
			description: "Haiku 4.5",
		};
		const caps = resolveModelCapabilities("claude-haiku-4-5-20251001", haikuRow);
		assert.equal(caps.supportsAdaptiveThinking, false);
		assert.equal(caps.supportsEffort, false);
		assert.equal(caps.supportsDisabledThinking, true);

		const body = buildExtraBody("claude-haiku-4-5-20251001", [], { reasoning: "medium" }, caps);
		assert.deepEqual(body.thinking, { type: "enabled", budget_tokens: 8192 });
		assert.equal("output_config" in body, false);

		const capped = buildExtraBody("claude-haiku-4-5-20251001", [], { reasoning: "high", maxTokens: 4096 }, caps);
		assert.deepEqual(capped.thinking, { type: "enabled", budget_tokens: 3072 });

		const tiny = buildExtraBody("claude-haiku-4-5-20251001", [], { reasoning: "low", maxTokens: 1024 }, caps);
		assert.deepEqual(tiny.thinking, { type: "disabled" });
	});

	it("clamps xhigh to high for Opus 4.6 and allows disabled thinking on Opus 4.6 vs adaptive low on Opus 5.6", () => {
		const opus46Row: DiscoveredClaudeModel = {
			value: "claude-opus-4-6",
			resolvedModel: "claude-opus-4-6",
			displayName: "Opus 4.6",
			description: "Opus 4.6",
			supportsEffort: true,
			supportedEffortLevels: ["low", "medium", "high", "max"],
			supportsAdaptiveThinking: true,
		};
		const caps46 = resolveModelCapabilities("claude-opus-4-6", opus46Row);
		const on46 = buildExtraBody("claude-opus-4-6", [], { reasoning: "xhigh" }, caps46);
		assert.deepEqual(on46.thinking, { type: "adaptive", display: "summarized" });
		assert.deepEqual(on46.output_config, { effort: "high" });

		const off46 = buildExtraBody("claude-opus-4-6", [], {}, caps46);
		assert.deepEqual(off46.thinking, { type: "disabled" });

		const opus56Row: DiscoveredClaudeModel = {
			value: "opus",
			resolvedModel: "claude-opus-5-6",
			displayName: "Opus 5.6",
			description: "Opus 5.6",
			supportsEffort: true,
			supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
			supportsAdaptiveThinking: true,
		};
		const caps56 = resolveModelCapabilities("claude-opus-5-6", opus56Row);
		const off56 = buildExtraBody("claude-opus-5-6", [], {}, caps56);
		assert.deepEqual(off56.thinking, {
			type: "adaptive",
			block_binding: { prefix_mismatch_behavior: "drop_block" },
		});
		assert.deepEqual(off56.output_config, { effort: "low" });
	});

	it("handles undefined/null schemas and empty/duplicate tool call IDs safely", () => {
		assert.deepEqual(normalizeInputSchema(undefined), { type: "object", properties: {} });
		assert.deepEqual(normalizeInputSchema(null), { type: "object", properties: {} });

		const prepared = prepareTools([
			{ name: "bash", description: "Run shell", parameters: undefined as never },
		]);
		assert.equal(prepared.nativeTools[0]!.name, "mcp__pi__bash");

		const model = modelFromDiscovery({
			value: "opus",
			resolvedModel: "claude-opus-5-6",
			displayName: "Opus 5.6",
			description: "Opus 5.6",
			supportsAdaptiveThinking: true,
			supportsEffort: true,
		});
		const messages: Message[] = [
			{ role: "user", content: "hi", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "", name: "bash", arguments: {} }],
				api: "openai-responses",
				provider: "openai",
				model: "gpt-5",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "toolUse",
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "",
				toolName: "bash",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 3,
			},
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "", name: "bash", arguments: {} }],
				api: "openai-responses",
				provider: "openai",
				model: "gpt-5",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "toolUse",
				timestamp: 4,
			},
			{
				role: "toolResult",
				toolCallId: "",
				toolName: "bash",
				content: [{ type: "text", text: "ok2" }],
				isError: false,
				timestamp: 5,
			},
		];
		const cleaned = prepareMessages(messages, model);
		const calls = cleaned
			.filter((m): m is AssistantMessage => m.role === "assistant")
			.flatMap((m) => m.content.filter((b) => b.type === "toolCall").map((b) => b.id));
		assert.deepEqual(calls, ["toolu", "toolu_1"]);
	});

	it("builds native mid-conversation tool changes cleanly", () => {
		const messages: Message[] = [
			{
				role: "system",
				content: "base prompt",
				toolsAdded: [{ name: "read", description: "read file", parameters: { type: "object", properties: {} } as never }],
				timestamp: 1,
			},
			{ role: "user", content: "step 1", timestamp: 2 },
			{
				role: "assistant",
				content: [{ type: "text", text: "answer 1" }],
				api: API_ID,
				provider: PROVIDER_ID,
				model: "claude-opus-5-6",
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "stop",
				timestamp: 3,
			},
			{
				role: "system",
				content: "added tool",
				toolsAdded: [{ name: "write", description: "write file", parameters: { type: "object", properties: {} } as never }],
				timestamp: 4,
			},
			{ role: "user", content: "step 2", timestamp: 5 },
		];
		const plan = prepareNativeTranscript(messages, true);
		assert.ok(plan);
		assert.equal(plan.requestTools.length, 2);
		assert.equal(plan.systemInjections.length, 1);
		assert.equal(plan.systemInjections[0]!.beforeAssistant, null);
	});
});

describe("AnthropicCapture & TurnRelay", () => {
	it("handles sparse content_block indices and trailing SSE frame without final blank line", () => {
		const capture = new AnthropicCapture();
		const sse = [
			'data: {"type":"message_start","message":{"id":"msg_1","model":"claude-opus-5-6","role":"assistant","content":[],"usage":{"input_tokens":5,"output_tokens":0}}}',
			"",
			'data: {"type":"content_block_start","index":2,"content_block":{"type":"text","text":""}}',
			"",
			'data: {"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"hello"}}',
			"",
			'data: {"type":"content_block_stop","index":2}',
			"",
			'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}',
			"",
			'data: {"type":"message_stop"}',
		].join("\n");
		capture.feed(Buffer.from(sse));
		capture.finish();
		assert.equal(capture.complete, true);
		assert.equal(capture.message?.content.length, 1);
		assert.deepEqual(capture.message?.content[0], { type: "text", text: "hello" });
	});

	it("enforces socket timeout and aborts transport retry delay immediately on finishTurn()", async () => {
		let hits = 0;
		const hangingServer = http.createServer((_req, _res) => {
			hits += 1;
			// Intentionally never responds.
		});
		await new Promise<void>((resolve) => hangingServer.listen(0, "127.0.0.1", resolve));
		const port = (hangingServer.address() as AddressInfo).port;

		const prevDelays = TurnRelay.transportRetryDelaysMs;
		TurnRelay.transportRetryDelaysMs = [5_000];
		const relay = new TurnRelay(`http://127.0.0.1:${port}`, 120);
		try {
			const baseUrl = await relay.start();
			relay.beginTurn();
			const fetchPromise = fetch(`${baseUrl}/v1/messages`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ messages: [] }),
			}).catch(() => undefined);

			// Wait for the first attempt to time out (120ms) and enter the 5s retry sleep.
			await new Promise((resolve) => setTimeout(resolve, 260));
			assert.equal(hits, 1);

			const t0 = Date.now();
			relay.finishTurn();
			await relay.settled();
			await fetchPromise;
			assert.ok(Date.now() - t0 < 500, "finishTurn should cancel retry sleep immediately");
		} finally {
			TurnRelay.transportRetryDelaysMs = prevDelays;
			await relay.close();
			hangingServer.closeAllConnections?.();
			await new Promise<void>((resolve) => hangingServer.close(() => resolve()));
		}
	});

	it("denies second request in one turn and rejects browser Origin headers", async () => {
		const mockUpstream = http.createServer((_req, res) => {
			res.writeHead(200, { "content-type": "text/event-stream", "request-id": "req_123" });
			res.end(
				[
					'data: {"type":"message_start","message":{"id":"m1","role":"assistant","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}',
					"",
					'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"ok"}}',
					"",
					'data: {"type":"content_block_stop","index":0}',
					"",
					'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}',
					"",
					'data: {"type":"message_stop"}',
					"",
					"",
				].join("\n"),
			);
		});
		await new Promise<void>((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve));
		const port = (mockUpstream.address() as AddressInfo).port;

		const relay = new TurnRelay(`http://127.0.0.1:${port}`, 5_000);
		try {
			const baseUrl = await relay.start();
			relay.beginTurn();

			const csrf = await fetch(`${baseUrl}/v1/messages`, {
				method: "POST",
				headers: { origin: "https://evil.example" },
				body: "{}",
			});
			assert.equal(csrf.status, 404);

			const first = await fetch(`${baseUrl}/v1/messages`, { method: "POST", body: "{}" });
			assert.equal(first.status, 200);
			assert.equal(relay.requestId, "req_123");

			const second = await fetch(`${baseUrl}/v1/messages`, { method: "POST", body: "{}" });
			assert.equal(second.status, 400);
			assert.match(await second.text(), /PI_CLAUDE_CODE_TURN_RELAY_CONSUMED/);
			assert.equal(relay.denied, 1);
		} finally {
			await relay.close();
			await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
		}
	});
});

describe("rewriteInitialRequest & cache breakpoint enforcement", () => {
	it("never exceeds 4 cache_control blocks across system, tools, and messages", () => {
		const frames = prepareFrames([
			{ role: "user", content: "u1", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "text", text: "a1" }],
				api: API_ID,
				provider: PROVIDER_ID,
				model: "claude-opus-5-6",
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "stop",
				timestamp: 2,
			},
			{ role: "user", content: "u2", timestamp: 3 },
			{
				role: "assistant",
				content: [{ type: "text", text: "a2" }],
				api: API_ID,
				provider: PROVIDER_ID,
				model: "claude-opus-5-6",
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "stop",
				timestamp: 4,
			},
			{ role: "user", content: "u3", timestamp: 5 },
		]);

		const body = Buffer.from(
			JSON.stringify({
				system: [
					{ type: "text", text: "sys1", cache_control: { type: "ephemeral" } },
					{ type: "text", text: "sys2", cache_control: { type: "ephemeral" } },
				],
				tools: [
					{ name: "t1", input_schema: { type: "object", properties: {} }, cache_control: { type: "ephemeral" } },
				],
				messages: [
					{ role: "user", content: [{ type: "text", text: "u1" }] },
					{ role: "system", content: [{ type: "text", text: "Today's date is 2026-12-29.", cache_control: { type: "ephemeral" } }] },
					{ role: "assistant", content: [{ type: "text", text: "a1" }] },
					{ role: "user", content: [{ type: "text", text: "u2", cache_control: { type: "ephemeral" } }] },
					{ role: "assistant", content: [{ type: "text", text: "a2" }] },
					{ role: "user", content: [{ type: "text", text: "u3", cache_control: { type: "ephemeral" } }] },
				],
			}),
		);

		const rewritten = JSON.parse(
			rewriteInitialRequest(body, frames, {
				initialSystemMessages: [{ role: "system", content: [{ type: "text", text: "Today's date is 2026-12-29." }] }],
			}).body.toString("utf8"),
		) as { system: Array<Record<string, unknown>>; tools: Array<Record<string, unknown>>; messages: Array<{ content: unknown[] }> };

		const count = (items: unknown[]) =>
			items.filter((item) => item && typeof item === "object" && "cache_control" in item).length;
		const total =
			count(rewritten.system) +
			count(rewritten.tools) +
			rewritten.messages.reduce((sum, msg) => sum + (Array.isArray(msg.content) ? count(msg.content) : 0), 0);
		assert.ok(total <= 4, `expected <= 4 cache_control blocks, got ${total}`);
	});
});

describe("usage reporting & folders", () => {
	it("bounds window names, window counts, and handles both seconds and milliseconds resetsAt", () => {
		const bigWindows: Record<string, unknown> = {
			"": { utilization: 0.5, resetsAt: 1_800_000_000 },
			five_hour: { utilization: 0.42, resetsAt: 1_800_000_000 },
			seven_day: { utilization: 0.85, resetsAt: 1_800_000_000_000 },
			zero_reset: { utilization: 0.1, resetsAt: 0 },
			["x".repeat(80)]: { utilization: 0.3, resetsAt: -5 },
		};
		for (let i = 0; i < 25; i += 1) {
			bigWindows[`extra_${i}`] = { utilization: 0.1, resetsAt: 1_800_000_000 };
		}
		const reading = readingOf({ status: "allowed", unifiedWindows: bigWindows });
		assert.ok(reading);
		assert.equal(reading.windows.length, 20);
		assert.equal(reading.windows[0]!.name, "five_hour");
		assert.equal(reading.windows[0]!.resetsAt, epochOf(1_800_000_000_000));
		assert.equal(reading.windows[1]!.name, "seven_day");
		assert.equal(reading.windows[1]!.resetsAt, epochOf(1_800_000_000_000));
		assert.ok(reading.windows.every((w) => w.name.length >= 1 && w.name.length <= 64));

		const future = epochOf(Date.now() + 60_000);
		assert.deepEqual(standing({ name: "five_hour", used: 0.999, reached: false, resetsAt: future }, Date.now()), {
			kind: "warning",
			share: 0.99,
		});
		assert.deepEqual(standing({ name: "five_hour", used: 1, reached: true, resetsAt: future }, Date.now()), {
			kind: "reached",
			share: 1,
		});
		assert.deepEqual(standing({ name: "five_hour", used: 1, reached: true, resetsAt: epochOf(Date.now() - 1_000) }, Date.now()), {
			kind: "reset",
			share: 0,
		});
		assert.deepEqual(standing({ name: "five_hour", used: 0.2, reached: false, resetsAt: NO_TIME }, Date.now()), {
			kind: "neutral",
			share: 0.2,
		});
	});

	it("creates and sweeps temp run folders safely", async () => {
		const empty = await emptyFolder();
		const run = await runFolder();
		assert.ok(empty.endsWith("empty"));
		assert.ok(run.includes(`run-${process.pid}-`));
		await rm(run, { recursive: true, force: true });
		await sweepRunFolders();
	});

	it("exports contract identifiers, safe rowOf(), and message translations", () => {
		assert.equal(ClaudeModels.name, "roamtools.claude-code.models");
		assert.equal(ClaudeMachine.name, "roamtools.claude-code.machine");

		const plainModel = BUILTIN_FIXTURES[0]!;
		assert.equal(rowOf(plainModel), undefined);
		const row: DiscoveredClaudeModel = {
			value: "opus",
			resolvedModel: "claude-opus-5-6",
			displayName: "Opus 5.6",
			description: "Opus 5.6",
		};
		assert.deepEqual(rowOf(withRow(plainModel, row)), row);

		assert.equal(messages.message("kindTitle").key, "kindTitle");
		assert.equal(messages.translations.length >= 2, true);
	});

	it("formats 5h/weekly usage and status states for the optional Usage meter", () => {
		const now = 1_800_000_000_000;
		const readyMax = { state: "ready" as const, plan: "max", variables: [] };

		assert.deepEqual(
			usageMeterReport(readyMax, { at: NO_TIME, windows: [] }, now),
			{
				plan: "Max",
				error: "",
				note: "Limits appear after the first Claude Code reply.",
				bars: [],
			},
		);

		// API billing (no plan, no reading) is omitted from the meter.
		assert.equal(
			usageMeterReport({ state: "ready", plan: "", variables: [] }, { at: NO_TIME, windows: [] }, now),
			null,
		);

		const report = usageMeterReport(
			readyMax,
			{
				at: epochOf(now - 3 * 60_000),
				windows: [
					{ name: "five_hour", used: 0.42, reached: false, resetsAt: epochOf(now + 3_600_000) },
					{ name: "seven_day", used: 1, reached: true, resetsAt: epochOf(now + 86_400_000) },
					{ name: "seven_day_sonnet", used: 0.7, reached: false, resetsAt: epochOf(now - 1_000) },
				],
			},
			now,
		);
		assert.ok(report);
		assert.equal(report.plan, "Max");
		assert.equal(report.error, "");
		assert.equal(report.note, "Reported 3m ago · updates on each reply");
		assert.deepEqual(report.bars, [
			{ label: "5h", remaining: 58, reset: now + 3_600_000 },
			{ label: "Weekly", remaining: 0, reset: now + 86_400_000, detail: "Limit reached" },
			{ label: "Weekly · Sonnet", remaining: 100, reset: 0, detail: "Has reset · updates on next reply" },
		]);

		assert.match(
			usageMeterReport({ state: "loggedOut", plan: "", variables: [] }, { at: NO_TIME, windows: [] }, now)!.error,
			/claude auth login/,
		);
		assert.match(
			usageMeterReport({ state: "missing", plan: "", variables: [] }, { at: NO_TIME, windows: [] }, now)!.error,
			/not found/,
		);
		assert.match(
			usageMeterReport(
				{ state: "conflict", plan: "", variables: ["ANTHROPIC_BASE_URL"] },
				{ at: NO_TIME, windows: [] },
				now,
			)!.error,
			/ANTHROPIC_BASE_URL/,
		);
	});
});

describe("effort per message", () => {
	const OPUS: DiscoveredClaudeModel = {
		value: "opus",
		resolvedModel: "claude-opus-5-6",
		displayName: "Opus 5.6",
		description: "Opus 5.6",
		supportsEffort: true,
		supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
		supportsAdaptiveThinking: true,
	};
	type Sent = {
		messages: Array<{ role: string; content: unknown; output_config?: { effort: string } }>;
		output_config?: { effort: string };
		thinking?: { type: string; block_binding?: unknown };
	};
	const user = (content: string): Message => ({ role: "user", content, timestamp: 1 }) as Message;
	const text = (value: string) => [{ type: "text", text: value }];
	const environment = (effort?: string) => ({
		role: "system",
		content: text("# Environment"),
		...(effort && { output_config: { effort } }),
	});
	/** The body Claude Code would send for `messages`, rewritten. */
	const rewrite = (messages: unknown[], options: Parameters<typeof rewriteInitialRequest>[2], body: object = {}) => {
		const frames = prepareFrames([user("one")]);
		const rewritten = rewriteInitialRequest(Buffer.from(JSON.stringify({ messages, ...body })), frames, options);
		return { ...rewritten, sent: JSON.parse(rewritten.body.toString("utf8")) as Sent };
	};
	const efforts = (sent: Sent) => sent.messages.flatMap(({ output_config }) => output_config?.effort ?? []);
	const first = { role: "user", content: text("one") };

	it("replaces the effort Claude Code marks, also on a model pi-ai has no markers for", () => {
		for (const effortMarkers of [true, false]) {
			const { sent, betas, effort } = rewrite([first, environment("medium")], { effort: "max", effortMarkers });
			assert.deepEqual(efforts(sent), ["max"]);
			assert.deepEqual(betas, ["mid-conversation-output-config-2026-07-01"]);
			assert.equal(effort, "max");
		}
	});

	it("marks the effort itself where Claude Code does not, and leaves models without markers alone", () => {
		assert.deepEqual(efforts(rewrite([first, environment()], { effort: "high", effortMarkers: true }).sent), ["high"]);
		const without = rewrite([first, environment()], { effort: "high" }, { output_config: { effort: "high" } });
		assert.deepEqual(efforts(without.sent), []);
		assert.deepEqual(without.betas, []);
		assert.equal(without.effort, "high");
	});

	it("sends no marker while thinking is off, but keeps those of the history for later", () => {
		const initialSystemMessages = [environment("high")];
		const { sent, betas, effort, initialSystemMessages: kept } = rewrite(
			[first, environment("medium")],
			{ initialSystemMessages, effortMarkers: true },
			{ thinking: { type: "disabled" } },
		);
		assert.deepEqual(efforts(sent), []);
		assert.deepEqual(betas, []);
		assert.equal(effort, undefined);
		assert.deepEqual(kept, initialSystemMessages);
	});

	it("keeps Claude Code's reminders only before answers from versions that sent them", () => {
		const reply = { role: "assistant", content: text("reply"), stopReason: "stop", timestamp: 1 } as unknown as Message;
		const frames = prepareFrames([user("one"), reply, user("two"), reply, user("three")]);
		const reminder = { role: "system", content: "The user hasn't heard from you in a while." };
		const answer = { role: "assistant", content: text("reply") };
		const said = (value: string) => ({ role: "user", content: text(value) });
		const messages = [first, environment("medium"), answer, said("two"), reminder, answer, said("three"), reminder];
		const sent = (carriedSystemMessages: Array<Record<string, unknown>[] | undefined>) => {
			const { body } = rewriteInitialRequest(Buffer.from(JSON.stringify({ messages })), frames, {
				initialSystemMessages: [environment("medium")],
				carriedSystemMessages,
				effort: "medium",
			});
			return (JSON.parse(body.toString("utf8")) as Sent).messages;
		};
		const old = sent([undefined, undefined]);
		assert.deepEqual(old.map(({ role }) => role), ["user", "system", "assistant", "user", "system", "assistant", "user"]);
		assert.deepEqual(old[4], reminder);
		assert.deepEqual(sent([[], []]).map(({ role }) => role), ["user", "system", "assistant", "user", "assistant", "user"]);
	});

	it("keeps the top-level effort fixed and lets the API drop thinking whose history changed", () => {
		setAnthropicModels(BUILTIN_FIXTURES);
		const caps = resolveModelCapabilities("claude-opus-5-6", OPUS);
		for (const reasoning of [undefined, "low", "max"] as const) {
			const body = buildExtraBody("claude-opus-5-6", [], { reasoning }, caps) as Sent;
			assert.deepEqual(body.output_config, { effort: "low" });
			assert.deepEqual(body.thinking?.block_binding, { prefix_mismatch_behavior: "drop_block" });
		}
		const older = resolveModelCapabilities("claude-opus-4-6", undefined);
		const body = buildExtraBody("claude-opus-4-6", [], { reasoning: "high" }, older) as Sent;
		assert.deepEqual(body.output_config, { effort: "high" });
		assert.equal(body.thinking?.block_binding, undefined);
	});

	it("only ever appends across level changes, tool rounds, a new day and new processes", async () => {
		setAnthropicModels(BUILTIN_FIXTURES);
		const dir = await makeTempFakeDir();
		const requests: Array<{ sent: Sent; beta: string }> = [];
		let calls = false;
		const api = http.createServer(async (request, response) => {
			const chunks: Buffer[] = [];
			for await (const chunk of request) chunks.push(chunk as Buffer);
			requests.push({
				sent: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Sent,
				beta: String(request.headers["anthropic-beta"]),
			});
			const id = `toolu_${requests.length}`;
			const block = calls ? { type: "tool_use", id, name: "mcp__pi__read", input: {} } : { type: "text", text: "ok" };
			const dropped = [{ type: "thinking_dropped", path: "messages.1.content.0", reason: "prefix_binding_mismatch" }];
			const events = [
				{
					type: "message_start",
					message: { id: "msg", model: "claude-opus-5-6", role: "assistant", content: [], usage: { input_tokens: 1, output_tokens: 0 }, input_transformations: dropped },
				},
				{ type: "content_block_start", index: 0, content_block: block },
				{ type: "content_block_stop", index: 0 },
				{ type: "message_delta", delta: { stop_reason: calls ? "tool_use" : "end_turn" }, usage: { output_tokens: 1 } },
				{ type: "message_stop" },
			];
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
		});
		await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
		const upstreamUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
		const history: Message[] = [
			{
				role: "system",
				content: "sys",
				toolsAdded: [{ name: "read", description: "", parameters: { type: "object", properties: {} } as never }],
				timestamp: 1,
			},
		];
		const model = modelFromDiscovery(OPUS);
		/** One request; its answer, stored as JSON as a session does, joins the history. */
		const turn = async (reasoning: "low" | "high" | "max", options: { tool?: boolean; date?: string; cold?: boolean } = {}) => {
			calls = options.tool === true;
			if (options.cold) await closeClaudeProcesses();
			const env = {
				PI_CLAUDE_CODE_COMMAND: FAKE_CLAUDE,
				FAKE_CLAUDE: dir,
				FAKE_CLAUDE_RELAY: "whole",
				FAKE_CLAUDE_DATE: options.date ?? "2026-12-29",
			};
			const message = await collectStream(
				streamClaudeCode(model, { messages: history } as TranscriptContext, {
					env,
					discovered: OPUS,
					sessionId: "effort",
					upstreamUrl,
					reasoning,
				}),
			);
			assert.equal(message.errorMessage, undefined);
			history.push(JSON.parse(JSON.stringify(message)) as Message);
			return message;
		};
		const result = (message: AssistantMessage) => {
			const call = message.content.find((block) => block.type === "toolCall")!;
			return { role: "toolResult", toolCallId: call.id, toolName: "read", content: text("body"), isError: false, timestamp: 1 } as Message;
		};
		try {
			history.push(user("one"));
			assert.equal((await turn("max")).providerThinkingLevel, "max");
			history.push(user("two"));
			await turn("max");
			history.push(user("three"));
			const call = await turn("low", { tool: true });
			assert.equal(call.providerThinkingLevel, "low");
			// A change between tool calls waits for the next message, and is recorded as such.
			history.push(result(call));
			assert.equal((await turn("high")).providerThinkingLevel, "low");
			history.push(user("four"));
			assert.equal((await turn("high", { cold: true, date: "2026-12-30" })).providerThinkingLevel, "high");
			history.push(user("five"));
			const last = await turn("high", { date: "2026-12-30" });
			history.push(user("six"));
			await turn("high", { cold: true, date: "2026-12-30" });

			assert.deepEqual(efforts(requests.at(-1)!.sent), ["max", "low", "high"]);
			const plain = ({ sent }: { sent: Sent }) =>
				JSON.parse(JSON.stringify(sent.messages, (key, value) => (key === "cache_control" ? undefined : value))) as unknown[];
			for (const [index, request] of requests.entries()) {
				assert.deepEqual(request.sent.output_config, { effort: "low" });
				assert.match(request.beta, /mid-conversation-output-config-2026-07-01/);
				assert.match(request.beta, /thinking-binding-controls-2026-08-01/);
				if (index === 0) continue;
				const before = plain(requests[index - 1]!);
				assert.deepEqual(plain(request).slice(0, before.length), before, `request ${index + 1} changed what came before`);
			}
			const dates = JSON.stringify(requests.at(-1)!.sent.messages).match(/Today's date is 2026-12-30/g);
			assert.equal(dates?.length, 1);
			assert.deepEqual(last.diagnostics?.find(({ type }) => type === "anthropic_input_transformations")?.details, {
				transformations: [{ type: "thinking_dropped", path: "messages.1.content.0", reason: "prefix_binding_mismatch" }],
			});
		} finally {
			await closeClaudeProcesses();
			await new Promise((resolve) => api.close(resolve));
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("CLI integration with fake-claude.mjs", () => {
	it("checks status without leaking stderr/email and detects conflicts", async () => {
		const dir = await makeTempFakeDir();
		try {
			const baseEnv = { ...process.env, PI_CLAUDE_CODE_COMMAND: FAKE_CLAUDE, FAKE_CLAUDE: dir };
			const ready = await getClaudeStatus(baseEnv);
			assert.equal(ready.available, true);
			assert.equal(ready.loggedIn, true);
			assert.equal(ready.plan, "max");

			await writeFile(join(dir, "state"), "out");
			const out = await getClaudeStatus(baseEnv);
			assert.equal(out.available, true);
			assert.equal(out.loggedIn, false);
			assert.equal(out.diagnostic, undefined);

			await writeFile(join(dir, "state"), "broken");
			const broken = await getClaudeStatus(baseEnv);
			assert.equal(broken.available, true);
			assert.equal(broken.loggedIn, false);
			assert.equal(broken.diagnostic, true);
			assert.ok(!broken.detail?.includes("somebody@example.test"));

			assert.deepEqual(conflictingEnvironment({ ANTHROPIC_AUTH_TOKEN: "tok", CLAUDE_CODE_USE_BEDROCK: "1" }), [
				"ANTHROPIC_AUTH_TOKEN",
				"CLAUDE_CODE_USE_BEDROCK",
			]);
			assert.deepEqual(conflictingEnvironment({ CLAUDE_CODE_USE_BEDROCK: "0" }), []);
			assert.equal(usageCreditsAllowed({ PI_CLAUDE_CODE_ALLOW_USAGE_CREDITS: "1" }), true);
			assert.equal(usageCreditsAllowed({ PI_CLAUDE_CODE_ALLOW_USAGE_CREDITS: "0" }), false);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("discovers models immediately on control_response without passing --permission-prompts", async () => {
		const dir = await makeTempFakeDir();
		try {
			const t0 = Date.now();
			const models = await discoverClaudeModels({
				...process.env,
				PI_CLAUDE_CODE_COMMAND: FAKE_CLAUDE,
				FAKE_CLAUDE: dir,
				FAKE_CLAUDE_HANG_AFTER_MODELS: "1",
			});
			assert.ok(Date.now() - t0 < 5_000, "should return immediately after control_response");
			assert.ok(models.some((m) => m.value === "opus"));
			const calls = (await readFile(join(dir, "calls"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
			assert.equal(calls[0].args.includes("--permission-prompts"), false);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("streams unsigned thinking, tool calls, warm process reuse, and blocks usage credits", async () => {
		const dir = await makeTempFakeDir();
		const discovered: DiscoveredClaudeModel = {
			value: "opus",
			resolvedModel: "claude-opus-5-6",
			displayName: "Opus 5.6",
			description: "Opus 5.6",
			supportsEffort: true,
			supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
			supportsAdaptiveThinking: true,
		};
		const model = modelFromDiscovery(discovered);
		const env = { PI_CLAUDE_CODE_COMMAND: FAKE_CLAUDE, FAKE_CLAUDE: dir };

		try {
			// 1. Unsigned thinking block should NOT fail stream consistency check.
			const thinkMsg = await collectStream(
				streamClaudeCode(
					model,
					{ messages: [{ role: "user", content: "UNSIGNED_THINK", timestamp: 1 }] } as TranscriptContext,
					{ env, discovered, sessionId: "sess-1" },
				),
			);
			assert.equal(thinkMsg.stopReason, "stop");
			assert.equal(thinkMsg.content[0]?.type, "thinking");
			assert.equal(thinkMsg.content[1]?.type, "text");

			// 2. Warm process reuse on continuation turn.
			const turn2 = await collectStream(
				streamClaudeCode(
					model,
					{
						messages: [
							{ role: "user", content: "UNSIGNED_THINK", timestamp: 1 },
							thinkMsg,
							{ role: "user", content: "hello again", timestamp: 2 },
						],
					} as TranscriptContext,
					{ env, discovered, sessionId: "sess-1" },
				),
			);
			assert.equal(turn2.stopReason, "stop");
			const text2 = turn2.content.find((b) => b.type === "text")?.text ?? "";
			const pidMatch = /^pid (\d+),/.exec(text2);
			assert.ok(pidMatch);

			const turn3 = await collectStream(
				streamClaudeCode(
					model,
					{
						messages: [
							{ role: "user", content: "UNSIGNED_THINK", timestamp: 1 },
							thinkMsg,
							{ role: "user", content: "hello again", timestamp: 2 },
							turn2,
							{ role: "user", content: "third turn", timestamp: 3 },
						],
					} as TranscriptContext,
					{ env, discovered, sessionId: "sess-1" },
				),
			);
			const text3 = turn3.content.find((b) => b.type === "text")?.text ?? "";
			assert.ok(text3.startsWith(`pid ${pidMatch[1]},`), "expected warm process reuse with same PID");

			// 3. Bare tool name is exposed to Pi without prefix and replayed WITH prefix.
			const toolMsg = await collectStream(
				streamClaudeCode(
					model,
					{
						messages: [
							{
								role: "system",
								content: "sys",
								toolsAdded: [{ name: "bash", description: "run", parameters: { type: "object", properties: {} } as never }],
								timestamp: 1,
							},
							{ role: "user", content: 'TOOL bash {"command":"echo hi"}', timestamp: 2 },
						],
					} as TranscriptContext,
					{ env, discovered, sessionId: "sess-tool" },
				),
			);
			assert.equal(toolMsg.stopReason, "toolUse");
			const toolBlock = toolMsg.content.find((b) => b.type === "toolCall");
			assert.equal(toolBlock?.name, "bash");
			const replay = toolMsg.diagnostics?.find((d) => d.type === NATIVE_REPLAY_DIAGNOSTIC);
			assert.ok(replay);
			const frames = prepareFrames([toolMsg, { role: "user", content: "go on", timestamp: 3 }]);
			assert.equal((frames[0]!.message.content[0] as { name?: string }).name, "mcp__pi__bash");

			// 4. Usage credits guard fails with non-retryable billing message unless allowed.
			const paidFail = await collectStream(
				streamClaudeCode(
					model,
					{ messages: [{ role: "user", content: "PAID", timestamp: 1 }] } as TranscriptContext,
					{ env, discovered },
				),
			);
			assert.equal(paidFail.stopReason, "error");
			assert.match(paidFail.errorMessage ?? "", /Claude Code billing:/);

			const paidAllowed = await collectStream(
				streamClaudeCode(
					model,
					{ messages: [{ role: "user", content: "PAID", timestamp: 1 }] } as TranscriptContext,
					{ env: { ...env, PI_CLAUDE_CODE_ALLOW_USAGE_CREDITS: "1" }, discovered },
				),
			);
			assert.equal(paidAllowed.stopReason, "stop");
		} finally {
			await closeClaudeProcesses();
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("relays through TurnRelay, rebuilds mismatched history, and maps schema_enforcement_failed", async () => {
		const dir = await makeTempFakeDir();
		let nextStopReason = "end_turn";
		const mockApi = http.createServer((_req, res) => {
			res.writeHead(200, { "content-type": "text/event-stream", "request-id": "req_mock" });
			res.end(
				[
					'data: {"type":"message_start","message":{"id":"msg_relay","model":"claude-opus-5-6","role":"assistant","content":[],"usage":{"input_tokens":10,"output_tokens":0}}}',
					"",
					'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
					"",
					'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"relayed ok"}}',
					"",
					'data: {"type":"content_block_stop","index":0}',
					"",
					`data: {"type":"message_delta","delta":{"stop_reason":"${nextStopReason}"},"usage":{"output_tokens":4}}`,
					"",
					'data: {"type":"message_stop"}',
					"",
					"",
				].join("\n"),
			);
		});
		await new Promise<void>((resolve) => mockApi.listen(0, "127.0.0.1", resolve));
		const port = (mockApi.address() as AddressInfo).port;
		const upstreamUrl = `http://127.0.0.1:${port}`;

		const discovered: DiscoveredClaudeModel = {
			value: "opus",
			resolvedModel: "claude-opus-5-6",
			displayName: "Opus 5.6",
			description: "Opus 5.6",
			supportsEffort: true,
			supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
			supportsAdaptiveThinking: true,
		};
		const model = modelFromDiscovery(discovered);

		try {
			// Mismatched history (FAKE_CLAUDE_RELAY=joined) rebuilds from Pi's history and records diagnostic.
			const rebuiltMsg = await collectStream(
				streamClaudeCode(
					model,
					{
						messages: [
							{ role: "user", content: "first", timestamp: 1 },
							{
								role: "assistant",
								content: [{ type: "text", text: "reply" }],
								api: API_ID,
								provider: PROVIDER_ID,
								model: "claude-opus-5-6",
								usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
								stopReason: "stop",
								timestamp: 2,
							},
							{ role: "user", content: "second", timestamp: 3 },
						],
					} as TranscriptContext,
					{
						env: { PI_CLAUDE_CODE_COMMAND: FAKE_CLAUDE, FAKE_CLAUDE: dir, FAKE_CLAUDE_RELAY: "joined" },
						discovered,
						upstreamUrl,
					},
				),
			);
			assert.equal(rebuiltMsg.stopReason, "stop");
			const relayDiag = rebuiltMsg.diagnostics?.find((d) => d.type === "claude-code.turn-relay");
			assert.ok((relayDiag?.details as { rebuilt?: string })?.rebuilt);
			assert.equal((relayDiag?.details as { requestId?: string })?.requestId, "req_mock");

			// Early query during replay fails with clear rewriteFailure message.
			const earlyFail = await collectStream(
				streamClaudeCode(
					model,
					{
						messages: [
							{ role: "user", content: "first", timestamp: 1 },
							{
								role: "assistant",
								content: [{ type: "text", text: "reply" }],
								api: API_ID,
								provider: PROVIDER_ID,
								model: "claude-opus-5-6",
								usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
								stopReason: "stop",
								timestamp: 2,
							},
							{ role: "user", content: "second", timestamp: 3 },
						],
					} as TranscriptContext,
					{
						env: { PI_CLAUDE_CODE_COMMAND: FAKE_CLAUDE, FAKE_CLAUDE: dir, FAKE_CLAUDE_RELAY: "early" },
						discovered,
						upstreamUrl,
					},
				),
			);
			assert.equal(earlyFail.stopReason, "error");
			assert.match(earlyFail.errorMessage ?? "", /before it had the whole history/);

			// schema_enforcement_failed stop reason maps to retryable error wording.
			nextStopReason = "schema_enforcement_failed";
			const schemaFail = await collectStream(
				streamClaudeCode(
					model,
					{ messages: [{ role: "user", content: "hi", timestamp: 1 }] } as TranscriptContext,
					{
						env: { PI_CLAUDE_CODE_COMMAND: FAKE_CLAUDE, FAKE_CLAUDE: dir, FAKE_CLAUDE_RELAY: "ok" },
						discovered,
						upstreamUrl,
					},
				),
			);
			assert.equal(schemaFail.stopReason, "error");
			assert.match(schemaFail.errorMessage ?? "", /schema_enforcement_failed/);
		} finally {
			await closeClaudeProcesses();
			await new Promise<void>((resolve) => mockApi.close(() => resolve()));
			await rm(dir, { recursive: true, force: true });
		}
	});
});
