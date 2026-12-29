# Changelog

## [0.2.0]

- Report Claude Code's 5-hour and weekly plan limits to `nazzysar.usage` through the optional `nazzysar.usage.providers` (v1) server and worker registry (supports both Global and session-scoped providers; inert when `nazzysar.usage` is absent).

## [0.1.0]

- Initial standalone release of `nazzysar.claude-code` for Pi Roam 1.12+, inspired by `HazAT/ultimate`'s `claude-code` plugin and `earendil-works/pi-claude-code`.
- Self-contained server, worker, and web facets implementing `pi.providers.model-provider` (`ClaudeModels`) and owner-only `ClaudeMachine`, with no external shared-module imports.
- Incorporated compatibility and bug fixes:
  - Fixed `buildExtraBody` for non-effort/non-adaptive models (Haiku 4.5, Opus 4.5) to use budget-based thinking instead of invalid `output_config.effort`, and clamped effort levels to each model's supported set.
  - Added dated model snapshot matching (`-YYYYMMDD`) and race-free per-request model capability resolution without `[1m]` dedup overwriting route maps.
  - Fixed `EventTranslator` stream-comparison mismatch on unsigned thinking blocks, added `responseModel` capture in `finish()`, added `schema_enforcement_failed` and `stop_details.explanation` stop reason mapping, and hardened `AnthropicCapture` for sparse block indices and trailing SSE frames.
  - Enforced upstream socket timeouts (`ETIMEDOUT`), cancellable transport-retry backoff sleeps, and `AggregateError`/`ECONNABORTED` transport retries in `TurnRelay`.
  - Improved CLI and cross-platform compatibility: omitted `--permission-prompts none` during model discovery and returned immediately on `control_response`, cleared `NODE_OPTIONS` on the inert MCP child, enforced Anthropic's 4-breakpoint `cache_control` cap across `system`/`tools`/`messages`, fixed Windows case-insensitive environment lookups, followed `PI_CLAUDE_CODE_*` variables from `pi.shell-env`, bounded `UsageReports` payloads to schema limits, and guarded against null tool schemas and empty tool call IDs.
