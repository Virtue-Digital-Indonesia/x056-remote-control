import 'reflect-metadata';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AccountRegistry } from '../src/accounts.js';
import { SessionManager } from '../server/manager.js';
import { ApiController } from '../server/api.controller.js';
import { noticeFor } from '../server/notices.js';
import type { RunSessionOptions } from '../src/failover.js';

/**
 * flag_needs_me (CLAUDE.md "Question cards over MCP"): a `kind: 'attention'`
 * item in the conversation's question batch. It lights everything a pending
 * question lights, any owner message or steer clears it, agents' turns never
 * do, and it never takes part in the question-only paths (the open-question
 * line, <<<RESOLVED>>>, answer matching, edit, answer).
 */

type Result = { status: 'completed' | 'failed'; reason?: string; resultText?: string };
type Item = { id: string; question: string; options: string[]; kind?: string; action?: string; link?: string };
type Batch = { projectId: string; sessionId: string; question: string; options: string[]; id?: string; kind?: string; questions?: Item[]; at: string };

function fixture(script: Result[] = [], opts: { gate?: (call: number) => Promise<void> } = {}) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'x056-needsme-'));
  const stateDir = join(dir, 'state'), work = join(dir, 'work');
  mkdirSync(stateDir, { recursive: true }); mkdirSync(work, { recursive: true });
  AccountRegistry.init(join(stateDir, 'accounts.json'), [{ name: 'a', configDir: join(dir, 'cfg') }]);
  writeFileSync(join(stateDir, 'projects.json'), JSON.stringify({ current: 'p1', projects: [{
    id: 'p1', name: 'Work', cwd: work, provider: 'claude', conversations: [{ sessionId: 'x', title: 'Asker' }, { sessionId: 'y', title: 'Helper' }], lastSessionId: 'x',
  }] }));
  const calls: RunSessionOptions[] = [];
  const runSessionFn = (async (o: RunSessionOptions) => {
    calls.push(o);
    if (opts.gate) await opts.gate(calls.length);
    const r = script.shift() ?? { status: 'completed', resultText: 'ok' };
    return { ...r, sessionId: o.sessionId, finalAccount: 'a', failovers: 0 };
  }) as unknown as typeof import('../src/failover.js').runSession;
  const manager = new SessionManager({ stateDir, workspaceRoot: dir, runSessionFn, chatEnabled: true });
  const events: { kind: string; data: Record<string, unknown> }[] = [];
  manager.subscribe((e) => events.push({ kind: e.kind, data: e.data }));
  const Ctor = ApiController as unknown as new (...args: unknown[]) => ApiController;
  const api = new Ctor(manager, stateDir, {}, {}, {}, {}, {}, {}, {}, {}, { list: () => [] }, {}, {}, {}, {});
  return { dir, stateDir, manager, calls, events, api };
}
type Fixture = ReturnType<typeof fixture>;

const until = async (cond: () => boolean, ms = 4000) => { const end = Date.now() + ms; while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 20)); if (!cond()) throw new Error('timed out'); };
const turnsDone = (f: Fixture, sid = 'x') => f.events.filter((e) => e.kind === 'session_done' && e.data.sessionId === sid).length;
const kinds = (f: Fixture, k: string) => f.events.filter((e) => e.kind === k);
const card = (f: Fixture, sid = 'x') => f.manager.listPendingQuestions().find((q) => q.sessionId === sid) as Batch | undefined;
const items = (b: Batch | undefined): Item[] => b ? (b.questions ?? [{ id: b.id!, question: b.question, options: b.options, ...(b.kind ? { kind: b.kind } : {}) }]) : [];
function httpError(fn: () => unknown): { status: number; body: Record<string, unknown> } {
  try { fn(); } catch (err) {
    const e = err as { getStatus?: () => number; getResponse?: () => unknown };
    if (e.getStatus) return { status: e.getStatus(), body: e.getResponse!() as Record<string, unknown> };
    throw err;
  }
  throw new Error('expected the route to throw');
}

