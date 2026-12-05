/**
 * Which Chrome profiles an agent may reach: the opt-in allowlist.
 *
 * Off by default. With MOKUTAB_AGENT_PROFILES unset, nothing here refuses
 * anything and routing behaves as before. With it set (a comma list such as
 * `agent`), every call that would reach a profile outside the list is refused
 * with ProfileNotAllowed before anything is sent to the extension.
 *
 * The environment is read on every check, so a test (or an operator who
 * restarts the bridge) sees the current value.
 */

import { readEnv } from '../env';

export const AGENT_PROFILES_ENV = 'MOKUTAB_AGENT_PROFILES';
export const SESSION_PROFILE_ENV = 'MOKUTAB_SESSION_PROFILE';

/** The allowlist, or null when the feature is off. */
export function allowedProfiles(env: NodeJS.ProcessEnv = process.env): string[] | null {
  const raw = readEnv(AGENT_PROFILES_ENV, env);
  if (raw === undefined) return null;
  const names = raw
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
  return names.length > 0 ? [...new Set(names)] : null;
}

/**
 * One line for the bridge log and `doctor`: the effective allowlist, off, or
 * set but naming no profile (which also means off, so `warn` is set).
 * `MOKUTAB_AGENT_PROFILES` is read by the bridge process, not by the MCP client
 * or the stdio proxy.
 */
export function describeAllowlist(env: NodeJS.ProcessEnv = process.env): {
  text: string;
  warn: boolean;
} {
  // Set to an empty or blank value counts as set here (readEnv treats it as
  // unset): an empty variable in a compose file or env block is a mistake worth a warning.
  const raw =
    env[AGENT_PROFILES_ENV] ?? env[`WORKATOMCP_${AGENT_PROFILES_ENV.slice('MOKUTAB_'.length)}`];
  if (raw === undefined) {
    return { text: `agent profile allowlist: off (${AGENT_PROFILES_ENV} is not set)`, warn: false };
  }
  const allowed = allowedProfiles(env);
  if (allowed === null) {
    return {
      text:
        `${AGENT_PROFILES_ENV} is set (${JSON.stringify(raw.slice(0, 80))}) but names no profile, ` +
        'so the agent profile allowlist is OFF',
      warn: true,
    };
  }
  return { text: `agent profile allowlist: ${JSON.stringify(allowed)}`, warn: false };
}

export function isProfileAllowed(profile: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const allowed = allowedProfiles(env);
  return allowed === null || allowed.includes(profile);
}

/** The refusal text; the code is the word before the colon. */
export function profileNotAllowedMessage(subject: string, allowed: string[]): string {
  return (
    `ProfileNotAllowed: ${subject} is not on this machine's agent profile list. ` +
    `Allowed profiles: ${JSON.stringify(allowed)}. Nothing was sent to the browser.`
  );
}

/** Throws ProfileNotAllowed when `profile` is outside the allowlist. */
export function assertProfileAllowed(profile: string, env: NodeJS.ProcessEnv = process.env): void {
  const allowed = allowedProfiles(env);
  if (allowed !== null && !allowed.includes(profile)) {
    throw new Error(profileNotAllowedMessage(`profile "${profile}"`, allowed));
  }
}

/** Throws ProfileNotAllowed for a route that cannot name its profile (the legacy host). */
export function assertUnnamedRouteAllowed(
  what: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const allowed = allowedProfiles(env);
  if (allowed !== null) throw new Error(profileNotAllowedMessage(what, allowed));
}

/** Header an MCP client sends on its first request to pin and lock its session to a profile. */
export const SESSION_PROFILE_HEADER = 'x-mokutab-session-profile';
/** The same as a query parameter on the MCP endpoint, for clients that cannot set headers. */
export const SESSION_PROFILE_QUERY = 'session_profile';

/** The session profile a new MCP session asks for: the header, else the query parameter. */
export function requestedSessionProfile(request: {
  headers?: Record<string, unknown>;
  query?: unknown;
}): string | undefined {
  const header = request.headers?.[SESSION_PROFILE_HEADER];
  const query = (request.query as Record<string, unknown> | undefined)?.[SESSION_PROFILE_QUERY];
  const value = typeof header === 'string' ? header : typeof query === 'string' ? query : '';
  return value.trim() || undefined;
}
