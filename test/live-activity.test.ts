import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveActivities, askContent, type LiveActivityEvent, type LiveActivityFacts, type TurnContent } from '../server/live-activity.js';
import type { ApnsEnv } from '../server/apns.js';

const TOKEN = 'ab'.repeat(40);
const ref = { projectId: 'p1', sessionId: 's1' };
const AT = '2026-12-29T02:00:00.000Z';

interface Sent { token: string; env: ApnsEnv; priority: 5 | 10; event: string; content: TurnContent; dismissal?: number; stale?: number }

function setup(opts: { gap?: number; reply?: { status: number; reason?: string }; facts?: LiveActivityFacts } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'x056-la-'));
  let clock = 1_000_000_000_000;
  const sent: Sent[] = [];
  const la = new LiveActivities(dir, async (token, env, payload, priority) => {
    const aps = payload.aps as Record<string, unknown>;
    sent.push({ token, env, priority, event: aps.event as string, content: structuredClone(aps['content-state']) as TurnContent, dismissal: aps['dismissal-date'] as number | undefined, stale: aps['stale-date'] as number | undefined });
    return opts.reply ?? { status: 200 };
  }, () => clock, opts.gap ?? 0, opts.facts);
  return { dir, la, sent, now: () => clock, tick: (ms: number) => { clock += ms; } };
}

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); vi.useRealTimers(); });

