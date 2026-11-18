import { FrontendReleases } from './frontend-releases.js';
import { VersionInfo } from './version.js';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildModule, type GatewayConfig } from './app.module.js';
import { sweepScheduleEnabled } from './storage-sweeper.js';
import { appleAppSiteAssociation } from './apple-app-site.js';
import { installLoopWatchdog } from './loop-watchdog.js';
import { deployDirFor, startStateProducer, stateProducerEnabled } from './state-producer.js';
import { startAccountProducer } from './state-account-producer.js';

const __dir = dirname(fileURLToPath(import.meta.url));

// Panel files are read once and kept, keyed by the file's stat, so a request
// costs a stat instead of a read; an edited or replaced file is read again.
const fileCache = new Map<string, { key: string; body: Buffer }>();
function readCached(file: string): Buffer {
  const s = statSync(file);
  const key = s.ino + ':' + s.size + ':' + s.mtimeMs;
  const hit = fileCache.get(file);
  if (hit && hit.key === key) return hit.body;
  const body = readFileSync(file);
  fileCache.set(file, { key, body });
  return body;
}
const IMMUTABLE = 'public, max-age=31536000, immutable';

export async function createApp(cfg: GatewayConfig): Promise<INestApplication> {
  if (!cfg.token || cfg.token.length < 24) {
    throw new Error('X056_TOKEN missing or shorter than 24 chars — refusing to start');
  }
  const app = await NestFactory.create(buildModule(cfg) as never, {
    logger: ['warn', 'error'],
    // Base64 screenshots ride in the JSON body; default 100kb is far too small.
    bodyParser: true,
    rawBody: false,
  });
  // Slow-request + event-loop stall log (server/loop-watchdog.ts). First, so a
  // request's time includes body parsing; X056_WATCHDOG=off disables it.
  const watchdog = installLoopWatchdog(app.getHttpAdapter().getInstance(), cfg.stateDir);
  if (watchdog) app.getHttpServer().once('close', () => watchdog.stop());
  // api.controller.ts caps each individual attachment at 50MB (MAX_UPLOAD_BYTES)
  // but base64 adds ~33% overhead and a message can carry more than one
  // attachment — 12mb rejected two ordinary photos outright (each already
  // ~33% larger encoded), well under that per-file cap. 160mb comfortably
  // covers a small handful of max-sized attachments in one message.
  (app as unknown as { useBodyParser: (t: string, o: { limit: string }) => void }).useBodyParser('json', { limit: '160mb' });
  // OAuth token/consent posts are form-encoded (RFC 6749), not JSON.
  (app as unknown as { useBodyParser: (t: string, o: { extended: boolean }) => void }).useBodyParser('urlencoded', { extended: true });
  const express = app.getHttpAdapter().getInstance() as import('express').Express;
  // Production points to the assets baked into the gateway image. Tests may
  // supply a separate public directory without changing the running panel.
  const panelPath = cfg.panelPath ?? join(__dir, 'public', 'panel.html');
  // Serve all panel assets from the same release directory.
  const publicDir = dirname(panelPath);
  const version = new VersionInfo(publicDir);
  const frontend = new FrontendReleases(cfg.stateDir,version.backend.source);
  // Shared state store: keep release:x056-prod current. Only where a deploy dir
  // exists (production); the dev instance and tests never write it.
  const deployDir = deployDirFor(cfg.workspaceRoot);
  void stateProducerEnabled(deployDir).then((on) => {
    if (!on) return;
    const producer = startStateProducer({
      stateDir: cfg.stateDir,
      deployDir,
      version: () => ({ backend: version.backend.revision, panel: (frontend.current()?.revision ?? version.current().ui.revision) || undefined }),
    });
    app.getHttpServer().once('close', () => producer.stop());
  });
  // Accounts (phase 3): account:<name> from the same cheap reads GET
  // /api/accounts makes. Every instance has its own accounts and state, so no
  // deploy-dir gate; X056_STATE_PRODUCER=off turns it off with the other one.
  if ((process.env.X056_STATE_PRODUCER ?? '').toLowerCase() !== 'off') {
    const accountProducer = startAccountProducer({ stateDir: cfg.stateDir });
    app.getHttpServer().once('close', () => accountProducer.stop());
  }
  express.get('/api/version', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const active=frontend.current();res.json(active?{backend:version.backend,ui:{revision:active.revision.slice(0,7),fingerprint:active.id,dirty:false}}:version.current());
  });
  express.get('/healthz', (_req, res) => res.json({ ok: true }));
  // Public, JSON, never a redirect: Apple's CDN fetches it without credentials.
  express.get('/.well-known/apple-app-site-association', (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.type('application/json').send(JSON.stringify(appleAppSiteAssociation()));
  });
  express.get(['/', '/home', '/dashboard', '/activity', '/activity/queue', '/activity/automations', '/activity/outputs', '/accounts', '/accounts/tools', '/automations', '/artifacts', '/queue', '/memory', '/settings', '/settings/:section', '/chat', '/chat/:chatId', '/bot', '/projects', '/projects/:projectId', '/projects/:projectId/:tab', '/work', '/work/:projectId', '/work/:projectId/:sessionId'], (_req, res) => {
    try {
      res.setHeader('Cache-Control','no-cache');
      const active=frontend.current();
      res.type('html').send(active?frontend.html(active,version.backend):version.html(readCached(panelPath).toString('utf8')));
    } catch {
      res.status(500).send('panel unavailable');
    }
  });
  express.get('/ui-releases/:release/:file', (req,res)=>{
    try{const body=frontend.asset(req.params.release,req.params.file);res.setHeader('Cache-Control','public, max-age=31536000, immutable');res.setHeader('X-Content-Type-Options','nosniff');res.type(req.params.file).send(body);}catch{res.status(404).send('Frontend asset unavailable');}
  });
  // Served without auth: the browser fetches these before/without the token.
  // A URL carrying ?v= is a fingerprinted reference (the panel HTML, itself
  // no-cache, changes the value when the content changes), so it may be cached
  // for good. Without ?v= the headers given here apply unchanged.
  const serveStatic = (urlPath: string, file: string, type: string, headers?: Record<string, string>, versionable = true) => {
    express.get(urlPath, (req, res) => {
      try {
        const body = readCached(join(publicDir, file));
        res.type(type);
        if (headers) for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
        if (versionable && req.query.v !== undefined) res.setHeader('Cache-Control', IMMUTABLE);
        res.send(body);
      } catch {
        res.status(404).send('not found');
      }
    });
  };
  // no-cache on sw.js so an updated worker is picked up promptly, even when
  // requested with ?v=; the scope header lets a worker served from /sw.js
  // control the whole origin.
  serveStatic('/sw.js', 'sw.js', 'application/javascript', { 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' }, false);
  // The manifest's ?v= is a hand-named label, not a content hash: keep it revalidating.
  serveStatic('/manifest.webmanifest', 'manifest.webmanifest', 'application/manifest+json', undefined, false);
  serveStatic('/control-room.css', 'control-room.css', 'text/css', { 'Cache-Control': 'no-cache' });
  serveStatic('/control-room.js', 'control-room.js', 'application/javascript', { 'Cache-Control': 'no-cache' });
  serveStatic('/terminal.js', 'terminal.js', 'application/javascript', { 'Cache-Control': 'no-cache' });
  serveStatic('/agent-tree.js', 'agent-tree.js', 'application/javascript', { 'Cache-Control': 'no-cache' });
  serveStatic('/composer-format.js', 'composer-format.js', 'application/javascript', { 'Cache-Control': 'no-cache' });
  serveStatic('/rc-chat.js', 'rc-chat.js', 'application/javascript', { 'Cache-Control': 'no-cache' });
  serveStatic('/rc-chat.css', 'rc-chat.css', 'text/css', { 'Cache-Control': 'no-cache' });
  serveStatic('/project-spaces.js', 'project-spaces.js', 'application/javascript', { 'Cache-Control': 'no-cache' });
  serveStatic('/project-spaces.css', 'project-spaces.css', 'text/css', { 'Cache-Control': 'no-cache' });
  serveStatic('/workspace.js', 'workspace.js', 'application/javascript', { 'Cache-Control': 'no-cache' });
  serveStatic('/workspace.css', 'workspace.css', 'text/css', { 'Cache-Control': 'no-cache' });
  serveStatic('/webauthn.js', 'webauthn.js', 'application/javascript'); // vendored @simplewebauthn/browser bundle
  serveStatic('/gsap.min.js', 'gsap.min.js', 'application/javascript'); // vendored GSAP 3.15 (standard no-charge license)
  serveStatic('/motion.js', 'motion.js', 'application/javascript', { 'Cache-Control': 'no-cache' });
  serveStatic('/icon-16.png', 'icon-16.png', 'image/png');
  serveStatic('/icon-32.png', 'icon-32.png', 'image/png');
  serveStatic('/icon-180.png', 'icon-180.png', 'image/png');
  serveStatic('/icon-192.png', 'icon-192.png', 'image/png');
  serveStatic('/icon-bot-192.png', 'icon-bot-192.png', 'image/png'); // a Bot push's icon (sw.js)
  serveStatic('/icon-512.png', 'icon-512.png', 'image/png');
  // Full-bleed variant for the manifest's maskable purpose: a launcher crops
  // the icon to its OWN shape, so transparent corners would leave gaps inside
  // the mask. The favicons stay transparent -- that is what keeps the rounded
  // corners from rendering as white squares on a dark tab strip.
  serveStatic('/icon-512-maskable.png', 'icon-512-maskable.png', 'image/png');
  return app;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const cfg: GatewayConfig = {
    token: process.env.X056_TOKEN ?? '',
    stateDir: process.env.X056_STATE_DIR ?? join(process.cwd(), 'state'),
    workspaceRoot: process.env.X056_WORKSPACE_ROOT ?? process.cwd(),
    claudePath: process.env.X056_CLAUDE_PATH,
    panelPath: process.env.X056_PANEL_PATH,
    interactiveProjectsDir: process.env.X056_INTERACTIVE_PROJECTS,
    storageSweep: sweepScheduleEnabled(process.env),
  };
  const port = Number(process.env.PORT ?? 4056);
  createApp(cfg)
    .then((app) => app.listen(port, '0.0.0.0'))
    .then(() => console.log(`x056 gateway listening on :${port}`))
    .catch((err) => {
      console.error((err as Error).message);
      process.exit(1);
    });
}
