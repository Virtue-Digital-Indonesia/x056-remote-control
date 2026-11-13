import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AccountRegistry } from '../src/accounts.js';
import { SessionManager } from '../server/manager.js';
import { createWorktree, gitRootProblem, inspectWorktree, planWorktree, removeWorktree, safeRef, slugOf, worktreeInside, WorktreeError } from '../server/worktree.js';
import { claudeProjectDirName } from '../src/claude-transcript.js';

/** Per-conversation git worktrees, against real temporary repositories. */
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_NOSYSTEM: '1', HOME: tmpdir() };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

function repo() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'x056-wt-'))); dirs.push(base);
  const r = join(base, 'repo'); mkdirSync(r);
  git(r, 'init', '-q', '-b', 'main');
  writeFileSync(join(r, 'a.txt'), 'one\n'); git(r, 'add', '-A'); git(r, 'commit', '-q', '-m', 'init');
  return { base, r };
}
const SID = '1b2c3d4e-0000-4000-8000-000000000001';

describe('worktree module', () => {
  it('creates a worktree on a new branch from HEAD, ignored through .git/info/exclude only', async () => {
    const { r } = repo();
    const head = git(r, 'rev-parse', 'HEAD');
    const planned = planWorktree(r, SID, 'Fix the billing bug');
    expect(planned.path).toBe(join(r, '.claude', 'worktrees', 'rc-1b2c3d4e'));
    expect(planned.branch).toBe('rc/fix-the-billing-bug-1b2c3d4e');
    const made = await createWorktree(r, planned);
    expect(made.baseRef).toBe(head);
    expect(existsSync(join(made.path, '.git'))).toBe(true);
    expect(git(made.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(planned.branch);
    expect(git(made.path, 'rev-parse', 'HEAD')).toBe(head);
    expect(readFileSync(join(r, '.git', 'info', 'exclude'), 'utf8')).toContain('.claude/worktrees/');
    expect(existsSync(join(r, '.gitignore'))).toBe(false);
    expect(git(r, 'status', '--porcelain')).toBe(''); // the main checkout is untouched and clean
    // A second call is idempotent, and the exclude line is not repeated.
    expect(await createWorktree(r, planned)).toEqual(planned);
    expect(readFileSync(join(r, '.git', 'info', 'exclude'), 'utf8').match(/\.claude\/worktrees\//g)).toHaveLength(1);
  });

  it('does not duplicate an exclude that .gitignore already provides', async () => {
    const { r } = repo();
    writeFileSync(join(r, '.gitignore'), '.claude/worktrees/\n');
    git(r, 'add', '-A'); git(r, 'commit', '-q', '-m', 'ignore');
    await createWorktree(r, planAt(r, 'x'));
    expect(readFileSync(join(r, '.git', 'info', 'exclude'), 'utf8')).not.toContain('.claude/worktrees/');
  });

  it('a retry after a half-made attempt reuses the branch', async () => {
    const { r } = repo();
    const planned = planWorktree(r, SID, 'retry');
    git(r, 'branch', planned.branch); // the branch survived a failed first attempt
    const made = await createWorktree(r, planned);
    expect(git(made.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(planned.branch);
  });

  it('refuses a directory that is not a git repository, and a linked worktree', async () => {
    const { base, r } = repo();
    const plain = join(base, 'plain'); mkdirSync(plain);
    await expect(createWorktree(plain, planWorktree(plain, SID, 't'))).rejects.toThrow(/not a git repository/);
    expect(gitRootProblem(plain)).toMatch(/not a git repository/);
    const made = await createWorktree(r, planWorktree(r, SID, 't'));
    await expect(createWorktree(made.path, planWorktree(made.path, '2b2c3d4e-0000', 't'))).rejects.toThrow(/linked worktree/);
    expect(existsSync(join(plain, '.claude'))).toBe(false);
  });

  it('is injection-safe: names with spaces, quotes, shell characters and leading dashes', async () => {
    const { r } = repo();
    for (const title of ['--force -b evil', 'a b "c" \'d\'', '$(touch /tmp/x056-pwned) `id`; rm -rf /', '-x --orphan', '../../escape', '', '日本語']) {
      const p = planAt(r, title);
      expect(p.branch).toMatch(/^rc\/[a-z0-9-]+-[a-z0-9]{8}$/);
      expect(p.branch).not.toMatch(/--|\/-|-$/);
      expect(p.path.startsWith(join(r, '.claude', 'worktrees') + '/rc-')).toBe(true);
      const made = await createWorktree(r, p);
      expect(git(made.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(p.branch);
    }
    expect(existsSync('/tmp/x056-pwned')).toBe(false);
    expect(slugOf('--force')).toBe('force');
    expect(() => safeRef('--upload-pack=evil')).toThrow(WorktreeError);
    expect(() => safeRef('HEAD; id')).toThrow(WorktreeError);
    expect(() => safeRef('a..b')).toThrow(WorktreeError);
    expect(safeRef('HEAD')).toBe('HEAD');
    expect(safeRef('release/1.2~1')).toBe('release/1.2~1');
    await expect(createWorktree(r, { ...planAt(r, 'bad'), baseRef: 'no-such-ref' })).rejects.toThrow(/not a commit/);
  });

  it('a stored path outside the project is never used', () => {
    expect(worktreeInside('/w/repo', { path: '/w/repo/.claude/worktrees/rc-1' })).toBe(true);
    expect(worktreeInside('/w/repo', { path: '/w/other/rc-1' })).toBe(false);
    expect(worktreeInside('/w/repo', { path: '/w/repo/../etc' })).toBe(false);
    expect(worktreeInside('/w/repo', { path: '/w/repo-evil/x' })).toBe(false);
    expect(worktreeInside('/w/repo', undefined)).toBe(false);
  });

  it('inspect and remove: clean, dirty, unmerged', async () => {
    const { r } = repo();
    const wt = await createWorktree(r, planWorktree(r, SID, 'life'));
    expect(await inspectWorktree(r, wt)).toMatchObject({ exists: true, clean: true, unmerged: [] });

    writeFileSync(join(wt.path, 'new.txt'), 'x');
    const dirty = await inspectWorktree(r, wt);
    expect(dirty.clean).toBe(false);
    expect(dirty.changes.join()).toContain('new.txt');
    await expect(removeWorktree(r, wt)).rejects.toThrow(/git worktree remove failed/); // never forced by default
    expect(existsSync(wt.path)).toBe(true);

    git(wt.path, 'add', '-A'); git(wt.path, 'commit', '-q', '-m', 'work on the branch');
    const unmerged = await inspectWorktree(r, wt);
    expect(unmerged.clean).toBe(true);
    expect(unmerged.unmerged).toHaveLength(1);
    expect(unmerged.unmerged[0]).toContain('work on the branch');
    // Another branch that holds the commit makes it merged.
    git(r, 'branch', 'keeper', wt.branch);
    expect((await inspectWorktree(r, wt)).unmerged).toEqual([]);

    writeFileSync(join(wt.path, 'scratch.txt'), 'y');
    await removeWorktree(r, wt, { force: true });
    expect(existsSync(wt.path)).toBe(false);
    expect(git(r, 'branch', '--list', wt.branch)).toContain(wt.branch); // the branch stays
    expect(await inspectWorktree(r, wt)).toMatchObject({ exists: false });
  });
});

let seq = 0;
function planAt(r: string, title: string) { return planWorktree(r, (10000000 + ++seq) + SID.slice(8), title); }

// ---- through the manager: which cwd a turn really runs in ----
interface Seen { sessionId: string; cwd: string; resume: boolean }
function managed(cwdOf: (base: string, r: string) => string = (_b, r) => r) {
  const { base, r } = repo();
  const stateDir = join(base, 'state'); mkdirSync(stateDir, { recursive: true });
  AccountRegistry.init(join(stateDir, 'accounts.json'), [{ name: 'a', configDir: join(base, 'cfg') }]);
  const cwd = cwdOf(base, r);
  writeFileSync(join(stateDir, 'projects.json'), JSON.stringify({ current: 'p1', projects: [{ id: 'p1', name: 'P', cwd, provider: 'claude', conversations: [], lastSessionId: '' }] }));
  const seen: Seen[] = [];
  const failWith: { error?: Error } = {};
  const runSessionFn = (async (o: Seen) => {
    seen.push({ sessionId: o.sessionId, cwd: o.cwd, resume: o.resume });
    if (failWith.error) throw failWith.error;
    return { status: 'completed', finalAccount: 'a', failovers: 0, resultText: 'ok' };
  }) as unknown as typeof import('../src/failover.js').runSession;
  const mgr = new SessionManager({ stateDir, workspaceRoot: base, runSessionFn });
  // Waits for the turn to be started and finished (polls: the suite runs in parallel, so a fixed sleep is flaky).
  const settle = async (seenCount: number) => {
    const t0 = Date.now();
    await new Promise((res) => setTimeout(res, 60));
    while (Date.now() - t0 < 10_000 && (seen.length < seenCount || mgr.listProjects().projects.some((p) => p.running))) await new Promise((res) => setTimeout(res, 40));
    await new Promise((res) => setTimeout(res, 60));
  };
  return { mgr, base, r: cwd, seen, settle, failWith };
}
const NEW = { provider: 'claude' as const, model: 'sonnet', effort: 'low', title: 'Billing fix', helpers: { team: false }, interactive: false };

describe('a conversation with its own worktree', () => {
  it('runs, and every later turn runs, in the worktree; others keep the project folder', async () => {
    const m = managed();
    const out = m.mgr.deliverMcpMessage('p1', undefined, 'start', { ...NEW, worktree: true });
    await m.settle(1);
    const conv = m.mgr.listConversations('p1').find((c) => c.sessionId === out.sessionId)!;
    expect(conv.worktree?.path).toBe(join(m.r, '.claude', 'worktrees', 'rc-' + out.sessionId.replace(/-/g, '').slice(0, 8)));
    expect(conv.worktree?.branch).toMatch(/^rc\/billing-fix-/);
    expect(existsSync(join(conv.worktree!.path, '.git'))).toBe(true);
    expect(m.seen.at(-1)).toMatchObject({ sessionId: out.sessionId, cwd: conv.worktree!.path, resume: false });
    expect(conv.worktree!.baseRef).toBe(git(m.r, 'rev-parse', 'HEAD'));

    // A later message resumes there (the CLI's transcript dir is keyed by this cwd).
    m.mgr.deliverMcpMessage('p1', out.sessionId, 'more', { interactive: false });
    await m.settle(2);
    expect(m.seen.at(-1)).toMatchObject({ sessionId: out.sessionId, cwd: conv.worktree!.path });
    expect(claudeProjectDirName(m.seen.at(-1)!.cwd)).not.toBe(claudeProjectDirName(m.r));

    // A plain conversation in the same project is unaffected.
    const plain = m.mgr.deliverMcpMessage('p1', undefined, 'plain', { ...NEW, title: 'Plain' });
    await m.settle(3);
    expect(m.seen.at(-1)).toMatchObject({ sessionId: plain.sessionId, cwd: m.r });
    expect(m.mgr.listConversations('p1').find((c) => c.sessionId === plain.sessionId)?.worktree).toBeUndefined();
    expect(git(m.r, 'status', '--porcelain')).toBe('');
  });

  it('refuses a project that is not a git repository before creating anything', () => {
    const m = managed((base) => { const d = join(base, 'plain'); mkdirSync(d); return d; });
    expect(() => m.mgr.deliverMcpMessage('p1', undefined, 'start', { ...NEW, worktree: true })).toThrow(/not a git repository/);
    expect(m.mgr.listConversations('p1')).toHaveLength(0);
    expect(m.seen).toHaveLength(0);
  });

  it('a git failure fails the turn with git\'s text, spawns nothing, and a retry makes the worktree', async () => {
    const m = managed();
    // A file where the worktrees directory must go makes `git worktree add` fail.
    mkdirSync(join(m.r, '.claude'));
    writeFileSync(join(m.r, '.claude', 'worktrees'), 'not a directory');
    const events: { kind: string; data: Record<string, unknown> }[] = [];
    m.mgr.subscribe((e) => events.push({ kind: e.kind, data: e.data as Record<string, unknown> }));
    const out = m.mgr.deliverMcpMessage('p1', undefined, 'start', { ...NEW, worktree: true });
    for (let i = 0; i < 250 && !events.some((e) => e.kind === 'session_error'); i++) await new Promise((res) => setTimeout(res, 40));
    expect(m.seen).toHaveLength(0);
    expect(String(events.find((e) => e.kind === 'session_error')?.data.message)).toMatch(/worktree/i);
    rmSync(join(m.r, '.claude', 'worktrees'));
    m.mgr.deliverMcpMessage('p1', out.sessionId, 'again', { interactive: false });
    await m.settle(1);
    const wt = m.mgr.listConversations('p1')[0].worktree!;
    expect(m.seen.at(-1)?.cwd).toBe(wt.path);
    expect(existsSync(join(wt.path, '.git'))).toBe(true);
  });

  it('removal: refused while dirty, discard is explicit, unmerged commits need confirmation, the branch stays', async () => {
    const m = managed();
    const out = m.mgr.deliverMcpMessage('p1', undefined, 'start', { ...NEW, worktree: true });
    await m.settle(1);
    const wt = m.mgr.listConversations('p1')[0].worktree!;
    writeFileSync(join(wt.path, 'dirty.txt'), 'x');
    await expect(m.mgr.removeConversationWorktree('p1', out.sessionId)).rejects.toThrow(/uncommitted/);
    git(wt.path, 'add', '-A'); git(wt.path, 'commit', '-q', '-m', 'only here');
    const st = await m.mgr.worktreeStatus('p1', out.sessionId);
    expect(st.unmerged[0]).toContain('only here');
    await expect(m.mgr.removeConversationWorktree('p1', out.sessionId)).rejects.toThrow(/no other branch/);
    expect(existsSync(wt.path)).toBe(true);
    await m.mgr.removeConversationWorktree('p1', out.sessionId, { confirmUnmerged: true });
    expect(existsSync(wt.path)).toBe(false);
    expect(git(m.r, 'branch', '--list', wt.branch)).toContain(wt.branch);
    expect(m.mgr.listConversations('p1')[0].worktree).toBeUndefined();
    // The conversation (and its transcript) stay: it simply uses the project folder again.
    m.mgr.deliverMcpMessage('p1', out.sessionId, 'after', { interactive: false });
    await m.settle(2);
    expect(m.seen.at(-1)?.cwd).toBe(m.r);
  });

  it('lists its worktrees for the storage sweeper, and the project row says whether it is git', async () => {
    const m = managed();
    m.mgr.deliverMcpMessage('p1', undefined, 'start', { ...NEW, worktree: true });
    await m.settle(1);
    const [w] = m.mgr.conversationWorktrees();
    expect(w).toMatchObject({ projectId: 'p1', path: m.mgr.listConversations('p1')[0].worktree!.path });
    expect(m.mgr.listProjects().projects[0]).toMatchObject({ isGit: true });
  });

  it('delegates of that conversation work in its worktree', async () => {
    const m = managed();
    const out = m.mgr.deliverMcpMessage('p1', undefined, 'start', { ...NEW, worktree: true });
    await m.settle(1);
    const wt = m.mgr.listConversations('p1')[0].worktree!;
    expect(m.mgr.conversationWorktree('p1', out.sessionId)?.path).toBe(wt.path);
  });
});

describe('send_message worktree parameter', () => {
  it('is an optional boolean, documented, and not one of the required choices', async () => {
    const tools = await import('../scripts/x056-mcp-tools.mjs');
    const send = tools.TOOLS.find((t: { name: string }) => t.name === 'send_message') as unknown as { inputSchema: { properties: Record<string, { type: string; description: string }>; required: string[] } };
    expect(send.inputSchema.properties.worktree.type).toBe('boolean');
    expect(send.inputSchema.properties.worktree.description).toMatch(/OWN/);
    expect(send.inputSchema.required).toEqual(['projectId', 'message']);
    expect(send.inputSchema.properties.title.description).toMatch(/REQUIRED/); // the guard's choices are unchanged
  });

  it('is forwarded for a new conversation only, and the guard does not ask for it', async () => {
    const tools = await import('../scripts/x056-mcp-tools.mjs');
    const bodies: Record<string, unknown>[] = [];
    const api = async (path: string, init?: RequestInit) => {
      if (path === '/api/conversations/send') { bodies.push(JSON.parse(String(init!.body))); return { mode: 'auto', sessionId: 's1', queued: false, messageId: 'm1' }; }
      return {};
    };
    const base = { projectId: 'p1', message: 'go', title: 'T', provider: 'claude', model: 'opus', effort: 'high', helpers: { team: false } };
    await tools.callToolResult(api, 'send_message', { ...base, worktree: true });
    await tools.callToolResult(api, 'send_message', { ...base });
    await tools.callToolResult(api, 'send_message', { projectId: 'p1', sessionId: 's9', message: 'again', worktree: true });
    expect(bodies[0].worktree).toBe(true);
    expect('worktree' in bodies[1]).toBe(false);
    expect('worktree' in bodies[2]).toBe(false);
  });
});
