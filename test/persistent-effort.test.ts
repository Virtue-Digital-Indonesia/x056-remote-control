import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { codexTurnForAccount } from '../src/codex-model-policy.js';
import { applyPolicy, type JevDecisionInput } from '../server/jev.js';
import { jevCandidates } from '../server/decision-maker.js';
import { checkNewConversationChoice } from '../scripts/x056-new-conversation.mjs';

function home(models: Record<string, string[]>): string {
  const dir = mkdtempSync(join(tmpdir(), 'x056-pe-'));
  writeFileSync(join(dir, 'models_cache.json'), JSON.stringify({ models: Object.entries(models).map(([slug, efforts]) => ({ slug, supported_reasoning_levels: efforts.map((effort) => ({ effort })) })) }));
  return dir;
}
const ASTRA = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
const OLD = ['low', 'medium', 'high', 'xhigh', 'max'];

describe('persistent effort', () => {
  it('falls back to the model default (undefined) on a model without it', () => {
    const d = home({ 'gpt-6.2-astra': OLD });
    expect(codexTurnForAccount(d, 'gpt-6.3-astra', 'persistent')).toEqual({ model: 'gpt-6.2-astra', effort: undefined });
  });
  it('keeps persistent on an account that has the model', () => {
    expect(codexTurnForAccount(home({ 'gpt-6.3-astra': ASTRA }), 'gpt-6.3-astra', 'persistent')).toEqual({ model: 'gpt-6.3-astra', effort: 'persistent' });
  });
  it('still clamps ordinary levels the fallback lacks', () => {
    const d = home({ 'gpt-6.2-astra': ['low', 'medium', 'high', 'xhigh', 'max'] });
    expect(codexTurnForAccount(d, 'gpt-6.3-astra', 'ultra')).toEqual({ model: 'gpt-6.2-astra', effort: 'max' });
    expect(codexTurnForAccount(d, 'gpt-6.3-astra', 'high')).toEqual({ model: 'gpt-6.2-astra', effort: 'high' });
  });

  it('Jev never lists persistent as a candidate effort', () => {
    const c = jevCandidates('codex', [{ slug: 'gpt-6.3-astra', label: 'Astra', efforts: ASTRA } as never]);
    expect(Object.keys(c.efforts)).not.toContain('persistent');
    expect(Object.keys(c.efforts).length).toBeGreaterThan(0);
  });
  it('Jev keeps a saved persistent even with a confident pick', () => {
    const c = jevCandidates('codex', [{ slug: 'gpt-6.3-astra', label: 'Astra', efforts: ASTRA } as never]);
    const input = { provider: 'codex', prompt: 'x', currentModel: 'gpt-6.3-astra', currentEffort: 'persistent', ...c } as unknown as JevDecisionInput;
    const d = applyPolicy({ latencyMs: 1, notes: [] } as never, input, { effort: { choice: 'high', confidence: 0.99 } }, []);
    expect(d.effort).toBeUndefined();
    expect(d.notes.join(' ')).toContain('persistent kept');
  });
  it('Jev never moves the model under a saved persistent', () => {
    const c = jevCandidates('codex', [{ slug: 'gpt-6.3-astra', label: 'Astra', efforts: ASTRA } as never, { slug: 'gpt-6.2-sol', label: 'Sol', efforts: OLD } as never]);
    const input = { provider: 'codex', prompt: 'x', currentModel: 'gpt-6.3-astra', currentEffort: 'persistent', ...c } as unknown as JevDecisionInput;
    const d = applyPolicy({ latencyMs: 1, notes: [] } as never, input, { model: { choice: 'gpt-6.2-sol', confidence: 0.99 }, effort: { choice: 'high', confidence: 0.99 } }, []);
    expect(d.model).toBeUndefined();
    expect(d.effort).toBeUndefined();
    expect(d.notes.join(' ')).toContain('model gpt-6.2-sol not applied: persistent kept');
  });

  it('the new-conversation guard accepts persistent only where the catalog lists it', () => {
    const codexModels = [{ slug: 'gpt-6.3-astra', efforts: ASTRA }, { slug: 'gpt-6.2-sol', efforts: OLD }];
    const ok = (model: string) => checkNewConversationChoice({ provider: 'codex', model, effort: 'persistent', team: false, title: 'T' }, { codexModels }).ok;
    expect(ok('gpt-6.3-astra')).toBe(true);
    expect(ok('gpt-6.2-sol')).toBe(false);
  });
});
