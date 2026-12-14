import { mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { codexAdapter } from '../src/adapters/codex.js';
import { codexChoiceEfforts, codexTurnForAccount, currentCodexModel, offeredCodexModels, olderCodexModels } from '../src/codex-model-policy.js';

/** A CODEX_HOME holding a models_cache.json as the CLI writes it. */
function home(slugs: string[], ageMs = 0): string {
  const dir = mkdtempSync(join(tmpdir(), 'x056-models-'));
  const path = join(dir, 'models_cache.json');
  writeFileSync(path, JSON.stringify({
    models: slugs.map((slug) => ({
      slug, display_name: slug.toUpperCase(), visibility: slug === 'hidden' ? 'hide' : 'list',
      supported_reasoning_levels: [{ effort: 'medium' }], default_reasoning_level: 'medium',
    })),
  }));
  const t = new Date(Date.now() - ageMs);
  utimesSync(path, t, t);
  return dir;
}

describe('codex listModels across the fleet', () => {
  // The cache is only rewritten when that account runs, so a revoked account
  // keeps a catalog from before gpt-6-astra shipped. Reading the first account
  // alone hid the model while two healthy accounts had it.
  it('offers a model any account has, ordered by the freshest catalog', () => {
    const stale = home(['gpt-6-sol', 'gpt-5.5'], 60 * 60_000);
    const fresh = home(['gpt-6-astra', 'gpt-6-sol']);
    const slugs = codexAdapter.listModels!([stale, fresh]).map((m) => m.slug);
    expect(slugs).toEqual(['gpt-6-astra', 'gpt-6-sol', 'gpt-5.5']);
  });

  it('lists each slug once, with the freshest account\'s metadata', () => {
    const stale = home(['gpt-6-sol'], 60 * 60_000);
    const fresh = home(['gpt-6-sol']);
    const models = codexAdapter.listModels!([fresh, stale]);
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({ slug: 'gpt-6-sol', label: 'GPT-6-SOL', efforts: ['medium'], defaultEffort: 'medium' });
  });

  it('skips hidden entries and accounts with no cache yet', () => {
    const never = mkdtempSync(join(tmpdir(), 'x056-models-empty-'));
    const one = home(['gpt-5.5', 'hidden']);
    expect(codexAdapter.listModels!([never, one]).map((m) => m.slug)).toEqual(['gpt-5.5']);
    expect(codexAdapter.listModels!([never]).map(m => m.slug)).toEqual([]);
  });
});

it('retired caches cannot reintroduce GPT-5.6 Sol or Luna', () => {
  const models = codexAdapter.listModels!([home(['gpt-5.6-sol', 'gpt-5.6-luna', 'gpt-5.6-terra'])]);
  expect(models.map(m => m.slug)).toEqual(['gpt-5.6-terra']);
});

it('uses real replacement entries without inventing models for empty caches', () => {
  expect(codexAdapter.listModels!([home(['gpt-6-sol', 'gpt-6-luna'])]).map(m => m.slug)).toEqual(['gpt-6-sol', 'gpt-6-luna']);
  expect(codexAdapter.listModels!([])).toEqual([]);
});

describe('GPT-6.1-Sol rolls out plan by plan', () => {
  it('replaces GPT-6-Sol in the picker once any account is offered it', () => {
    const pro = home(['gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-astra']);
    const business = home(['gpt-6-sol', 'gpt-6-astra'], 60_000);
    expect(codexAdapter.listModels!([pro, business]).map(m => m.slug)).toEqual(['gpt-6.1-sol', 'gpt-6-astra']);
  });

  it('keeps GPT-6-Sol while no account has its successor', () => {
    expect(codexAdapter.listModels!([home(['gpt-6-sol', 'gpt-6-astra'])]).map(m => m.slug)).toEqual(['gpt-6-sol', 'gpt-6-astra']);
  });

  it('maps every older Sol forward and knows the line back', () => {
    expect(currentCodexModel('gpt-5.6-sol')).toBe('gpt-6.2-sol');
    expect(currentCodexModel('gpt-6-sol')).toBe('gpt-6.2-sol');
    expect(currentCodexModel('gpt-6-luna')).toBe('gpt-6-luna');
    expect(olderCodexModels('gpt-6.1-sol')).toEqual(['gpt-6-sol', 'gpt-5.6-sol']);
  });

  it('runs a turn on the predecessor where the account lacks the model', () => {
    const business = home(['gpt-6-sol', 'gpt-6-astra']);
    expect(codexTurnForAccount(business, 'gpt-6.1-sol', 'medium')).toEqual({ model: 'gpt-6-sol', effort: 'medium' });
    const pro = home(['gpt-6.1-sol', 'gpt-6-sol']);
    expect(codexTurnForAccount(pro, 'gpt-6.1-sol', 'medium')).toEqual({ model: 'gpt-6.1-sol', effort: 'medium' });
    // No catalog yet: the account's CLI decides; nothing is guessed.
    expect(codexTurnForAccount(mkdtempSync(join(tmpdir(), 'x056-models-empty-')), 'gpt-6.1-sol', 'high')).toEqual({ model: 'gpt-6.1-sol', effort: 'high' });
    // Not in the line at all: unchanged.
    expect(codexTurnForAccount(business, 'gpt-6-luna', 'max')).toEqual({ model: 'gpt-6-luna', effort: 'max' });
  });

  it('clamps an effort the fallback model does not support', () => {
    const offered = new Map([['gpt-6-sol', ['low', 'medium', 'high', 'max']]]);
    expect(codexTurnForAccount('/nowhere', 'gpt-6.1-sol', 'ultra', offered)).toEqual({ model: 'gpt-6-sol', effort: 'max' });
  });
});

describe('GPT-6.2 Sol, GPT-6.2 Astra and GPT-6.1 Terra (codex 0.171.0)', () => {
  it('maps saved older models forward to the newest in each line', () => {
    expect(currentCodexModel('gpt-6.1-sol')).toBe('gpt-6.2-sol');
    expect(currentCodexModel('gpt-6-sol')).toBe('gpt-6.2-sol');
    expect(currentCodexModel('gpt-5.6-sol')).toBe('gpt-6.2-sol');
    expect(currentCodexModel('gpt-6-astra')).toBe('gpt-6.3-astra');
    expect(currentCodexModel('gpt-5.6-terra')).toBe('gpt-6.1-terra');
    expect(olderCodexModels('gpt-6.2-sol')).toEqual(['gpt-6.1-sol', 'gpt-6-sol', 'gpt-5.6-sol']);
    expect(olderCodexModels('gpt-6.2-astra')).toEqual(['gpt-6-astra']);
    expect(olderCodexModels('gpt-6.1-terra')).toEqual(['gpt-5.6-terra']);
  });

  it('hides each predecessor once any account offers its successor, keeps it until then', () => {
    const fresh = home(['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.2-astra', 'gpt-6-astra', 'gpt-6.1-terra', 'gpt-5.6-terra']);
    const old = home(['gpt-6.1-sol', 'gpt-6-astra', 'gpt-5.6-terra'], 60_000);
    expect(codexAdapter.listModels!([fresh, old]).map(m => m.slug)).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra']);
    expect(codexAdapter.listModels!([old]).map(m => m.slug)).toEqual(['gpt-6.1-sol', 'gpt-6-astra', 'gpt-5.6-terra']);
  });

  it('runs a turn on the newest predecessor an account has', () => {
    const old = home(['gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-astra', 'gpt-5.6-terra']);
    expect(codexTurnForAccount(old, 'gpt-6.2-sol', 'medium')).toEqual({ model: 'gpt-6.1-sol', effort: 'medium' });
    expect(codexTurnForAccount(old, 'gpt-6.2-astra', 'medium')).toEqual({ model: 'gpt-6-astra', effort: 'medium' });
    expect(codexTurnForAccount(old, 'gpt-6.1-terra', 'medium')).toEqual({ model: 'gpt-5.6-terra', effort: 'medium' });
    const fresh = home(['gpt-6.2-sol', 'gpt-6.1-sol']);
    expect(codexTurnForAccount(fresh, 'gpt-6.2-sol', 'medium')).toEqual({ model: 'gpt-6.2-sol', effort: 'medium' });
  });
});

describe('GPT-6.3 Astra (codex 0.177)', () => {
  /** A CODEX_HOME whose catalog lists each slug with the given efforts. */
  function homeWith(models: Record<string, string[]>, ageMs = 0): string {
    const dir = mkdtempSync(join(tmpdir(), 'x056-models-'));
    const path = join(dir, 'models_cache.json');
    writeFileSync(path, JSON.stringify({ models: Object.entries(models).map(([slug, efforts]) => ({ slug, display_name: slug, visibility: 'list', supported_reasoning_levels: efforts.map((effort) => ({ effort })), default_reasoning_level: 'medium' })) }));
    const t = new Date(Date.now() - ageMs);
    utimesSync(path, t, t);
    return dir;
  }
  const ASTRA_63 = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];

  it('maps GPT-6 and GPT-6.2 Astra forward and knows the line back', () => {
    expect(currentCodexModel('gpt-6-astra')).toBe('gpt-6.3-astra');
    expect(currentCodexModel('gpt-6.2-astra')).toBe('gpt-6.3-astra');
    expect(olderCodexModels('gpt-6.3-astra')).toEqual(['gpt-6.2-astra', 'gpt-6-astra']);
  });

  it('hides GPT-6.2 Astra once any account lists 6.3, keeps it while none does', () => {
    const fresh = home(['gpt-6.3-astra', 'gpt-6.2-astra']);
    const old = home(['gpt-6.2-astra'], 60_000);
    expect(codexAdapter.listModels!([fresh, old]).map((m) => m.slug)).toEqual(['gpt-6.3-astra']);
    expect(codexAdapter.listModels!([old]).map((m) => m.slug)).toEqual(['gpt-6.2-astra']);
  });

  it('runs a 6.3 turn on 6.2 on an account without it', () => {
    expect(codexTurnForAccount(home(['gpt-6.2-astra', 'gpt-6-astra']), 'gpt-6.3-astra', 'medium')).toEqual({ model: 'gpt-6.2-astra', effort: 'medium' });
    expect(codexTurnForAccount(home(['gpt-6.3-astra']), 'gpt-6.3-astra', 'medium')).toEqual({ model: 'gpt-6.3-astra', effort: 'medium' });
  });

  it('offers persistent where the catalog lists it, ultra stays, and models without it never get it', () => {
    const dir = homeWith({ 'gpt-6.3-astra': ASTRA_63, 'gpt-6.2-sol': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] });
    const models = codexAdapter.listModels!([dir]);
    expect(models.find((m) => m.slug === 'gpt-6.3-astra')?.efforts).toEqual(ASTRA_63);
    expect(models.find((m) => m.slug === 'gpt-6.2-sol')?.efforts).not.toContain('persistent');
    expect(offeredCodexModels(dir)?.get('gpt-6.3-astra')).toContain('persistent');
    expect(codexChoiceEfforts([{ effort: 'ultra' }, { effort: 'persistent' }, {}])).toEqual(['ultra', 'persistent']);
  });
});
