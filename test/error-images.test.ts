// Images in an error tool result: Anthropic refuses them inside the result, so they follow all tool results.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AssistantMessage, Message, ToolCall } from "@earendil-works/pi-roam/v1/worker";
import { API_ID, PROVIDER_ID } from "../cli/model-catalog.ts";
import { NATIVE_REPLAY_DIAGNOSTIC } from "../cli/transcript.ts";
import { type Body, callsRead, fakeApi, READ, says, system, user } from "./fake-api.ts";

const PLACEHOLDER = "(image attached after the tool results)";
const image = (data: string) => ({ type: "image", data, mimeType: "image/png" });
const wireImage = (data: string) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } });
const callOf = (message: AssistantMessage) => message.content.find((block): block is ToolCall => block.type === "toolCall")!;
const result = (id: string, content: unknown[], isError: boolean): Message =>
	({ role: "toolResult", toolCallId: id, toolName: "read", content, isError, timestamp: 3 }) as Message;
const assistantCall = (calls: Array<{ id: string; name: string }>, provider = PROVIDER_ID): AssistantMessage =>
	({
		role: "assistant",
		content: calls.map(({ id, name }) => ({ type: "toolCall", id, name, arguments: {} })),
		api: API_ID,
		provider,
		model: "claude-opus-5-6",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 2,
	}) as unknown as AssistantMessage;
const plain = (value: unknown) =>
	JSON.parse(JSON.stringify(value, (key, child) => (key === "cache_control" ? undefined : child)));
const carrierOf = (message: AssistantMessage) =>
	message.diagnostics?.find(({ type }) => type === NATIVE_REPLAY_DIAGNOSTIC)?.details?.carrier as
		| Record<string, unknown>
		| undefined;
const toolResultOf = (body: Body, id: string) => {
	for (const message of body.messages) {
		for (const block of message.content) {
			if (block.type === "tool_result" && block.tool_use_id === id) return block;
		}
	}
	assert.fail(`no tool_result for ${id}`);
};
const lastUser = (body: Body) => plain(body.messages.findLast(({ role }) => role === "user")!.content) as Array<
	Record<string, unknown>
>;
const notRebuilt = (message: AssistantMessage) => {
	const relay = message.diagnostics?.find(({ type }) => type === "claude-code.turn-relay")?.details as
		| { rebuilt?: string }
		| undefined;
	assert.equal(relay?.rebuilt, undefined, "history was rebuilt");
};

