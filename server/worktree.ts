import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

/**
 * Per-conversation git worktrees (2026-11-13).
 *
 * The gateway owns them (never the CLI's own `--worktree`, which moves the
 * cwd inside the CLI and would break transcript lookup, keyed by the cwd the
 * gateway passed). A conversation that asked for one carries
 * `worktree: {path, branch, baseRef, createdAt}` and every launch, resume and
 * transcript check uses `worktree.path` as its cwd.
 *
 * Every git call is `execFile` with an argument array (no shell), a 30 s
 * timeout, and asynchronous. Nothing here touches the user's working tree: no
 * checkout, reset, stash or clean in the main checkout.
 */
export interface ConversationWorktree { path: string; branch: string; baseRef: string; createdAt: number }

export const WORKTREE_DIR = '.claude/worktrees';
export const GIT_TIMEOUT_MS = 30_000;

export class WorktreeError extends Error {}

export type GitRunner = (args: string[], cwd: string) => Promise<{ stdout: string; code: number }>;

/** A real git run. A non-zero exit resolves (with `code`); a spawn failure or timeout rejects. */
export const runGit: GitRunner = (args, cwd) => new Promise((res, rej) => {
  execFile('git', args, { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } }, (err, stdout, stderr) => {
    if (!err) return res({ stdout, code: 0 });
    const e = err as NodeJS.ErrnoException & { killed?: boolean; code?: number | string };
    if (e.killed) return rej(new WorktreeError(`git ${args[0]} timed out after ${GIT_TIMEOUT_MS / 1000}s`));
    if (typeof e.code === 'number') return res({ stdout: `${stdout}${stderr}`, code: e.code });
    rej(new WorktreeError(`git could not run: ${e.message}`));
  });
});

/** `.git` is a directory: the root of a main checkout. A linked worktree or a submodule has a `.git` FILE. */
export function gitRootProblem(cwd: string): string | null {
  try {
    if (statSync(join(cwd, '.git')).isDirectory()) return null;
    return 'this directory is itself a linked worktree or submodule, not a main checkout: an isolated worktree needs the repository root';
  } catch {
    return 'not a git repository (an isolated worktree needs the repository root as the project folder)';
  }
}

/** Letters, digits and single hyphens only, so it can never start with '-' or carry a quote or space. */
export function slugOf(text: string): string {
  const s = String(text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24).replace(/-+$/, '');
  return s || 'chat';
}

export function planWorktree(projectCwd: string, sessionId: string, title: string, now = Date.now()): ConversationWorktree {
  const id8 = String(sessionId).replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase();
  if (id8.length < 8) throw new WorktreeError('unexpected conversation id');
  return { path: join(projectCwd, WORKTREE_DIR, 'rc-' + id8), branch: `rc/${slugOf(title)}-${id8}`, baseRef: 'HEAD', createdAt: now };
}

/** A worktree path from stored state is only ever used when it stays under its project. */
export function worktreeInside(projectCwd: string, wt: { path?: unknown } | undefined): wt is { path: string } {
  return !!wt && typeof wt.path === 'string' && wt.path.startsWith(resolve(projectCwd) + sep) && !wt.path.split(sep).includes('..');
}

const REF_OK = /^[A-Za-z0-9][A-Za-z0-9._\/@{}~^-]*$/;
export function safeRef(ref: string): string {
  if (!REF_OK.test(ref) || (ref.includes('..') && !/^[0-9a-f]{7,40}$/.test(ref))) throw new WorktreeError(`unsupported base ref: ${JSON.stringify(ref)}`);
  return ref;
}

function failure(what: string, r: { stdout: string }): WorktreeError {
  return new WorktreeError(`${what}: ${r.stdout.trim().split('\n').slice(-6).join(' | ') || 'git failed'}`);
}

