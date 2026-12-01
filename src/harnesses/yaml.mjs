// Line-based editing of one managed block inside a top-level YAML collection (a mapping such as
// `providers:` or a list such as `models:`). There is no YAML parser here: documents and sections the
// line scanner cannot read with certainty are refused instead of guessed at.
import { eolOf, foreignEntry, splice, unsafeShape } from './common.mjs';

const BEGIN = '# >>> ccode-kit: managed by cckit, edits inside this block are overwritten';
const END = '# <<< ccode-kit';
const BEGIN_LINE = /^[ \t]*# >>> ccode-kit\b/;
const END_LINE = /^[ \t]*# <<< ccode-kit\b/;
// Keys whose text is their value: plain keys that start with a letter, digit or underscore, 'single quoted'
// keys, and "double quoted" keys without escapes. Explicit `?` keys, `<<` merge keys, anchors, aliases,
// tags, flow keys and escapes do not match, so callers refuse them.
const KEY_LINE = /^(?:([A-Za-z0-9_][^#]*?)|'((?:[^']|'')*)'|"([^"\\]*)")[ \t]*:(?=[ \t]|$)(.*)$/;

export const quote = (value) => JSON.stringify(value);

// The key at the start of `text` and the rest of the line after its colon, or null.
export function readKey(text) {
  const match = KEY_LINE.exec(text);
  if (!match) return null;
  const key = match[1] ?? (match[2] === undefined ? match[3] : match[2].replace(/''/g, "'"));
  return { key, rest: match[4] };
}

// A value written as one complete plain or quoted scalar without escapes, or null for anything else.
export function oneLineScalar(rest) {
  const value = rest.trim();
  const single = /^'((?:[^']|'')*)'(?:[ \t]+#.*)?$/.exec(value);
  if (single) return single[1].replace(/''/g, "'");
  const double = /^"([^"\\]*)"(?:[ \t]+#.*)?$/.exec(value);
  if (double) return double[1];
  if (value === '' || /^[&*!|>[{'"%@`]/.test(value)) return null;
  return value.replace(/[ \t]+#.*$/, '');
}

function scanLines(text) {
  const lines = [];
  let start = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (start < text.length) {
    const newline = text.indexOf('\n', start);
    const end = newline < 0 ? text.length : newline + 1;
    lines.push({ start, end, text: text.slice(start, end).replace(/\r?\n$/, '') });
    start = end;
  }
  return lines;
}

const isQuiet = (line) => /^[ \t]*(?:#.*)?$/.test(line.text);

// Only a single document whose top level is a block mapping with readable keys can be edited by
// lines: a flow-style root, a second document or a merge key could hide or duplicate the section.
function checkDocument(lines) {
  let started = false;
  let marker = false;
  for (const line of lines) {
    if (isQuiet(line)) continue;
    if (!started && !marker && /^(?:%.*|---[ \t]*(?:#.*)?)$/.test(line.text)) {
      marker = line.text.startsWith('---');
      continue;
    }
    // Indented lines and indentless list items belong to the key above them.
    if (started && /^(?:[ \t]|-(?:[ \t]|$))/.test(line.text)) continue;
    if (!readKey(line.text)) throw unsafeShape('its top level is not a single plain YAML mapping');
    started = true;
  }
}

function findBlock(lines) {
  const begins = lines.filter((line) => BEGIN_LINE.test(line.text));
  const ends = lines.filter((line) => END_LINE.test(line.text));
  if (begins.length === 0 && ends.length === 0) return null;
  if (begins.length !== 1 || ends.length !== 1 || ends[0].start < begins[0].start) {
    throw unsafeShape('its CCode-Kit block markers are duplicated or unbalanced');
  }
  return {
    start: begins[0].start,
    end: ends[0].end,
    indent: /^[ \t]*/.exec(begins[0].text)[0],
  };
}

function findHeader(lines, key) {
  const headers = lines.flatMap((line, index) => {
    const parsed = /^[ \t#]/.test(line.text) ? null : readKey(line.text);
    return parsed?.key === key ? [{ line, index, rest: parsed.rest }] : [];
  });
  if (headers.length > 1) throw unsafeShape(`it has more than one top-level "${key}:" key`);
  return headers[0] ?? null;
}

// The lines that belong to the collection under `header`, with the indentation of its entries.
function scanSection(lines, header, spec, block) {
  const section = { indent: null, last: null, lines: [] };
  for (const line of lines.slice(header.index + 1)) {
    const lead = /^[ \t]*/.exec(line.text)[0];
    if (isQuiet(line)) {
      // A "#" line indented deeper than the entries can be the end of a block scalar, so the section reaches at least that far.
      if (section.indent !== null && lead.length > section.indent.length && line.text.length > lead.length) section.last = line;
      continue;
    }
    if (lead.includes('\t')) throw unsafeShape(`the "${spec.key}:" section is indented with tabs`);
    const item = /^ *-(?:[ \t]|$)/.test(line.text);
    if (lead.length === 0 && !(spec.list && item)) {
      if (item && section.indent === null) throw unsafeShape(`"${spec.key}:" holds a list, not a mapping`);
      break;
    }
    if (section.indent === null) {
      if (spec.list !== item) {
        throw unsafeShape(`"${spec.key}:" does not hold ${spec.list ? 'a list' : 'a mapping'}`);
      }
      section.indent = lead;
    } else if (
      lead.length < section.indent.length ||
      (lead.length === section.indent.length && item !== spec.list)
    ) {
      throw unsafeShape(`the "${spec.key}:" section has inconsistent indentation`);
    }
    section.last = line;
    if (!block || line.start < block.start || line.start >= block.end) section.lines.push(line);
  }
  return section;
}

function renderBlock(body, indent, eol) {
  return [BEGIN, ...body, END].map((line) => indent + line).join(eol) + eol;
}

// spec: { key, list, empty, prelude, body(entry) → lines, foreign(sectionLines, sectionIndent) → description
// | null; foreign throws an unsafe-shape error for section syntax it cannot check }
export function managedBlock(spec) {
  const emptyForm = new RegExp(`^[ \\t]*${spec.empty.replace(/(.)/g, '\\$1')}[ \\t]*$`);

  function locate(text) {
    const lines = scanLines(text);
    checkDocument(lines);
    const block = findBlock(lines);
    const header = findHeader(lines, spec.key);
    let form = null;
    if (header) {
      if (/^[ \t]*(?:#.*)?$/.test(header.rest)) form = 'block';
      else if (emptyForm.test(header.rest)) form = 'empty';
      else form = 'inline';
    }
    const section = form === 'block' ? scanSection(lines, header, spec, block) : null;
    const foreign = section ? spec.foreign(section.lines, section.indent ?? '') : null;
    return { block, header, form, section, foreign };
  }

  return {
    create(entry) {
      return `${spec.prelude}${spec.key}:\n${renderBlock(spec.body(entry), '  ', '\n')}`;
    },

    inspect(text) {
      const { block, foreign } = locate(text);
      if (block) return { state: 'owned' };
      return foreign ? { state: 'foreign', what: foreign } : { state: 'absent' };
    },

    upsert(text, entry) {
      const eol = eolOf(text);
      const { block, header, form, section, foreign } = locate(text);
      if (foreign) throw foreignEntry(foreign);
      const body = spec.body(entry);
      if (block) return splice(text, block.start, block.end, renderBlock(body, block.indent, eol));
      if (form === 'inline') {
        throw unsafeShape(`"${spec.key}:" is written inline, which CCode-Kit cannot edit safely`);
      }

      const lead = text.length > 0 && !text.endsWith('\n') ? eol : '';
      if (!header) return text + lead + `${spec.key}:${eol}` + renderBlock(body, '  ', eol);
      if (form === 'empty') {
        const opened = header.line.text.slice(0, header.line.text.length - header.rest.length) + eol;
        return splice(text, header.line.start, header.line.end, opened + renderBlock(body, '  ', eol));
      }
      const at = (section.last ?? header.line).end;
      const prefix = at === text.length && !text.endsWith('\n') ? eol : '';
      return splice(text, at, at, prefix + renderBlock(body, section.indent ?? '  ', eol));
    },

    strip(text) {
      const { block } = locate(text);
      let next = splice(text, block.start, block.end, '');
      const { header, form, section } = locate(next);
      if (form === 'block' && section.last === null) {
        const match = /^(.*?:)[ \t]*(#.*)?$/.exec(header.line.text);
        const closed = match[2] ? `${match[1]} ${spec.empty} ${match[2]}` : `${match[1]} ${spec.empty}`;
        next = splice(next, header.line.start, header.line.start + header.line.text.length, closed);
      }
      return next;
    },
  };
}
