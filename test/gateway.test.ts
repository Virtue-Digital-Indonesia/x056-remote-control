import { mkdtempSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import { AccountRegistry } from '../src/accounts.js';
import { createApp } from '../server/main.js';

const FAKE = new URL('./bin/fake-claude', import.meta.url).pathname;
const TOKEN = 'test-token-0123456789abcdefghij';

let app: INestApplication;
let base = '';
let dir = '';

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'x056-gw-'));
  const stateDir = join(dir, 'state');
  mkdirSync(stateDir, { recursive: true });
  AccountRegistry.init(join(stateDir, 'accounts.json'), [
    { name: 'a', configDir: join(dir, 'cfg-a') },
    { name: 'b', configDir: join(dir, 'cfg-b') },
  ]);
  mkdirSync(join(dir, 'cfg-a'), { recursive: true });
  writeFileSync(join(dir, 'cfg-a', '.claude.json'), JSON.stringify({ oauthAccount: { displayName: 'Alpha', emailAddress: 'alpha@example.com' } }));
  const scenarioA = join(dir, 'a.jsonl');
  writeFileSync(scenarioA, [
    JSON.stringify({ event: { type: 'system', subtype: 'init', session_id: 'gw' } }),
    JSON.stringify({ event: { type: 'assistant', message: { content: [{ type: 'text', text: 'working on it' }] } } }),
    JSON.stringify({ delayMs: 20 }),
    JSON.stringify({ event: { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 5000, rateLimitType: 'five_hour' } } }),
    JSON.stringify({ hang: true }),
  ].join('\n'));
  const scenarioB = join(dir, 'b.jsonl');
  writeFileSync(scenarioB, [
    JSON.stringify({ event: { type: 'assistant', message: { content: [{ type: 'text', text: 'finishing on b' }] } } }),
    JSON.stringify({ event: { type: 'result', subtype: 'success', is_error: false, api_error_status: null, result: 'done on b' } }),
    JSON.stringify({ exit: 0 }),
  ].join('\n'));
  process.env.X056_FAKE_SCENARIO = scenarioA;
  process.env.X056_FAKE_SCENARIO_RESUME = scenarioB;

  app = await createApp({ token: TOKEN, stateDir, workspaceRoot: dir, claudePath: FAKE });
  await app.listen(0);
  base = await app.getUrl();
});

afterAll(async () => {
  delete process.env.X056_FAKE_SCENARIO;
  delete process.env.X056_FAKE_SCENARIO_RESUME;
  await app?.close();
});

const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

