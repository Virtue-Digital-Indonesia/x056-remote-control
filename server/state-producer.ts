// Deploy producer for the shared state store (docs/state-store-design.md, section 4).
// Keeps `release:x056-prod` current from facts the gateway can see: the running
// revision (/api/version) and the host actuators' status files under .deploy/.
// Every value is written as observed, with evidence, through StateStore.produce.
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { StateEvidence, StateField } from './state-types.js';
import { stateStore } from './state-store.js';

export const DEFAULT_RELEASE_ID = 'release:x056-prod';
export const RELEASE_INIT = { type: 'release' as const, title: 'x056 gateway, production', scope: 'global' };

type FieldIn = { value: StateField['value']; evidence: StateEvidence[] };
export interface RunningVersion {
  backend?: string;
  panel?: string;
}

export interface StateProducerOptions {
  stateDir: string;
  /** Default: env X056_DEPLOY_DIR. main.ts resolves `<workspaceRoot>/x056-remote-control/.deploy`. */
  deployDir?: string;
  version: () => RunningVersion;
  intervalMs?: number;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  log?: (msg: string) => void;
}

export interface StateProducer {
  stop(): void;
  tick(): Promise<void>;
}

const short = (s: unknown): string | null => (typeof s === 'string' && s.trim() ? s.trim().slice(0, 7) : null);

export function deployDirFor(workspaceRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.X056_DEPLOY_DIR || join(workspaceRoot, 'x056-remote-control', '.deploy');
}

/** main.ts guard: the dev instance has no deploy dir, so it never writes the prod release. */
export async function stateProducerEnabled(deployDir: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if ((env.X056_STATE_PRODUCER ?? '').toLowerCase() === 'off') return false;
  try {
    return (await stat(deployDir)).isDirectory();
  } catch {
    return false;
  }
}

interface FileRead {
  sig: string;
  json: Record<string, unknown> | null;
  evidence: StateEvidence;
}

async function statOrNull(p: string) {
  try {
    return await stat(p);
  } catch {
    return null;
  }
}

async function readStatus(dir: string, name: string, last: Map<string, FileRead>): Promise<FileRead | null> {
  const p = join(dir, name);
  const st = await statOrNull(p);
  if (!st || !st.isFile()) return null;
  const sig = `${st.mtimeMs}:${st.size}`;
  const prev = last.get(name);
  if (prev && prev.sig === sig) return prev;
  const bytes = await readFile(p);
  let json: Record<string, unknown> | null = null;
  try {
    const v = JSON.parse(bytes.toString('utf8'));
    if (v && typeof v === 'object' && !Array.isArray(v)) json = v as Record<string, unknown>;
  } catch {
    /* half-written or garbage: evidence only */
  }
  const read: FileRead = {
    sig,
    json,
    evidence: {
      kind: 'file',
      ref: `.deploy/${name}`,
      hash: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
      at: new Date(st.mtimeMs).toISOString(),
    },
  };
  last.set(name, read);
  return read;
}

