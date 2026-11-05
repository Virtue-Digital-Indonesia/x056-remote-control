import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TokenExpiredError, UsageRateLimitedError, UsageShapeError, fetchUsage } from '../src/quota.js';

function configDirWithToken(token: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'x056-cfg-'));
  writeFileSync(join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: token } }));
  return dir;
}

const usageBody = {
  five_hour: { utilization: 62.0, resets_at: '2026-07-04T12:59:59.677980+00:00' },
  seven_day: { utilization: 48.0, resets_at: '2026-07-07T21:00:00.678002+00:00' },
};

describe('fetchUsage', () => {
  it('calls the oauth usage endpoint with the bearer token and maps windows', async () => {
    const dir = configDirWithToken('tok-123');
    let seenUrl = '';
    let seenAuth = '';
    const fakeFetch = (async (url: unknown, init?: RequestInit) => {
      seenUrl = String(url);
      seenAuth = String((init?.headers as Record<string, string>).Authorization);
      return new Response(JSON.stringify(usageBody), { status: 200 });
    }) as typeof fetch;

    const usage = await fetchUsage(dir, fakeFetch);
    expect(seenUrl).toBe('https://api.anthropic.com/api/oauth/usage');
    expect(seenAuth).toBe('Bearer tok-123');
    expect(usage).toEqual({
      fiveHour: { utilization: 62.0, resetsAt: '2026-07-04T12:59:59.677980+00:00' },
      sevenDay: { utilization: 48.0, resetsAt: '2026-07-07T21:00:00.678002+00:00' },
    });
  });

  it('surfaces model-scoped weekly caps (Fable) from the limits[] array', async () => {
    const dir = configDirWithToken('tok');
    // The real endpoint shape (captured live): scoped weekly caps live ONLY in
    // limits[], labelled by scope.model.display_name; seven_day is all-models.
    const body = {
      five_hour: { utilization: 35, resets_at: '2026-07-21T08:40:00+00:00' },
      seven_day: { utilization: 11, resets_at: '2026-07-24T18:00:00+00:00' },
      limits: [
        { kind: 'session', percent: 35, resets_at: '2026-07-21T08:40:00+00:00', scope: null },
        { kind: 'weekly_all', percent: 11, resets_at: '2026-07-24T18:00:00+00:00', scope: null },
        { kind: 'weekly_scoped', percent: 9, resets_at: '2026-07-24T18:00:00+00:00', scope: { model: { id: null, display_name: 'Fable' }, surface: null } },
      ],
    };
    const fakeFetch = (async () => new Response(JSON.stringify(body), { status: 200 })) as typeof fetch;
    const usage = await fetchUsage(dir, fakeFetch);
    expect(usage.weeklyScoped).toEqual([
      { label: 'Fable', utilization: 9, resetsAt: '2026-07-24T18:00:00+00:00' },
    ]);
    // The fixed windows are unchanged by the scoped parsing.
    expect(usage.fiveHour).toEqual({ utilization: 35, resetsAt: '2026-07-21T08:40:00+00:00' });
    expect(usage.sevenDay).toEqual({ utilization: 11, resetsAt: '2026-07-24T18:00:00+00:00' });
  });

  it('omits weeklyScoped entirely when the plan has no model-scoped caps', async () => {
    const dir = configDirWithToken('tok');
    // A limits[] with only session + weekly_all (no scoped model) → no field.
    const body = {
      five_hour: { utilization: 5, resets_at: 'a' },
      seven_day: { utilization: 2, resets_at: 'b' },
      limits: [{ kind: 'session', percent: 5, scope: null }, { kind: 'weekly_all', percent: 2, scope: null }],
    };
    const fakeFetch = (async () => new Response(JSON.stringify(body), { status: 200 })) as typeof fetch;
    const usage = await fetchUsage(dir, fakeFetch);
    expect('weeklyScoped' in usage).toBe(false);
  });

  // Real 200 body (trimmed) for an account whose 5-hour window Anthropic lifted.
  const liftedBody = {
    five_hour: null,
    seven_day: { utilization: 0, resets_at: '2026-11-11T15:00:00+00:00', limit_dollars: null, used_dollars: null, remaining_dollars: null, locked_reason: null },
    limits: [
      { kind: 'weekly_all', group: 'weekly', percent: 0, severity: 'normal', resets_at: '2026-11-11T15:00:00+00:00', scope: null, is_active: true },
      { kind: 'weekly_scoped', group: 'weekly', percent: 0, severity: 'normal', resets_at: '2026-11-11T15:00:00+00:00', scope: { model: { id: null, display_name: 'Fable' }, surface: null }, is_active: false },
    ],
    pace: null,
    extra_usage: { is_enabled: false, utilization: null, user_disabled: true },
  };
  const serve = (body: unknown) => (async () => new Response(JSON.stringify(body), { status: 200 })) as typeof fetch;

  it('five_hour: null is a lifted window, not a crash', async () => {
    const usage = await fetchUsage(configDirWithToken('tok'), serve(liftedBody));
    expect('fiveHour' in usage).toBe(false);
    expect(usage.fiveHourLifted).toBe(true);
    expect(usage.sevenDay).toEqual({ utilization: 0, resetsAt: '2026-11-11T15:00:00+00:00' });
    expect(usage.weeklyScoped).toEqual([{ label: 'Fable', utilization: 0, resetsAt: '2026-11-11T15:00:00+00:00' }]);
  });

  it('a missing five_hour key is unknown: no window and no lifted marker', async () => {
    const { five_hour: _omit, ...body } = liftedBody;
    const usage = await fetchUsage(configDirWithToken('tok'), serve(body));
    expect('fiveHour' in usage).toBe(false);
    expect('fiveHourLifted' in usage).toBe(false);
    expect(usage.sevenDay?.utilization).toBe(0);
  });

  it('never emits a window whose utilization is null', async () => {
    const usage = await fetchUsage(configDirWithToken('tok'), serve({ ...liftedBody, five_hour: { utilization: null, resets_at: 'x' } }));
    expect('fiveHour' in usage).toBe(false);
    expect('fiveHourLifted' in usage).toBe(false);
    expect(usage.sevenDay?.utilization).toBe(0);
  });

  it('falls back to the weekly_all limit when seven_day is null', async () => {
    const usage = await fetchUsage(configDirWithToken('tok'), serve({
      ...liftedBody,
      seven_day: null,
      limits: [{ ...liftedBody.limits[0], percent: 37 }, liftedBody.limits[1]],
    }));
    expect(usage.sevenDay).toEqual({ utilization: 37, resetsAt: '2026-11-11T15:00:00+00:00' });
    expect(usage.fiveHourLifted).toBe(true);
  });

  it('throws UsageShapeError when a 200 body has no usable window at all', async () => {
    const err = await fetchUsage(configDirWithToken('tok'), serve({ five_hour: { utilization: null }, something_else: 1 })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UsageShapeError);
    await expect(fetchUsage(configDirWithToken('tok'), serve(null))).rejects.toBeInstanceOf(UsageShapeError);
  });

  it('throws TokenExpiredError on 401', async () => {
    const dir = configDirWithToken('stale');
    const fakeFetch = (async () => new Response('unauthorized', { status: 401 })) as typeof fetch;
    await expect(fetchUsage(dir, fakeFetch)).rejects.toBeInstanceOf(TokenExpiredError);
  });

  it('throws a plain error on other failures, without the token in the message', async () => {
    const dir = configDirWithToken('sekret');
    const fakeFetch = (async () => new Response('boom', { status: 500 })) as typeof fetch;
    await expect(fetchUsage(dir, fakeFetch)).rejects.toThrow(/500/);
    await expect(fetchUsage(dir, fakeFetch)).rejects.not.toThrow(/sekret/);
  });

  it('throws UsageRateLimitedError with clamped retryAfterMs from the retry-after header on 429', async () => {
    const dir = configDirWithToken('tok');
    const fakeFetch = (async () =>
      new Response('rate limited', { status: 429, headers: { 'retry-after': '3155' } })) as typeof fetch;
    const err = await fetchUsage(dir, fakeFetch).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UsageRateLimitedError);
    expect((err as UsageRateLimitedError).retryAfterMs).toBe(3155 * 1000);
  });

  it('defaults the backoff to 5 minutes when retry-after is missing or garbled', async () => {
    const dir = configDirWithToken('tok');
    const fakeFetch = (async () => new Response('rate limited', { status: 429 })) as typeof fetch;
    const err = await fetchUsage(dir, fakeFetch).catch((e: unknown) => e);
    expect((err as UsageRateLimitedError).retryAfterMs).toBe(300_000);
  });

  it('wraps an unreadable credentials file (nonexistent config dir) in a generic error (Finding 7)', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'x056-cfg-'));
    const dir = join(parent, 'does-not-exist');
    await expect(fetchUsage(dir)).rejects.toThrow(/credentials unreadable/);
  });

  it('wraps malformed credentials JSON in a generic error, never leaking file contents (Finding 7)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'x056-cfg-'));
    const fakeToken = 'sk-ant-definitely-a-fake-secret-token';
    writeFileSync(join(dir, '.credentials.json'), `{ this is not json, ${fakeToken}`);
    await expect(fetchUsage(dir)).rejects.toThrow(/credentials unreadable/);
    await expect(fetchUsage(dir)).rejects.not.toThrow(fakeToken);
  });
});
