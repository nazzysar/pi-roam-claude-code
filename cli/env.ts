import * as https from "node:https";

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

const LOOPBACK = ["127.0.0.1", "localhost"];

/**
 * Has the command reach the relay on this machine directly: a proxy could not, and would be shown the login. Hosts
 * already excepted stay so. Both spellings are set, as programs differ in which one they read first.
 */
export function bypassProxyForLoopback(env: Record<string, string>): void {
  const names = process.platform === "win32" ? ["NO_PROXY"] : ["NO_PROXY", "no_proxy"];
  const hosts = names.flatMap((name) => (envValue(env, name) ?? "").split(/[\s,]+/u)).filter(Boolean);
  const value = hosts.includes("*") ? "*" : [...new Set([...hosts, ...LOOPBACK])].join(",");
  for (const name of names) {
    deleteEnvKey(env, name);
    env[name] = value;
  }
}

const agents = new Map<string, https.Agent>();

/** The agent for HTTPS requests through the proxy `env` names, kept so that its connections are; none without a proxy. */
export function proxyAgent(env: Record<string, string | undefined>): https.Agent | undefined {
  const read = (name: string) => envValue(env, name.toLowerCase()) || envValue(env, name) || undefined;
  // As the command itself: `HTTP_PROXY` where there is none for HTTPS.
  const proxyEnv = { HTTPS_PROXY: read("HTTPS_PROXY") ?? read("HTTP_PROXY"), NO_PROXY: read("NO_PROXY") };
  if (proxyEnv.HTTPS_PROXY === undefined) return undefined;
  const key = JSON.stringify(proxyEnv);
  let agent = agents.get(key);
  if (agent === undefined) {
    // Node 24.5's `proxyEnv`, which the types here don't have yet.
    agent = new https.Agent({ keepAlive: true, proxyEnv } as https.AgentOptions);
    agents.set(key, agent);
  }
  return agent;
}
