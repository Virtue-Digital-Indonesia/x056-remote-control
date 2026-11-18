import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stateStore } from '../server/state-store.js';
import { deployDirFor, startStateProducer, stateProducerEnabled, type StateProducer } from '../server/state-producer.js';

const ID = 'release:x056-prod';
let root: string, stateDir: string, deployDir: string;
const producers: StateProducer[] = [];

const mk = (over: Partial<Parameters<typeof startStateProducer>[0]> = {}) => {
  const p = startStateProducer({
    stateDir,
    deployDir,
    version: () => ({}),
    intervalMs: 3_600_000,
    env: {},
    log: () => {},
    ...over,
  });
  producers.push(p);
  return p;
};
const put = (name: string, body: unknown) => writeFileSync(join(deployDir, name), typeof body === 'string' ? body : JSON.stringify(body));
const get = () => stateStore(stateDir).get(ID);
const val = (f: string) => get()?.fields[f]?.value;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'x056-prod-'));
  stateDir = join(root, 'state');
  deployDir = join(root, '.deploy');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(deployDir, { recursive: true });
});
afterEach(() => {
  for (const p of producers.splice(0)) p.stop();
  rmSync(root, { recursive: true, force: true });
});

describe('state producer', () => {
  it('ok status -> backend, liveSince, evidence with hash', async () => {
    put('status.json', { status: 'ok', commit: 'cb8e45b', ts: '2026-11-13T17:01:52+07:00' });
    await mk().tick();
    expect(val('backend')).toBe('cb8e45b');
    expect(val('liveSince')).toBe('2026-11-13T10:01:52.000Z');
    expect(val('pending')).toBeNull();
    const ev = get()!.fields.liveSince.evidence![0];
    expect(ev).toMatchObject({ kind: 'file', ref: '.deploy/status.json' });
    expect(ev.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(get()!.fields.backend.by).toBe('system:deployer');
  });

  it('requested release -> pending, pinned revision named', async () => {
    put('status.json', { status: 'ok', commit: 'cb8e45b', ts: '2026-11-13T17:01:52+07:00' });
    put('requested', '');
    put('revision', 'abcdef1234567890abcdef1234567890abcdef12\n');
    await mk().tick();
    expect(String(val('pending'))).toContain('abcdef1 requested');
  });

  it('build_failed status -> pending names it', async () => {
    put('status.json', { status: 'build_failed', ts: '2026-11-13T17:01:52+07:00' });
    await mk().tick();
    expect(val('pending')).toBe('build_failed');
    expect(val('liveSince')).toBeUndefined();
  });

  it('frontend ok -> panel', async () => {
    put('frontend-status.json', { status: 'ok', revision: 'e957fcb' + '0'.repeat(33), container: 'c' });
    await mk().tick();
    expect(val('panel')).toBe('e957fcb');
    expect(get()!.fields.panel.by).toBe('system:frontend-deployer');
  });

  it('running revision wins over status.json commit', async () => {
    put('status.json', { status: 'ok', commit: 'cb8e45b', ts: '2026-11-13T17:01:52+07:00' });
    await mk({ version: () => ({ backend: '1234567abcdef', panel: 'e957fcb' }) }).tick();
    expect(val('backend')).toBe('1234567');
    expect(val('panel')).toBe('e957fcb');
    expect(val('liveSince')).toBe('2026-11-13T10:01:52.000Z');
    expect(get()!.fields.backend.evidence![0].kind).toBe('api');
  });

  it('unchanged files write no new revision', async () => {
    put('status.json', { status: 'ok', commit: 'cb8e45b', ts: '2026-11-13T17:01:52+07:00' });
    const p = mk({ version: () => ({ backend: 'cb8e45b' }) });
    await p.tick();
    const n = stateStore(stateDir).history(ID).length;
    await p.tick();
    await p.tick();
    expect(stateStore(stateDir).history(ID).length).toBe(n);
    // a second producer with fresh caches also writes nothing: the store sees no change
    await mk({ version: () => ({ backend: 'cb8e45b' }) }).tick();
    expect(stateStore(stateDir).history(ID).length).toBe(n);
    // a changed file does write
    put('status.json', { status: 'ok', commit: 'aaaaaaa', ts: '2026-11-14T10:00:00+07:00' });
    utimesSync(join(deployDir, 'status.json'), new Date(), new Date(Date.now() + 5000));
    await p.tick();
    expect(val('liveSince')).toBe('2026-11-14T03:00:00.000Z');
    expect(stateStore(stateDir).history(ID).length).toBe(n + 1);
  });

  it('missing deploy dir -> version facts only, no throw', async () => {
    await mk({ deployDir: join(root, 'nope'), version: () => ({ backend: 'cb8e45b', panel: 'e957fcb' }) }).tick();
    expect(val('backend')).toBe('cb8e45b');
    expect(val('panel')).toBe('e957fcb');
    expect(get()!.fields.liveSince).toBeUndefined();
    expect(get()!.fields.pending).toBeUndefined();
  });

  it('X056_STATE_PRODUCER=off writes nothing', async () => {
    put('status.json', { status: 'ok', commit: 'cb8e45b', ts: '2026-11-13T17:01:52+07:00' });
    await mk({ env: { X056_STATE_PRODUCER: 'off' }, version: () => ({ backend: 'cb8e45b' }) }).tick();
    expect(get()).toBeNull();
    expect(await stateProducerEnabled(deployDir, { X056_STATE_PRODUCER: 'off' })).toBe(false);
  });

  it('enabled only when the deploy dir exists; entity id from env', async () => {
    expect(await stateProducerEnabled(deployDir, {})).toBe(true);
    expect(await stateProducerEnabled(join(root, 'nope'), {})).toBe(false);
    expect(deployDirFor('/w', {})).toBe('/w/x056-remote-control/.deploy');
    expect(deployDirFor('/w', { X056_DEPLOY_DIR: '/d' })).toBe('/d');
    await mk({ env: { X056_STATE_RELEASE_ID: 'release:other' }, version: () => ({ backend: 'cb8e45b' }) }).tick();
    expect(stateStore(stateDir).get('release:other')).not.toBeNull();
    expect(get()).toBeNull();
  });
});
