/** Whether an environment flag is set to something other than an explicit "off" value. */
export function envFlagEnabled(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return !!normalized && !["0", "false", "no", "off"].includes(normalized);
}

/**
 * Read an environment entry. Windows environment blocks are case-insensitive
 * (`Path`, not `PATH`), and copying `process.env` into a plain object loses
 * Node's case-insensitive proxy, so look the name up case-insensitively there.
 */
export function envValue(env: Record<string, string | undefined>, name: string): string | undefined {
  const direct = env[name];
  if (direct !== undefined) return direct;
  if (process.platform !== "win32") return undefined;
  const target = name.toLowerCase();
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === target);
  return key === undefined ? undefined : env[key];
}

/** Delete an environment entry, matching case-insensitively on Windows. */
export function deleteEnvKey(env: Record<string, string>, name: string): void {
  if (process.platform !== "win32") {
    delete env[name];
    return;
  }
  const target = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === target) delete env[key];
  }
}
