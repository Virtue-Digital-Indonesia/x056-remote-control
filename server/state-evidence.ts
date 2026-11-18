// MCP evidence check (state store phase 3, docs/state-store-design.md 6b).
// An agent recording an `observed` fact with `{kind:'mcp', server, tool}`
// evidence must have made that call: the conversation's OWN transcript must
// hold a call of that server/tool in the last 30 minutes. The gateway cannot
// replay the call, so this proves only that it happened, never its result.
//
// Shapes, checked against real files on this gateway (2026-11-18):
// - Claude: an `assistant` entry whose `message.content[]` has
//   `{type:'tool_use', name:'mcp__<server>__<tool>'}`. Claude Code folds every
//   character of the server name outside [A-Za-z0-9_-] to `_`
//   ("claude.ai Claude Docs" -> `claude_ai_Claude_Docs`,
//   "plugin:context7:context7" -> `plugin_context7_context7`) and keeps `-`
//   (`claude-design`). We fold BOTH sides to lowercase with every
//   non-alphanumeric as `_`, so either spelling of the name matches.
// - Codex (0.160): `event_msg` `item_completed` (or `item_started`) whose
//   `item` is `{type:'McpToolCall', server, tool, status}` with the config key
//   as `server` ("Obscura", "x056"). Older protocol: `event_msg`
//   `mcp_tool_call_end {invocation:{server, tool}}`. A `failed` call does not count.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

export const MCP_EVIDENCE_WINDOW_MS = 30 * 60 * 1000;
export const MCP_EVIDENCE_TAIL_BYTES = 4 * 1024 * 1024;

export const foldMcpName = (s: string) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '_');

export interface McpCallQuery {
  server: string;
  tool: string;
  /** Epoch ms: only calls at or after this count. */
  sinceMs: number;
}

/** The last `maxBytes` of a file as complete lines (the first partial line dropped). */
export function tailLines(file: string, maxBytes = MCP_EVIDENCE_TAIL_BYTES): string[] {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const len = size - start;
    if (len <= 0) return [];
    const buf = Buffer.alloc(len);
    let read = 0;
    while (read < len) {
      const n = readSync(fd, buf, read, len - read, start + read);
      if (n <= 0) break;
      read += n;
    }
    const lines = buf.toString('utf8', 0, read).split('\n');
    if (start > 0) lines.shift();
    return lines;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ }
  }
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const timeOf = (d: Record<string, unknown>) => Date.parse(String(d.timestamp ?? ''));

/** Is there a matching MCP call in this transcript at or after `sinceMs`? */
export function findMcpCall(file: string, provider: string, q: McpCallQuery, maxBytes = MCP_EVIDENCE_TAIL_BYTES): boolean {
  const server = foldMcpName(q.server), tool = foldMcpName(q.tool);
  if (!server || !tool) return false;
  const claudeName = `mcp__${server}__${tool}`;
  for (const line of tailLines(file, maxBytes).reverse()) {
    if (!line.startsWith('{')) continue;
    if (provider === 'codex' ? !/mcp/i.test(line) : !line.includes('"tool_use"')) continue;
    let d: Record<string, unknown>;
    try { d = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    const at = timeOf(d);
    if (!Number.isFinite(at) || at < q.sinceMs) continue;
    if (provider === 'codex') {
      if (d.type !== 'event_msg') continue;
      const p = obj(d.payload);
      if (p.type === 'item_completed' || p.type === 'item_started') {
        const it = obj(p.item);
        if (!['McpToolCall', 'mcpToolCall', 'mcp_tool_call'].includes(String(it.type))) continue;
        if (String(it.status ?? '').toLowerCase() === 'failed') continue;
        if (foldMcpName(String(it.server ?? '')) === server && foldMcpName(String(it.tool ?? '')) === tool) return true;
      } else if (p.type === 'mcp_tool_call_end') {
        const inv = obj(p.invocation);
        if (foldMcpName(String(inv.server ?? '')) === server && foldMcpName(String(inv.tool ?? '')) === tool) return true;
      }
      continue;
    }
    if (d.type !== 'assistant') continue;
    const content = obj(d.message).content;
    if (!Array.isArray(content)) continue;
    for (const c of content) {
      const b = obj(c);
      if (b.type === 'tool_use' && foldMcpName(String(b.name ?? '')) === claudeName) return true;
    }
  }
  return false;
}

/** What the state controller asks: did conversation pid/sid call server/tool lately? */
export type McpEvidenceChecker = (projectId: string, sessionId: string, server: string, tool: string) => boolean;

/** The gateway's checker: finds the transcript the way the terminal view does
 *  (`SessionManager.transcriptFile`, cached per conversation). Fails closed. */
export function transcriptMcpChecker(
  manager: { transcriptFile(pid: string, sid: string): string | null; historyContext(pid: string, sid: string): { adapter: { id: string } } },
  now: () => number = Date.now,
): McpEvidenceChecker {
  return (pid, sid, server, tool) => {
    try {
      const file = manager.transcriptFile(pid, sid);
      if (!file) return false;
      const provider = manager.historyContext(pid, sid).adapter.id;
      return findMcpCall(file, provider, { server, tool, sinceMs: now() - MCP_EVIDENCE_WINDOW_MS });
    } catch {
      return false;
    }
  };
}