/** Keep `.claude/worktrees/` out of status. `.git/info/exclude`, never .gitignore. */
async function ensureExcluded(git: GitRunner, repo: string): Promise<void> {
  const probe = await git(['check-ignore', '-q', '--', `${WORKTREE_DIR}/x`], repo);
  if (probe.code === 0) return;
  const gd = await git(['rev-parse', '--git-path', 'info/exclude'], repo);
  if (gd.code !== 0) throw failure('could not locate the repository exclude file', gd);
  const file = resolve(repo, gd.stdout.trim());
  mkdirSync(join(file, '..'), { recursive: true });
  const existing = existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (existing.split('\n').some((l) => l.trim() === `${WORKTREE_DIR}/`)) return;
  appendFileSync(file, `${existing && !existing.endsWith('\n') ? '\n' : ''}${WORKTREE_DIR}/\n`);
}

/**
 * Create (or find, when a retry follows a half-made one) the conversation's
 * worktree. Resolves the base to a commit first; the new branch is `rc/...`,
 * so it cannot clash with a user's. Returns the worktree with `baseRef`
 * pinned to the commit used.
 */
export async function createWorktree(repo: string, planned: ConversationWorktree, git: GitRunner = runGit): Promise<ConversationWorktree> {
  const problem = gitRootProblem(repo);
  if (problem) throw new WorktreeError(problem);
  if (existsSync(join(planned.path, '.git'))) return planned;
  const base = await git(['rev-parse', '--verify', '--quiet', '--end-of-options', safeRef(planned.baseRef) + '^{commit}'], repo);
  if (base.code !== 0) throw failure(`base ${planned.baseRef} is not a commit`, base);
  const sha = base.stdout.trim();
  await ensureExcluded(git, repo);
  mkdirSync(join(planned.path, '..'), { recursive: true });
  const exists = await git(['show-ref', '--verify', '--quiet', 'refs/heads/' + planned.branch], repo);
  const add = exists.code === 0
    ? await git(['worktree', 'add', '--', planned.path, planned.branch], repo)
    : await git(['worktree', 'add', '-b', planned.branch, '--', planned.path, sha], repo);
  if (add.code !== 0) throw failure('git worktree add failed', add);
  return { ...planned, baseRef: exists.code === 0 ? planned.baseRef : sha };
}

export interface WorktreeState { exists: boolean; clean: boolean; changes: string[]; unmerged: string[] }

/** Dirty files, and commits on the branch that no other branch, remote or tag holds (not `--all`: it counts the worktree's own HEAD, which is this branch). */
export async function inspectWorktree(repo: string, wt: ConversationWorktree, git: GitRunner = runGit): Promise<WorktreeState> {
  if (!existsSync(join(wt.path, '.git'))) return { exists: false, clean: true, changes: [], unmerged: [] };
  const st = await git(['status', '--porcelain'], wt.path);
  if (st.code !== 0) throw failure('git status failed', st);
  const changes = st.stdout.split('\n').filter(Boolean);
  const ref = 'refs/heads/' + wt.branch;
  const has = await git(['show-ref', '--verify', '--quiet', ref], repo);
  let unmerged: string[] = [];
  if (has.code === 0) {
    const log = await git(['log', '--format=%h %s', ref, '--not', `--exclude=${wt.branch}`, '--branches', '--remotes', '--tags'], repo);
    if (log.code !== 0) throw failure('git log failed', log);
    unmerged = log.stdout.split('\n').filter(Boolean);
  }
  return { exists: true, clean: changes.length === 0, changes, unmerged };
}

/** `git worktree remove`; the branch stays. `force` only when the owner asked to discard changes. */
export async function removeWorktree(repo: string, wt: ConversationWorktree, opts: { force?: boolean } = {}, git: GitRunner = runGit): Promise<void> {
  if (!existsSync(join(wt.path, '.git'))) { await git(['worktree', 'prune'], repo); return; }
  const r = await git(['worktree', 'remove', ...(opts.force ? ['--force'] : []), '--', wt.path], repo);
  if (r.code !== 0) throw failure('git worktree remove failed', r);
}