/** Wait until no session is running so a test doesn't leak work into the next. */
async function idle(timeoutMs = 15000): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    const s = await (await fetch(`${base}/api/sessions`, { headers: auth })).json() as { running: boolean };
    if (!s.running) return;
    if (Date.now() - t0 > timeoutMs) return;
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('gateway e2e', () => {
  it('healthz is open, api is locked', async () => {
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect((await fetch(`${base}/api/accounts`)).status).toBe(401);
    expect((await fetch(`${base}/api/accounts`, { headers: { Authorization: 'Bearer wrong' } })).status).toBe(401);
  });

  it('serves the panel unauthenticated with no token inside', async () => {
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('x056');
    expect(html).not.toContain(TOKEN);
  });

  it('serves every favicon/PWA icon the panel links to, unauthenticated', async () => {
    const html = await (await fetch(`${base}/`)).text();
    const linked = [...html.matchAll(/href="(\/icon-[\w.]+\.png(?:\?[^"\s]*)?)"/g)].map((m) => m[1]);
    expect(linked.map(path => new URL(path, base).pathname)).toEqual(expect.arrayContaining(['/icon-16.png', '/icon-32.png', '/icon-180.png']));
    for (const path of [...linked, '/icon-192.png', '/icon-512.png']) {
      const res = await fetch(`${base}${path}`);
      expect(res.status, path).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/png');
    }
  });

  it('runs a full failover session over HTTP + SSE', async () => {
    const started = await fetch(`${base}/api/sessions`, { method: 'POST', headers: auth, body: JSON.stringify({ prompt: 'do the task' }) });
    expect(started.status).toBe(201);
    const { sessionId } = (await started.json()) as { sessionId: string };
    expect(sessionId).toMatch(/[0-9a-f-]{36}/);

    // Per-conversation busy guard: re-sending to the SAME running conversation
    // (a continue) is refused with 409. (A second POST /api/sessions would start
    // a NEW conversation concurrently — allowed — so we test the continue path.)
    const busy = await fetch(`${base}/api/sessions/current/messages`, { method: 'POST', headers: auth, body: JSON.stringify({ prompt: 'nope' }) });
    expect(busy.status).toBe(409);

    // SSE via query token
    const stream = await fetch(`${base}/api/sessions/current/stream?token=${TOKEN}`);
    expect(stream.status).toBe(200);
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const t0 = Date.now();
    while (!text.includes('session_done') && Date.now() - t0 < 15000) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    await reader.cancel().catch(() => {});
    expect(text).toContain('assistant_text');
    expect(text).toContain('working on it');
    expect(text).toContain('failover');
    expect(text).toContain('finishing on b');
    expect(text).toContain('session_done');
  }, 20000);

  it('a stream with nothing to replay still answers at once', async () => {
    // iOS reports the response only with its first body byte: without one the
    // app stayed without its chat list until the first ping, 15 s later.
    const stream = await fetch(`${base}/api/sessions/current/stream?since=${Date.now() + 3600_000}&token=${TOKEN}`);
    const reader = stream.body!.getReader();
    const first = await Promise.race([reader.read(), new Promise<null>((r) => setTimeout(() => r(null), 2000))]);
    await reader.cancel().catch(() => {});
    expect(first && new TextDecoder().decode(first.value)).toBe(': ping\n\n');
  });

  it('accounts endpoint returns registry state with quota errors handled gracefully', async () => {
    const res = await fetch(`${base}/api/accounts`, { headers: auth });
    expect(res.status).toBe(200);
    let body = (await res.json()) as { name: string; state: unknown; quota: unknown; quotaError?: string; active?: boolean }[];
    expect(body.map((a) => a.name)).toEqual(['a', 'b']);
    // Usage is refreshed in the background, never awaited by the request: the
    // failure (fake cfg dirs have no credentials) shows on a later call.
    for (let i = 0; i < 40 && !body[0].quotaError; i++) {
      await new Promise((r) => setTimeout(r, 50));
      body = (await (await fetch(`${base}/api/accounts`, { headers: auth })).json()) as typeof body;
    }
    expect(body[0].quotaError).toBeTruthy();
    // Exactly one account is flagged active (the account-selection capability probe).
    expect(body.filter((a) => a.active === true).map((a) => a.name)).toEqual(['a']);
  });

  it('accounts/active chooses which account the next message uses; rejects unknown/missing', async () => {
    expect((await fetch(`${base}/api/accounts/active`, { method: 'POST', headers: auth, body: JSON.stringify({}) })).status).toBe(400);
    expect((await fetch(`${base}/api/accounts/active`, { method: 'POST', headers: auth, body: JSON.stringify({ name: 'ghost' }) })).status).toBe(400);
    const ok = await fetch(`${base}/api/accounts/active`, { method: 'POST', headers: auth, body: JSON.stringify({ name: 'b' }) });
    expect(ok.status).toBe(200);
    const body = (await (await fetch(`${base}/api/accounts`, { headers: auth })).json()) as { name: string; active?: boolean }[];
    expect(body.filter((a) => a.active === true).map((a) => a.name)).toEqual(['b']);
    await fetch(`${base}/api/accounts/active`, { method: 'POST', headers: auth, body: JSON.stringify({ name: 'a' }) }); // restore for other tests
  });

  it('switch returns 409 when idle (with or without a target account)', async () => {
    expect((await fetch(`${base}/api/switch`, { method: 'POST', headers: auth })).status).toBe(409);
    const res = await fetch(`${base}/api/switch`, { method: 'POST', headers: auth, body: JSON.stringify({ account: 'b' }) });
    expect(res.status).toBe(409);
  });

  it('cwd outside workspace root is a 400', async () => {
    const res = await fetch(`${base}/api/sessions`, { method: 'POST', headers: auth, body: JSON.stringify({ prompt: 'x', cwd: '/etc' }) });
    expect(res.status).toBe(400);
  });
});

