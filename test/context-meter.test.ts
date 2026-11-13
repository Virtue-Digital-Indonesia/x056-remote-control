import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClaudeContextMeter, TurnResults } from '../server/turn-results.js';

const asst = (usage: Record<string, number>, extra: Record<string, unknown> = {}) =>
  ({ type: 'assistant', message: { model: 'claude-opus-5-5', usage }, ...extra });

describe('context window capture', () => {
  it('uses the LAST main-thread assistant usage and ignores sidechains', () => {
    const m = new ClaudeContextMeter();
    m.observe(asst({ input_tokens: 5, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 }));
    m.observe(asst({ input_tokens: 50000, cache_read_input_tokens: 9, cache_creation_input_tokens: 0 }, { parent_tool_use_id: 'toolu_1' }));
    m.observe(asst({ input_tokens: 70000 }, { isSidechain: true }));
    m.observe({ type: 'assistant', message: { model: '<synthetic>', usage: { input_tokens: 0 } } });
    m.observe(asst({ input_tokens: 10, cache_read_input_tokens: 40000, cache_creation_input_tokens: 2000, output_tokens: 99 }));
    m.observe({ type: 'user' });
    expect(m.contextTokens).toBe(42010);
  });

  it('records both fields on the row, window from the largest modelUsage', () => {
    const t = new TurnResults(mkdtempSync(join(tmpdir(), 'x056-ctx-')));
    const r = t.record('s-00000001', {
      type: 'result', is_error: false,
      modelUsage: {
        'claude-opus-5-5[1m]': { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4, contextWindow: 1000000 },
        'claude-haiku-5-5': { inputTokens: 1, outputTokens: 2, contextWindow: 200000 },
      },
    }, 42010)!;
    expect(r.contextTokens).toBe(42010);
    expect(r.contextWindow).toBe(1000000);
    expect(t.list('s-00000001')[0]).toMatchObject({ contextTokens: 42010, contextWindow: 1000000 });
  });

  it('leaves the window null when the result has no modelUsage, and old rows stay valid', () => {
    const t = new TurnResults(mkdtempSync(join(tmpdir(), 'x056-ctx-')));
    const r = t.record('s-00000002', { type: 'result', is_error: false }, 1234)!;
    expect(r.contextTokens).toBe(1234);
    expect('contextWindow' in r).toBe(false);
    const none = t.record('s-00000003', { type: 'result', is_error: false })!;
    expect(none.contextTokens).toBeUndefined();
    expect(none.contextWindow).toBeUndefined();
  });
});
