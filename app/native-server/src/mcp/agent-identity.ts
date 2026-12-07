/**
 * Opaque agent identity headers (`X-MokuTab-Agent-Pane`, `X-MokuTab-Agent-Session`)
 * passed by MCP clients and forwarded by the stdio proxy.
 */

export const AGENT_PANE_HEADER = 'x-mokutab-agent-pane';
export const AGENT_SESSION_HEADER = 'x-mokutab-agent-session';
export const AGENT_PANE_HEADER_CANONICAL = 'X-MokuTab-Agent-Pane';
export const AGENT_SESSION_HEADER_CANONICAL = 'X-MokuTab-Agent-Session';
export const AGENT_PANE_ENV = 'MOKUTAB_AGENT_PANE';
export const AGENT_SESSION_ENV = 'MOKUTAB_AGENT_SESSION';
export const MAX_AGENT_ID_LENGTH = 200;

export interface AgentIdentity {
  pane: string | null;
  session: string | null;
}

/**
 * Validate an opaque agent identity string: trim whitespace, and reject
 * non-strings, empty strings, values over 200 characters, or non-printable ASCII.
 */
export function sanitizeAgentId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_AGENT_ID_LENGTH) return null;
  if (!/^[\x20-\x7e]+$/.test(trimmed)) return null;
  return trimmed;
}

/** Read X-MokuTab-Agent-Pane and X-MokuTab-Agent-Session from an HTTP request. */
export function requestedAgentIdentity(request: {
  headers?: Record<string, unknown>;
}): AgentIdentity {
  return {
    pane: sanitizeAgentId(request.headers?.[AGENT_PANE_HEADER]),
    session: sanitizeAgentId(request.headers?.[AGENT_SESSION_HEADER]),
  };
}

/** Upstream headers built from MOKUTAB_AGENT_PANE and MOKUTAB_AGENT_SESSION, if set. */
export function agentIdentityHeaders(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> | undefined {
  const pane = sanitizeAgentId(env[AGENT_PANE_ENV]);
  const session = sanitizeAgentId(env[AGENT_SESSION_ENV]);
  if (pane === null && session === null) return undefined;
  const headers: Record<string, string> = {};
  if (pane !== null) headers[AGENT_PANE_HEADER_CANONICAL] = pane;
  if (session !== null) headers[AGENT_SESSION_HEADER_CANONICAL] = session;
  return headers;
}
