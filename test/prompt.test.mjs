import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test, { afterEach } from 'node:test';
import { createPrompter } from '../src/prompt.mjs';

const UP = '\x1b[A';
const DOWN = '\x1b[B';
const ENTER = '\r';
const CTRL_C = '\x03';

// A prompt that never settles would otherwise hang the run instead of failing it.
const prompt = (name, fn) => test(name, { timeout: 5000 }, fn);

// Attaches a handler right away so a rejection that lands during `press` is not unhandled.
const settle = (promise) => promise.then((value) => ({ value }), (error) => ({ error }));

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function isPending(promise) {
  let settled = false;
  promise.then(
    () => (settled = true),
    () => (settled = true),
  );
  await delay(20);
  return !settled;
}

// Replays the cursor movement the prompter emits, so tests can assert on what the user
// would see rather than on escape sequences.
function replay(text) {
  const rows = [''];
  let row = 0;
  let col = 0;
  for (let i = 0; i < text.length; i++) {
    const escape = /^\x1b\[([0-9;?]*)([A-Za-z])/.exec(text.slice(i));
    if (escape) {
      const [sequence, params, final] = escape;
      i += sequence.length - 1;
      if (final === 'A') row = Math.max(0, row - Number(params || 1));
      else if (final === 'J') {
        rows[row] = rows[row].slice(0, col);
        rows.length = row + 1;
      }
      continue;
    }
    if (text[i] === '\r') col = 0;
    else if (text[i] === '\n') {
      row += 1;
      col = 0;
      rows[row] ??= '';
    } else {
      rows[row] = rows[row].slice(0, col) + text[i] + rows[row].slice(col + 1);
      col += 1;
    }
  }
  return rows.filter((line, index) => line !== '' || index < rows.length - 1);
}

const prompters = [];
afterEach(() => {
  for (const prompter of prompters.splice(0)) prompter.close();
});

function terminal({ tty = true, columns = 80, env = { NO_COLOR: '1' } } = {}) {
  const input = new PassThrough();
  input.isTTY = tty;
  const rawModes = [];
  input.setRawMode = (mode) => {
    rawModes.push(mode);
    return input;
  };
  const chunks = [];
  const output = {
    isTTY: tty,
    columns,
    write(text) {
      chunks.push(text);
      return true;
    },
  };
  // The real exit would end the test run.
  const exits = [];
  const prompter = createPrompter({ input, output, env, exit: (code) => exits.push(code) });
  prompters.push(prompter);
  return {
    input,
    rawModes,
    exits,
    prompter,
    written: () => chunks.join(''),
    screen: () => replay(chunks.join('')),
    async press(...keys) {
      for (const key of keys) input.write(key);
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

const OPTIONS = [
  { label: 'First', value: 'one', hint: 'the default' },
  { label: 'Second', value: 'two' },
  { label: 'Third', value: 'three' },
];

prompt('select shows the question, numbered options, a hint and a key hint', async () => {
  const term = terminal();
  const answer = term.prompter.select('Pick one?', OPTIONS);
  await term.press();

  assert.deepEqual(term.screen(), [
    'Pick one?',
    '> 1. First (the default)',
    '  2. Second',
    '  3. Third',
    '  Up/Down to move, 1-9 to pick, Enter to confirm',
  ]);
  assert.ok(!term.written().includes('\x1b[?25'), 'the cursor is never hidden, so no signal can leave it hidden');

  await term.press(ENTER);
  assert.equal(await answer, 'one');
});

prompt('arrow keys, j and k move the focus and wrap around', async () => {
  const term = terminal();
  const first = term.prompter.select('Pick one?', OPTIONS);
  await term.press(DOWN, DOWN, ENTER);
  assert.equal(await first, 'three');

  const second = term.prompter.select('Pick one?', OPTIONS);
  await term.press(UP, ENTER);
  assert.equal(await second, 'three');

  const third = term.prompter.select('Pick one?', OPTIONS);
  await term.press(DOWN, DOWN, DOWN, ENTER);
  assert.equal(await third, 'one');

  const fourth = term.prompter.select('Pick one?', OPTIONS);
  await term.press('j', 'j', 'k', ENTER);
  assert.equal(await fourth, 'two');
});

prompt('the menu redraws in place and collapses to the answer', async () => {
  const term = terminal();
  const answer = term.prompter.select('Pick one?', OPTIONS);
  await term.press(DOWN);
  assert.deepEqual(term.screen(), [
    'Pick one?',
    '  1. First (the default)',
    '> 2. Second',
    '  3. Third',
    '  Up/Down to move, 1-9 to pick, Enter to confirm',
  ]);

  await term.press(ENTER);
  assert.equal(await answer, 'two');
  assert.deepEqual(term.screen(), ['Pick one?', '> Second']);
});

prompt('a digit picks that option without Enter; digits beyond the options are ignored', async () => {
  const term = terminal();
  const answer = term.prompter.select('Pick one?', OPTIONS);
  await term.press('9', '0', 'x', '2');
  assert.equal(await answer, 'two');
});

prompt('a CRLF counts as one Enter', async () => {
  const term = terminal();
  const first = term.prompter.select('Pick one?', OPTIONS);
  await term.press('\r\n');
  assert.equal(await first, 'one');

  const second = term.prompter.select('Pick one?', OPTIONS);
  await term.press('3');
  assert.equal(await second, 'three');
});

prompt('keys typed while no prompt is open never answer the next prompt', async () => {
  const term = terminal();
  const first = term.prompter.select('Continue?', OPTIONS);
  await term.press('2');
  assert.equal(await first, 'two');

  // The user keeps typing while the program is busy with something else.
  await term.press(ENTER);
  await delay(20);
  await term.press(ENTER, 'x', DOWN, '1');
  await delay(20);

  const second = term.prompter.select('Start automatically?', OPTIONS);
  assert.equal(await isPending(second), true);
  assert.deepEqual(term.screen().slice(-5), [
    'Start automatically?',
    '> 1. First (the default)',
    '  2. Second',
    '  3. Third',
    '  Up/Down to move, 1-9 to pick, Enter to confirm',
  ]);

  await term.press('3');
  assert.equal(await second, 'three');
});

prompt('keys typed in the same read as an answer are dropped too', async () => {
  const term = terminal();
  const first = term.prompter.select('Continue?', OPTIONS);
  await term.press('2\r\r');
  assert.equal(await first, 'two');

  const second = term.prompter.select('Start automatically?', OPTIONS);
  assert.equal(await isPending(second), true);
  await term.press(ENTER);
  assert.equal(await second, 'one');
});

prompt('typed-ahead keys do not reach a secret prompt either', async () => {
  const term = terminal();
  const first = term.prompter.select('Continue?', OPTIONS);
  await term.press('1');
  await first;

  await term.press('typed', 'ahead', ENTER);
  await delay(20);

  const key = term.prompter.secret('Key: ');
  assert.equal(await isPending(key), true);
  await term.press('right', ENTER);
  assert.equal(await key, 'right');
});

prompt('the terminal stays in raw mode between prompts and is restored by close()', async () => {
  const term = terminal();
  const first = term.prompter.select('Pick one?', OPTIONS);
  await term.press('1');
  await first;
  assert.deepEqual(term.rawModes, [true]);
  assert.equal(term.input.listenerCount('data'), 1);

  const second = term.prompter.select('Pick one?', OPTIONS);
  await term.press('2');
  await second;
  assert.deepEqual(term.rawModes, [true]);

  term.prompter.close();
  term.prompter.close();
  assert.deepEqual(term.rawModes, [true, false]);
  assert.equal(term.input.listenerCount('data'), 0);
  assert.equal(term.input.isPaused(), true);
});

prompt('Ctrl-C between prompts ends the program with 130 and restores the terminal', async () => {
  const term = terminal();
  const first = term.prompter.select('Pick one?', OPTIONS);
  await term.press('1');
  await first;
  assert.deepEqual(term.exits, []);

  await term.press(CTRL_C);
  assert.deepEqual(term.exits, [130]);
  assert.deepEqual(term.rawModes, [true, false]);
  assert.equal(term.input.listenerCount('data'), 0);
  assert.ok(term.written().endsWith('Aborted.\n'));

  await term.press(CTRL_C);
  assert.deepEqual(term.exits, [130]);
});

prompt('an interrupt typed right behind an answer still aborts', async () => {
  const term = terminal();
  const first = term.prompter.select('Pick one?', OPTIONS);
  await term.press(`2${CTRL_C}`);
  assert.equal(await first, 'two');
  assert.deepEqual(term.exits, [130]);
  assert.deepEqual(term.rawModes, [true, false]);
});

prompt('Ctrl-C at a prompt aborts with exit code 130 and releases the terminal', async () => {
  const term = terminal();
  const answer = settle(term.prompter.select('Pick one?', OPTIONS));
  await term.press(DOWN);
  await term.press(CTRL_C);

  const { error } = await answer;
  assert.equal(error.message, 'Aborted.');
  assert.equal(error.exitCode, 130);
  assert.deepEqual(term.rawModes, [true, false]);
  assert.deepEqual(term.screen(), []);
  assert.deepEqual(term.exits, []);
});

prompt('a hangup while a menu is open restores the terminal and exits with 129', async () => {
  const term = terminal();
  const before = process.listenerCount('SIGHUP');
  const answer = settle(term.prompter.select('Pick one?', OPTIONS));
  await term.press();
  assert.equal(process.listenerCount('SIGHUP'), before + 1);

  process.emit('SIGHUP');
  const { error } = await answer;
  assert.equal(error.exitCode, 130);
  assert.deepEqual(term.exits, [129]);
  assert.deepEqual(term.rawModes, [true, false]);
  assert.equal(process.listenerCount('SIGHUP'), before);
});

prompt('closed input rejects instead of answering, and restores the terminal', async () => {
  const term = terminal();
  const answer = settle(term.prompter.select('Pick one?', OPTIONS));
  await term.press(DOWN);
  term.input.end();

  const { error } = await answer;
  assert.match(error.message, /Input closed/);
  assert.equal(error.exitCode, 1);
  assert.deepEqual(term.rawModes, [true, false]);

  await assert.rejects(term.prompter.select('Again?', OPTIONS), /Input closed/);
  assert.deepEqual(term.rawModes, [true, false]);
});

prompt('input that closes between prompts rejects the next prompt', async () => {
  const term = terminal();
  const first = term.prompter.select('Pick one?', OPTIONS);
  await term.press('1');
  await first;

  term.input.end();
  await delay(10);
  assert.deepEqual(term.rawModes, [true, false]);
  await assert.rejects(term.prompter.secret('Key: '), /Input closed/);
  assert.equal(term.written().includes('Key: '), false);
});

prompt('close() cancels a pending prompt and restores the terminal', async () => {
  const term = terminal();
  const answer = term.prompter.select('Pick one?', OPTIONS);
  const rejected = assert.rejects(answer, (error) => error.exitCode === 130);
  await term.press();
  term.prompter.close();

  await rejected;
  assert.deepEqual(term.rawModes, [true, false]);
});

prompt('only one prompt can be open at a time', async () => {
  const term = terminal();
  const first = term.prompter.select('Pick one?', OPTIONS);
  await assert.rejects(term.prompter.select('Pick another?', OPTIONS), /already open/);
  await term.press('1');
  assert.equal(await first, 'one');
});

prompt('menus refuse to run without an interactive terminal', async () => {
  const term = terminal({ tty: false });
  assert.equal(term.prompter.interactive, false);
  await assert.rejects(term.prompter.select('Pick one?', OPTIONS), /interactive terminal/);
  await assert.rejects(term.prompter.multiselect('Pick?', OPTIONS), /interactive terminal/);
  await assert.rejects(term.prompter.secret('Key: '), /interactive terminal/);
  assert.deepEqual(term.rawModes, []);
  assert.equal(term.written(), '');
});

prompt('interactive needs both input and output to be terminals', () => {
  const both = terminal();
  assert.equal(both.prompter.interactive, true);

  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => input;
  const piped = createPrompter({ input, output: { isTTY: false, write() {} } });
  assert.equal(piped.interactive, false);
});

prompt('multiselect starts from the checked options and toggles with Space or a digit', async () => {
  const term = terminal();
  const options = [
    { label: 'Alpha', value: 'a', checked: true },
    { label: 'Beta', value: 'b', checked: true },
    { label: 'Gamma', value: 'c' },
  ];
  const answer = term.prompter.multiselect('Which?', options);
  await term.press();
  assert.deepEqual(term.screen(), [
    'Which?',
    '> [x] 1. Alpha',
    '  [x] 2. Beta',
    '  [ ] 3. Gamma',
    '  Up/Down to move, Space to toggle, Enter to confirm',
  ]);

  // Space unchecks Alpha, the digit 2 unchecks Beta and moves the focus there.
  await term.press(' ', DOWN, DOWN, ' ', '2');
  assert.deepEqual(term.screen().slice(1, 4), ['  [ ] 1. Alpha', '> [ ] 2. Beta', '  [x] 3. Gamma']);

  await term.press(ENTER);
  assert.deepEqual(await answer, ['c']);
  assert.deepEqual(term.screen(), ['Which?', '> Gamma']);
});

prompt('multiselect returns values in option order, and an empty selection is an empty list', async () => {
  const term = terminal();
  const options = [
    { label: 'Alpha', value: 'a' },
    { label: 'Beta', value: 'b' },
  ];
  const both = term.prompter.multiselect('Which?', options);
  await term.press('2', '1', ENTER);
  assert.deepEqual(await both, ['a', 'b']);

  const none = term.prompter.multiselect('Which?', options);
  await term.press(ENTER);
  assert.deepEqual(await none, []);
  assert.deepEqual(term.screen().slice(-2), ['Which?', '> none']);
});

prompt('multiselect aborts on Ctrl-C like select', async () => {
  const term = terminal();
  const answer = settle(term.prompter.multiselect('Which?', [{ label: 'Alpha', value: 'a' }]));
  await term.press(' ', CTRL_C);
  const { error } = await answer;
  assert.equal(error.message, 'Aborted.');
  assert.equal(error.exitCode, 130);
  assert.deepEqual(term.rawModes, [true, false]);
});

prompt('secret returns the trimmed entry, never echoes it, and ends the line', async () => {
  const term = terminal();
  const answer = term.prompter.secret('API key: ');
  await term.press('  sk-secret-', 'abcX', '\x7f', '123', '  ', ENTER);

  assert.equal(await answer, 'sk-secret-abc123');
  assert.equal(term.written(), 'API key: \n');
  term.prompter.close();
  assert.deepEqual(term.rawModes, [true, false]);
});

prompt('secret ignores arrow keys, even when the sequence arrives in pieces', async () => {
  const term = terminal();
  const answer = term.prompter.secret('Key: ');
  await term.press('ab', UP, DOWN, '\x1b', '[A', '\x1b[', 'B', 'cd', ENTER);
  assert.equal(await answer, 'abcd');
});

prompt('secret keeps multi-byte characters that arrive split across reads', async () => {
  const term = terminal();
  const answer = term.prompter.secret('Key: ');
  const euro = Buffer.from('€');
  await term.press(Buffer.concat([Buffer.from('a'), euro.subarray(0, 1)]), euro.subarray(1), Buffer.from('b\r'));
  assert.equal(await answer, 'a€b');
});

prompt('secret: Ctrl-U clears the line, an empty entry is refused, Ctrl-C aborts', async () => {
  const term = terminal();
  const cleared = term.prompter.secret('Key: ');
  await term.press('wrong', '\x15', 'right', ENTER);
  assert.equal(await cleared, 'right');

  const empty = settle(term.prompter.secret('Key: '));
  await term.press('   ', ENTER);
  const emptyResult = await empty;
  assert.equal(emptyResult.error.message, 'API key is empty.');
  assert.equal(emptyResult.error.exitCode, 1);

  const aborted = settle(term.prompter.secret('Key: '));
  await term.press('half', CTRL_C);
  const abortedResult = await aborted;
  assert.equal(abortedResult.error.message, 'Aborted.');
  assert.equal(abortedResult.error.exitCode, 130);
  assert.doesNotMatch(term.written(), /wrong|right|half/);
  // One session for the first entry and the failed one, a new one for the last.
  assert.deepEqual(term.rawModes, [true, false, true, false]);
});

prompt('secret works when only the output is not a terminal, and rejects on closed input', async () => {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => input;
  const chunks = [];
  const prompter = createPrompter({ input, output: { isTTY: false, write: (text) => chunks.push(text) } });
  prompters.push(prompter);

  const answer = settle(prompter.secret('Key: '));
  input.end();
  const { error } = await answer;
  assert.match(error.message, /Input closed/);
  assert.deepEqual(chunks, ['Key: ', '\n']);
});

prompt('prompts can follow each other on the same input', async () => {
  const term = terminal();
  const choice = term.prompter.select('Pick one?', OPTIONS);
  await term.press('2');
  assert.equal(await choice, 'two');

  const key = term.prompter.secret('Key: ');
  await term.press('abc', ENTER);
  assert.equal(await key, 'abc');

  const several = term.prompter.multiselect('Which?', [{ label: 'Alpha', value: 'a' }]);
  await term.press('1', ENTER);
  assert.deepEqual(await several, ['a']);
  assert.deepEqual(term.rawModes, [true]);

  term.prompter.close();
  assert.deepEqual(term.rawModes, [true, false]);
});

prompt('NO_COLOR removes styling, a color terminal gets it', async () => {
  const plain = terminal({ env: { NO_COLOR: '1' } });
  const first = plain.prompter.select('Pick one?', OPTIONS);
  await plain.press(ENTER);
  await first;
  assert.doesNotMatch(plain.written(), /\x1b\[[0-9;]*m/);

  const colored = terminal({ env: {} });
  const second = colored.prompter.select('Pick one?', OPTIONS);
  await colored.press(ENTER);
  await second;
  assert.match(colored.written(), /\x1b\[1mPick one\?\x1b\[22m/);
  assert.match(colored.written(), /\x1b\[36m> 1\. First\x1b\[39m/);
});

prompt('long lines wrap, so the redraw rewinds by rows rather than lines', async () => {
  const term = terminal({ columns: 20 });
  const answer = term.prompter.select('Start the proxy automatically?', [
    { label: 'Yes', value: true },
    { label: 'No', value: false },
  ]);
  await term.press(DOWN);
  // 30-char question: 2 rows, two options: 1 row each, 48-char key hint: 3 rows.
  assert.ok(term.written().includes('\x1b[7A\r\x1b[J'), JSON.stringify(term.written()));
  await term.press(ENTER);
  assert.equal(await answer, false);
});

prompt('menus need at least one option', async () => {
  const term = terminal();
  await assert.rejects(term.prompter.select('Pick?', []), TypeError);
  await assert.rejects(term.prompter.multiselect('Pick?', undefined), TypeError);
  assert.deepEqual(term.rawModes, []);
});
