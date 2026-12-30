// How one request fares: calls cut off or malformed, refusals and whether they are tried again, silence, and proxies.
import assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import {
	type AssistantMessage,
	isContextOverflow,
	isRetryableAssistantError,
	type ToolCall,
} from "@earendil-works/pi-roam/v1/worker";
import { planLimitError } from "../cli/billing.ts";
import { bypassProxyForLoopback, proxyAgent } from "../cli/env.ts";
import { TurnRelay } from "../cli/turn-relay.ts";
import { callsRead, fakeApi, finish, READ, refuses, says, start, system, user } from "./fake-api.ts";

const callOf = (message: AssistantMessage) => message.content.find((block): block is ToolCall => block.type === "toolCall");
const ASK = [system(READ), user("go")];

describe("tool calls that don't end well", () => {
	it("ends a call cut off by the token limit as `length`, with none of its arguments", async (t) => {
		const api = await fakeApi(t);
		for (const stops of [true, false]) {
			const message = await api.ask(ASK, callsRead(['{"path":"a","content":"unfin'], "max_tokens", stops));
			assert.equal(message.stopReason, "length", message.errorMessage);
			assert.deepEqual(callOf(message)?.arguments, {});
			assert.match(callOf(message)?.argumentsError ?? "", /unfin/);
			assert.equal(api.events.at(-2), "toolcall_end");
		}
		assert.equal(api.bodies.length, 2, "nothing was sent again");
	});

	it("gives malformed arguments to Pi as such, and replays the call as Pi kept it", async (t) => {
		const api = await fakeApi(t);
		const message = await api.ask(ASK, callsRead(['{"path": oops}']));
		assert.equal(message.stopReason, "toolUse", message.errorMessage);
		const call = callOf(message)!;
		assert.deepEqual(call.arguments, {});
		assert.match(call.argumentsError ?? "", /oops/);
		const result = { role: "toolResult", toolCallId: call.id, toolName: "read", content: [], isError: true, timestamp: 1 };
		await api.ask([...ASK, message, result as never], says("ok"));
		const replayed = api.bodies.at(-1)!.messages.find(({ role }) => role === "assistant");
		assert.deepEqual(replayed?.content[0]?.input, {});
	});

	it("keeps arguments that could be repaired, the same in the answer and in later requests", async (t) => {
		const api = await fakeApi(t);
		const message = await api.ask(ASK, callsRead(['{"path":"a\tb"}']));
		assert.equal(message.stopReason, "toolUse", message.errorMessage);
		assert.deepEqual(callOf(message)?.arguments, { path: "a\tb" });
		assert.equal(callOf(message)?.argumentsError, undefined);
	});

	it("reads large arguments once, not again with every piece", async (t) => {
		const api = await fakeApi(t);
		const pieces = Array.from({ length: 15_000 }, () => "x".repeat(20));
		const before = process.cpuUsage();
		const message = await api.ask(ASK, callsRead(['{"content":"', ...pieces, '"}']));
		const { user: spent } = process.cpuUsage(before);
		assert.equal((callOf(message)?.arguments.content as string).length, 300_000);
		// Under a second; reading everything again each time took a minute.
		assert.ok(spent < 10_000_000, `took ${spent / 1e6} s`);
	});
});

describe("refused requests", () => {
	it("has Pi compact on a 413, whoever sent it", async (t) => {
		const api = await fakeApi(t);
		const anthropic = await api.ask(ASK, refuses(413, "request_too_large", "Request exceeds the maximum size"));
		const gateway = await api.ask(ASK, (response) => void response.writeHead(413).end("<html>Too Large</html>"));
		for (const message of [anthropic, gateway]) {
			assert.equal(isContextOverflow(message), true, message.errorMessage);
			assert.equal(isRetryableAssistantError(message), false);
		}
	});

	it("tries a passing 429 again, but not one of a used-up plan limit, and says when that resets", async (t) => {
		const api = await fakeApi(t);
		const text = "This request would exceed your account's rate limit. Please try again later.";
		const passing = await api.ask(ASK, refuses(429, "rate_limit_error", text));
		assert.equal(isRetryableAssistantError(passing), true, passing.errorMessage);
		const headers = (status: string) => ({
			"anthropic-ratelimit-unified-status": status,
			"anthropic-ratelimit-unified-reset": String(Math.floor(Date.now() / 1000) + 9_000),
		});
		const warned = await api.ask(ASK, refuses(429, "rate_limit_error", text, headers("allowed_warning")));
		assert.equal(isRetryableAssistantError(warned), true, warned.errorMessage);
		const usedUp = await api.ask(ASK, refuses(429, "rate_limit_error", text, headers("rejected")));
		assert.equal(isRetryableAssistantError(usedUp), false, usedUp.errorMessage);
		assert.equal(isContextOverflow(usedUp), false);
		assert.match(usedUp.errorMessage ?? "", /your 5-hour limit is used up\. It resets .+ \(in 2 h (29|30) min\)/);
		// Refused for another reason while a limit is used up: that is what counts.
		const overloaded = await api.ask(ASK, refuses(529, "overloaded_error", "Overloaded", headers("rejected")));
		assert.equal(isRetryableAssistantError(overloaded), true, overloaded.errorMessage);
	});

	it("words a plan limit without a reset time, or with one that passed", () => {
		for (const resetsAt of [undefined, 0, 1]) {
			const { message } = planLimitError({ status: "rejected", rateLimitType: "seven_day", resetsAt }, "");
			assert.match(message, /your weekly limit is used up\. Choose another model until it resets\.$/);
		}
	});
});

