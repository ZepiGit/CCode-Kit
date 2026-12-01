import { StringDecoder } from 'node:string_decoder';

const ANSI = /\x1b\[[0-9;]*m/g;
const DEFAULT_COLUMNS = 80;
const INTERRUPT_EXIT = 130;
const HANGUP_EXIT = 129;

// One alternative per key shape: CSI sequence (arrows etc.), SS3 sequence, a lone ESC,
// CRLF, or any single character. Terminals normally deliver a sequence whole;
// PARTIAL_ESCAPE keeps one that was split across two reads.
const KEY_TOKEN = /\x1b\[[0-?]*[ -\/]*([@-~])|\x1bO([@-~])|\x1b|\r\n|[\s\S]/gu;
const PARTIAL_ESCAPE = /\x1b(?:O|\[[0-?]*[ -\/]*)?$/;

export function createStyle(enabled) {
  const paint = (open, close) => (text) => (enabled ? `\x1b[${open}m${text}\x1b[${close}m` : text);
  return {
    bold: paint(1, 22),
    dim: paint(2, 22),
    green: paint(32, 39),
    red: paint(31, 39),
    cyan: paint(36, 39),
  };
}

function promptError(message, exitCode) {
  return Object.assign(new Error(message), { exitCode });
}

const aborted = () => promptError('Aborted.', INTERRUPT_EXIT);
const inputClosed = () => promptError('Input closed before an answer was given.', 1);
const notInteractive = () => promptError('This prompt needs an interactive terminal.', 1);

function* keysIn(text) {
  for (const [token, csi, ss3] of text.matchAll(KEY_TOKEN)) {
    const final = csi ?? ss3;
    if (final === 'A') yield { name: 'up' };
    else if (final === 'B') yield { name: 'down' };
    else if (final !== undefined || token === '\x1b') yield { name: 'ignore' };
    else if (token === '\r' || token === '\n' || token === '\r\n') yield { name: 'enter' };
    else if (token === '\x03') yield { name: 'interrupt' };
    else if (token === '\x04') yield { name: 'eof' };
    else if (token === '\x7f' || token === '\b') yield { name: 'backspace' };
    else if (token === '\x15') yield { name: 'clear' };
    else if (token < ' ') yield { name: 'ignore' };
    else yield { name: 'char', char: token };
  }
}

// A prompt is a view: `enter` draws it, `key` returns undefined to keep going or { value } /
// { error } to finish, and `leave` runs once when it is done, whichever way it ended.
function secretView(output, question) {
  let value = '';
  return {
    enter: () => output.write(question),
    key({ name, char }) {
      if (name === 'char') value += char;
      else if (name === 'backspace') value = Array.from(value).slice(0, -1).join('');
      else if (name === 'clear') value = '';
      else if (name === 'interrupt') return { error: aborted() };
      else if (name === 'eof') return { error: inputClosed() };
      else if (name === 'enter') {
        const answer = value.trim();
        return answer ? { value: answer } : { error: promptError('API key is empty.', 1) };
      }
    },
    leave: () => output.write('\n'),
  };
}

function menuView({ output, style, question, options, multi }) {
  const width = output.columns > 0 ? output.columns : DEFAULT_COLUMNS;
  const checked = new Set(multi ? options.flatMap((option, index) => (option.checked ? [index] : [])) : []);
  const keyHint = multi
    ? 'Up/Down to move, Space to toggle, Enter to confirm'
    : 'Up/Down to move, 1-9 to pick, Enter to confirm';
  let focus = 0;
  let drawn = 0;

  const frame = () => [
    style.bold(question),
    ...options.map((option, index) => {
      const box = multi ? `[${checked.has(index) ? 'x' : ' '}] ` : '';
      const number = index < 9 ? `${index + 1}. ` : '';
      const hint = option.hint ? style.dim(` (${option.hint})`) : '';
      const line = `${index === focus ? '>' : ' '} ${box}${number}${option.label}`;
      return (index === focus ? style.cyan(line) : line) + hint;
    }),
    style.dim(`  ${keyHint}`),
  ];
  // Lines longer than the terminal wrap, so the rows to rewind are counted, not the lines.
  const rowsOf = (lines) =>
    lines.reduce((sum, line) => sum + Math.max(1, Math.ceil(line.replace(ANSI, '').length / width)), 0);
  const rewind = () => (drawn ? `\x1b[${drawn}A\r\x1b[J` : '');
  const draw = () => {
    const lines = frame();
    output.write(`${rewind()}${lines.join('\n')}\n`);
    drawn = rowsOf(lines);
  };
  const toggle = (index) => {
    if (!checked.delete(index)) checked.add(index);
  };
  const answerLabel = () =>
    multi
      ? options.filter((_, index) => checked.has(index)).map((option) => option.label).join(', ') || 'none'
      : options[focus].label;

  return {
    enter: draw,
    key({ name, char }) {
      if (name === 'interrupt') return { error: aborted() };
      if (name === 'eof') return { error: inputClosed() };
      if (name === 'enter') {
        return {
          value: multi
            ? options.filter((_, index) => checked.has(index)).map((option) => option.value)
            : options[focus].value,
        };
      }
      const digit = name === 'char' && /^[1-9]$/.test(char) ? Number(char) : 0;
      if (name === 'up' || char === 'k') {
        focus = (focus + options.length - 1) % options.length;
      } else if (name === 'down' || char === 'j') {
        focus = (focus + 1) % options.length;
      } else if (digit > 0 && digit <= options.length) {
        focus = digit - 1;
        if (!multi) return { value: options[focus].value };
        toggle(focus);
      } else if (multi && char === ' ') {
        toggle(focus);
      } else {
        return;
      }
      draw();
    },
    leave(outcome) {
      output.write(rewind());
      if (!outcome.error) output.write(`${style.bold(question)}\n${style.cyan(`> ${answerLabel()}`)}\n`);
    },
  };
}

// `exit` ends the process when Ctrl-C or a hangup arrives while no prompt is waiting for it.
export function createPrompter({
  input = process.stdin,
  output = process.stdout,
  env = process.env,
  exit = (code) => process.exit(code),
} = {}) {
  const hasRawMode = typeof input.setRawMode === 'function';
  const interactive = Boolean(input.isTTY && output.isTTY);
  const style = createStyle(Boolean(output.isTTY) && !env.NO_COLOR);

  // From the first prompt until close() the prompter owns the terminal: raw mode stays on and
  // every key is read here. Between prompts the keys are dropped, so what was typed ahead while
  // nothing was asked can never answer the next question.
  let owned = false;
  let ended = false;
  let current = null;
  let decoder = new StringDecoder('utf8');
  let carry = '';

  function acquire() {
    if (owned) return;
    input.setRawMode(true);
    owned = true;
    input.on('data', onData);
    input.on('end', onClosed);
    input.on('close', onClosed);
    input.on('error', onError);
    // Node restores the terminal itself on SIGINT and SIGTERM, but not on SIGHUP.
    process.once('SIGHUP', onHangup);
    input.resume();
  }

  function release() {
    if (!owned) return;
    owned = false;
    input.off('data', onData);
    input.off('end', onClosed);
    input.off('close', onClosed);
    input.off('error', onError);
    process.off('SIGHUP', onHangup);
    try {
      input.setRawMode(false);
    } catch {}
    input.pause();
  }

  function finish(outcome) {
    const prompt = current;
    if (!prompt) return;
    current = null;
    try {
      prompt.view.leave(outcome);
    } finally {
      if (outcome.error) {
        release();
        prompt.reject(outcome.error);
      } else {
        prompt.resolve(outcome.value);
      }
    }
  }

  function route(key) {
    if (!current) {
      if (key.name === 'interrupt') {
        release();
        output.write('Aborted.\n');
        exit(INTERRUPT_EXIT);
      }
      return;
    }
    let outcome;
    try {
      outcome = current.view.key(key);
    } catch (error) {
      outcome = { error };
    }
    if (outcome) finish(outcome);
  }

  function onData(chunk) {
    let text = carry + (typeof chunk === 'string' ? chunk : decoder.write(chunk));
    carry = '';
    const partial = PARTIAL_ESCAPE.exec(text);
    if (partial) {
      carry = partial[0];
      text = text.slice(0, partial.index);
    }
    for (const key of keysIn(text)) {
      if (!owned) return;
      route(key);
    }
  }

  function onClosed() {
    ended = true;
    release();
    finish({ error: inputClosed() });
  }

  function onError(error) {
    ended = true;
    release();
    finish({ error });
  }

  function onHangup() {
    finish({ error: aborted() });
    release();
    exit(HANGUP_EXIT);
  }

  function open(view) {
    return new Promise((resolve, reject) => {
      if (ended || input.readableEnded || input.destroyed) throw inputClosed();
      if (current) throw new Error('Another prompt is already open.');
      acquire();
      decoder = new StringDecoder('utf8');
      carry = '';
      current = { view, resolve, reject };
      try {
        view.enter();
      } catch (error) {
        finish({ error });
      }
    });
  }

  function menu(question, options, multi) {
    if (!interactive || !hasRawMode) throw notInteractive();
    if (!Array.isArray(options) || options.length === 0) throw new TypeError('options must be a non-empty array');
    return open(menuView({ output, style, question, options, multi }));
  }

  return {
    interactive,
    async secret(question) {
      if (!input.isTTY || !hasRawMode) throw notInteractive();
      return open(secretView(output, question));
    },
    async select(question, options) {
      return menu(question, options, false);
    },
    async multiselect(question, options) {
      return menu(question, options, true);
    },
    close() {
      finish({ error: aborted() });
      release();
    },
  };
}
