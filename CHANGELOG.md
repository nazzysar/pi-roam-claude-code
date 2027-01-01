# Changelog

## [0.4.0]

- Rename `nazzysar.claude-code` to `roamtools.claude-code`. Existing installations must recreate their model provider.

## [0.3.2]

- Restore Claude Code plan limits in `roamtools.usage`.

## [0.3.1]

- Fixed long answers being cut off early. Requests ask for the model's own output limit, as Pi's Anthropic adapter does, instead of Claude Code's lower default (32,000 of 64,000 tokens on Haiku 4.5; 64,000 of 128,000 on Fable 5 and 5.1, Opus 4.6 to 5, and Sonnet 5). Near a full context window the limit is halved until it fits, so that it rarely changes and started processes stay usable.
- Fixed images in failed tool results being lost. They follow the turn's tool results, as in Pi's adapter. Turns answered on an earlier version keep the form they were sent in.
- Fixed the model being told the platform, shell and OS of the Pi's machine, which needn't be the one the agent works on. Conversations begun earlier keep that message.
- Whether thinking can be turned off follows Claude Code's own model list where it says so: Off is no longer offered for Haiku 5.5, and is for Sonnet 5.

## [0.3.0]

- The process for the turn after a tool call starts while Pi runs the tools, and takes the history then. The next request goes out in about 10 ms instead of 175 ms, or 500 ms in long sessions, once the tools took longer than that start. It only uses one of the two places for warm processes when one is free.
- Fixed the model being told it works in the plugin's own empty folder, and that this is no git repository. Those lines of Claude Code's environment message are left out in new conversations.
- Tools are described as Pi's own Anthropic adapter does: a value that may be `null` stays so, shared definitions (`$defs`) and `additionalProperties` are kept, and arguments stream in as they are written (`eager_input_streaming`).
- Conversations begun on an earlier version keep their environment message and their tools' earlier form, as a change would drop the model's saved thinking and the prompt cache.
- Pi's hooks on a request work: `onPayload` (other plugins' `beforeProviderRequest`), `onResponse` and `onProviderStreamEvent`; so does `toolChoice`.
- A request for which Pi asks no caching (`cacheRetention: "none"`, as a compaction) marks nothing for the prompt cache, so it no longer pays for a one-hour entry.
- The data kept to replay an answer holds only what the answer itself doesn't, about a tenth of its earlier size. Going back to an earlier version works, but that version can't read this data: a conversation begun on 0.3.0 goes on there without its saved thinking. One begun earlier keeps it.
- Tests run Pi Roam's own cases for model providers (`modelProviderCases`).

## [0.2.3]

- Fixed tool calls cut off by the token limit, or with malformed arguments, being retried as network failures. A cut-off answer now ends as `length`; malformed arguments reach Pi as `argumentsError`, and the model is told. Neither call runs with the part that arrived.
- Fixed large tool calls blocking the session's worker: arguments are read once as they stream in, not again from the start with every piece.
- Fixed requests refused for their size (HTTP 413) not triggering Pi's compaction.
- Fixed a used-up plan limit being retried. When Claude Code confirms the limit, the turn ends with the limit's name and reset time; other 429 answers are still retried.
- Fixed quiet but healthy answers timing out: anything Anthropic sends, its pings included, now restarts the timeout. A silent API or a stuck `claude` process still ends after it.
- Fixed requests failing behind a proxy (`HTTP_PROXY`, `HTTPS_PROXY`): `claude` reaches the relay directly, also where `NO_PROXY` is set to other hosts, and the relay's own request to Anthropic goes through the proxy's tunnel.
- Error messages name Anthropic's error type.

## [0.2.2]

- Fixed 0.2.1 dropping saved thinking in sessions begun on an older version: Claude Code's own reminders in the middle of a long tool run (such as to report progress) were left out, which invalidated all thinking signed after them. They now stay before answers from versions that sent them; newer answers record what was sent before them.

## [0.2.1]

- Fixed Pi's thinking level being ignored on models that take effort per message (Claude 5.5 and 5.6, Fable 5.1 and later): Claude Code marked its own effort (`medium`, or `high` on Fable 5.1), which outranks the top-level value the plugin set. The plugin now marks the level asked for, appends a new marker when it changes, and keeps the top-level value fixed so that a change no longer alters the cached prompt. Between tool calls a new level waits for the next user message.
- Fixed earlier messages changing between requests, which models with preserved thinking refuse: a new day's date reminder now stays where it was first sent, and Claude Code's one-request hints after tool results are left out.
- Thinking whose history did change (Pi's compaction, a hook) is dropped by the API (`block_binding`) instead of failing every later request, and reported as an `anthropic_input_transformations` diagnostic.
- An answer's `providerThinkingLevel` is the effort it was given at, not the level asked for.

## [0.2.0]

- Report Claude Code's 5-hour and weekly plan limits to `nazzysar.usage` through the optional `nazzysar.usage.providers` (v1) server and worker registry (supports both Global and session-scoped providers; inert when `nazzysar.usage` is absent).

## [0.1.0]

- Initial standalone release of `nazzysar.claude-code` for Pi Roam 1.12+, derived from Daniel Griesser's `claude-code` plugin in [HazAT/ultimate](https://github.com/HazAT/ultimate/tree/roam/plugins/claude-code) and Armin Ronacher's [earendil-works/pi-claude-code](https://github.com/earendil-works/pi-claude-code).
- Self-contained server, worker, and web facets implementing `pi.providers.model-provider` (`ClaudeModels`) and owner-only `ClaudeMachine`, with no external shared-module imports.
- Incorporated compatibility and bug fixes:
  - Fixed `buildExtraBody` for non-effort/non-adaptive models (Haiku 4.5, Opus 4.5) to use budget-based thinking instead of invalid `output_config.effort`, and clamped effort levels to each model's supported set.
  - Added dated model snapshot matching (`-YYYYMMDD`) and race-free per-request model capability resolution without `[1m]` dedup overwriting route maps.
  - Fixed `EventTranslator` stream-comparison mismatch on unsigned thinking blocks, added `responseModel` capture in `finish()`, added `schema_enforcement_failed` and `stop_details.explanation` stop reason mapping, and hardened `AnthropicCapture` for sparse block indices and trailing SSE frames.
  - Enforced upstream socket timeouts (`ETIMEDOUT`), cancellable transport-retry backoff sleeps, and `AggregateError`/`ECONNABORTED` transport retries in `TurnRelay`.
  - Improved CLI and cross-platform compatibility: omitted `--permission-prompts none` during model discovery and returned immediately on `control_response`, cleared `NODE_OPTIONS` on the inert MCP child, enforced Anthropic's 4-breakpoint `cache_control` cap across `system`/`tools`/`messages`, fixed Windows case-insensitive environment lookups, followed `PI_CLAUDE_CODE_*` variables from `pi.shell-env`, bounded `UsageReports` payloads to schema limits, and guarded against null tool schemas and empty tool call IDs.