describe('gateway adoption endpoint', () => {
  it('rejects an unknown session with 400', async () => {
    const res = await fetch(`${base}/api/sessions/current`, {
      method: 'POST', headers: auth, body: JSON.stringify({ sessionId: 'ghost', cwd: dir }),
    });
    expect(res.status).toBe(400);
  });

  it('adopts a seeded transcript and reflects it in the snapshot', async () => {
    const munged = dir.replace(/[/.]/g, '-');
    mkdirSync(join(dir, 'cfg-a', 'projects', munged), { recursive: true });
    writeFileSync(join(dir, 'cfg-a', 'projects', munged, 'adopted-1.jsonl'), '{"type":"user"}\n');
    const res = await fetch(`${base}/api/sessions/current`, {
      method: 'POST', headers: auth, body: JSON.stringify({ sessionId: 'adopted-1', cwd: dir }),
    });
    expect(res.status).toBe(200);
    const snap = await (await fetch(`${base}/api/sessions`, { headers: auth })).json() as { lastSessionId: string };
    expect(snap.lastSessionId).toBe('adopted-1');
  });
});

describe('live panel path', () => {
  it('serves panel content per-request so edits appear without restart', async () => {
    const pdir = mkdtempSync(join(tmpdir(), 'x056-panel-'));
    const panelFile = join(pdir, 'panel.html');
    writeFileSync(panelFile, '<html><body>x056 v1</body></html>');
    const app2 = await createApp({ token: TOKEN, stateDir: join(pdir, 'state'), workspaceRoot: pdir, panelPath: panelFile });
    await app2.listen(0);
    const url = await app2.getUrl();
    try {
      expect(await (await fetch(`${url}/`)).text()).toContain('x056 v1');
      writeFileSync(panelFile, '<html><body>x056 v2 themed</body></html>');
      expect(await (await fetch(`${url}/`)).text()).toContain('x056 v2 themed');
    } finally {
      await app2.close();
    }
  });
});

describe('quota cache persistence', () => {
  it('a persisted quota-cache.json survives an app restart (deploy) instead of every account going blank', async () => {
    const d = mkdtempSync(join(tmpdir(), 'x056-qcache-'));
    const stateDir = join(d, 'state'); mkdirSync(stateDir, { recursive: true });
    const cfgA = join(d, 'cfg-a'); mkdirSync(cfgA, { recursive: true });
    AccountRegistry.init(join(stateDir, 'accounts.json'), [{ name: 'a', configDir: cfgA }]);
    // Simulate a prior successful fetch, persisted by an EARLIER app instance
    // (the in-memory cache alone would be wiped by the restart this simulates).
    writeFileSync(join(stateDir, 'quota-cache.json'), JSON.stringify({
      a: { at: Date.now(), quota: { fiveHour: { utilization: 42 }, sevenDay: { utilization: 7 } } },
    }));
    const app2 = await createApp({ token: TOKEN, stateDir, workspaceRoot: d, claudePath: FAKE });
    await app2.listen(0);
    const url = await app2.getUrl();
    try {
      const body = await (await fetch(`${url}/api/accounts`, { headers: auth })).json() as { name: string; quota?: { fiveHour: { utilization: number } } }[];
      // Served straight from the persisted cache — no live fetch needed (the
      // fake cfg dir has no credentials, so a live fetch would have failed).
      expect(body[0].quota?.fiveHour.utilization).toBe(42);
    } finally {
      await app2.close();
    }
  });
});