const REASON = 'Sign in to Carbon again: the MCP token expired.';
type Flagged = { status: string; at: string; id: string; questions: Item[] };
const flag = (f: Fixture, extra: Record<string, unknown> = {}) => f.api.questionsFlag({ from: 'x', reason: REASON, ...extra }) as Flagged;
const askOne = (f: Fixture) => f.api.questionsAsk({ from: 'x', questions: [{ question: 'Proceed with the migration?', options: ['Yes', 'No'] }] }) as { at: string; questions: Item[] };
async function ownerSays(f: Fixture, text: string, extra: Record<string, unknown> = {}): Promise<void> {
  const before = turnsDone(f);
  f.manager.continueSession('p1', 'x', text, extra);
  await until(() => turnsDone(f) === before + 1);
}

describe('flag_needs_me opens an attention item', () => {
  it('a kind attention item with action and link, an 8-hex id, a `question` event pushed as "Needs you: ..."', () => {
    const f = fixture();
    const out = flag(f, { action: 'sign_in', link: 'https://carbon.example/login' });
    expect(out.status).toBe('flagged');
    expect(out.id).toMatch(/^[0-9a-f]{8}$/);
    expect(out.questions).toEqual([{ id: out.id, question: REASON, options: [], kind: 'attention', action: 'sign_in', link: 'https://carbon.example/login' }]);
    // A single item mirrors its kind on the top-level fields, as the id does.
    expect(card(f)).toMatchObject({ question: REASON, options: [], id: out.id, kind: 'attention', action: 'sign_in', link: 'https://carbon.example/login' });
    const ev = kinds(f, 'question')[0].data;
    expect(ev).toMatchObject({ kind: 'attention', question: REASON, at: out.at });
    expect(ev.notice).toMatchObject({ tier: 'urgent', category: 'needs_you', body: `Work · Claude\nNeeds you: ${REASON}` });
    expect((ev.notice as { screenSuppressed?: boolean }).screenSuppressed).toBeUndefined();
    // Persisted, so a restart keeps it.
    const saved = JSON.parse(readFileSync(join(f.stateDir, 'questions.json'), 'utf8'));
    expect(saved.x).toMatchObject({ kind: 'attention', action: 'sign_in' });
  });

  it('joins an open question card; the joining event is worded as a flag; the same reason twice adds nothing', () => {
    const f = fixture();
    const asked = askOne(f);
    const out = flag(f);
    expect(out.questions).toHaveLength(2);
    expect(out.questions[0]).toEqual(asked.questions[0]);
    expect(out.questions[1]).toMatchObject({ id: out.id, kind: 'attention', question: REASON });
    const ev = kinds(f, 'question').at(-1)!.data;
    expect(ev).toMatchObject({ latest: REASON, latestKind: 'attention' });
    expect((ev.notice as { body: string }).body).toBe(`Work · Claude\nNeeds you: ${REASON}`);
    const again = flag(f);
    expect(again.id).toBe(out.id);
    expect(kinds(f, 'question')).toHaveLength(2);
  });

  it('a question that joins a flag is pushed as a question, not a flag', () => {
    const f = fixture();
    flag(f);
    askOne(f);
    expect((kinds(f, 'question').at(-1)!.data.notice as { body: string }).body).toBe('Work · Claude\nProceed with the migration?');
  });

  it('validates reason, action and link', () => {
    const f = fixture();
    expect(httpError(() => f.api.questionsFlag({ from: 'x', reason: '' })).status).toBe(400);
    expect(httpError(() => f.api.questionsFlag({ from: 'x', reason: 'r'.repeat(501) })).status).toBe(400);
    expect(httpError(() => f.api.questionsFlag({ from: 'x', reason: 'r', action: 'pay' })).status).toBe(400);
    expect(httpError(() => f.api.questionsFlag({ from: 'x', reason: 'r', link: 'javascript:alert(1)' })).status).toBe(400);
    expect(httpError(() => f.api.questionsFlag({ from: 'x', reason: 'r', link: 'https://e.x/' + 'a'.repeat(500) })).status).toBe(400);
    expect(card(f)).toBeUndefined();
  });

  it('refused: another conversation, no identity, a delegate', () => {
    const f = fixture();
    expect(httpError(() => f.api.questionsFlag({ from: 'x', projectId: 'p1', sessionId: 'y', reason: 'r' })).body).toMatchObject({ error: 'own_conversation_only' });
    expect(httpError(() => f.api.questionsFlag({ reason: 'r' })).status).toBe(403);
    const d = httpError(() => f.api.questionsFlag({ from: 'x', delegateId: 'd1', reason: 'r' }));
    expect(d.status).toBe(403);
    expect(d.body).toMatchObject({ error: 'delegate_no_questions' });
    expect(String(d.body.message)).toContain('NEEDS HUMAN');
    expect(f.manager.listPendingQuestions()).toEqual([]);
  });

  it('the Bot: refused in a turn the owner did not start', () => {
    const f = fixture();
    const s = f.manager.bot().update({ enabled: true });
    const r = httpError(() => f.api.questionsFlag({ from: s.sessionId!, reason: 'Approve the invoice' }));
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ error: 'bot_use_message_owner' });
    expect(f.manager.listPendingQuestions()).toEqual([]);
  });

  it('under autopilot it still flags (ask_user only records)', () => {
    const f = fixture();
    f.manager.setAutopilot('p1', 'x', { count: 3 });
    expect(flag(f).status).toBe('flagged');
    expect(items(card(f))[0]).toMatchObject({ kind: 'attention' });
  });

  it('inside a hidden agent turn: the turn is shown to the owner', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const f = fixture([], { gate: () => held });
    f.manager.deliverMcpMessage('p1', 'x', 'check the deploy', { from: 'y', interactive: false });
    await until(() => f.calls.length === 1);
    flag(f, { action: 'review' });
    release();
    await until(() => turnsDone(f) === 1);
    const done = kinds(f, 'session_done')[0].data;
    expect(done.forOwner).toBe(true);
    expect(done.ownerHidden).toBeUndefined();
  });
});

