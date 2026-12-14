import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AccountRegistry } from '../src/accounts.js';
import type { RunSessionOptions, SessionResult } from '../src/failover.js';
import { SessionManager } from '../server/manager.js';
import { checkNewConversationChoice } from '../scripts/x056-new-conversation.mjs';

/** Owner, 2026-12-14: "remove ability to run Haiku low". */

const dirs: string[] = [];
const managers: SessionManager[] = [];
afterEach(() => {
  for (const m of managers.splice(0)) m.onModuleDestroy();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('new-conversation guard: Haiku runs at medium..max', () => {
  const choice = (model: string, effort: string) => checkNewConversationChoice({ provider: 'claude', model, effort, team: false, title: 'T' });

  it('refuses haiku + low, listing the valid choices', () => {
    for (const model of ['haiku', 'claude-haiku-5-5']) {
      const r = choice(model, 'low') as { ok: false; problems: string[]; message: string };
      expect(r.ok).toBe(false);
      expect(r.problems).toEqual([`invalid effort "low" for ${model} (Haiku runs at medium, high, xhigh, max)`]);
      expect(r.message).toContain('Claude efforts: low, medium, high, xhigh, max, ultracode.');
    }
  });

  it('accepts haiku at medium..max and other models at low', () => {
    for (const effort of ['medium', 'high', 'xhigh', 'max']) expect(choice('haiku', effort).ok).toBe(true);
    for (const model of ['sonnet', 'opus', 'fable']) expect(choice(model, 'low').ok).toBe(true);
  });
});

describe('launch: a saved haiku + low with no picker runs medium', () => {
  it('runs the turn at medium', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'x056-haiku-low-'));
    dirs.push(dir);
    const stateDir = join(dir, 'state');
    mkdirSync(stateDir, { recursive: true });
    // No Jev key: no default picker.
    AccountRegistry.init(join(stateDir, 'accounts.json'), [{ name: 'a', configDir: '/cfg/a' }]);
    const calls: RunSessionOptions[] = [];
    const runSessionFn = (async (o: RunSessionOptions) => { calls.push(o); return { status: 'completed', finalAccount: 'a', failovers: 0 } as SessionResult; }) as unknown as typeof import('../src/failover.js').runSession;
    const mgr = new SessionManager({ stateDir, workspaceRoot: dir, runSessionFn });
    managers.push(mgr);
    const waitFor = async (f: () => boolean) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 10)); };
    const p = mgr.createProject('P', dir);
    const sid = mgr.start('first', undefined, { model: 'haiku', effort: 'low' }, p.id);
    await waitFor(() => calls.length === 1 && !mgr.snapshot().running);
    expect(calls[0]).toMatchObject({ model: 'haiku', effort: 'medium' });
    // A sonnet/low conversation is untouched.
    mgr.continueSession(p.id, sid, 'second', { model: 'sonnet', effort: 'low' });
    await waitFor(() => calls.length === 2 && !mgr.snapshot().running);
    expect(calls[1]).toMatchObject({ model: 'sonnet', effort: 'low' });
  });
});
