// JSON with comments and trailing commas. The parser keeps source positions so an edit can
// replace or insert one member and leave every other byte of the file as it was.
import { eolOf, splice, unsafeShape } from './common.mjs';

const LITERAL = /true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

export function parseJsonc(text) {
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const fail = (what) => {
    throw unsafeShape(`it is not valid JSON (${what} at offset ${i})`);
  };

  function skip() {
    for (;;) {
      const c = text[i];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
        i += 1;
      } else if (c === '/' && text[i + 1] === '/') {
        while (i < text.length && text[i] !== '\n') i += 1;
      } else if (c === '/' && text[i + 1] === '*') {
        const end = text.indexOf('*/', i + 2);
        if (end < 0) fail('unterminated comment');
        i = end + 2;
      } else {
        return;
      }
    }
  }

  function string() {
    const start = i;
    i += 1;
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    if (i >= text.length) fail('unterminated string');
    i += 1;
    try {
      return JSON.parse(text.slice(start, i));
    } catch {
      i = start;
      return fail('invalid string');
    }
  }

  function value() {
    skip();
    const start = i;
    if (text[i] === '{') return object();
    if (text[i] === '[') return array();
    if (text[i] === '"') {
      const parsed = string();
      return { start, end: i, value: parsed };
    }
    LITERAL.lastIndex = i;
    const token = LITERAL.exec(text)?.[0];
    if (!token) fail('unexpected character');
    i += token.length;
    return { start, end: i, value: JSON.parse(token) };
  }

  function object() {
    const node = { start: i, open: i, members: [], value: {} };
    i += 1;
    skip();
    while (text[i] !== '}') {
      if (text[i] !== '"') fail('expected a property name');
      const start = i;
      const key = string();
      if (node.members.some((member) => member.key === key)) {
        throw unsafeShape(`it has the key "${key}" twice in one object`);
      }
      skip();
      if (text[i] !== ':') fail('expected ":"');
      i += 1;
      const child = value();
      const member = { key, start, value: child, comma: -1 };
      node.members.push(member);
      // defineProperty keeps keys such as "__proto__" as plain data.
      Object.defineProperty(node.value, key, {
        value: child.value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      skip();
      if (text[i] === ',') {
        member.comma = i;
        i += 1;
        skip();
      } else if (text[i] !== '}') {
        fail('expected "," or "}"');
      }
    }
    node.close = i;
    i += 1;
    node.end = i;
    return node;
  }

  function array() {
    const node = { start: i, value: [] };
    i += 1;
    skip();
    while (text[i] !== ']') {
      if (i >= text.length) fail('unterminated array');
      node.value.push(value().value);
      skip();
      if (text[i] === ',') {
        i += 1;
        skip();
      } else if (text[i] !== ']') {
        fail('expected "," or "]"');
      }
    }
    i += 1;
    node.end = i;
    return node;
  }

  const root = value();
  skip();
  if (i !== text.length) fail('unexpected content after the end');
  return root;
}

export function isObjectNode(node) {
  return Array.isArray(node?.members);
}

export function memberOf(node, key) {
  return node.members.find((member) => member.key === key);
}

function lineStart(text, pos) {
  return text.lastIndexOf('\n', pos - 1) + 1;
}

function lineIndent(text, pos) {
  return /^[ \t]*/.exec(text.slice(lineStart(text, pos), pos))[0];
}

function indentUnit(text) {
  return /\n([ \t]+)"/.exec(text)?.[1] ?? '  ';
}

function render(value, unit, indent, eol) {
  return JSON.stringify(value, null, unit).split('\n').join(eol + indent);
}

// Replaces the value of `key` in `node`, or appends the member after the last one.
export function setMember(text, node, key, value) {
  const eol = eolOf(text);
  const unit = indentUnit(text);
  const existing = memberOf(node, key);
  if (existing) {
    const indent = lineIndent(text, existing.start);
    return splice(text, existing.value.start, existing.value.end, render(value, unit, indent, eol));
  }

  const first = node.members[0];
  const ownLine = first && /^[ \t]*$/.test(text.slice(lineStart(text, first.start), first.start));
  const indent = ownLine ? lineIndent(text, first.start) : lineIndent(text, node.open) + unit;
  const member = `${JSON.stringify(key)}: ${render(value, unit, indent, eol)}`;
  const last = node.members.at(-1);
  if (last) return splice(text, last.value.end, last.value.end, `,${eol}${indent}${member}`);

  const inner = text.slice(node.open + 1, node.close);
  if (/^[ \t]*$/.test(inner)) {
    return splice(text, node.open + 1, node.close, `${eol}${indent}${member}${eol}${lineIndent(text, node.open)}`);
  }
  return splice(text, node.open + 1, node.open + 1, `${eol}${indent}${member}`);
}

// Removes `key` from `node` with one separating comma. Only the member's own text and that comma go
// (plus the member's line break when nothing else shares its lines); comments around them stay.
export function deleteMember(text, node, key) {
  const index = node.members.findIndex((member) => member.key === key);
  const member = node.members[index];
  const comma = member.comma >= 0 ? member.comma : index > 0 ? node.members[index - 1].comma : -1;
  const begin = lineStart(text, member.start);
  const before = text.slice(begin, member.start);
  const lineEnd = text.indexOf('\n', member.value.end);
  const after = text.slice(member.value.end, lineEnd < 0 ? text.length : lineEnd);
  const wholeLines = begin > 0 && /^[ \t]*$/.test(before) && /^[ \t]*,?[ \t]*\r?$/.test(after);
  const from = wholeLines
    ? begin - (text[begin - 2] === '\r' ? 2 : 1)
    : member.start - /[ \t]*$/.exec(before)[0].length;
  // The later span goes first so the earlier offset stays valid.
  if (comma >= member.value.end) {
    return splice(splice(text, comma, comma + 1, ''), from, member.value.end, '');
  }
  const removed = splice(text, from, member.value.end, '');
  return comma >= 0 ? splice(removed, comma, comma + 1, '') : removed;
}
