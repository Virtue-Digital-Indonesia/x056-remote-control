/** Saved Claude ids whose successor runs under an alias. Opus 5 -> `opus`;
 *  Fable 5.1 and Fable 5 -> `fable` (Fable 5.2 since CLI 2.1.321; owner retired
 *  5.1 from the selector). Transcript model ids are never rewritten. */
const RETIRED_CLAUDE: Record<string, string> = {
  'claude-opus-5': 'opus',
  'claude-fable-5-1': 'fable',
  'claude-fable-5': 'fable',
};

/** Upgrade saved retired Claude selections while preserving transcript model IDs.
 *  A `[1m]` suffix is dropped with them: the alias already runs at 1M context. */
export function currentClaudeModel(model: string): string {
  const bare = model.replace(/\[1m\]$/i, '');
  return RETIRED_CLAUDE[bare] ?? model;
}
