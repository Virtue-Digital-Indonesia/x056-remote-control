// Signed caller identity (state store phase 2, docs/state-store-design.md
// "Identity: the honest gap"). Every bridge holds the same gateway token, so a
// conversation id in a request body is a CLAIM. The gateway signs the identity
// it wires into each conversation's (or delegate's) MCP config as
// X056_CALLER_SIG, the bridge sends it back as X-X056-Caller-Sig, and a route
// that cares checks it here.
//
// The key is PERSISTENT (not per boot): a long-lived CLI process keeps the env
// it was spawned with across gateway swaps that do not kill it, and a config
// file written before a restart must still verify after it.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const keys = new Map<string, Buffer>();

export function callerSigKeyPath(stateDir: string): string {
  return join(stateDir, 'secrets', 'caller-sig.key');
}

function key(stateDir: string): Buffer {
  const id = resolve(stateDir);
  const hit = keys.get(id);
  if (hit) return hit;
  const dir = join(id, 'secrets');
  const file = callerSigKeyPath(id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* best effort */ }
  let hex = '';
  try { hex = readFileSync(file, 'utf8').trim(); } catch { /* first use */ }
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    hex = randomBytes(32).toString('hex');
    try {
      // 'wx': two processes racing on first use must not both write; the loser re-reads.
      writeFileSync(file, hex + '\n', { mode: 0o600, flag: 'wx' });
    } catch {
      const again = (() => { try { return readFileSync(file, 'utf8').trim(); } catch { return ''; } })();
      if (/^[0-9a-f]{64}$/.test(again)) hex = again;
      else writeFileSync(file, hex + '\n', { mode: 0o600 }); // corrupt file: replace it
    }
  }
  try { chmodSync(file, 0o600); } catch { /* best effort */ }
  const buf = Buffer.from(hex, 'hex');
  keys.set(id, buf);
  return buf;
}

export const convSubject = (projectId: string, sessionId: string) => `conv:${projectId}:${sessionId}`;
export const delegateSubject = (delegateId: string, orchestratorProjectId: string, orchestratorSessionId: string) =>
  `delegate:${delegateId}:${orchestratorProjectId}:${orchestratorSessionId}`;

/** HMAC-SHA256(key, subject), hex. */
export function callerSig(stateDir: string, subject: string): string {
  return createHmac('sha256', key(stateDir)).update(subject, 'utf8').digest('hex');
}

/** Timing-safe check of a signature the bridge sent. Never throws. */
export function verifyCallerSig(stateDir: string, subject: string, sig: unknown): boolean {
  if (typeof sig !== 'string' || !/^[0-9a-f]{64}$/i.test(sig)) return false;
  try {
    const want = Buffer.from(callerSig(stateDir, subject), 'hex');
    const got = Buffer.from(sig.toLowerCase(), 'hex');
    return got.length === want.length && timingSafeEqual(got, want);
  } catch {
    return false;
  }
}

/** Tests only: forget cached keys. */
export function resetCallerSigCache(): void {
  keys.clear();
}
