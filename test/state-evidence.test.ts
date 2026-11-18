import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MCP_EVIDENCE_WINDOW_MS, findMcpCall, foldMcpName, tailLines, transcriptMcpChecker } from '../server/state-evidence.js';

const dirs: string[] = [];
const file = (lines: unknown[]) => {
  const d = mkdtempSync(join(tmpdir(), 'state-ev-')); dirs.push(d);
  const f = join(d, 't.jsonl');
  writeFileSync(f, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
  return f;
};
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const NOW = Date.parse('2026-11-18T12:00:00Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const since = NOW - MCP_EVIDENCE_WINDOW_MS;

// Shapes as Claude Code writes them (checked against this gateway's shared projects/ tree).
const claudeUse = (name: string, at: string) => ({
  type: 'assistant', timestamp: at, sessionId: 'x',
  message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'checking' }, { type: 'tool_use', id: 'toolu_1', name, input: { id: '01a1' } }] },
});
// Shapes as codex 0.160 writes them into a rollout.
const codexCall = (server: string, tool: string, at: string, status = 'completed') => ({
  timestamp: at, type: 'event_msg',
  payload: { type: 'item_completed', thread_id: 't', turn_id: 'u', item: { type: 'McpToolCall', id: 'exec-1', server, tool, arguments: { id: '01a1' }, status, result: { content: [] } } },
});

describe('foldMcpName', () => {
  it('folds the way Claude Code names MCP tools, both sides', () => {
    expect(foldMcpName('claude.ai Claude Docs')).toBe(foldMcpName('claude_ai_Claude_Docs'));
    expect(foldMcpName('plugin:context7:context7')).toBe('plugin_context7_context7');
    expect(foldMcpName('claude-design')).toBe(foldMcpName('claude_design'));
  });
});

describe('Claude transcript', () => {
  it('finds a call within 30 minutes, case/punctuation-insensitive on the server', () => {
    const f = file([{ type: 'user', timestamp: ago(20), message: { content: 'hi' } }, claudeUse('mcp__Obscura__get_document', ago(10)), claudeUse('mcp__claude_ai_Claude_Docs__read', ago(5))]);
    expect(findMcpCall(f, 'claude', { server: 'Obscura', tool: 'get_document', sinceMs: since })).toBe(true);
    expect(findMcpCall(f, 'claude', { server: 'obscura', tool: 'GET_DOCUMENT', sinceMs: since })).toBe(true);
    expect(findMcpCall(f, 'claude', { server: 'claude.ai Claude Docs', tool: 'read', sinceMs: since })).toBe(true);
  });
  it('a call older than 30 minutes does not count', () => {
    const f = file([claudeUse('mcp__Obscura__get_document', ago(31))]);
    expect(findMcpCall(f, 'claude', { server: 'Obscura', tool: 'get_document', sinceMs: since })).toBe(false);
  });
  it('another tool or server does not count', () => {
    const f = file([claudeUse('mcp__Obscura__list_documents', ago(1)), claudeUse('mcp__x056__get_document', ago(1))]);
    expect(findMcpCall(f, 'claude', { server: 'Obscura', tool: 'get_document', sinceMs: since })).toBe(false);
  });
  it('a quoted tool name in text or a tool_result is not a call', () => {
    const f = file([
      { type: 'assistant', timestamp: ago(1), message: { content: [{ type: 'text', text: '"tool_use" mcp__Obscura__get_document' }] } },
      { type: 'user', timestamp: ago(1), message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: '{"type":"tool_use","name":"mcp__Obscura__get_document"}' }] } },
    ]);
    expect(findMcpCall(f, 'claude', { server: 'Obscura', tool: 'get_document', sinceMs: since })).toBe(false);
  });
  it('a missing file, or empty server/tool, is not found', () => {
    expect(findMcpCall('/nonexistent/t.jsonl', 'claude', { server: 'Obscura', tool: 'get_document', sinceMs: since })).toBe(false);
    const f = file([claudeUse('mcp__Obscura__get_document', ago(1))]);
    expect(findMcpCall(f, 'claude', { server: '', tool: 'get_document', sinceMs: since })).toBe(false);
  });
  it('reads only the tail', () => {
    const f = file([claudeUse('mcp__Obscura__get_document', ago(1)), 'x'.repeat(5000)]);
    expect(findMcpCall(f, 'claude', { server: 'Obscura', tool: 'get_document', sinceMs: since }, 1000)).toBe(false);
    expect(findMcpCall(f, 'claude', { server: 'Obscura', tool: 'get_document', sinceMs: since })).toBe(true);
    expect(tailLines(f, 10)).toEqual(['']); // first partial line dropped
  });
});

describe('Codex rollout', () => {
  it('finds an McpToolCall item within 30 minutes', () => {
    const f = file([{ timestamp: ago(40), type: 'session_meta', payload: { id: 't' } }, codexCall('Obscura', 'get_document', ago(3))]);
    expect(findMcpCall(f, 'codex', { server: 'Obscura', tool: 'get_document', sinceMs: since })).toBe(true);
  });
  it('the older mcp_tool_call_end event counts too', () => {
    const f = file([{ timestamp: ago(2), type: 'event_msg', payload: { type: 'mcp_tool_call_end', invocation: { server: 'Obscura', tool: 'get_document' } } }]);
    expect(findMcpCall(f, 'codex', { server: 'Obscura', tool: 'get_document', sinceMs: since })).toBe(true);
  });
  it('too old, another tool, or a failed call does not count', () => {
    expect(findMcpCall(file([codexCall('Obscura', 'get_document', ago(45))]), 'codex', { server: 'Obscura', tool: 'get_document', sinceMs: since })).toBe(false);
    expect(findMcpCall(file([codexCall('Obscura', 'list_documents', ago(1))]), 'codex', { server: 'Obscura', tool: 'get_document', sinceMs: since })).toBe(false);
    expect(findMcpCall(file([codexCall('Obscura', 'get_document', ago(1), 'failed')]), 'codex', { server: 'Obscura', tool: 'get_document', sinceMs: since })).toBe(false);
  });
  it('a Claude-shaped line in a Codex rollout is not read as Codex, and vice versa', () => {
    expect(findMcpCall(file([claudeUse('mcp__Obscura__get_document', ago(1))]), 'codex', { server: 'Obscura', tool: 'get_document', sinceMs: since })).toBe(false);
    expect(findMcpCall(file([codexCall('Obscura', 'get_document', ago(1))]), 'claude', { server: 'Obscura', tool: 'get_document', sinceMs: since })).toBe(false);
  });
});

describe('transcriptMcpChecker', () => {
  it('resolves the transcript and provider through the manager, and fails closed', () => {
    const f = file([codexCall('Obscura', 'get_document', ago(1))]);
    const mgr = (path: string | null, provider = 'codex') => ({ transcriptFile: () => path, historyContext: () => ({ adapter: { id: provider } }) });
    expect(transcriptMcpChecker(mgr(f), () => NOW)('p', 's', 'Obscura', 'get_document')).toBe(true);
    expect(transcriptMcpChecker(mgr(f), () => NOW + 60 * 60_000)('p', 's', 'Obscura', 'get_document')).toBe(false);
    expect(transcriptMcpChecker(mgr(null), () => NOW)('p', 's', 'Obscura', 'get_document')).toBe(false);
    expect(transcriptMcpChecker({ transcriptFile: () => { throw new Error('boom'); }, historyContext: () => ({ adapter: { id: 'claude' } }) }, () => NOW)('p', 's', 'a', 'b')).toBe(false);
  });
});