describe('gateway account identity + image upload', () => {
  it('accounts include displayName/email read from .claude.json', async () => {
    const body = await (await fetch(`${base}/api/accounts`, { headers: auth })).json() as { name: string; displayName?: string; email?: string }[];
    const a = body.find((x) => x.name === 'a');
    expect(a?.displayName).toBe('Alpha');
    expect(a?.email).toBe('alpha@example.com');
  });

  it('a session started with an image writes the file (legacy image field still works)', async () => {
    // 1x1 png
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const res = await fetch(`${base}/api/sessions`, { method: 'POST', headers: auth, body: JSON.stringify({ prompt: 'look at this', image: png }) });
    expect(res.status).toBe(201);
    const { readdirSync } = await import('node:fs');
    const files = readdirSync(join(dir, 'state', 'uploads'), { recursive: true }) as string[];
    expect(files.some((f) => String(f).endsWith('.png'))).toBe(true);
    await idle(); // don't leak a running session into later tests
  });

  it('attaches a NON-image file, keeping its sanitized original name', async () => {
    const txt = 'data:text/plain;base64,' + Buffer.from('hello from a log file').toString('base64');
    const res = await fetch(`${base}/api/sessions`, {
      method: 'POST', headers: auth,
      body: JSON.stringify({ prompt: 'read my log', attachments: [{ name: 'server (1).log', data: txt }] }),
    });
    expect(res.status).toBe(201);
    const { readdirSync, readFileSync } = await import('node:fs');
    const files = readdirSync(join(dir, 'state', 'uploads'), { recursive: true, withFileTypes: true });
    const saved = files.find((e) => e.isFile() && e.name === 'server_1_.log'); // '(' ')' ' ' → '_'
    expect(saved).toBeTruthy();
    expect(readFileSync(join(saved!.parentPath ?? (saved as unknown as { path: string }).path, saved!.name), 'utf8')).toBe('hello from a log file');
    await idle();
  });

  it('rejects a malformed attachment with 400', async () => {
    const res = await fetch(`${base}/api/sessions`, { method: 'POST', headers: auth, body: JSON.stringify({ prompt: 'x', image: 'not-a-data-url' }) });
    expect(res.status).toBe(400);
  });

  it('rejects a message with neither prompt nor attachment with 400', async () => {
    const res = await fetch(`${base}/api/sessions`, { method: 'POST', headers: auth, body: JSON.stringify({}) });
    expect(res.status).toBe(400);
  });
});

describe('gateway projects', () => {
  it('lists a migrated default project, creates and selects', async () => {
    await idle();
    const list1 = await (await fetch(`${base}/api/projects`, { headers: auth })).json() as { current: string; projects: { id: string; name: string }[] };
    expect(list1.projects.length).toBeGreaterThanOrEqual(1);
    expect(list1.current).toBeTruthy();

    const created = await fetch(`${base}/api/projects`, { method: 'POST', headers: auth, body: JSON.stringify({ name: 'Beta', cwd: dir }) });
    expect(created.status).toBe(201);
    const beta = await created.json() as { id: string; name: string };
    expect(beta.name).toBe('Beta');

    const sel = await fetch(`${base}/api/projects/current`, { method: 'POST', headers: auth, body: JSON.stringify({ id: beta.id }) });
    expect(sel.status).toBe(200);
    const snap = await (await fetch(`${base}/api/sessions`, { headers: auth })).json() as { currentProjectId: string };
    expect(snap.currentProjectId).toBe(beta.id);
  });

  it('rejects a project cwd outside the workspace root', async () => {
    const res = await fetch(`${base}/api/projects`, { method: 'POST', headers: auth, body: JSON.stringify({ name: 'Bad', cwd: '/etc' }) });
    expect(res.status).toBe(400);
  });
});

describe('gateway workspace picker', () => {
  it('lists top-level dirs and nested .git repos, flagging added ones', async () => {
    const { mkdirSync: mk } = await import('node:fs');
    mk(join(dir, 'repo-one'), { recursive: true });
    mk(join(dir, 'repo-two'), { recursive: true });
    // a container with a nested git repo two levels deep
    mk(join(dir, 'container', 'nested-repo', '.git'), { recursive: true });
    const dirs = await (await fetch(`${base}/api/workspace`, { headers: auth })).json() as { name: string; rel: string; path: string; isProject: boolean }[];
    const rels = dirs.map((d) => d.rel);
    expect(rels).toContain('repo-one');
    expect(rels).toContain('repo-two');
    // the nested repo is discovered by its rel path; its name is the leaf
    const nested = dirs.find((d) => d.rel === 'container/nested-repo');
    expect(nested).toBeTruthy();
    expect(nested?.name).toBe('nested-repo');
    // add repo-one as a project, then it should be flagged isProject
    await fetch(`${base}/api/projects`, { method: 'POST', headers: auth, body: JSON.stringify({ name: 'repo-one', cwd: join(dir, 'repo-one') }) });
    const after = await (await fetch(`${base}/api/workspace`, { headers: auth })).json() as { rel: string; isProject: boolean }[];
    expect(after.find((d) => d.rel === 'repo-one')?.isProject).toBe(true);
  });

  // The dev instance mounts a whole programme INSIDE its root, which puts real
  // repos four levels down (ahu-codebase/ahu-rebuild/ahu-rebuild-ptp/<api>).
  // They were reachable but never offered: the walk stopped at three, and the
  // panel has no free-path input, so a dev could not add them at all.
  it('finds a repo four levels down, and still stops somewhere', async () => {
    const { mkdirSync: mk } = await import('node:fs');
    mk(join(dir, 'prog', 'rebuild', 'ptp', 'api', '.git'), { recursive: true });
    mk(join(dir, 'a', 'b', 'c', 'd', 'e', 'too-deep', '.git'), { recursive: true });
    const rels = ((await (await fetch(`${base}/api/workspace`, { headers: auth })).json()) as { rel: string }[]).map((d) => d.rel);
    expect(rels).toContain('prog/rebuild/ptp/api');
    expect(rels.some((r) => r.endsWith('too-deep'))).toBe(false);
  });
});

