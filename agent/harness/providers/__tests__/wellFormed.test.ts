import { describe, expect, it } from 'vitest';

import { toWellFormedJson } from '../wellFormed.js';

/** JSON.stringify writes pairs raw, so any surrogate escape left is a lone one. */
const SURROGATE_ESCAPE = /\\ud[89a-f][0-9a-f]{2}/;

describe('toWellFormedJson', () => {
  it('replaces a lone high surrogate with U+FFFD', () => {
    const json = toWellFormedJson({ content: 'xxx\ud83d' });
    expect(json).not.toMatch(SURROGATE_ESCAPE);
    expect(JSON.parse(json)).toEqual({ content: 'xxx\uFFFD' });
  });

  it('leaves a valid surrogate pair intact', () => {
    expect(toWellFormedJson({ content: 'hi 😀' })).toBe('{"content":"hi 😀"}');
  });

  it('replaces a lone low surrogate with U+FFFD', () => {
    const json = toWellFormedJson(['\ude00xxx']);
    expect(JSON.parse(json)).toEqual(['\uFFFDxxx']);
  });

  it('repairs lone surrogates in object keys', () => {
    const json = toWellFormedJson({ input: { 'k\ud83d': 1 } });
    expect(JSON.parse(json)).toEqual({ input: { 'k\uFFFD': 1 } });
  });
});
