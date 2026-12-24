import type { IncomingHttpHeaders } from 'node:http';

const conversations = new Set(['main', 'subagent', 'workflow', 'compaction', 'side_reply']);

export type Route = { key: string; session: string; agent?: string } | { warning?: string };

/** Decides from the headers alone whether a request belongs to a conversation, and to which one. */
export function route(method: string, path: string, headers: IncomingHttpHeaders): Route {
  if (method !== 'POST' || path !== '/v1/messages') return {};
  const requestClass = headers['x-claude-code-request-class'];
  if (requestClass === undefined) {
    return { warning: 'no request class label, so nothing is compressed; set CLAUDE_CODE_GATEWAY_HINT_HEADERS=1' };
  }
  if (typeof requestClass !== 'string' || !conversations.has(requestClass)) return {};
  const session = headers['x-claude-code-session-id'];
  if (typeof session !== 'string' || !session) return { warning: 'no session ID header, so nothing is compressed' };
  const encoding = headers['content-encoding'];
  if (encoding && encoding !== 'identity') return { warning: `request body is ${encoding}-encoded, so nothing is compressed` };
  const agent = headers['x-claude-code-agent-id'];
  return typeof agent === 'string' ? { key: `${session}/${agent}`, session, agent } : { key: session, session };
}

/** Why this history cannot be rewritten, if it cannot (as in billion-context). */
export function uncompressible(body: { thread?: unknown; system?: unknown }) {
  if (body.thread) return 'Threads request: the history is on the server';
  if (Array.isArray(body.system) && body.system.some(block =>
    (block as { cache_control?: { scope?: unknown } } | null)?.cache_control?.scope === 'global')) {
    return 'the system prompt has a global cache scope';
  }
}