describe("silence", () => {
	it("waits for an answer Anthropic only pings for, longer than the timeout", async (t) => {
		const api = await fakeApi(t);
		const message = await api.ask(
			ASK,
			async (response, send) => {
				start(response, send);
				for (let ping = 0; ping < 8; ping++) {
					await new Promise((resolve) => setTimeout(resolve, 250));
					send({ type: "ping" });
				}
				finish(response, send, "end_turn");
			},
			{ timeoutMs: 1_000 },
		);
		assert.equal(message.stopReason, "stop", message.errorMessage);
	});

	it("still gives up on a silent API and on a command that never ends its turn", async (t) => {
		const api = await fakeApi(t);
		const silent = await api.ask(ASK, start, { timeoutMs: 700 });
		assert.match(silent.errorMessage ?? "", /timed out/);
		const began = performance.now();
		const stuck = await api.ask(ASK, says("ok"), { timeoutMs: 700, env: { FAKE_CLAUDE_RELAY: "stuck" } });
		assert.match(stuck.errorMessage ?? "", /timed out/);
		assert.ok(performance.now() - began < 5_000);
	});
});

describe("proxies", () => {
	/** A proxy that refuses everything, and what it was asked. */
	const proxy = async (t: { after(fn: () => unknown): void }) => {
		const asked: string[] = [];
		const server = http.createServer((request, response) => {
			asked.push(`${request.method} ${request.url} ${request.headers.authorization}`);
			response.writeHead(502).end();
		});
		server.on("connect", (request, socket) => {
			asked.push(`CONNECT ${request.url} ${request.headers.authorization}`);
			socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		t.after(() => server.close());
		return { asked, url: `http://name:secret@127.0.0.1:${(server.address() as AddressInfo).port}` };
	};

	it("keeps the command's request to the relay away from the proxy", async (t) => {
		const api = await fakeApi(t);
		const { asked, url } = await proxy(t);
		const env = { HTTP_PROXY: url, HTTPS_PROXY: url, http_proxy: url, https_proxy: url, NODE_USE_ENV_PROXY: "1" };
		const message = await api.ask(ASK, says("ok"), { env });
		assert.equal(message.stopReason, "stop", message.errorMessage);
		assert.deepEqual(asked, []);
	});

	it("keeps the hosts already excepted, in both spellings", () => {
		const excepted = (env: Record<string, string>) => {
			bypassProxyForLoopback(env);
			assert.equal(process.platform === "win32" || env.no_proxy === env.NO_PROXY, true);
			return env.NO_PROXY;
		};
		assert.equal(excepted({}), "127.0.0.1,localhost");
		assert.equal(excepted({ NO_PROXY: ".corp, localhost", no_proxy: "10.0.0.1" }), ".corp,localhost,10.0.0.1,127.0.0.1");
		assert.equal(excepted({ no_proxy: "*" }), "*");
	});

	it("sends the relay's own request through the proxy's tunnel, which never sees the login", async (t) => {
		const { asked, url } = await proxy(t);
		const relay = new TurnRelay("https://api.anthropic.invalid", 5_000, undefined, undefined, [], { HTTP_PROXY: url });
		t.after(() => relay.close());
		const base = await relay.start();
		relay.beginTurn();
		await fetch(`${base}/v1/messages`, { method: "POST", headers: { authorization: "Bearer login" }, body: "{}" });
		assert.deepEqual(asked, ["CONNECT api.anthropic.invalid:443 undefined"]);
		assert.match(relay.failure ?? "", /tunnel/);
		assert.doesNotMatch(relay.failure ?? "", /secret|login/);
		assert.equal(proxyAgent({ NO_PROXY: "x" }), undefined);
		assert.equal(proxyAgent({ HTTPS_PROXY: url }), proxyAgent({ https_proxy: url }));
	});
});