describe('what clears it', () => {
  it('any owner message clears every flag and leaves a real question open', async () => {
    const f = fixture();
    const asked = askOne(f);
    const out = flag(f);
    await ownerSays(f, 'done, I signed in');
    expect(items(card(f))).toEqual(asked.questions);
    const ev = kinds(f, 'question').at(-1)!.data;
    expect(ev).toMatchObject({ remainder: true, closedIds: [out.id], by: 'turn', at: out.at });
    expect(card(f)!.at).toBe(out.at);
  });

  it('an owner message to a flag-only conversation closes the whole batch (question_answered)', async () => {
    const f = fixture();
    const out = flag(f);
    await ownerSays(f, 'ok');
    expect(card(f)).toBeUndefined();
    expect(kinds(f, 'question_answered')[0].data).toMatchObject({ at: out.at, by: 'turn' });
  });

  it('the owner\'s answer to the question closes the question and the flag together', async () => {
    const f = fixture();
    askOne(f);
    flag(f);
    await ownerSays(f, 'Yes');
    expect(card(f)).toBeUndefined();
  });

  it('a human steer clears it too', async () => {
    const f = fixture();
    flag(f);
    const m = f.manager as unknown as { pools: () => unknown[] };
    m.pools = () => [{ injectMessage: async () => true }];
    expect(await f.manager.steerSession('p1', 'x', 'signed in now')).toBe(true);
    expect(card(f)).toBeUndefined();
    expect(kinds(f, 'question_answered')[0].data).toMatchObject({ by: 'steer' });
  });

  it('agent, cron and relay turns never clear it, and are not told about it as a question', async () => {
    const f = fixture();
    const out = flag(f);
    f.manager.deliverMcpMessage('p1', 'x', 'ok', { from: 'y', interactive: false });
    await until(() => turnsDone(f) === 1);
    f.manager.enqueue('p1', { sessionId: 'x', text: 'ok', sender: { kind: 'automation', jobId: 'j1' } as never });
    await until(() => turnsDone(f) === 2);
    f.manager.enqueue('p1', { sessionId: 'x', text: 'ok', sender: { kind: 'conversation', projectId: 'p1', sessionId: 'y' } });
    await until(() => turnsDone(f) === 3);
    expect(items(card(f))).toEqual([{ id: out.id, question: REASON, options: [], kind: 'attention' }]);
    for (const c of f.calls) expect(c.prompt).not.toContain('Open question to the owner');
  });

  it('the open-question line names only the real questions', async () => {
    const f = fixture();
    askOne(f);
    flag(f);
    f.manager.deliverMcpMessage('p1', 'x', 'status?', { from: 'y', interactive: false });
    await until(() => turnsDone(f) === 1);
    expect(f.calls[0].prompt).toContain('Proceed with the migration?');
    expect(f.calls[0].prompt).not.toContain(REASON);
  });

  it('<<<RESOLVED>>> closes the questions open at turn start but never the flag', async () => {
    const f = fixture([{ status: 'completed', resultText: 'Settled.\n<<<RESOLVED>>>' }]);
    askOne(f);
    const out = flag(f);
    f.manager.deliverMcpMessage('p1', 'x', 'the owner decided yes in the docs', { from: 'y', interactive: false });
    await until(() => turnsDone(f) === 1);
    expect(items(card(f)).map((x) => x.id)).toEqual([out.id]);
  });

  it('the agent\'s own dismiss_question clears it, with the owner\'s line', () => {
    const f = fixture();
    const out = flag(f);
    const r = f.api.questionsClose({ from: 'x', at: out.at, ids: [out.id], action: 'dismiss', reason: 'Signed in elsewhere' }) as { status: string };
    expect(r.status).toBe('dismissed');
    expect(card(f)).toBeUndefined();
    expect(kinds(f, 'question_agent_action').at(-1)!.data).toMatchObject({ action: 'dismissed', text: 'Question dismissed by Asker: Signed in elsewhere' });
  });

  it('the owner\'s Done (POST /api/questions/dismiss with ids) closes only that item', () => {
    const f = fixture();
    const asked = askOne(f);
    const out = flag(f);
    expect(f.api.dismissQuestion({ projectId: 'p1', sessionId: 'x', at: out.at, ids: [out.id] })).toEqual({ dismissed: true });
    expect(items(card(f))).toEqual(asked.questions);
    expect(kinds(f, 'question').at(-1)!.data).toMatchObject({ remainder: true, dismissed: [REASON], closedIds: [out.id], by: 'owner' });
    // The last item: the whole card goes, as a plain dismiss.
    const rest = card(f)!;
    expect(f.api.dismissQuestion({ projectId: 'p1', sessionId: 'x', at: rest.at, ids: [rest.id] })).toEqual({ dismissed: true });
    expect(card(f)).toBeUndefined();
    expect(kinds(f, 'question_dismissed')).toHaveLength(1);
  });
});

