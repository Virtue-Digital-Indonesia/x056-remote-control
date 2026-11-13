import { describe, expect, it } from 'vitest';
import { extractLoginUrl } from '../server/manager.js';

const URL_ = 'https://claude.com/cai/oauth/authorize?code=true&client_id=abc&state=XYZ';

describe('extractLoginUrl', () => {
  it('reads a plain URL', () => {
    expect(extractLoginUrl(`If the browser didn't open, visit: ${URL_}\r\n`)).toBe(URL_);
  });

  it('strips an OSC 8 hyperlink wrapper (CLI 2.1.322 on a TTY)', () => {
    const osc = `\x1b]8;;${URL_}\x07\x1b[36m${URL_}\x1b[39m\x1b]8;;\x07`;
    const got = extractLoginUrl(`If the browser didn't open, visit: ${osc}\r\nPaste code here if prompted > `);
    expect(got).toBe(URL_);
    expect(new URL(got!).searchParams.getAll('state')).toEqual(['XYZ']);
  });

  it('accepts the ST terminator too', () => {
    expect(extractLoginUrl(`visit: \x1b]8;;${URL_}\x1b\\${URL_}\x1b]8;;\x1b\\`)).toBe(URL_);
  });

  it('returns null without a URL', () => {
    expect(extractLoginUrl('Opening browser...')).toBeNull();
  });
});
