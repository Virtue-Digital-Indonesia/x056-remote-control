import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountRegistry } from '../src/accounts.js';
import { getAdapter } from '../src/adapters/registry.js';
import { clearCodexLiveUsage } from '../src/codex-live-usage.js';
import { AvailabilityLoop, availabilityLoopEnabled } from '../server/availability-loop.js';
import { UsageProbes } from '../server/usage-probes.js';

afterEach(() => { vi.restoreAllMocks(); clearCodexLiveUsage(); });

const claude = getAdapter('claude');
const codex = getAdapter('codex');
const OK = { fiveHour: { utilization: 5 } };

function claudeDir(dir: string, name: string): string {
  const cfg = join(dir, name); mkdirSync(cfg, { recursive: true });
  writeFileSync(join(cfg, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'x', refreshToken: 'y' } }));
  return cfg;
}
function codexDir(dir: string, name: string): string {
  const cfg = join(dir, name); mkdirSync(cfg, { recursive: true });
  writeFileSync(join(cfg, 'auth.json'), JSON.stringify({ tokens: { access_token: 'x', refresh_token: 'y' } }));
  return cfg;
}
function rig(specs: { name: string; kind: 'claude' | 'codex' }[], readings: Record<string, number> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'x056-avail-'));
  const reg = AccountRegistry.init(join(dir, 'accounts.json'), specs.map((s) => ({ name: s.name, configDir: s.kind === 'claude' ? claudeDir(dir, s.name) : codexDir(dir, s.name), ...(s.kind === 'codex' ? { provider: 'codex' as const } : {}) })));
  if (Object.keys(readings).length) writeFileSync(join(dir, 'quota-cache.json'), JSON.stringify(Object.fromEntries(Object.entries(readings).map(([n, at]) => [n, { at, quota: OK }]))));
  const probes = new UsageProbes(dir);
  const loop = new AvailabilityLoop({ stateDir: dir, probes });
  return { dir, reg, probes, loop };
}

describe('AvailabilityLoop', () => {
  it('probes the stalest due account of a provider, one per tick', async () => {
    const now = Date.now();
    const { loop } = rig([{ name: 'a', kind: 'claude' }, { name: 'b', kind: 'claude' }, { name: 'c', kind: 'claude' }], { a: now - 10 * 60_000, b: now - 30 * 60_000, c: now - 1000 });
    const spy = vi.spyOn(claude, 'fetchUsage' as never).mockResolvedValue(OK as never);
    expect(await loop.tick()).toEqual(['b']);
    expect(await loop.tick()).toEqual(['a']); // b is fresh now, a is next stalest
    expect(await loop.tick()).toEqual([]);   // everything inside its TTL
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('never probes in parallel: a second tick during a probe does nothing', async () => {
    const { loop } = rig([{ name: 'a', kind: 'claude' }, { name: 'b', kind: 'claude' }]);
    let release!: () => void;
    const spy = vi.spyOn(claude, 'fetchUsage' as never).mockImplementation((() => new Promise((r) => { release = () => r(OK); })) as never);
    const first = loop.tick();
    await new Promise((r) => setTimeout(r, 20));
    expect(await loop.tick()).toEqual([]);
    expect(spy).toHaveBeenCalledTimes(1);
    release();
    expect(await first).toEqual(['a']);
  });

  it('at most one Claude and one Codex probe per tick, sequentially', async () => {
    const order: string[] = [];
    const { loop } = rig([{ name: 'a', kind: 'claude' }, { name: 'b', kind: 'claude' }, { name: 'x', kind: 'codex' }, { name: 'y', kind: 'codex' }]);
    vi.spyOn(claude, 'fetchUsage' as never).mockImplementation((async () => { order.push('claude-start'); await new Promise((r) => setTimeout(r, 10)); order.push('claude-end'); return OK; }) as never);
    vi.spyOn(codex, 'fetchUsage' as never).mockImplementation((async () => { order.push('codex-start'); return { windows: [] }; }) as never);
    const probed = await loop.tick();
    expect(probed).toHaveLength(2);
    expect(order.filter((o) => o === 'codex-start')).toHaveLength(1);
    expect(order.indexOf('claude-end')).toBeLessThan(order.indexOf('codex-start'));
  });

  it('skips paused accounts, signed-out accounts and Codex homes that are indexing', async () => {
    const { dir, reg, loop } = rig([{ name: 'p', kind: 'claude' }, { name: 'o', kind: 'claude' }, { name: 'ix', kind: 'codex' }]);
    reg.setPaused('p', true);
    writeFileSync(join(dir, 'o', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: '', refreshToken: '' } }));
    vi.spyOn(codex, 'notReadyReason' as never).mockReturnValue('Indexing' as never);
    const c = vi.spyOn(claude, 'fetchUsage' as never).mockResolvedValue(OK as never);
    const x = vi.spyOn(codex, 'fetchUsage' as never).mockResolvedValue({} as never);
    expect(await loop.tick()).toEqual([]);
    expect(c).not.toHaveBeenCalled();
    expect(x).not.toHaveBeenCalled();
  });

  it('honours the backoff after a failed probe', async () => {
    const { loop } = rig([{ name: 'a', kind: 'claude' }]);
    const spy = vi.spyOn(claude, 'fetchUsage' as never).mockRejectedValue(new Error('usage endpoint returned 500') as never);
    expect(await loop.tick()).toEqual(['a']);
    expect(await loop.tick()).toEqual([]);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('re-probes right after a limit ends, even inside the TTL', async () => {
    const now = Date.now();
    const { reg, loop } = rig([{ name: 'a', kind: 'claude' }, { name: 'b', kind: 'claude' }], { a: now - 5000, b: now - 2000 });
    const spy = vi.spyOn(claude, 'fetchUsage' as never).mockResolvedValue(OK as never);
    expect(await loop.tick()).toEqual([]); // both inside the 90 s TTL
    reg.markLimited('a', Math.floor(now / 1000) - 1); // its reset passed after the last reading
    expect(await loop.tick()).toEqual(['a']);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await loop.tick()).toEqual([]); // the new reading is after the reset
  });

  it('a reading that was at 100% whose reset has since passed is due again', async () => {
    const now = Date.now();
    const { probes, loop } = rig([{ name: 'a', kind: 'claude' }]);
    probes.cache.set('a', { at: now - 10_000, quota: { fiveHour: { utilization: 100, resetsAt: Math.floor((now - 10_000) / 1000) + 5 } } });
    const spy = vi.spyOn(claude, 'fetchUsage' as never).mockResolvedValue(OK as never);
    expect(await loop.tick()).toEqual(['a']);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('is off under X056_AVAILABILITY_LOOP=off and unless enabled in tests', () => {
    expect(availabilityLoopEnabled({ X056_AVAILABILITY_LOOP: 'off' } as never)).toBe(false);
    expect(availabilityLoopEnabled({ VITEST: '1' } as never)).toBe(false);
    expect(availabilityLoopEnabled({ VITEST: '1', X056_AVAILABILITY_LOOP: 'on' } as never)).toBe(true);
    expect(availabilityLoopEnabled({} as never)).toBe(true);
  });
});
