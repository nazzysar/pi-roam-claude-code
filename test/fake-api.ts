// A stand-in for Anthropic's API on this machine, and a request of the plugin to it through the fake `claude` command.
import assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, Message, TranscriptContext } from "@earendil-works/pi-roam/v1/worker";
import { closeClaudeProcesses } from "../cli/claude-cli.ts";
import { type DiscoveredClaudeModel, modelFromDiscovery, setAnthropicModels } from "../cli/model-catalog.ts";
import { streamClaudeCode } from "../cli/stream.ts";

export const FAKE_CLAUDE = join(dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");

export const OPUS: DiscoveredClaudeModel = {
	value: "opus",
	resolvedModel: "claude-opus-5-6",
	displayName: "Opus 5.6",
	description: "Opus 5.6",
	supportsEffort: true,
	supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
	supportsAdaptiveThinking: true,
};

/** pi-ai's definition, as far as it counts here: tools and effort can change in the middle of a conversation. */
setAnthropicModels([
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
]);

export type Body = {
	readonly system: Array<Record<string, unknown>>;
	readonly tools: Array<Record<string, unknown>>;
	readonly messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
	readonly [key: string]: unknown;
};
export type Send = (event: Record<string, unknown>) => void;
export type Answer = (response: http.ServerResponse, send: Send, body: Body) => void | Promise<void>;
type Options = NonNullable<Parameters<typeof streamClaudeCode>[2]>;

export const user = (content: string): Message => ({ role: "user", content, timestamp: 1 }) as Message;
export const system = (...toolsAdded: unknown[]): Message =>
	({ role: "system", content: "sys", toolsAdded, timestamp: 1 }) as unknown as Message;
export const READ = { name: "read", description: "", parameters: { type: "object", properties: {} } };

export const start = (response: http.ServerResponse, send: Send) => {
	response.writeHead(200, { "content-type": "text/event-stream", "request-id": "req_fake" });
	const usage = { input_tokens: 1, output_tokens: 0 };
	send({ type: "message_start", message: { id: "msg", model: "claude-opus-5-6", role: "assistant", content: [], usage } });
};
export const finish = (response: http.ServerResponse, send: Send, reason: string) => {
	send({ type: "message_delta", delta: { stop_reason: reason }, usage: { output_tokens: 1 } });
	send({ type: "message_stop" });
	response.end();
};
export const says =
	(text: string): Answer =>
	(response, send) => {
		start(response, send);
		send({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
		send({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
		send({ type: "content_block_stop", index: 0 });
		finish(response, send, "end_turn");
	};
let calls = 0;
/** A call of `read` whose arguments come in `pieces`. */
export const callsRead =
	(pieces: readonly string[], reason = "tool_use", stops = true): Answer =>
	(response, send) => {
		start(response, send);
		const block = { type: "tool_use", id: `toolu_${++calls}`, name: "mcp__pi__read", input: {} };
		send({ type: "content_block_start", index: 0, content_block: block });
		for (const partial_json of pieces)
			send({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json } });
		if (stops) send({ type: "content_block_stop", index: 0 });
		finish(response, send, reason);
	};
export const refuses =
	(status: number, type: string, message: string, headers: http.OutgoingHttpHeaders = {}): Answer =>
	(response) => {
		response.writeHead(status, { "content-type": "application/json", ...headers });
		response.end(JSON.stringify({ type: "error", error: { type, message } }));
	};

/** The API, the bodies it got, and `ask`: one request with `messages`, answered by `answer`. */
export async function fakeApi(t: TestContext) {
	const bodies: Body[] = [];
	/** The beta features each request named. */
	const betas: string[] = [];
	let answer: Answer = says("ok");
	const server = http.createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Body;
		bodies.push(body);
		betas.push(String(request.headers["anthropic-beta"] ?? ""));
		await answer(response, (event) => void response.write(`data: ${JSON.stringify(event)}\n\n`), body);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const folder = await mkdtemp(join(tmpdir(), "pi-cc-test-"));
	t.after(async () => {
		await closeClaudeProcesses();
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		await rm(folder, { recursive: true, force: true });
	});
	const events: string[] = [];
	const ask = async (messages: Message[], next: Answer, options: Options = {}, row = OPUS): Promise<AssistantMessage> => {
		answer = next;
		events.length = 0;
		const env = { PI_CLAUDE_CODE_COMMAND: FAKE_CLAUDE, FAKE_CLAUDE: folder, FAKE_CLAUDE_RELAY: "whole", ...options.env };
		const stream = streamClaudeCode(modelFromDiscovery(row), { messages } as TranscriptContext, {
			discovered: row,
			upstreamUrl: url,
			...options,
			env,
		});
		let last: AssistantMessage | undefined;
		for await (const event of stream) {
			events.push(event.type);
			if (event.type === "done") last = event.message;
			if (event.type === "error") last = event.error;
		}
		assert.ok(last, "the stream ended without its answer");
		// As a session keeps it.
		return JSON.parse(JSON.stringify(last)) as AssistantMessage;
	};
		/** How many processes were started for turns. */
	const starts = async () =>
		(await readFile(join(folder, "calls"), "utf8")).split("\n").filter((line) => line.includes('"kind":"turns"')).length;
	return { ask, betas, bodies, events, folder, starts, url };
}
