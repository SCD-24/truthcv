/**
 * Request-body serialisation that never emits a lone UTF-16 surrogate.
 */

/** A high surrogate with no low after it, or a low with no high before it. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** U+FFFD, the Unicode replacement character. */
const REPLACEMENT = '\uFFFD';

function repair(text: string): string {
  return text.replace(LONE_SURROGATE, REPLACEMENT);
}

/** JSON.stringify replacer repairing string values and object keys alike. */
function wellFormedReplacer(_key: string, value: unknown): unknown {
  if (typeof value === 'string') return repair(value);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [repair(key), entry]));
}

/**
 * Serialise a provider request body to JSON, replacing every lone surrogate in
 * its strings and keys with U+FFFD. Text truncated mid-pair would otherwise
 * serialise as a lone `\udXXX` escape, which strict parsers reject as invalid
 * JSON. Valid surrogate pairs pass through unchanged.
 */
export function toWellFormedJson(body: unknown): string {
  return JSON.stringify(body, wellFormedReplacer);
}
