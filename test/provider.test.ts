// Pi Roam's own cases for a model provider, on this plugin's server with the fake `claude` command.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/pi-roam/v1";
import type { ProviderId } from "@earendil-works/pi-roam/v1/providers";
import { ids, kindServer, modelProviderCases } from "@earendil-works/pi-roam/v1/testing";
import { ClaudeModels } from "../contract.ts";
import claudeServer from "../server.ts";
import { FAKE_CLAUDE } from "./fake-api.ts";

modelProviderCases("Claude Code", async (t) => {
	const folder = await mkdtemp(join(tmpdir(), "pi-cc-kit-"));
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
	const [maker, reader, outsider] = [await server.person("maker"), await server.person("reader"), await server.person("outsider")];
	const at = (person: typeof maker) => ({ kind: "person", person: person.person }) as const;
	await server.role(workspace, provider, at(maker), "admin");
	await server.role(workspace, provider, at(reader), "viewer");
	await server.role(workspace, provider, at(outsider), "none");
	// The command is asked once for its login and models, as after a start.
	await server.holding(maker, workspace, provider, async (ref, ctx) => {
		await (ref as unknown as { refreshModels(args: object, ctx: unknown): Promise<unknown> }).refreshModels({}, ctx);
	});
	return {
		host: server.host,
		Kind: ClaudeModels,
		workspace,
		provider: provider as unknown as ProviderId,
		maker,
		reader,
		outsider,
		agent: { kind: "worker", session },
	};
});
