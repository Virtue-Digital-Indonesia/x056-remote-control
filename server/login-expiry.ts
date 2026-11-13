import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Account } from '../src/accounts.js';
import { loginExpiry, type LoginExpiry } from '../src/login-expiry.js';

/** Days left at which a warning goes out, once each. 0 = already expired. */
export const LOGIN_THRESHOLDS = [10, 3, 1, 0] as const;
const DAY = 86_400_000;
const EVERY_MS = 30 * 60_000;

interface Entry { expiresAt: number; sent: number[] }

export interface LoginExpiryOptions {
  stateDir: string;
  accounts: () => Account[];
  emit: (kind: string, data: Record<string, unknown>) => void;
  now?: () => number;
  read?: (configDir: string) => LoginExpiry;
}

/**
 * One `login_expiry` event per Claude account per threshold. Which thresholds
 * went out lives in state/login-expiry.json, so a deploy resends nothing, and
 * is cleared when the expiry moves forward (a re-login). Never launches the CLI.
 */
export class LoginExpiryMonitor {
  private timer?: NodeJS.Timeout;
  constructor(private readonly o: LoginExpiryOptions) {}

  private file(): string { return join(this.o.stateDir, 'login-expiry.json'); }
  private load(): Record<string, Entry> {
    try { const j = JSON.parse(readFileSync(this.file(), 'utf8')); return j && typeof j === 'object' ? j : {}; } catch { return {}; }
  }
  private save(s: Record<string, Entry>): void {
    try {
      mkdirSync(this.o.stateDir, { recursive: true });
      const tmp = this.file() + '.tmp';
      writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
      renameSync(tmp, this.file());
    } catch { /* a warning that cannot be remembered is better than none */ }
  }

  /** Returns the events emitted (for tests). */
  tick(): Array<Record<string, unknown>> {
    const now = (this.o.now ?? Date.now)();
    const read = this.o.read ?? loginExpiry;
    const state = existsSync(this.file()) ? this.load() : {};
    const out: Array<Record<string, unknown>> = [];
    let changed = false;
    let accounts: Account[] = [];
    try { accounts = this.o.accounts(); } catch { return out; }
    for (const a of accounts) {
      if (a.provider !== 'claude' || a.paused || a.state.kind === 'unauthenticated') continue;
      const e = read(a.configDir);
      if (e.expiresAt === null || !e.hasTokens) continue;
      const prev = state[a.name];
      // Moved forward by more than a day: a fresh login. Start over.
      const entry: Entry = prev && e.expiresAt <= prev.expiresAt + DAY ? prev : { expiresAt: e.expiresAt, sent: [] };
      if (entry !== prev) { state[a.name] = entry; changed = true; }
      else if (entry.expiresAt !== e.expiresAt) { entry.expiresAt = e.expiresAt; changed = true; }
      const days = (e.expiresAt - now) / DAY;
      const due = LOGIN_THRESHOLDS.filter((t) => days <= t);
      const fresh = due.filter((t) => !entry.sent.includes(t));
      if (!fresh.length) continue;
      // Jumped past several (first boot with 2 days left): one event, for the nearest.
      const threshold = Math.min(...fresh);
      entry.sent = [...new Set([...entry.sent, ...due])];
      changed = true;
      const data = { account: a.name, label: a.label || a.name, expiresAt: e.expiresAt, daysLeft: Math.max(0, Math.ceil(days)), threshold, at: new Date(now).toISOString() };
      out.push(data);
      try { this.o.emit('login_expiry', data); } catch { /* never break the tick */ }
    }
    if (changed) this.save(state);
    return out;
  }

  start(): void {
    if (this.timer) return;
    setTimeout(() => { try { this.tick(); } catch { /* */ } }, 15_000).unref();
    this.timer = setInterval(() => { try { this.tick(); } catch { /* */ } }, EVERY_MS);
    this.timer.unref();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; }
}
