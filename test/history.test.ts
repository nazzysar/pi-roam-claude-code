// What a request is made of: the history as it was sent before, the tools, Pi's hooks, and the process it goes through.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type AssistantMessage, isRetryableAssistantError, type Message } from "@earendil-works/pi-roam/v1/worker";
import { closeClaudeProcesses } from "../cli/claude-cli.ts";
import type { NativeMessage } from "../cli/native-types.ts";
import { makeReplayDiagnostic, NATIVE_REPLAY_DIAGNOSTIC, normalizeInputSchema, prepareFrames } from "../cli/transcript.ts";
import { type Body, callsRead, fakeApi, READ, refuses, says, system, user } from "./fake-api.ts";

const DATED = { env: { FAKE_CLAUDE_DATE: "2026-12-29" } };
const NULLABLE = {
	name: "find",
	description: "Finds",
	parameters: {
		type: "object",
		properties: { path: { anyOf: [{ type: "string" }, { type: "null" }] }, kind: { $ref: "#/$defs/kind" } },
		required: ["path"],
		additionalProperties: false,
		$defs: { kind: { type: ["string", "null"] } },
		anyOf: [{ required: ["kind"] }],
	},
};
const resultOf = (message: AssistantMessage): Message => {
	const call = message.content.find((block) => block.type === "toolCall")!;
	const content = [{ type: "text", text: "body" }];
	return { role: "toolResult", toolCallId: call.id, toolName: "read", content, isError: false, timestamp: 1 } as Message;
};
type Carrier = Record<string, unknown> & { initialSystemMessages: unknown[]; version: number };
const carrierOf = (message: AssistantMessage) =>
	message.diagnostics!.find(({ type }) => type === NATIVE_REPLAY_DIAGNOSTIC)!.details!.carrier as Carrier;
const plain = (body: Body) =>
	JSON.stringify([body.system, body.tools, body.messages], (key, value) => (key === "cache_control" ? undefined : value));
const environmentOf = (body: Body) => JSON.stringify(body.messages.find(({ role }) => role === "system")?.content);

/** `message` as 0.2 kept it: its answer a second time, and Claude Code's environment with the folder. */
function asBefore(message: AssistantMessage): AssistantMessage {
	const [frame] = prepareFrames([message, user("x")]);
	const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("").trim();
	const toolCalls = message.content.flatMap((block) =>
		block.type === "toolCall" ? [{ id: block.id, name: block.name, input: block.arguments }] : [],
	);
	const folder = " - Primary working directory: /tmp/empty\n - Is a git repository: false\n";
	const carrier = {
		version: 1,
		message: { role: "assistant", content: frame!.message.content },
		projection: { text, toolCalls },
		initialSystemMessages: [{ role: "system", content: `# Environment\n${folder}` }],
		precedingSystemMessages: [],
	};
	return { ...message, diagnostics: [{ type: NATIVE_REPLAY_DIAGNOSTIC, timestamp: 1, details: { carrier } }] } as never;
}