describe('gateway resume existing session', () => {
  it('lists available interactive sessions for a project and resumes one', async () => {
    await idle();
    // stand up a fake interactive tree the app can read (app was built with
    // workspaceRoot=dir; its interactiveProjectsDir defaults to ~/.claude/projects,
    // so we point a dedicated app at a temp interactive dir instead).
    const base2dir = mkdtempSync(join(tmpdir(), 'x056-resume-'));
    const sd = join(base2dir, 'state'); mkdirSync(sd, { recursive: true });
    const cfgA = join(base2dir, 'cfg-a');
    AccountRegistry.init(join(sd, 'accounts.json'), [{ name: 'a', configDir: cfgA }, { name: 'b', configDir: join(base2dir, 'cfg-b') }]);
    const repo = join(base2dir, 'repo'); mkdirSync(repo, { recursive: true });
    const interactive = join(base2dir, 'interactive'); mkdirSync(interactive, { recursive: true });
    const munged = repo.replace(/[/.]/g, '-');
    mkdirSync(join(interactive, munged), { recursive: true });
    writeFileSync(join(interactive, munged, 'sess-xyz.jsonl'), JSON.stringify({ type: 'user', message: { content: 'resume me' } }) + '\n');

    const app2 = await createApp({ token: TOKEN, stateDir: sd, workspaceRoot: base2dir, claudePath: FAKE, interactiveProjectsDir: interactive });
    await app2.listen(0);
    const u = await app2.getUrl();
    try {
      const proj = await (await fetch(`${u}/api/projects`, { method: 'POST', headers: auth, body: JSON.stringify({ name: 'repo', cwd: repo }) })).json() as { id: string };
      const avail = await (await fetch(`${u}/api/available-sessions?projectId=${proj.id}`, { headers: auth })).json() as { id: string; firstMessage: string }[];
      expect(avail.map((s) => s.id)).toContain('sess-xyz');
      expect(avail.find((s) => s.id === 'sess-xyz')?.firstMessage).toBe('resume me');
      const r = await fetch(`${u}/api/resume-session`, { method: 'POST', headers: auth, body: JSON.stringify({ projectId: proj.id, sessionId: 'sess-xyz' }) });
      expect(r.status).toBe(200);
      // transcript copied into the failover tree; project now resumes it
      expect(existsSync(join(cfgA, 'projects', munged, 'sess-xyz.jsonl'))).toBe(true);
      const list = await (await fetch(`${u}/api/projects`, { headers: auth })).json() as { projects: { id: string; lastSessionId?: string }[] };
      expect(list.projects.find((p) => p.id === proj.id)?.lastSessionId).toBe('sess-xyz');
    } finally {
      await app2.close();
    }
  });
});

