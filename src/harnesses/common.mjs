export const PROVIDER_ID = 'ccode-kit';
export const DISPLAY_NAME = 'CCode-Kit (local proxy)';
// Marks the kit's entry in JSON files whose harness ignores unknown keys.
export const MARKER_KEY = 'x-ccode-kit';
export const MARKER_VALUE = 'managed by cckit; changes inside this entry are overwritten';

// Thrown by adapters; the caller turns them into messages that name the file.
export function foreignEntry(what) {
  return Object.assign(new Error(what), { code: 'CCKIT_FOREIGN' });
}

export function unsafeShape(reason) {
  return Object.assign(new Error(reason), { code: 'CCKIT_UNSAFE' });
}

// A file with more CRLF than bare LF line breaks is CRLF; anything else (including a new file) is LF.
export function eolOf(text) {
  const crlf = text.match(/\r\n/g)?.length ?? 0;
  const lf = text.match(/(?<!\r)\n/g)?.length ?? 0;
  return crlf > lf ? '\r\n' : '\n';
}

export function splice(text, start, end, insert) {
  return text.slice(0, start) + insert + text.slice(end);
}