describe("the folder the command runs in", () => {
	it("isn't told to the model, in this request and all later ones", async (t) => {
		const api = await fakeApi(t);
		const history = [system(READ), user("one")];
		history.push(await api.ask(history, says("ok"), DATED), user("two"));
		await api.ask(history, says("ok"), DATED);
		for (const body of api.bodies) {
			assert.doesNotMatch(JSON.stringify(body), /working directory|git repository|Platform:|Shell:|OS Version:/);
			assert.match(environmentOf(body), /# Environment.*Today's date/);
		}
		assert.equal(environmentOf(api.bodies[1]!), environmentOf(api.bodies[0]!));
	});

	it("stays in a history that began with it, whose thinking was signed after it", async (t) => {
		const api = await fakeApi(t);
		const first = asBefore(await api.ask([system(READ), user("one")], says("ok"), DATED));
		await api.ask([system(READ), user("one"), first, user("two")], says("ok"), DATED);
		assert.match(environmentOf(api.bodies[1]!), /working directory: \/tmp\/empty/);
	});
});

describe("tools", () => {
	it("describes them as pi-ai does: null stays allowed, references resolve, nothing Anthropic refuses at the top", async (t) => {
		const api = await fakeApi(t);
		await api.ask([system(NULLABLE), user("go")], says("ok"));
		const { cache_control: _, ...sent } = api.bodies[0]!.tools[0]!;
		const { anyOf: __, ...schema } = NULLABLE.parameters;
		assert.deepEqual(sent, {
			name: "mcp__pi__find",
			description: "Finds",
			eager_input_streaming: true,
			input_schema: schema,
		});
	});

	it("keeps the earlier form in a history that began with it, also for tools added later", async (t) => {
		const api = await fakeApi(t);
		const first = asBefore(await api.ask([system(NULLABLE), user("one")], says("ok")));
		const history = [system(NULLABLE), user("one"), first, system(READ), user("two")];
		history.push(await api.ask(history, says("ok")), user("three"));
		await api.ask(history, says("ok"));
		for (const body of api.bodies.slice(1)) {
			assert.deepEqual(body.tools[0]!.input_schema, normalizeInputSchema(NULLABLE.parameters));
			assert.doesNotMatch(JSON.stringify(body), /eager_input_streaming/);
		}
	});
});

describe("replay data", () => {
	const answer = (content: unknown[]) =>
		({ role: "assistant", content, api: "x", provider: "p", model: "m", stopReason: "stop", timestamp: 1 }) as unknown as AssistantMessage;
	const kept = (message: AssistantMessage, content: unknown[]) => {
		const diagnostic = makeReplayDiagnostic({ role: "assistant", content } as NativeMessage, message);
		return JSON.parse(JSON.stringify({ ...message, diagnostics: [diagnostic] })) as AssistantMessage;
	};
	const replayed = (message: AssistantMessage) => prepareFrames([message, user("x")])[0]!.message.content;
	const long = "y".repeat(5_000);
	const native = [
		{ type: "thinking", thinking: long, signature: "sig" },
		{ type: "text", text: long },
		{ type: "tool_use", id: "t1", name: "mcp__pi__read", input: { b: long, a: 1 }, caller: { type: "direct" } },
	];
	const message = answer([
		{ type: "thinking", thinking: long, thinkingSignature: "sig" },
		{ type: "text", text: long },
		{ type: "toolCall", id: "t1", name: "read", arguments: { b: long, a: 1 } },
	]);

	it("holds only what the answer doesn't, and gives the answer back as it came", () => {
		const stored = kept(message, native);
		assert.ok(JSON.stringify(stored.diagnostics).length < 400);
		assert.equal(JSON.stringify(replayed(stored)), JSON.stringify(native));
	});

	it("holds all of an answer that Pi has in another form", () => {
		const odd = [{ type: "thinking", thinking: "unsigned" }, { type: "text", text: "t" }];
		const stored = kept(answer([{ type: "thinking", thinking: "unsigned" }, { type: "text", text: "t" }]), odd);
		assert.deepEqual(replayed(stored), odd);
	});

	it("gives no thinking back to an answer edited since", () => {
		const stored = kept(message, native);
		(stored.content[1] as { text: string }).text = "edited";
		assert.deepEqual(
			replayed(stored).map((block) => (block as { type: string }).type),
			["text", "tool_use"],
		);
	});

	it("still reads what earlier versions kept", () => {
		const before = asBefore(answer([{ type: "text", text: "t" }]));
		assert.equal(carrierOf(before).version, 1);
		assert.deepEqual(replayed(before), [{ type: "text", text: "t" }]);
	});
});

describe("Pi's options and hooks", () => {
	it("marks nothing for the cache where Pi asks for none, and leaves a tool's own field of that name", async (t) => {
		const api = await fakeApi(t);
		const parameters = { type: "object", properties: { cache_control: { type: "string" } } };
		const history = [system({ ...READ, parameters }), user("go")];
		await api.ask(history, says("ok"), { cacheRetention: "none" });
		await api.ask(history, says("ok"), { cacheRetention: "short" });
		const [none, short] = api.bodies.map((body) => JSON.stringify(body).match(/"cache_control":\{"type":"ephemeral"/g)?.length ?? 0);
		assert.equal(none, 0);
		assert.ok(short! > 0 && short! <= 4);
		assert.match(JSON.stringify(api.bodies[0]!.tools), /"cache_control":\{"type":"string"\}/);
	});

	it("runs the hooks in order, sends the body they return, and passes the tool choice on", async (t) => {
		const api = await fakeApi(t);
		const seen: string[] = [];
		const message = await api.ask([system(READ), user("go")], says("ok"), {
			toolChoice: "none",
			onPayload: async (payload) => {
				seen.push("payload");
				return { ...(payload as Body), betas: ["some-beta"], metadata: { user_id: "hook" }, stream: false };
			},
			onResponse: ({ status, headers }) => void seen.push(`${status} ${headers["request-id"]}`),
			onProviderStreamEvent: async (event) => void seen.push((event as { type: string }).type),
		});
		assert.equal(message.stopReason, "stop", message.errorMessage);
		assert.deepEqual(seen.slice(0, 3), ["payload", "200 req_fake", "message_start"]);
		assert.equal(seen.at(-1), "message_stop");
		const { metadata, betas, stream, tool_choice } = api.bodies[0]!;
		assert.deepEqual({ metadata, betas, stream, tool_choice }, {
			metadata: { user_id: "hook" },
			betas: undefined,
			stream: true,
			tool_choice: { type: "none" },
		});
		assert.match(api.betas[0]!, /some-beta/);
	});

	it("tells of a refusal too, and ends the turn with a hook's own error, once", async (t) => {
		const api = await fakeApi(t);
		const statuses: number[] = [];
		await api.ask([user("go")], refuses(529, "overloaded_error", "Overloaded"), {
			onResponse: ({ status }) => void statuses.push(status),
		});
		assert.deepEqual(statuses, [529]);
		const fail = (): never => {
			throw new Error("the hook says no");
		};
		for (const hook of ["onPayload", "onResponse", "onProviderStreamEvent"] as const) {
			const sessionId = hook;
			const first = await api.ask([user("go")], says("ok"), { sessionId });
			let calls = 0;
			const failed = await api.ask([user("go"), first, user("on")], says("ok"), {
				sessionId,
				[hook]: () => (calls++, fail()),
			});
			assert.equal(failed.errorMessage, "the hook says no");
			assert.equal(isRetryableAssistantError(failed), false);
			assert.equal(calls, 1, hook);
		}
	});
});

describe("the process for the turn after a tool call", () => {
	const eventually = async (done: () => Promise<boolean>) => {
		for (let tries = 0; !(await done()); tries++) {
			assert.ok(tries < 200, "not in time");
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	};

	it("starts while the tools run, asks nothing until then, and sends what a new one would", async (t) => {
		const api = await fakeApi(t);
		const options = { ...DATED, sessionId: "rounds" };
		const history = [system(READ), user("go")];
		for (let round = 1; round <= 3; round++) {
			const message = await api.ask(history, callsRead(['{"path":"a"}']), options);
			assert.equal(message.stopReason, "toolUse", message.errorMessage);
			history.push(message, resultOf(message));
			await eventually(async () => (await api.starts()) === round + 1);
			assert.equal(api.bodies.length, round);
		}
		await api.ask(history, says("done"), options);
		assert.equal(await api.starts(), 4, "each turn took the process started for it");
		await closeClaudeProcesses();
		await api.ask(history, says("done"), options);
		assert.equal(plain(api.bodies.at(-1)!), plain(api.bodies.at(-2)!));
	});

	it("is waited for by a request that comes at once, and left for another history", async (t) => {
		const api = await fakeApi(t);
		const options = { sessionId: "quick" };
		const history = [system(READ), user("go")];
		const call = await api.ask(history, callsRead(["{}"]), options);
		await api.ask([...history, call, resultOf(call)], says("ok"), options);
		assert.equal(await api.starts(), 2);
		const again = await api.ask([system(READ), user("other")], callsRead(["{}"]), options);
		const last = await api.ask([system(READ), user("a third")], says("ok"), options);
		assert.equal(again.stopReason, "toolUse");
		assert.equal(last.stopReason, "stop", last.errorMessage);
		assert.match(JSON.stringify(api.bodies.at(-1)!.messages), /a third/);
		assert.doesNotMatch(JSON.stringify(api.bodies.at(-1)!.messages), /other/);
	});

	it("isn't started without a session, and ends with the others", async (t) => {
		const api = await fakeApi(t);
		await api.ask([system(READ), user("go")], callsRead(["{}"]));
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal(await api.starts(), 1);
		await api.ask([system(READ), user("go")], callsRead(["{}"]), { sessionId: "ends" });
		await closeClaudeProcesses();
		await eventually(async () => {
			const { getActiveResourcesInfo } = process;
			return !getActiveResourcesInfo().includes("ProcessWrap");
		});
	});
});