describe('the question-only tools refuse a flag', () => {
  it('edit_question is refused with a clear message', () => {
    const f = fixture();
    const out = flag(f);
    const r = httpError(() => f.api.questionsEdit({ from: 'x', at: out.at, id: out.id, question: 'changed', reason: 'r' }));
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ error: 'attention_not_editable' });
    expect(String(r.body.message)).toContain('flag_needs_me');
    expect(items(card(f))[0].question).toBe(REASON);
  });

  it('answer_question: a named flag is refused; a whole-card answer closes only the questions', () => {
    const f = fixture();
    askOne(f);
    const out = flag(f);
    expect(httpError(() => f.api.questionsClose({ from: 'x', at: out.at, ids: [out.id], action: 'answer', answer: 'yes' })).body).toMatchObject({ error: 'attention_not_answerable' });
    f.api.questionsClose({ from: 'x', at: out.at, action: 'answer', answer: 'yes' });
    expect(items(card(f)).map((x) => x.id)).toEqual([out.id]);
    expect(httpError(() => f.api.questionsClose({ from: 'x', at: out.at, action: 'answer', answer: 'yes' })).body).toMatchObject({ error: 'attention_not_answerable' });
  });
});

describe('it counts where a question counts', () => {
  it('the bell, the Bot overview and the limit-resume hold see it', () => {
    const f = fixture();
    flag(f);
    expect(f.manager.listPendingQuestions()).toHaveLength(1);
    const overview = f.manager.botOverview() as { needsYou: { kind: string; text: string }[] };
    expect(overview.needsYou.some((n) => n.kind === 'question' && n.text === REASON)).toBe(true);
  });

  it('noticeFor words a flag event, and a plain question stays as it was', () => {
    expect(noticeFor('question', { projectId: 'p', sessionId: 's', at: 't', question: 'Do it', kind: 'attention' })).toMatchObject({ tier: 'urgent', category: 'needs_you', body: 'Needs you: Do it' });
    expect(noticeFor('question', { projectId: 'p', sessionId: 's', at: 't', question: 'Ship?', latest: 'Do it', latestKind: 'attention' })!.body).toBe('Needs you: Do it');
    expect(noticeFor('question', { projectId: 'p', sessionId: 's', at: 't', question: 'Ship?' })!.body).toBe('Ship?');
  });
});
