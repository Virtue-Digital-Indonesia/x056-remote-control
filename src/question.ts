/**
 * Answering the model's questions from the UI. Headless `claude -p` can't take
 * mid-turn input, so the model asks with the x056 `ask_user` tool and ends its
 * turn; the panel shows the card and the answer is just the next message. The
 * `<<<ASK>>>` / `<<<RESOLVED>>>` text fallback was removed on 2026-11-25; the
 * markers are only stripped from old transcripts. See docs/question-tools-contract.md.
 */

export interface ParsedQuestion {
  question: string;
  options: string[];
  /** Present when several decisions are bundled into one reply. */
  questions?: { question: string; options: string[] }[];
}

// Leading sentinel so the appended block can be stripped back out for display.
export const ASK_SENTINEL = '\n\n〈x056 question protocol〉\n';
export const ASK_INSTRUCTIONS =
  ASK_SENTINEL +
  'When only the owner can decide something, call the x056 tool ask_user (with options if any) and end your turn; never ask in plain text.';

/** Append the ASK convention to a user prompt (skip for non-interactive turns). */
export function withAskInstructions(prompt: string): string {
  return prompt + ASK_INSTRUCTIONS;
}

/** Remove a raw ASK block (old transcripts; the text fallback was removed 2026-11-25) before display. */
export function stripAsk(text: string): string {
  return stripResolved(text.replace(/<<<ASK[\s\S]*?>>>/g, '')).replace(/\n{3,}/g, '\n\n').trim();
}

/** The retired text marker that used to close open questions; still stripped from old transcripts. */
export const RESOLVED_MARKER = '<<<RESOLVED>>>';

export interface QuestionItem { question: string; options: string[] }
const normalise = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/**
 * Which questions of an open batch an owner's message answers, as indexes.
 * (i) a block `N. <question>\nAnswer: <x>` (the panel's batch form, and the
 *     iOS app) answers the question with that text (whitespace and case
 *     normalised; a question may span lines, so blocks are never split on
 *     blank lines);
 * (ii) a message that IS one option (trimmed, case-insensitive) answers the
 *     first not-yet-answered question that lists it.
 * Anything else answers nothing: the card stays open.
 */
export function answeredQuestionIndexes(batch: QuestionItem[], message: string): number[] {
  const text = typeof message === 'string' ? message : '';
  const answered = new Set<number>();
  batch.forEach((item, index) => {
    const words = String(item.question ?? '').trim().split(/\s+/).filter(Boolean).map(escapeRe);
    if (!words.length) return;
    const block = new RegExp('(?:^|\\n)[ \\t]*\\d+\\.[ \\t]*' + words.join('\\s+') + '[ \\t]*\\r?\\n[ \\t]*Answer:', 'i');
    if (block.test(text)) answered.add(index);
  });
  const whole = normalise(text);
  if (whole) {
    const index = batch.findIndex((item, i) => !answered.has(i) && (item.options ?? []).some((o) => normalise(o) === whole));
    if (index >= 0) answered.add(index);
  }
  return [...answered].sort((a, b) => a - b);
}
/** The marker a reply carries (on its own line) to say an agent-started turn is for the owner. */
export const FOR_OWNER = '<<<FOR_OWNER>>>';
export function hasForOwner(text: string): boolean {
  return typeof text === 'string' && text.includes(FOR_OWNER);
}
export function stripResolved(text: string): string {
  return text.split(RESOLVED_MARKER).join('').split(FOR_OWNER).join('');
}

/** Remove the appended ASK convention from a stored user prompt for display. */
export function stripAskInstructions(text: string): string {
  const i = text.indexOf(ASK_SENTINEL);
  return i >= 0 ? text.slice(0, i).trimEnd() : text;
}
