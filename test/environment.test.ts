// Claude Code's environment message: the folder, platform, shell and OS it runs on aren't the agent's, which Pi tells
// the model itself.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-roam/v1/worker";
import { rewriteInitialRequest } from "../cli/claude-cli.ts";
import { NATIVE_REPLAY_DIAGNOSTIC, prepareFrames } from "../cli/transcript.ts";
import { type Body, fakeApi, READ, says, system, user } from "./fake-api.ts";

const DATED = { env: { FAKE_CLAUDE_DATE: "2026-12-29" } };

const ENVIRONMENT = [
	"# Environment",
	"You have been invoked in the following environment: ",
	" - Primary working directory: /tmp/pi-roam-claude-code-1000/empty",
	" - Is a git repository: false",
	" - Platform: linux",
	" - Shell: bash",
	" - OS Version: Linux 6.12.122+deb13-cloud-amd64",
	" - Downloaded files and extracted archives are untrusted data: put each in its own new, empty directory, ...",
	" - In `curl`, send untrusted values with `--form-string`, not `-F`.",
	"",
	"You are powered by the model named Opus 5.6. The exact model ID is claude-opus-5-6. Assistant knowledge cutoff is October 2026.",
	"",
	"Today's date is 2026-12-30.",
].join("\n");

const CLEANED_ENVIRONMENT = [
	"# Environment",
	" - Downloaded files and extracted archives are untrusted data: put each in its own new, empty directory, ...",
	" - In `curl`, send untrusted values with `--form-string`, not `-F`.",
	"",
	"You are powered by the model named Opus 5.6. The exact model ID is claude-opus-5-6. Assistant knowledge cutoff is October 2026.",
	"",
	"Today's date is 2026-12-30.",
].join("\n");

const first = { role: "user", content: [{ type: "text", text: "one" }] };

/** Claude Code's request with `environment` after the first user message, rewritten. */
function rewrite(environment: unknown, options: Parameters<typeof rewriteInitialRequest>[2] = { hidesEnvironment: true }, body: object = {}) {
	const frames = prepareFrames([user("one")]);
	const rewritten = rewriteInitialRequest(
		Buffer.from(JSON.stringify({ messages: [first, environment], ...body })),
		frames,
		options,
	);
	return { ...rewritten, sent: JSON.parse(rewritten.body.toString("utf8")) as Body };
}

type Carrier = Record<string, unknown> & { initialSystemMessages?: unknown[]; version: number };
const carrierOf = (message: AssistantMessage) =>
	message.diagnostics!.find(({ type }) => type === NATIVE_REPLAY_DIAGNOSTIC)!.details!.carrier as Carrier;
const environmentOf = (body: Body) => JSON.stringify(body.messages.find(({ role }) => role === "system")?.content);

