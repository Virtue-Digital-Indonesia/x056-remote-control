import { afterEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callerSig, callerSigKeyPath, convSubject, delegateSubject, resetCallerSigCache, verifyCallerSig } from '../server/caller-sig.js';
import { callerHeaders } from '../scripts/x056-mcp-tools.mjs';

const dirs: string[] = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), 'caller-sig-')); dirs.push(d); return d; };
afterEach(() => { resetCallerSigCache(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('caller-sig key', () => {
  it('is created on first use: 32 random bytes hex, file 0600, dir 0700', () => {
    const dir = temp();
    const sig = callerSig(dir, convSubject('p', 's'));
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
    const file = callerSigKeyPath(dir);
    expect(readFileSync(file, 'utf8').trim()).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'secrets')).mode & 0o777).toBe(0o700);
  });
  it('is stable across instances (restart) and different per state dir', () => {
    const dir = temp();
    const a = callerSig(dir, convSubject('p', 's'));
    resetCallerSigCache();
    expect(callerSig(dir, convSubject('p', 's'))).toBe(a);
    expect(callerSig(temp(), convSubject('p', 's'))).not.toBe(a);
  });
  it('replaces a corrupt key file', () => {
    const dir = temp();
    callerSig(dir, 'x');
    resetCallerSigCache();
    writeFileSync(callerSigKeyPath(dir), 'garbage');
    expect(callerSig(dir, 'x')).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(callerSigKeyPath(dir), 'utf8').trim()).toMatch(/^[0-9a-f]{64}$/);
  });
  it('verifies only the exact subject, timing-safe, never throws', () => {
    const dir = temp();
    const conv = callerSig(dir, convSubject('p', 's'));
    expect(verifyCallerSig(dir, 'conv:p:s', conv)).toBe(true);
    expect(verifyCallerSig(dir, 'conv:p:s', conv.toUpperCase())).toBe(true);
    expect(verifyCallerSig(dir, 'conv:p:t', conv)).toBe(false);
    expect(verifyCallerSig(dir, delegateSubject('d1', 'p', 's'), conv)).toBe(false);
    expect(delegateSubject('d1', 'p', 's')).toBe('delegate:d1:p:s');
    for (const bad of [undefined, '', 'zz', conv.slice(2), 42, ['x']]) expect(verifyCallerSig(dir, 'conv:p:s', bad)).toBe(false);
  });
});

describe('bridge headers', () => {
  const sig = 'a'.repeat(64);
  it('callerHeaders: conversation, delegate, nothing without a well-formed sig or identity', () => {
    expect(callerHeaders({ X056_CALLER_SIG: sig, X056_SELF_PROJECT_ID: 'p', X056_SELF_SESSION_ID: 's' })).toEqual({ 'X-X056-Caller': 'p/s', 'X-X056-Caller-Sig': sig });
    expect(callerHeaders({ X056_CALLER_SIG: sig, X056_DELEGATE_ID: 'd1', X056_DELEGATE_OF: 'p/orch' })).toEqual({ 'X-X056-Caller': 'delegate:d1@p/orch', 'X-X056-Caller-Sig': sig });
    expect(callerHeaders({ X056_SELF_PROJECT_ID: 'p', X056_SELF_SESSION_ID: 's' })).toEqual({});
    expect(callerHeaders({ X056_CALLER_SIG: 'nothex', X056_SELF_PROJECT_ID: 'p', X056_SELF_SESSION_ID: 's' })).toEqual({});
    expect(callerHeaders({ X056_CALLER_SIG: sig })).toEqual({});
  });

  /** Run the real stdio bridge against a stub gateway, one tool call, return the request headers. */
  async function bridgeHeaders(env: Record<string, string>): Promise<IncomingHttpHeaders> {
    let seen: IncomingHttpHeaders | undefined;
    const server = createServer((req, res) => { seen ??= req.headers; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ projects: [] })); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('X056_'))) as Record<string, string>;
    const child = spawn('node', [new URL('../scripts/x056-mcp.mjs', import.meta.url).pathname], { env: { ...clean, X056_URL: `http://127.0.0.1:${port}`, X056_TOKEN: 't'.repeat(24), ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('bridge timed out')), 10_000);
        child.stdout!.on('data', (b: Buffer) => { if (b.toString().includes('"id":1')) { clearTimeout(timer); resolve(); } });
        child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_projects', arguments: {} } }) + '\n');
      });
    } finally {
      child.kill();
      server.close();
    }
    return seen!;
  }

  it('the stdio bridge sends X-X056-Caller + X-X056-Caller-Sig on every request when wired', async () => {
    const h = await bridgeHeaders({ X056_SELF_PROJECT_ID: 'p', X056_SELF_SESSION_ID: 's', X056_CALLER_SIG: sig });
    expect(h['x-x056-caller']).toBe('p/s');
    expect(h['x-x056-caller-sig']).toBe(sig);
  });
  it('without X056_CALLER_SIG the bridge sends neither header', async () => {
    const h = await bridgeHeaders({ X056_SELF_PROJECT_ID: 'p', X056_SELF_SESSION_ID: 's' });
    expect(h['x-x056-caller']).toBeUndefined();
    expect(h['x-x056-caller-sig']).toBeUndefined();
  });
});
