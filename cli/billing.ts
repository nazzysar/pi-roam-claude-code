/**
 * Guards against requests silently moving from Claude plan limits to
 * pay-as-you-go usage credits (formerly "extra usage").
 */

import { envFlagEnabled, envValue } from "./env.ts";

export const ALLOW_USAGE_CREDITS_ENV = "PI_CLAUDE_CODE_ALLOW_USAGE_CREDITS";

/** Claude Code's `rate_limit_event.rate_limit_info`, as far as this extension relies on it. */
export interface RateLimitInfo {
  status?: string;
  rateLimitType?: string;
  resetsAt?: number;
  isUsingOverage?: boolean;
  overageStatus?: string;
  overageDisabledReason?: string;
  [key: string]: unknown;
}

// Anthropic rejects or reroutes requests it classifies as third-party app
// usage with these messages. Every message we produce contains "billing" so
// Pi's retry classifier treats it as a non-retryable account error.
const USAGE_CREDITS_REJECTION =
  /third-party apps now draw from your extra usage|out of extra usage|draws? from your usage credits/iu;

export function usageCreditsAllowed(env: Record<string, string | undefined>): boolean {
  return envFlagEnabled(envValue(env, ALLOW_USAGE_CREDITS_ENV));
}

export function usageCreditsChargeError(info: RateLimitInfo): Error {
  return new Error(
    "Claude Code billing: this request was charged to Claude usage credits instead of your plan limits " +
      `(rate limit status ${info.status ?? "unknown"}${info.rateLimitType ? `, ${info.rateLimitType}` : ""}). ` +
      "Pi stopped so further requests are not charged. To stay on plan limits only, turn off usage credits at " +
      `claude.ai/settings/usage. To allow usage credits, set ${ALLOW_USAGE_CREDITS_ENV}=1.`,
  );
}

const LIMIT_NAMES: Record<string, string> = { five_hour: "5-hour limit", seven_day: "weekly limit" };

/** "Dec 30, 14:30 UTC (in 2 h 30 min)" for the command's timestamp, in seconds or milliseconds. */
function resetTime(resetsAt: unknown, now: number): string | undefined {
  if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt) || resetsAt <= 0) return undefined;
  const at = resetsAt >= 1e12 ? resetsAt : resetsAt * 1000;
  const minutes = Math.ceil((at - now) / 60_000);
  if (minutes <= 0) return undefined;
  const [days, hours] = [Math.floor(minutes / 1440), Math.floor((minutes % 1440) / 60)];
  const left = days ? `${days} d ${hours} h` : hours ? `${hours} h ${minutes % 60} min` : `${minutes} min`;
  const time = new Date(at).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  });
  return `${time} (in ${left})`;
}

/**
 * The error for a request refused because a limit of the plan is used up, as Claude Code confirmed (`rejected`). It starts
 * over after hours, so it is worded for Pi's retry classifier not to try again ("quota exceeded"). A 429 without that is
 * a passing one, and is retried.
 */
export function planLimitError(info: RateLimitInfo, detail: string, now = Date.now()): Error {
  const name = info.rateLimitType ? (LIMIT_NAMES[info.rateLimitType] ?? info.rateLimitType) : "usage limit";
  const reset = resetTime(info.resetsAt, now);
  return new Error(
    `Claude Code: plan quota exceeded, your ${name} is used up. ` +
      `${reset ? `It resets ${reset}; until then, choose another model.` : "Choose another model until it resets."}${detail ? ` Original error: ${detail}` : ""}`,
  );
}

/** Rewrite an Anthropic usage-credit rejection into an actionable, non-retryable error. */
export function describeUsageCreditsRejection(message: string): string | undefined {
  if (!USAGE_CREDITS_REJECTION.test(message)) return undefined;
  return (
    "Claude Code billing: Anthropic did not accept this request on your Claude plan limits and wants to charge " +
    "it to usage credits. This happens when your plan limit is used up, or when Anthropic classifies the " +
    "request as third-party app usage. Pi will not retry it. Original error: " +
    message
  );
}