describe("images in error tool results", () => {
	it("moves an error result's image after the tool result, with the placeholder in its text", async (t) => {
		const api = await fakeApi(t);
		const base = [system(READ), user("go")];
		const call = await api.ask(base, callsRead(['{"path":"a"}']));
		const id = callOf(call).id;
		const answer = await api.ask(
			[...base, call, result(id, [{ type: "text", text: "boom" }, image("a")], true)],
			says("ok"),
		);
		notRebuilt(answer);
		assert.deepEqual(lastUser(api.bodies.at(-1)!), [
			{ type: "tool_result", tool_use_id: id, content: `boom\n${PLACEHOLDER}`, is_error: true },
			{ type: "text", text: `Images from the error result of tool call ${id} (read):` },
			wireImage("a"),
		]);
		assert.equal(carrierOf(answer)?.errorImages, true);
		assert.equal(carrierOf(answer)?.version, 2);
	});

	it("puts every tool result first, then each failed result's caption and images", async (t) => {
		const api = await fakeApi(t);
		const base = [system(READ), user("go")];
		const call = assistantCall([
			{ id: "call_ok", name: "read" },
			{ id: "call_bad", name: "read" },
		]);
		await api.ask(
			[
				...base,
				call,
				result("call_ok", [{ type: "text", text: "fine" }], false),
				result("call_bad", [{ type: "text", text: "broken" }, image("b")], true),
			],
			says("ok"),
		);
		assert.deepEqual(lastUser(api.bodies.at(-1)!), [
			{ type: "tool_result", tool_use_id: "call_ok", content: "fine", is_error: false },
			{ type: "tool_result", tool_use_id: "call_bad", content: `broken\n${PLACEHOLDER}`, is_error: true },
			{ type: "text", text: "Images from the error result of tool call call_bad (read):" },
			wireImage("b"),
		]);
	});

	it("puts them before user text that follows in the same user message", async (t) => {
		const api = await fakeApi(t);
		const base = [system(READ), user("go")];
		const call = await api.ask(base, callsRead(['{"path":"a"}']));
		const id = callOf(call).id;
		await api.ask(
			[...base, call, result(id, [{ type: "text", text: "boom" }, image("a")], true), user("more")],
			says("ok"),
		);
		assert.deepEqual(lastUser(api.bodies.at(-1)!), [
			{ type: "tool_result", tool_use_id: id, content: `boom\n${PLACEHOLDER}`, is_error: true },
			{ type: "text", text: `Images from the error result of tool call ${id} (read):` },
			wireImage("a"),
			{ type: "text", text: "more" },
		]);
	});

	it("gives consecutive images one placeholder and sends all of them after the results", async (t) => {
		const api = await fakeApi(t);
		const base = [system(READ), user("go")];
		const call = await api.ask(base, callsRead(['{"path":"a"}']));
		const id = callOf(call).id;
		await api.ask(
			[...base, call, result(id, [{ type: "text", text: "boom" }, image("a"), image("b")], true)],
			says("ok"),
		);
		assert.deepEqual(lastUser(api.bodies.at(-1)!), [
			{ type: "tool_result", tool_use_id: id, content: `boom\n${PLACEHOLDER}`, is_error: true },
			{ type: "text", text: `Images from the error result of tool call ${id} (read):` },
			wireImage("a"),
			wireImage("b"),
		]);
	});

	it("sends an image-only failed result with just the placeholder in its text", async (t) => {
		const api = await fakeApi(t);
		const base = [system(READ), user("go")];
		const call = await api.ask(base, callsRead(['{"path":"a"}']));
		const id = callOf(call).id;
		await api.ask([...base, call, result(id, [image("a")], true)], says("ok"));
		assert.deepEqual(lastUser(api.bodies.at(-1)!), [
			{ type: "tool_result", tool_use_id: id, content: PLACEHOLDER, is_error: true },
			{ type: "text", text: `Images from the error result of tool call ${id} (read):` },
			wireImage("a"),
		]);
	});

	it("uses the normalized tool call id in the caption", async (t) => {
		const api = await fakeApi(t);
		const base = [system(READ), user("go")];
		const call = assistantCall([{ id: "call|bad", name: "read" }], "openai");
		await api.ask([...base, call, result("call|bad", [{ type: "text", text: "boom" }, image("a")], true)], says("ok"));
		assert.deepEqual(lastUser(api.bodies.at(-1)!), [
			{ type: "tool_result", tool_use_id: "call_bad", content: `boom\n${PLACEHOLDER}`, is_error: true },
			{ type: "text", text: "Images from the error result of tool call call_bad (read):" },
			wireImage("a"),
		]);
	});

	it("sends the turn identically in a later request", async (t) => {
		const api = await fakeApi(t);
		const base = [system(READ), user("go")];
		const call = await api.ask(base, callsRead(['{"path":"a"}']));
		const id = callOf(call).id;
		const history = [...base, call, result(id, [{ type: "text", text: "boom" }, image("a")], true)];
		const answer = await api.ask(history, says("ok"));
		notRebuilt(answer);
		const first = toolResultOf(api.bodies.at(-1)!, id);
		const firstUser = lastUser(api.bodies.at(-1)!);
		const next = await api.ask([...history, answer, user("next")], says("ok"));
		notRebuilt(next);
		const secondBody = api.bodies.at(-1)!;
		assert.deepEqual(toolResultOf(secondBody, id), first);
		const secondTurn = secondBody.messages.find((message) =>
			message.content.some((block) => block.type === "tool_result" && block.tool_use_id === id),
		)!;
		assert.deepEqual(plain(secondTurn.content), firstUser);
	});

	it("keeps the old form for an answered turn, and the new form for a new failure in it", async (t) => {
		const api = await fakeApi(t);
		const base = [system(READ), user("go")];
		const first = await api.ask(base, callsRead(['{"path":"a"}']));
		const oldId = callOf(first).id;
		// An answer made when the error result had no images: its carrier lacks `errorImages`.
		const oldAnswer = await api.ask(
			[...base, first, result(oldId, [{ type: "text", text: "old" }], true)],
			callsRead(['{"path":"b"}']),
		);
		assert.equal(carrierOf(oldAnswer)?.errorImages, undefined);
		const newId = callOf(oldAnswer).id;
		const history = [
			...base,
			first,
			result(oldId, [{ type: "text", text: "old" }, image("a")], true),
			oldAnswer,
			result(newId, [{ type: "text", text: "new" }, image("b")], true),
		];
		const answer = await api.ask(history, says("ok"));
		notRebuilt(answer);
		const body = api.bodies.at(-1)!;
		assert.deepEqual(plain(toolResultOf(body, oldId)), {
			type: "tool_result",
			tool_use_id: oldId,
			content: "old",
			is_error: true,
		});
		const oldTurn = body.messages.find((message) =>
			message.content.some((block) => block.type === "tool_result" && block.tool_use_id === oldId),
		)!;
		assert.equal(oldTurn.content.some((block) => block.type === "image"), false);
		assert.equal(
			JSON.stringify(oldTurn.content).includes("Images from the error result"),
			false,
		);
		assert.deepEqual(lastUser(body), [
			{ type: "tool_result", tool_use_id: newId, content: `new\n${PLACEHOLDER}`, is_error: true },
			{ type: "text", text: `Images from the error result of tool call ${newId} (read):` },
			wireImage("b"),
		]);
		assert.equal(carrierOf(answer)?.errorImages, true);
	});

	it("leaves a non-error result with images as it is", async (t) => {
		const api = await fakeApi(t);
		const base = [system(READ), user("go")];
		const call = await api.ask(base, callsRead(['{"path":"a"}']));
		const id = callOf(call).id;
		await api.ask([...base, call, result(id, [{ type: "text", text: "ok" }, image("a")], false)], says("ok"));
		assert.deepEqual(lastUser(api.bodies.at(-1)!), [
			{
				type: "tool_result",
				tool_use_id: id,
				content: [{ type: "text", text: "ok" }, wireImage("a")],
				is_error: false,
			},
		]);
	});
});
