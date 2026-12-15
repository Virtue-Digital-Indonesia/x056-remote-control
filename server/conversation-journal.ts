import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readState, writeState } from './workspace-store.js';
import type { HistoryEntry } from '../src/provider.js';

/** Small gateway-owned supplement: provider transcripts need not record rejected
 * turns, and may lag behind dispatch. Never writes into a provider transcript. */
export class ConversationJournal {
  constructor(private state: string) {}
  private path(pid: string, sid: string) {
    return join(this.state, 'conversation-journal', createHash('sha256').update(pid + '\0' + sid).digest('hex') + '.json');
  }
  /** Turn ENDS, kept beside the journal rather than in it: merge() hands
   *  every journal row to the chat, and an end is not a message. */
  private endsPath(pid: string, sid: string) { return this.path(pid, sid).replace(/\.json$/, '.ends.json'); }
  record(kind: string, data: Record<string, unknown>, ts: string) {
    if (!data.projectId || !data.sessionId) return;
    if (kind === 'session_done' || kind === 'session_error') {
      const file = this.endsPath(String(data.projectId), String(data.sessionId));
      writeState(file, [...readState<string[]>(file, []), ts].slice(-60));
    }
    let row: HistoryEntry;
    if (kind === 'session_started' && typeof data.displayPrompt === 'string' && !data.displayPrompt.trimStart().startsWith('/')) {
      row = { role: 'user', text: data.displayPrompt, ts, messageId: String(data.messageId || ''), sender: data.sender as HistoryEntry['sender'] };
    } else if (kind === 'steered' && typeof data.text === 'string' && data.messageId) {
      // An AI's steer into a running turn. A `user` row so the chat shows it
      // with its sender, but flagged: it is not the start of a turn.
      row = { role: 'user', text: data.text, ts, messageId: String(data.messageId), sender: data.sender as HistoryEntry['sender'], steered: true };
    } else if (kind === 'session_error' || kind === 'message_rejected' || (kind === 'session_done' && data.status === 'failed')) {
      row = { role: 'error', messageId: data.requestId ? 'error:' + data.requestId : undefined, text: String(data.message || data.reason || 'Turn failed'), ts };
    } else if (kind === 'advisor_consult' && data.at) {
      // The gateway-built ChatGPT advisor: not in any provider transcript.
      row = { role: 'advisor', messageId: 'advisor:' + String(data.at), text: String(data.advice || data.error || ''), ts: String(data.at),
        advisor: { model: data.model as string, trigger: data.trigger as string, verdict: data.verdict as string, advice: data.advice as string, delivered: data.delivered as string, latencyMs: data.latencyMs as number, error: data.error as string } };
    } else if (kind === 'jev_decision' && data.at) {
      // A per-turn model/effort pick: recorded by the gateway, in no transcript.
      const keep = ['pickedModel', 'pickedEffort', 'modelConfidence', 'effortConfidence', 'model', 'effort', 'baseModel', 'baseEffort', 'notes', 'latencyMs', 'error', 'lean', 'auto', 'team'];
      row = { role: 'advisor', messageId: 'decision:' + String(data.at), text: ((data.notes as string[] | undefined) ?? []).join(', ') || String(data.error || ''), ts: String(data.at),
        advisor: { helper: data.backend === 'openai' ? 'openai' : 'jev', decision: Object.fromEntries(keep.filter((k) => data[k] !== undefined).map((k) => [k, data[k]])) } };
    } else if (kind === 'delegate_report' && data.at && data.delegateId) {
      // A delegate's report: its orchestrator's card, in no transcript.
      const keep = ['delegateId', 'role', 'turn', 'status', 'gate', 'gateConfidence', 'gateBy', 'durationMs', 'provider', 'model'];
      row = { role: 'advisor', messageId: 'delegate:' + String(data.delegateId) + '@' + String(data.at), text: String(data.text || '').slice(0, 20000), ts: String(data.at),
        advisor: { delegate: Object.fromEntries(keep.filter((k) => data[k] !== undefined && data[k] !== null).map((k) => [k, data[k]])) } };
    } else if (kind === 'bot_notice') {
      const notice = (data.notice || {}) as { id?: string; tier?: string; category?: string };
      const needsYou = notice.tier === 'urgent' || notice.category === 'needs_you' || data.tier === 'urgent';
      row = { role: 'notice', messageId: 'bot-notice:' + String(notice.id || data.at || ts), text: `${needsYou ? 'Bot needs you' : 'Bot status'}: ${String(data.title || 'Bot')}\n${String(data.body || '')}`, ts, needsYou };
    } else if (kind === 'session_reset' && typeof data.text === 'string' && data.newSessionId) {
      // A Claude conversation whose transcript was gone went on in a fresh
      // session: one line in the chat, live and on reload.
      row = { role: 'notice', messageId: 'session-reset:' + String(data.newSessionId), text: data.text, ts };
    } else if (kind === 'question_agent_action' && typeof data.text === 'string' && data.actionId) {
      // An agent edited, dismissed or answered a question card: one line,
      // live and on reload, the same way as session_reset.
      row = { role: 'notice', messageId: 'question-action:' + String(data.actionId), text: data.text, ts };
    } else if (kind === 'task_notice' && typeof data.text === 'string' && typeof data.messageId === 'string' && data.messageId.startsWith('task:')) {
      // A task started, finished or got blocked: one quiet line (messageId task:<id>:<action>:<ms>).
      row = { role: 'notice', messageId: data.messageId, text: data.text, ts };
    } else if (kind === 'session_done' && data.status === 'stopped') {
      row = { role: 'notice', messageId: data.requestId ? 'stopped:' + data.requestId : undefined, text: String(data.reason || 'Turn stopped.'), ts };
    } else return;
    const file = this.path(String(data.projectId), String(data.sessionId));
    const rows = readState<HistoryEntry[]>(file, []);
    if (row.messageId && rows.some(r => r.messageId === row.messageId)) return;
    rows.push(row);
    const retained = rows.slice(-200);
    let chars = retained.reduce((n,r) => n + r.text.length, 0);
    while (retained.length > 1 && chars > 2_000_000) chars -= retained.shift()!.text.length;
    writeState(file, retained);
  }
  /** When the conversation's latest turn began: its last recorded prompt. */
  lastPromptAt(pid: string, sid: string): string | undefined {
    const rows = readState<HistoryEntry[]>(this.path(pid, sid), []);
    for (let i = rows.length - 1; i >= 0; i--) if (rows[i].role === 'user' && !rows[i].steered && rows[i].ts) return rows[i].ts;
    return undefined;
  }
  /** What the agent tree's per-turn view is built from: the journal's rows
   *  (each gateway turn's prompt is a `user` row) and the recorded turn ends. */
  turnSource(pid: string, sid: string): { rows: HistoryEntry[]; ends: string[] } {
    return { rows: readState<HistoryEntry[]>(this.path(pid, sid), []), ends: readState<string[]>(this.endsPath(pid, sid), []) };
  }
  merge(pid: string, sid: string, transcript: HistoryEntry[], newest: boolean): HistoryEntry[] {
    const rows = transcript.map(r => ({ ...r }));
    const dated = rows.map(r => Date.parse(r.ts || '')).filter(Number.isFinite);
    const oldest = dated.length ? Math.min(...dated) : -Infinity;
    const latest = newest ? Infinity : dated.length ? Math.max(...dated) : -Infinity;
    const used = new Set<HistoryEntry>();
    for (const entry of readState<HistoryEntry[]>(this.path(pid, sid), [])) {
      const at = Date.parse(entry.ts || '');
      const match = entry.role === 'user' && rows.find(r => !used.has(r) && r.role === 'user' && (
        (entry.sender?.messageId && r.sender?.messageId === entry.sender.messageId) ||
        (r.text.trim() === entry.text.trim() && Math.abs(Date.parse(r.ts || '') - at) < 120000)
      ));
      if (match) { match.messageId = entry.messageId; if (entry.steered) match.steered = true; used.add(match); }
      else if (at >= oldest && at <= latest) rows.push(entry);
    }
    return rows.sort((a,b) => Date.parse(a.ts || '') - Date.parse(b.ts || ''));
  }
}