describe('account dashboard API', () => {
  it('requires authentication for analytics and routing controls', async () => {
    expect((await fetch(base + '/api/accounts/analytics')).status).toBe(401);
    expect((await fetch(base + '/api/accounts/routing')).status).toBe(401);
    expect((await fetch(base + '/api/accounts/paused', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'a',paused:true})})).status).toBe(401);
  });
  it('validates date/provider filters and persists routing preferences', async () => {
    expect((await fetch(base+'/api/accounts/analytics?days=999',{headers:auth})).status).toBe(400);
    expect((await fetch(base+'/api/accounts/analytics?provider=unknown',{headers:auth})).status).toBe(400);
    const analytics=await (await fetch(base+'/api/accounts/analytics?days=30',{headers:auth})).json() as {dates:string[];since:string;rows:unknown[]};
    expect(analytics.dates).toHaveLength(30);expect(analytics.since).toMatch(/^\d{4}-/);expect(Array.isArray(analytics.rows)).toBe(true);
    const bad=await fetch(base+'/api/accounts/routing',{method:'POST',headers:auth,body:JSON.stringify({provider:'claude',enabled:'no'})});expect(bad.status).toBe(400);
    const set=async(enabled:boolean)=>fetch(base+'/api/accounts/routing',{method:'POST',headers:auth,body:JSON.stringify({provider:'claude',enabled})});
    expect((await set(false)).status).toBe(200);
    expect(await (await fetch(base+'/api/accounts/routing',{headers:auth})).json()).toMatchObject({autoSwitch:{claude:false,codex:true}});
    await set(true);
    // Extra credits: off until switched on, per provider, and a boolean only.
    expect((await fetch(base+'/api/conversations/outcome/dismiss',{method:'POST',headers:auth,body:JSON.stringify({projectId:'x'})})).status).toBe(400);
    expect((await fetch(base+'/api/conversations/outcome/dismiss',{method:'POST',headers:auth,body:JSON.stringify({projectId:'x',sessionId:'y'})})).status).toBe(400);
    expect(await (await fetch(base+'/api/accounts/routing',{headers:auth})).json()).toMatchObject({policies:{claude:{allowCredits:false},codex:{allowCredits:false}}});
    expect((await fetch(base+'/api/accounts/routing',{method:'POST',headers:auth,body:JSON.stringify({provider:'codex',allowCredits:'yes'})})).status).toBe(400);
    const credits=await (await fetch(base+'/api/accounts/routing',{method:'POST',headers:auth,body:JSON.stringify({provider:'codex',allowCredits:true})})).json() as {policies:{codex:{allowCredits:boolean};claude:{allowCredits:boolean}}};
    expect(credits.policies.codex.allowCredits).toBe(true);expect(credits.policies.claude.allowCredits).toBe(false);
    await fetch(base+'/api/accounts/routing',{method:'POST',headers:auth,body:JSON.stringify({provider:'codex',allowCredits:false})});
  });
  it('validates routing policies atomically and reports the selected policy', async () => {
    const get=async()=> (await fetch(base+'/api/accounts/routing',{headers:auth})).json();
    const post=(body:unknown)=>fetch(base+'/api/accounts/routing',{method:'POST',headers:auth,body:JSON.stringify(body)});
    const before=await get();
    for(const body of [{provider:'claude',strategy:'random'},{provider:'claude',order:['missing']},{provider:'claude',order:'a'},{provider:'claude',strategy:'wait',enabled:true}]) expect((await post(body)).status).toBe(400);
    expect(await get()).toEqual(before);
    const order=before.policies.claude.order;
    expect((await post({provider:'claude',strategy:'least-busy',order:[...order].reverse()})).status).toBe(200);
    expect(await get()).toMatchObject({policies:{claude:{strategy:'least-busy',order:[...order].reverse()}}});
    await post({provider:'claude',...before.policies.claude});
  });
  it('pauses future attempts without corrupting the provider state', async () => {
    const pause=async(paused:boolean)=>fetch(base+'/api/accounts/paused',{method:'POST',headers:auth,body:JSON.stringify({name:'a',paused})});
    expect((await pause(true)).status).toBe(200);
    const rows=await (await fetch(base+'/api/accounts',{headers:auth})).json() as {name:string;paused?:boolean;nextUp:boolean}[];
    expect(rows.find(r=>r.name==='a')).toMatchObject({paused:true,nextUp:false});
    expect((await fetch(base+'/api/accounts/active',{method:'POST',headers:auth,body:JSON.stringify({name:'a',force:true})})).status).toBe(400);
    expect((await pause(false)).status).toBe(200);
  });
});
