import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ClaudeTransport } from '../src/persistent-transport.js';
import { CLAUDE_ALIAS_PINS, claudeSpawnEnv, oneShotClaudeArgs, type TurnOptions } from '../src/turn.js';

const turn = (over: Partial<TurnOptions> = {}): TurnOptions => ({
  configDir: '/cfg/a', cwd: '/work', sessionId: 's1', mode: 'resume', prompt: 'hello', model: 'opus', onEvent: () => {}, ...over,
});

describe('the opus / sonnet aliases are pinned on every Claude spawn', () => {
  it('claudeSpawnEnv carries the exact versions', () => {
    expect(claudeSpawnEnv('/cfg/a', { PATH: '/bin' })).toMatchObject({
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-6', ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-5-6', PATH: '/bin',
    });
  });

  it('an explicit value in the environment wins', () => {
    expect(claudeSpawnEnv('/cfg/a', { ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-5' }).ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('claude-opus-5-5');
  });

  it('the persistent process gets them by env only: argv and identity keep the alias', () => {
    const t = new ClaudeTransport();
    const spec = t.spawnSpec(turn());
    expect(spec.env).toMatchObject(CLAUDE_ALIAS_PINS);
    expect(spec.args[spec.args.indexOf('--model') + 1]).toBe('opus');
    expect(t.identity(turn())).not.toContain('claude-opus-5-6');
    expect(oneShotClaudeArgs(turn())).toContain('opus');
  });

  it('match the versions the panel names', () => {
    const panel = readFileSync(new URL('../server/public/panel.html', import.meta.url), 'utf8');
    for (const [alias, id] of [['opus', CLAUDE_ALIAS_PINS.ANTHROPIC_DEFAULT_OPUS_MODEL], ['sonnet', CLAUDE_ALIAS_PINS.ANTHROPIC_DEFAULT_SONNET_MODEL]]) {
      const label = new RegExp(`<option value="${alias}">\\w+ (\\d+)\\.(\\d+)</option>`).exec(panel);
      expect(label, `panel option for ${alias}`).not.toBeNull();
      expect(id).toBe(`claude-${alias}-${label![1]}-${label![2]}`);
    }
  });
});
