import { describe, expect, it } from 'vitest';
import { stripAsk, stripAskInstructions, withAskInstructions, ASK_SENTINEL, ASK_INSTRUCTIONS } from '../src/question.js';

describe('question protocol (text fallback removed 2026-11-25)', () => {
  it('the appended block is the sentinel plus ONE line teaching ask_user, with no ASK block', () => {
    expect(ASK_SENTINEL).toBe('\n\n〈x056 question protocol〉\n');
    const body = ASK_INSTRUCTIONS.slice(ASK_SENTINEL.length);
    expect(body.includes('\n')).toBe(false);
    expect(body).toContain('ask_user');
    expect(body).toContain('end your turn');
    expect(body).not.toContain('<<<');
    expect(withAskInstructions('go')).toBe('go' + ASK_INSTRUCTIONS);
  });
  it('readback strips the new block and an old long block', () => {
    expect(stripAskInstructions(withAskInstructions('build me a thing'))).toBe('build me a thing');
    const old = 'go' + ASK_SENTINEL + 'Keep working autonomously by default. ... Only if the x056 tools are unavailable, end your reply instead with a block <<<ASK / question: <one line> / options: <a | b> / >>> (each part on its own line).';
    expect(stripAskInstructions(old)).toBe('go');
    expect(stripAskInstructions('no protocol here')).toBe('no protocol here');
  });
  it('stripAsk still removes old markers from displayed text', () => {
    expect(stripAsk('Here is my plan.\n\n<<<ASK\nquestion: ok?\n>>>')).toBe('Here is my plan.');
    expect(stripAsk('still open. <<<RESOLVED>>>')).toBe('still open.');
    expect(stripAsk('For you.\n<<<FOR_OWNER>>>')).toBe('For you.');
  });
});
