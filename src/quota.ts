import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface WindowUsage {
  utilization: number;
  resetsAt: string;
}

export interface Usage {
  fiveHour?: WindowUsage;
  sevenDay?: WindowUsage;
  /** True when the usage endpoint answered `five_hour: null` explicitly: the
   *  account has no 5-hour window (Anthropic lifted it), so `fiveHour` is
   *  absent on purpose. A body with no `five_hour` key at all sets no marker. */
  fiveHourLifted?: true;
  /** Model-scoped weekly limits, distinct from the all-models 7-day window —
   *  e.g. a "Fable" cap that Max plans meter separately (the usage endpoint's
   *  `limits[]` entries of kind `weekly_scoped`, labelled by the scoped model's
   *  display name). One entry per scoped model; empty/absent when the plan has
   *  none. Rendered as extra gauges beside 5-hour/7-day. */
  weeklyScoped?: { label: string; utilization: number; resetsAt?: string }[];
  /** Provider-shaped usage windows, for providers whose plans don't have
   *  Claude's fixed 5-hour + 7-day pair (a Codex team plan has a single
   *  weekly window). When present the panel renders THESE gauges; fiveHour/
   *  sevenDay stay for Claude (and for old panels during a deploy overlap). */
  windows?: { label: string; utilization: number; resetsAt?: string }[];
  /** Paid usage the provider will serve once the plan window is used up: ChatGPT
   *  credits (reported beside the rate limits by the app server) or Claude's
   *  extra usage. Absent when the provider did not say. */
  credits?: { available: boolean; unlimited?: boolean; balance?: number | null };
  /** The plan label the provider reports beside the meters (Codex `planType`, e.g. "team"). */
  planType?: string;
  /** The provider's own word for why it stopped serving, when it stopped. */
  limitReachedType?: string | null;
}

export class TokenExpiredError extends Error {
  constructor() {
    super('OAuth access token expired (401 from usage endpoint)');
  }
}

export class UsageRateLimitedError extends Error {
  /** How long the caller must back off before touching the endpoint again. */
  readonly retryAfterMs: number;
  constructor(retryAfterSeconds: number) {
    super('usage endpoint rate-limited upstream');
    // Clamp: never below 1 min, never above 1 h, default 5 min when absent/garbled.
    const secs = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0 ? retryAfterSeconds : 300;
    this.retryAfterMs = Math.min(Math.max(secs, 60), 3600) * 1000;
  }
}

/** A 200 whose JSON yields no usable window at all: the endpoint changed shape.
 *  Retrying every minute will not fix it, so the caller backs off long. */
export class UsageShapeError extends Error {
  constructor() {
    super('usage endpoint returned an unexpected shape (no usable 5-hour or 7-day window)');
  }
}

type RawWindow = { utilization?: number | null; resets_at?: string | null } | null;

/** A window only when it carries a finite numeric utilization; never emit a
 *  null one (the iOS model decodes `utilization` as non-optional). */
function windowOf(w: RawWindow | undefined): WindowUsage | undefined {
  if (!w || typeof w !== 'object' || typeof w.utilization !== 'number' || !Number.isFinite(w.utilization)) return undefined;
  return { utilization: w.utilization, resetsAt: typeof w.resets_at === 'string' ? w.resets_at : '' };
}

interface UsageBody {
  /** `null` = the plan has no 5-hour window (lifted); absent = unknown. */
  five_hour?: RawWindow;
  seven_day?: RawWindow;
  /** Modern, structured limits list. Carries the same session/weekly-all data
   *  as the two fields above PLUS model-scoped weekly caps (the Fable window),
   *  which have no dedicated top-level field. Absent on older plan shapes. */
  limits?: {
    kind: string;
    percent: number | null;
    resets_at?: string | null;
    scope?: { model?: { id?: string | null; display_name?: string | null } | null } | null;
  }[];
  /** Extra usage billing, when the account has claimed it. Shape not pinned
   *  down by Anthropic; read defensively. */
  extra_usage?: { enabled?: boolean; status?: string } | null;
}

export async function fetchUsage(configDir: string, fetchFn: typeof fetch = fetch): Promise<Usage> {
  let creds: { claudeAiOauth?: { accessToken?: string } };
  try {
    creds = JSON.parse(readFileSync(join(configDir, '.credentials.json'), 'utf8')) as {
      claudeAiOauth?: { accessToken?: string };
    };
  } catch {
    // Never leak file contents or parse-error snippets (they may contain the token itself).
    throw new Error(`credentials unreadable in ${configDir}`);
  }
  const token = creds.claudeAiOauth?.accessToken;
  if (!token) throw new Error(`no OAuth token in ${configDir}/.credentials.json`);

  const res = await fetchFn('https://api.anthropic.com/api/oauth/usage', {
    headers: {
      Authorization: `Bearer ${token}`,
      'anthropic-beta': 'oauth-2025-04-20',
      'Content-Type': 'application/json',
    },
  });
  if (res.status === 401) throw new TokenExpiredError();
  if (res.status === 429) throw new UsageRateLimitedError(Number(res.headers.get('retry-after')));
  if (!res.ok) throw new Error(`usage endpoint returned ${res.status}`);
  const body = (await res.json()) as UsageBody;
  if (!body || typeof body !== 'object') throw new UsageShapeError();
  const limits = Array.isArray(body.limits) ? body.limits.filter((l) => l && typeof l === 'object') : [];
  // Model-scoped weekly caps (e.g. Fable) live only in the structured `limits[]`
  // — the top-level seven_day is the ALL-models window. Each scoped entry is
  // labelled by its model's display name; utilization is a 0–100 percent, the
  // same convention as five_hour/seven_day.
  const weeklyScoped = limits
    .filter((l) => l.kind === 'weekly_scoped' && l.scope?.model?.display_name && typeof l.percent === 'number' && Number.isFinite(l.percent))
    .map((l) => ({ label: l.scope!.model!.display_name as string, utilization: l.percent as number, resetsAt: l.resets_at ?? undefined }));
  const extra = body.extra_usage;
  const credits = extra && typeof extra === 'object'
    ? { available: extra.enabled === true || ['enabled', 'active', 'claimed'].includes(String(extra.status || '')) }
    : undefined;
  const fiveHour = windowOf(body.five_hour);
  const fiveHourLifted = body.five_hour === null;
  // The all-models weekly window; when the top-level field is unusable, the
  // structured list's `weekly_all` entry carries the same reading.
  const weeklyAll = limits.find((l) => l.kind === 'weekly_all');
  const sevenDay = windowOf(body.seven_day)
    ?? (weeklyAll ? windowOf({ utilization: weeklyAll.percent, resets_at: weeklyAll.resets_at }) : undefined);
  if (!fiveHour && !sevenDay && !fiveHourLifted) throw new UsageShapeError();
  return {
    ...(fiveHour ? { fiveHour } : {}),
    ...(fiveHourLifted ? { fiveHourLifted: true as const } : {}),
    ...(sevenDay ? { sevenDay } : {}),
    ...(weeklyScoped.length ? { weeklyScoped } : {}),
    ...(credits ? { credits } : {}),
  };
}