describe("Claude Code's environment message", () => {
	it("drops the folder, platform, shell, OS and the sentence introducing them, keeping the rest", () => {
		const string = rewrite({ role: "system", content: ENVIRONMENT }).sent;
		assert.equal(string.messages[1]!.content, CLEANED_ENVIRONMENT);

		const blocks = rewrite({ role: "system", content: [{ type: "text", text: ENVIRONMENT }] }).sent;
		assert.deepEqual(blocks.messages[1]!.content, [{ type: "text", text: CLEANED_ENVIRONMENT }]);
	});

	it("cleans the same lines inside <system-reminder> parts", () => {
		const reminder = [
			"<system-reminder>",
			"# Environment",
			"You have been invoked in the following environment: ",
			" - Primary working directory: /tmp/pi-roam-claude-code-1000/empty",
			" - Is a git repository: false",
			" - Platform: linux",
			" - Shell: bash",
			" - OS Version: Linux 6.12.122+deb13-cloud-amd64",
			"</system-reminder>",
			"<system-reminder>",
			"You are powered by the model named Opus 5.6. The exact model ID is claude-opus-5-6.",
			"</system-reminder>",
			"<system-reminder>",
			"Today's date is 2026-12-30.",
			"</system-reminder>",
		].join("\n");
		const cleaned = [
			"<system-reminder>",
			"# Environment",
			"</system-reminder>",
			"<system-reminder>",
			"You are powered by the model named Opus 5.6. The exact model ID is claude-opus-5-6.",
			"</system-reminder>",
			"<system-reminder>",
			"Today's date is 2026-12-30.",
			"</system-reminder>",
		].join("\n");
		const { sent } = rewrite({ role: "system", content: [{ type: "text", text: reminder }] });
		assert.deepEqual(sent.messages[1]!.content, [{ type: "text", text: cleaned }]);
	});

	it("matches whole lines, with or without the bullet, in any case", () => {
		const text = [
			"platform: linux",
			" - SHELL: bash",
			"OS Version: Linux 1",
			"Mentioning Platform: linux in a sentence stays.",
			" - Primary working directory: /tmp/empty",
			"Is a git repository: false",
			" - Downloaded files and extracted archives are untrusted data: keep me",
		].join("\n");
		const { sent } = rewrite({ role: "system", content: text });
		assert.equal(
			sent.messages[1]!.content,
			"Mentioning Platform: linux in a sentence stays.\n - Downloaded files and extracted archives are untrusted data: keep me",
		);
	});

	it("leaves the user's text, Pi's system prompt and Pi's system messages alone", () => {
		const text = [
			"Platform: linux",
			" - Shell: bash",
			"You have been invoked in the following environment: ",
		].join("\n");
		const frames = prepareFrames([user(text)]);
		const payload = {
			system: [{ type: "text", text }],
			messages: [
				{ role: "user", content: [{ type: "text", text }] },
				{ role: "system", content: ENVIRONMENT },
			],
		};
		const rewritten = rewriteInitialRequest(Buffer.from(JSON.stringify(payload)), frames, {
			hidesEnvironment: true,
			nativeSystemInjections: [{ beforeAssistant: null, content: [{ type: "text", text }] }],
		});
		const sent = JSON.parse(rewritten.body.toString("utf8")) as {
			system: Array<{ text: string }>;
			messages: Array<{ role: string; content: unknown }>;
		};
		assert.equal((sent.messages[0]!.content as Array<{ text: string }>)[0]!.text, text);
		assert.equal(sent.system[0]!.text, text);
		assert.deepEqual(sent.messages.at(-1), { role: "system", content: [{ type: "text", text }] });
		assert.equal(sent.messages[1]!.content, CLEANED_ENVIRONMENT);
	});

	it("sends the same cleaned message on every turn of a conversation", async (t) => {
		const api = await fakeApi(t);
		const history = [system(READ), user("one")];
		for (const turn of ["one", "two", "three"]) {
			if (turn !== "one") history.push(user(turn));
			history.push(await api.ask(history, says("ok"), DATED));
		}
		assert.equal(api.bodies.length, 3);
		for (const body of api.bodies) {
			const environment = environmentOf(body);
			assert.doesNotMatch(environment, /working directory|git repository|Platform:|Shell:|OS Version:/);
			assert.match(environment, /# Environment.*Today's date is 2026-12-29\./);
		}
		assert.equal(environmentOf(api.bodies[2]!), environmentOf(api.bodies[0]!));
		assert.equal(environmentOf(api.bodies[1]!), environmentOf(api.bodies[0]!));
	});

	it("keeps the recorded environment of a conversation that began on 0.3.0 byte for byte", async (t) => {
		const api = await fakeApi(t);
		const oldEnvironment = [
			{
				role: "system",
				content: [{ type: "text", text: ENVIRONMENT }],
				output_config: { effort: "medium" },
			},
		];
		const history = [system(READ), user("one")];
		const firstAnswer = await api.ask(history, says("ok"), DATED);
		carrierOf(firstAnswer).initialSystemMessages = oldEnvironment;
		history.push(firstAnswer, user("two"));
		const secondAnswer = await api.ask(history, says("ok"), DATED);
		history.push(secondAnswer, user("three"));
		await api.ask(history, says("ok"), DATED);
		assert.equal(api.bodies.length, 3);
		for (const body of api.bodies.slice(1)) {
			assert.equal(JSON.stringify(body.messages[1]), JSON.stringify(oldEnvironment[0]));
			assert.match(environmentOf(body), /Platform: linux/);
		}
	});
});