export function startStateProducer(opts: StateProducerOptions): StateProducer {
  const env = opts.env ?? process.env;
  const releaseId = env.X056_STATE_RELEASE_ID || DEFAULT_RELEASE_ID;
  const deployDir = opts.deployDir ?? env.X056_DEPLOY_DIR;
  const off = (env.X056_STATE_PRODUCER ?? '').toLowerCase() === 'off';
  const logged = new Set<string>();
  const fileCache = new Map<string, FileRead>();
  const written = new Map<string, string>(); // producer -> signature last written
  const log = opts.log ?? ((m: string) => console.warn(m));

  const write = async (producer: string, sig: string, fields: Record<string, FieldIn>) => {
    if (!Object.keys(fields).length || written.get(producer) === sig) return;
    stateStore(opts.stateDir).produce(releaseId, RELEASE_INIT, fields, producer);
    written.set(producer, sig);
  };

  async function run(): Promise<void> {
    if (off) return;
    const v = opts.version();
    const running = short(v.backend);
    const runningPanel = short(v.panel);

    // Deployer files (only when the deploy dir exists).
    let st: FileRead | null = null;
    let fe: FileRead | null = null;
    let requested: Awaited<ReturnType<typeof stat>> | null = null;
    let pinned: string | null = null;
    let pinSig = '';
    if (deployDir && (await statOrNull(deployDir))) {
      st = await readStatus(deployDir, 'status.json', fileCache);
      fe = await readStatus(deployDir, 'frontend-status.json', fileCache);
      requested = await statOrNull(join(deployDir, 'requested'));
      const rev = await statOrNull(join(deployDir, 'revision'));
      if (requested && rev) {
        pinSig = `${rev.mtimeMs}:${rev.size}`;
        pinned = short(await readFile(join(deployDir, 'revision'), 'utf8').catch(() => ''));
      }
    }

    // system:gateway, what this process itself runs.
    const gw: Record<string, FieldIn> = {};
    if (running) gw.backend = { value: running, evidence: [{ kind: 'api', ref: '/api/version backend.revision' }] };
    if (runningPanel) gw.panel = { value: runningPanel, evidence: [{ kind: 'api', ref: '/api/version ui.revision' }] };
    await write('system:gateway', `${running}|${runningPanel}`, gw);

    if (st || requested) {
      const s = st?.json ?? {};
      const status = typeof s.status === 'string' ? s.status : null;
      const evidence: StateEvidence[] = st ? [st.evidence] : [];
      if (requested) evidence.push({ kind: 'file', ref: '.deploy/requested', at: new Date(requested.mtimeMs).toISOString() });
      const d: Record<string, FieldIn> = {};
      // Running revision is observed directly and wins over the file's commit.
      if (!running && status === 'ok' && short(s.commit)) d.backend = { value: short(s.commit), evidence };
      if (status === 'ok' && typeof s.ts === 'string') {
        const t = new Date(s.ts);
        d.liveSince = { value: isNaN(t.getTime()) ? s.ts : t.toISOString(), evidence };
      }
      d.pending = { value: pendingFor(status, short(s.commit), !!requested, pinned), evidence };
      await write('system:deployer', `${st?.sig}|${requested ? requested.mtimeMs : '-'}|${pinSig}|${pinned}|${running}`, d);
    }

    if (fe && !runningPanel) {
      const s = fe.json ?? {};
      if (s.status === 'ok' && short(s.revision)) {
        await write('system:frontend-deployer', fe.sig, { panel: { value: short(s.revision), evidence: [fe.evidence] } });
      }
    }
  }

  async function tick(): Promise<void> {
    try {
      await run();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!logged.has(msg)) {
        logged.add(msg);
        log(`state producer: ${msg}`);
      }
    }
  }

  // Deployer statuses (scripts/deployer.sh): ok, build_failed (build gave up, flag
  // cleared), failed (swap failed, flag cleared), backup_failed (request paused).
  // The actuator writes no "building"/"waiting": a request is the `requested`
  // flag, optionally pinned to a commit by `revision`, and it lives until swap.
  function pendingFor(status: string | null, commit: string | null, requested: boolean, pin: string | null): string | null {
    if (requested) {
      const base = `${pin ?? 'unpinned'} requested (building or waiting for idle)`;
      return status && status !== 'ok' ? `${base}; last attempt ${status}` : base;
    }
    if (status && status !== 'ok') return commit ? `${status} ${commit}` : status;
    return null;
  }

  const interval = opts.intervalMs ?? 30_000;
  let timer: NodeJS.Timeout | undefined;
  const first = setTimeout(() => {
    void tick();
    timer = setInterval(() => void tick(), interval);
    timer.unref();
  }, Math.min(5000, interval));
  first.unref();
  return {
    tick,
    stop() {
      clearTimeout(first);
      if (timer) clearInterval(timer);
    },
  };
}