describe('Live Activities', () => {
  it('follows a turn: started, its steps, then the end, and forgets it', async () => {
    const { dir, la, sent } = setup(); dirs.push(dir);
    la.register({ token: TOKEN, env: 'production', ...ref });
    la.observe('session_started', { ...ref });
    la.observe('activity', { ...ref, status: 'start', label: 'Running: npm test', toolUseId: 't1' });
    la.observe('activity', { ...ref, status: 'start', label: 'Agent: explorer', toolUseId: 'x', parentToolUseId: 't0' });
    la.observe('activity', { ...ref, status: 'done', toolUseId: 't1' });
    la.observe('session_done', { ...ref, status: 'completed' });
    await Promise.resolve();
    expect(sent.map((s) => [s.event, s.priority])).toEqual([['update', 10], ['update', 5], ['update', 5], ['end', 10]]);
    expect(sent[1].content).toMatchObject({ status: 'running', steps: 1, activity: 'Running: npm test' });
    // A subagent's own tools are not this turn's steps.
    expect(sent[2].content.steps).toBe(1);
    const end = sent[3];
    expect(end.content).toMatchObject({ status: 'done', steps: 1 });
    expect(end.content.endedAt).toBeGreaterThan(0);
    expect(end.content.activity).toBeUndefined();
    expect(end.dismissal).toBe(end.content.endedAt! + 20 * 60);
    expect(la.list()).toEqual([]);
    expect(JSON.parse(readFileSync(join(dir, 'push', 'live-activities.json'), 'utf8'))).toEqual([]);
  });

  it('keeps a question up after the turn, until it is answered', () => {
    const { dir, la, sent } = setup(); dirs.push(dir);
    la.register({ token: TOKEN, env: 'production', ...ref });
    la.observe('session_started', { ...ref });
    la.observe('question', { ...ref, question: 'Ship it?', options: ['Yes', 'Not yet'], at: AT });
    la.observe('session_done', { ...ref, status: 'completed', completionPending: true });
    expect(sent.at(-1)).toMatchObject({ event: 'update', priority: 10, content: { status: 'waiting', detail: 'Ship it?', options: ['Yes', 'Not yet'], questionAt: AT } });
    // It can wait for hours: that is not a dead link.
    expect(sent.at(-1)!.stale).toBeUndefined();
    la.observe('question_answered', { ...ref, at: AT, by: 'turn' });
    expect(sent.at(-1)!.content).toMatchObject({ status: 'running', activity: 'Answer sent' });
    for (const k of ['options', 'questionAt', 'detail', 'endedAt'] as const) expect(sent.at(-1)!.content[k]).toBeUndefined();
    la.observe('session_started', { ...ref });
    la.observe('session_done', { ...ref, status: 'completed', resultText: 'Shipped.' });
    expect(sent.at(-1)).toMatchObject({ event: 'end', content: { status: 'done', detail: 'Shipped.' } });
  });

  it('ends a failed turn with its reason and shows a question as waiting', () => {
    const { dir, la, sent } = setup(); dirs.push(dir);
    la.register({ token: TOKEN, env: 'sandbox', ...ref });
    la.observe('question', { ...ref, question: 'Which page should we publish?' });
    expect(sent[0]).toMatchObject({ priority: 10, content: { status: 'waiting', detail: 'Which page should we publish?' } });
    la.observe('session_done', { ...ref, status: 'failed', reason: 'Every account is at its limit' });
    expect(sent[1]).toMatchObject({ event: 'end', env: 'sandbox', content: { status: 'failed', detail: 'Every account is at its limit' } });
  });

  it('stays up between autopilot steps and ends when the run does', () => {
    const { dir, la, sent } = setup(); dirs.push(dir);
    la.observe('autopilot', { ...ref, active: true, remaining: 4, count: 5 });
    la.register({ token: TOKEN, env: 'production', ...ref, content: { steps: 3, startedAt: 999 } });
    la.observe('session_started', { ...ref });
    expect(sent[0].content).toMatchObject({ status: 'running', steps: 3, startedAt: 999, autopilotLeft: 4, autopilotCount: 5 });
    la.observe('session_done', { ...ref, status: 'completed' });
    expect(sent.at(-1)).toMatchObject({ event: 'update', content: { status: 'running', activity: 'Next step in a moment' } });
    la.observe('autopilot', { ...ref, active: true, remaining: 3, count: 5 });
    la.observe('session_started', { ...ref });
    la.observe('session_done', { ...ref, status: 'completed' });
    // The reply said it was done: autopilot disarms with no turn running.
    la.observe('autopilot', { ...ref, active: false, remaining: 0, reason: 'done' });
    expect(sent.at(-1)).toMatchObject({ event: 'end', content: { status: 'done' } });
    expect(sent.filter((s) => s.event === 'end')).toHaveLength(1);
    expect(la.list()).toEqual([]);
  });

  it('holds step updates to one per gap, sending the latest when it passes', () => {
    vi.useFakeTimers();
    const { dir, la, sent, tick } = setup({ gap: 8000 }); dirs.push(dir);
    la.register({ token: TOKEN, env: 'production', ...ref });
    la.observe('session_started', { ...ref });
    for (const n of [1, 2, 3]) la.observe('activity', { ...ref, status: 'start', label: `Step ${n}`, toolUseId: `t${n}` });
    expect(sent).toHaveLength(1);
    tick(8000);
    vi.advanceTimersByTime(8000);
    expect(sent).toHaveLength(2);
    expect(sent[1].content).toMatchObject({ steps: 3, activity: 'Step 3' });
    // An end is never held back.
    la.observe('session_done', { ...ref, status: 'stopped' });
    expect(sent.at(-1)).toMatchObject({ event: 'end', content: { status: 'stopped' } });
  });

  it('forgets an activity APNs says is gone, and refuses a bad token', async () => {
    const { dir, la } = setup({ reply: { status: 410 } }); dirs.push(dir);
    expect(() => la.register({ token: 'nope', env: 'production', ...ref })).toThrow('invalid activity token');
    la.register({ token: TOKEN, env: 'production', ...ref });
    la.observe('session_started', { ...ref });
    await new Promise((r) => setImmediate(r));
    expect(la.list()).toEqual([]);
  });

  it('survives a restart', () => {
    const { dir, la } = setup(); dirs.push(dir);
    la.register({ token: TOKEN, env: 'production', ...ref, content: { steps: 2, activity: 'Reading a.ts' } });
    const again = new LiveActivities(dir, async () => ({ status: 200 }), () => 1_000_000_000_000 + 60_000);
    expect(again.list()).toEqual([expect.objectContaining({ ...ref, content: expect.objectContaining({ steps: 2, activity: 'Reading a.ts' }) })]);
  });

  it('is not done while the agents the turn launched still work, then says what the reply said', () => {
    const { dir, la, sent, tick } = setup(); dirs.push(dir);
    la.register({ token: TOKEN, env: 'production', ...ref });
    la.observe('session_started', { ...ref });
    la.observe('background_state', { ...ref, active: true, agents: 2 });
    expect(sent.at(-1)!.content).toMatchObject({ status: 'running', agents: 2 });
    la.observe('session_done', { ...ref, status: 'completed', completionPending: true, resultText: 'I launched two agents.' });
    expect(sent.at(-1)).toMatchObject({ event: 'update', content: { status: 'running', activity: '2 agents still working' } });
    la.observe('background_state', { ...ref, active: true, agents: 1 });
    expect(sent.at(-1)!.content).toMatchObject({ agents: 1, activity: '1 agent still working' });
    la.observe('background_state', { ...ref, active: true, agents: 0 });
    expect(sent.at(-1)!.content.activity).toBe('Wrapping up');
    tick(60_000);
    la.observe('conversation_settled', { ...ref, status: 'completed', completionPending: false, resultText: '## Done\n\nBoth reviews passed, and **nothing** is left to fix.' });
    expect(sent.at(-1)).toMatchObject({ event: 'end', content: { status: 'done', detail: 'Both reviews passed, and nothing is left to fix.' } });
    expect(sent.at(-1)!.content.agents).toBeUndefined();
    expect(la.list()).toEqual([]);
  });

  it('says nothing while a plain turn settles, and never quotes a reply meant for an agent', () => {
    const { dir, la, sent } = setup(); dirs.push(dir);
    la.register({ token: TOKEN, env: 'production', ...ref });
    la.observe('session_started', { ...ref });
    const n = sent.length;
    la.observe('session_done', { ...ref, status: 'completed', completionPending: true, ownerHidden: true, resultText: 'For the other chat.' });
    expect(sent).toHaveLength(n);
    la.observe('conversation_settled', { ...ref, status: 'completed', ownerHidden: true, resultText: 'For the other chat.' });
    expect(sent.at(-1)).toMatchObject({ event: 'end', content: { status: 'done' } });
    expect(sent.at(-1)!.content.detail).toBeUndefined();
  });

  it('goes on through a recap, keeping its clock and steps', () => {
    const { dir, la, sent, tick } = setup(); dirs.push(dir);
    la.register({ token: TOKEN, env: 'production', ...ref, content: { steps: 4, startedAt: 999 } });
    la.observe('session_done', { ...ref, status: 'completed', completionPending: true });
    la.observe('conversation_settled', { ...ref, status: 'completed', recap: true, notificationSuppressed: true });
    expect(sent.at(-1)).toMatchObject({ event: 'update', content: { activity: 'Writing a summary' } });
    tick(5000);
    la.observe('session_started', { ...ref, sender: { kind: 'recap' } });
    expect(sent.at(-1)!.content).toMatchObject({ steps: 4, startedAt: 999 });
    // The owner's own next message is new work.
    la.observe('session_started', { ...ref });
    expect(sent.at(-1)!.content).toMatchObject({ steps: 0, startedAt: 1_000_000_005 });
  });

  it('shows the task list and follows it', () => {
    let tasks: ReturnType<NonNullable<LiveActivityFacts['tasks']>> = { done: 2, total: 7, now: 'Fix the question card' };
    const { dir, la, sent } = setup({ facts: { tasks: () => tasks } }); dirs.push(dir);
    la.register({ token: TOKEN, env: 'production', ...ref });
    expect(sent[0].content).toMatchObject({ tasksDone: 2, tasksTotal: 7, task: 'Fix the question card' });
    la.observe('session_started', { ...ref });
    expect(sent.at(-1)!.content).toMatchObject({ tasksDone: 2, tasksTotal: 7 });
    const n = sent.length;
    la.observe('tasks_changed', { ...ref });
    expect(sent).toHaveLength(n); // nothing it shows changed
    tasks = { done: 3, total: 7 };
    la.observe('tasks_changed', { ...ref });
    expect(sent.at(-1)!.content).toMatchObject({ tasksDone: 3, tasksTotal: 7 });
    expect(sent.at(-1)!.content.task).toBeUndefined();
    tasks = { done: 0, total: 0 };
    la.observe('tasks_changed', { ...ref });
    expect(sent.at(-1)!.content.tasksTotal).toBeUndefined();
  });

  it('counts down a usage limit, and gives up on one that is far off or never resumes', () => {
    const { dir, la, sent, now, tick } = setup(); dirs.push(dir);
    const park = (at: number, over = {}) => la.observe('session_done', { ...ref, status: 'parked', autoResume: { at, until: at, estimated: false, kind: 'continue', ...over } });
    la.register({ token: TOKEN, env: 'production', ...ref });
    la.observe('session_started', { ...ref });
    park(now() + 3600_000);
    const at = Math.floor(now() / 1000) + 3600;
    expect(sent.at(-1)).toMatchObject({ event: 'update', stale: at + 900, content: { status: 'paused', resumesAt: at, activity: 'Paused by a usage limit' } });
    // Autopilot reports its own pause right after; the countdown stays.
    la.observe('autopilot', { ...ref, active: false, reason: 'parked', autoResume: true });
    expect(sent.at(-1)).toMatchObject({ event: 'update', content: { status: 'paused' } });
    la.observe('limit_resume', { ...ref, state: 'fired' });
    la.observe('session_started', { ...ref, sender: { kind: 'limit_resume' } });
    expect(sent.at(-1)!.content.status).toBe('running');
    expect(sent.at(-1)!.content.resumesAt).toBeUndefined();
    park(now() + 3600_000);
    tick(3600_000 + 16 * 60_000);
    la.sweep();
    expect(sent.at(-1)).toMatchObject({ event: 'end', content: { status: 'failed' } });

    la.register({ token: TOKEN, env: 'production', ...ref });
    park(now() + 3 * 24 * 3600_000);
    expect(sent.at(-1)).toMatchObject({ event: 'end', content: { status: 'failed' } });
    la.register({ token: TOKEN, env: 'production', ...ref });
    park(now() + 3600_000, { estimated: true });
    expect(sent.at(-1)).toMatchObject({ event: 'end', content: { status: 'failed' } });
  });

  it('works on behind something only the owner can do, and ends when that is marked done', () => {
    const { dir, la, sent } = setup(); dirs.push(dir);
    la.register({ token: TOKEN, env: 'production', ...ref });
    la.observe('session_started', { ...ref });
    la.observe('question', { ...ref, question: 'Sign in to Apple again', kind: 'attention', options: [], at: AT });
    expect(sent.at(-1)!.content).toMatchObject({ status: 'waiting', flag: true });
    la.observe('activity', { ...ref, status: 'start', label: 'Running: npm test' });
    expect(sent.at(-1)!.content).toMatchObject({ status: 'waiting', steps: 1, detail: 'Sign in to Apple again' });
    la.observe('session_done', { ...ref, status: 'completed', completionPending: true, resultText: 'Everything else is ready.' });
    la.observe('question_answered', { ...ref, at: AT, by: 'owner' });
    expect(sent.at(-1)).toMatchObject({ event: 'end', content: { status: 'done', detail: 'Everything else is ready.' } });
  });

  it('shows a card still open from before once the turn is over', () => {
    const { dir, la, sent } = setup({ facts: { question: () => ({ question: 'Which page?', options: ['Main page', 'Campaign page'], at: AT }) } }); dirs.push(dir);
    la.register({ token: TOKEN, env: 'production', ...ref });
    la.observe('session_started', { ...ref });
    expect(sent.at(-1)!.content.status).toBe('running');
    la.observe('session_done', { ...ref, status: 'completed', completionPending: true });
    expect(sent.at(-1)!.content).toMatchObject({ status: 'waiting', options: ['Main page', 'Campaign page'] });
  });

  it('offers buttons only for one question that can be read whole', () => {
    const q = { question: 'Ship it?', at: AT };
    expect(askContent({ ...q, options: ['Yes', 'No'] }).options).toEqual(['Yes', 'No']);
    expect(askContent({ ...q, options: ['Yes', 'Keep the hold until the source owner confirms'] }).options).toBeUndefined();
    expect(askContent({ ...q, options: ['A', 'B', 'C', 'D'] }).options).toBeUndefined();
    // Three share the width that two have, so each must be shorter.
    expect(askContent({ ...q, options: ['Campaign page', 'Main page'] }).options).toHaveLength(2);
    expect(askContent({ ...q, options: ['Campaign page', 'Main page', 'Neither'] }).options).toBeUndefined();
    expect(askContent({ ...q, options: [] }).options).toBeUndefined();
    expect(askContent({ ...q, question: 'The registry reads need a wider scope than the one you approved on Monday. May I use it?', options: ['Yes', 'No'] }).options).toBeUndefined();
    expect(askContent({ question: 'Ship it?', options: ['Yes', 'No'] }).options).toBeUndefined(); // no card to name
    expect(askContent({ ...q, questions: [{ question: 'One?', options: ['Yes', 'No'] }, { question: 'Two?' }] })).toMatchObject({ detail: 'One? (+1 more)', options: undefined });
  });

  it('is registered by id before its token comes, and keeps what it shows', () => {
    const events: LiveActivityEvent[] = [];
    const { dir, la, sent } = setup({ facts: { publish: (e) => events.push(e) } }); dirs.push(dir);
    const id = 'A1B2C3D4-0000-4000-8000-000000000001';
    expect(() => la.register({ env: 'production', ...ref })).toThrow('invalid activity token');
    la.register({ id, env: 'production', ...ref });
    la.observe('session_started', { ...ref });
    la.observe('activity', { ...ref, status: 'start', label: 'Running: npm test' });
    // No token yet: the open app is told, no push goes out.
    expect(sent).toEqual([]);
    expect(events.at(-1)).toMatchObject({ activityId: id, ended: false, content: { steps: 1, activity: 'Running: npm test' } });
    la.register({ id, token: TOKEN, env: 'production', ...ref, content: { steps: 0 } });
    expect(sent.at(-1)!.content).toMatchObject({ steps: 1, activity: 'Running: npm test' });
    expect(la.list()).toHaveLength(1);
    la.observe('session_done', { ...ref, status: 'completed' });
    expect(events.at(-1)).toMatchObject({ activityId: id, ended: true, dismissAt: 1_000_000_000 + 20 * 60 });
    la.register({ id, env: 'production', ...ref });
    la.unregister({ id });
    expect(la.list()).toEqual([]);
  });

  it('ends what has nothing behind it any more, seen twice', () => {
    let working = true;
    const { dir, la, sent, now } = setup({ facts: { working: () => working } }); dirs.push(dir);
    la.register({ token: TOKEN, env: 'production', ...ref });
    la.sweep(); la.sweep();
    expect(la.list()).toHaveLength(1);
    working = false;
    la.sweep();
    expect(la.list()).toHaveLength(1);
    la.sweep();
    expect(sent.at(-1)).toMatchObject({ event: 'end', content: { status: 'done' } });

    // Left over from before a restart: the work died with the old process.
    la.register({ token: TOKEN, env: 'production', ...ref });
    const after: Record<string, any>[] = [];
    const again = new LiveActivities(dir, async (_t, _e, p) => { after.push(p.aps as Record<string, any>); return { status: 200 }; }, now, 0, { working: () => false });
    again.sweep(); again.sweep();
    expect(after.at(-1)).toMatchObject({ event: 'end', 'content-state': { status: 'stopped', detail: 'Interrupted when the gateway restarted' } });
    // One waiting for an answer is still waiting.
    la.register({ token: TOKEN, env: 'production', ...ref });
    la.observe('question', { ...ref, question: 'Ship it?', at: AT });
    const third = new LiveActivities(dir, async () => ({ status: 200 }), now, 0, { working: () => false });
    third.sweep(); third.sweep();
    expect(third.list()).toHaveLength(1);
  });

  // The iOS tests decode and draw the same contents (ios/X056Tests).
  const table = JSON.parse(readFileSync(new URL('./fixtures/live-activity-table.json', import.meta.url), 'utf8')) as {
    cases: { name: string; tasks?: { done: number; total: number; now?: string }; events: [string, Record<string, unknown>][]; content: TurnContent }[];
  };
  it.each(table.cases)('sends the phone $name', ({ tasks, events, content }) => {
    const { dir, la, sent } = setup({ facts: { tasks: () => tasks ?? null } }); dirs.push(dir);
    la.register({ token: TOKEN, env: 'production', ...ref });
    for (const [kind, data] of events) la.observe(kind, { ...ref, ...data });
    expect(JSON.parse(JSON.stringify(sent.at(-1)!.content))).toEqual(content);
    // Apple takes 4 KB for the whole push.
    expect(JSON.stringify(sent.at(-1)!.content).length).toBeLessThan(1500);
  });
});
