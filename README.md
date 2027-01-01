# Claude Code

Use Claude models in Pi Roam through the locally installed `claude` CLI and that command's own login. Pi Roam owns the conversation transcript and executes all tools; the `claude` process only signs and sends model requests through a local single-use turn relay.

This is an unofficial community plugin, not affiliated with Anthropic or Earendil. It builds on the work of [Daniel Griesser and Armin Ronacher](#credits).

Whoever may write to agents that have this provider uses the login of the `claude` command on the Pi's machine.

**Upgrading from `nazzysar.claude-code`:** Pi Roam treats `roamtools.claude-code` as a new plugin. Recreate the model provider in the same workspace and reselect its models. Existing provider settings and stored readings do not migrate. Your CLI login is unchanged.

## Setup

1. Install [Claude Code](https://code.claude.com/docs) on the machine running Pi Roam and sign in with `claude auth login`.
2. Install this plugin (Pi Roam 1.12 or later):
   ```sh
   pi-roam plugin install git:github.com/nazzysar/pi-roam-claude-code
   ```
   Or from a checkout, to change it yourself:
   ```sh
   git clone https://github.com/nazzysar/pi-roam-claude-code.git
   cd pi-roam-claude-code
   npm ci --ignore-scripts
   pi-roam plugin check .
   pi-roam plugin install "$PWD"
   ```
3. In Pi Roam, open **Settings** for the workspace (or Global) where sessions should use it, choose **New here**, then **Model Provider**, then **Claude Code**.
4. Select a model under **Claude Code** in a session.

The provider's Settings show login status, subscription plan, plan limit usage bars, check time, and CLI version (never account email or CLI stdout/stderr). Admins with the `inspect` permission also see the resolved executable path. Choose **Refresh models** after signing in or out; otherwise the CLI is checked at startup and every four hours.

Owners may also inspect `roamtools.claude-code.machine` (`ClaudeMachine`) before creating any provider thing to check whether the `claude` command is installed, logged in, and how many models it exposes.

## How it works

- **Environment discovery:** Follows `PATH`, `CLAUDE_CONFIG_DIR`, `PI_CLAUDE_CODE_COMMAND`, `PI_CLAUDE_CODE_CONFIG_DIR`, `PI_CLAUDE_CODE_ALLOW_USAGE_CREDITS`, and `PI_CLAUDE_CODE_POWERSHELL` from the machine's login shell via `pi.shell-env`, falling back to the Pi server's own environment if the shell cannot be read.
- **Turn relay & history integrity:** Requests pass through a loopback single-turn HTTP relay in the session's worker that restores Pi Roam's canonical transcript, preserves 1-hour prompt cache breakpoints within Anthropic's 4-breakpoint limit, and strips Claude Code's injected reminders and hidden tools.
- **Proxies:** Requests to Anthropic follow `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` of the Pi server's environment, through an encrypted tunnel. The `claude` process always reaches the local relay directly.
- **Failures:** A request too large for the API (HTTP 413) has Pi compact. A plan limit that Claude Code reports as used up ends the turn with its reset time instead of being retried; other rate limits are retried. The timeout counts from the last sign of life from Anthropic, its pings included.
- **Output limit:** Requests without a limit of their own ask for the model's, as pi-ai lists it, halved near a full context window until it fits. For a model pi-ai doesn't know, Claude Code chooses.
- **Images in failed tool results:** Anthropic refuses them inside the result, so they follow the turn's tool results in the same message.
- **Machine:** Claude Code's lines on the folder, platform, shell and OS it runs on are left out in new conversations: the agent may work on another machine, which Pi tells the model itself.
- **Inert tools & isolated folders:** Claude Code runs with built-in tools disabled (`--tools ""`) in an isolated per-user temp directory (`0700` on POSIX) and receives Pi's tool definitions through an inert MCP server that rejects any direct tool execution.
- **Warm process pooling:** Up to two warm `claude` processes per worker are reused for up to five minutes across linear text turns and discarded after invisible answers, history mismatches, or plugin reload. After a tool call the process is replaced by a new one, started and given the history while Pi runs the tools; it sends nothing until the next request.
- **Prompt cache:** Entries are kept for one hour, as Claude Code does on a plan, whether Pi asks for short or long retention; nothing is marked where Pi asks for none. Pi's cache settings and cache warming are therefore not offered for these models.
- **Conversations from earlier versions:** Claude Code's environment message and the form of the tool definitions stay as they were when a conversation began. Newer forms apply to new conversations, or once a compaction left none of the earlier answers.
- **Not passed on:** `strict` tool schemas (`constrainedSampling`), which Pi treats as a preference; a tool that requires them runs without.
- **Thinking & effort compatibility:** Whether thinking can be off follows Claude Code's model list (`supportsThinkingOff`), or pi-ai's definition where an older command doesn't say. Adaptive/effort models send effort clamped to each model's supported effort levels; models that take effort per message get a marker when the level changes, in place of Claude Code's own, and keep it there in later requests (a change between tool calls waits for the next user message); legacy non-effort models (such as Haiku 4.5 and Opus 4.5) use budget-based extended thinking instead of `output_config.effort`. Thinking that no longer matches its history, such as after a compaction, is dropped by the API and reported in the answer's `anthropic_input_transformations` diagnostic.

## Usage & billing guard

- **Usage bars:** Plan limit readings reported alongside answers (`rate_limit_event`) are stored on the server and displayed on the provider's Settings page, clearing automatically on logout, plan change, or `CLAUDE_CONFIG_DIR` change.
- **Usage credits guard:** If Claude Code reports that an answer was charged to pay-as-you-go usage credits (`isUsingOverage`), the plugin fails that turn with a non-retryable billing error so Pi does not continue charging credits. Set `PI_CLAUDE_CODE_ALLOW_USAGE_CREDITS=1` to allow usage credits.
- **Conflicting overrides:** Refuses to run when `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_FOUNDRY_API_KEY`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, or `CLAUDE_CODE_USE_FOUNDRY` are set, and strips `ANTHROPIC_API_KEY` from the child process environment.

## Extension points

- Implements `pi.providers.model-provider` (`ClaudeModels`), so Pi Roam's native model picker, session harness, and third-party provider UI plugins (such as `roamtools.model-visibility`) work without custom integration.
- Contributes normalized 5-hour and weekly plan limits to `roamtools.usage`'s optional `roamtools.usage.providers` (v1) registry on both server (Global providers) and worker (session-scoped providers). Inert when `roamtools.usage` is not installed.
- Runs Pi's request hooks. `beforeProviderRequest` gets the request body as it goes to Anthropic (Claude Code's own fields included, such as the account's id in `metadata`) and may return another one; `betas` in it are sent in the header.
- Exposes `ClaudeModels` (`cli`, `usage`, `about`, `command`) and `ClaudeMachine` in `./contract` (`contract.ts`) for other plugins to read status or usage readings.

## Verification

Needs Node.js 26.15.1 or later. The tests use a stand-in for the `claude` command: no login, no network.

```sh
npm ci --ignore-scripts
npm run check
npm test
```

## Credits

- **[Daniel Griesser (HazAT)](https://github.com/HazAT)** wrote the Pi Roam plugin this one is derived from: [`claude-code` in HazAT/ultimate](https://github.com/HazAT/ultimate/tree/roam/plugins/claude-code) (MIT). Much of the server, worker, Settings page, `cli/` changes and test stand-in is his.
- **[Armin Ronacher](https://github.com/mitsuhiko) and contributors** wrote [earendil-works/pi-claude-code](https://github.com/earendil-works/pi-claude-code) (MIT), the original of `cli/` and of its turn relay. [cli/README.md](cli/README.md) names the commit it is based on.
- **[Simple Icons](https://simpleicons.org)** provides Claude's mark in `claude-mark.tsx` (CC0 1.0). Claude is a trademark of Anthropic.

What this version changes and fixes is in [CHANGELOG.md](CHANGELOG.md).

## License

MIT, with the notices of all authors: [LICENSE](LICENSE) and [cli/LICENSE](cli/LICENSE).
