// How much of the plan's limits is used: what is kept of the command's report, and how a limit stands at a time.
import { epochNow, epochOf, NO_TIME } from "@earendil-works/pi-roam/v1";
import type { RateLimitInfo } from "./cli/billing.ts";
import type { UsageReading, UsageWindow } from "./contract.ts";

const FIRST = ["five_hour", "seven_day"];
const place = (name: string) => (FIRST.indexOf(name) + FIRST.length + 1) % (FIRST.length + 1);
const MAX_WINDOWS = 20;
const MAX_NAME_LENGTH = 64;
const MS_THRESHOLD = 1e12;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** The command's timestamp (seconds or milliseconds) as an EpochMs; non-positive or missing is `NO_TIME`. */
const timeOf = (raw: unknown) => {
	if (!isNumber(raw) || raw <= 0) return NO_TIME;
	return epochOf(raw >= MS_THRESHOLD ? Math.round(raw) : Math.round(raw * 1000));
};

const safeWindowName = (raw: unknown): string | undefined => {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	return trimmed.length > 0 ? trimmed.slice(0, MAX_NAME_LENGTH) : undefined;
};

/** The limits in the command's `info`, read now; `undefined` when it names none. Nothing else of `info` is kept. */
export function readingOf(info: RateLimitInfo): UsageReading | undefined {
	const windows: UsageWindow[] = [];
	const seen = new Set<string>();
	for (const [rawName, window] of Object.entries(isObject(info.unifiedWindows) ? info.unifiedWindows : {})) {
		const name = safeWindowName(rawName);
		if (name === undefined || seen.has(name) || !isObject(window) || !isNumber(window.utilization)) continue;
		const refused = window.status === "rejected" || (info.status === "rejected" && info.rateLimitType === rawName);
		seen.add(name);
		windows.push({
			name,
			used: Math.max(0, window.utilization),
			reached: refused || window.utilization >= 1,
			resetsAt: timeOf(window.resetsAt),
		});
	}
	// The limit that refused the request may be one that isn't among the windows.
	const refusing = safeWindowName(info.rateLimitType);
	if (info.status === "rejected" && refusing !== undefined && !seen.has(refusing))
		windows.push({ name: refusing, used: 1, reached: true, resetsAt: timeOf(info.resetsAt) });
	if (windows.length === 0) return undefined;
	windows.sort((a, b) => place(a.name) - place(b.name) || (a.name < b.name ? -1 : 1));
	return { at: epochNow(), windows: windows.slice(0, MAX_WINDOWS) };
}

/** From this share on a limit is shown as a warning, as Pi Roam does for a full context. */
const HIGH = 0.8;

/** `window` at `now`: how full its bar is and how that reads. `reset`: it started over since, so nobody knows. */
export function standing(
	{ used, reached, resetsAt }: UsageWindow,
	now: number,
): { readonly kind: "reset" | "neutral" | "warning" | "reached"; readonly share: number } {
	if (resetsAt !== NO_TIME && resetsAt <= now) return { kind: "reset", share: 0 };
	if (reached) return { kind: "reached", share: 1 };
	// Never "100%" of a limit that isn't reached.
	return { kind: used >= HIGH ? "warning" : "neutral", share: Math.min(used, 0.99) };
}
