// runner stop — kills the :3000 listener only when it is this checkout's Next
// server. Other Next/CRA dev servers default to :3000 too, and they are node.exe
// as well, so the command line, not the image name, decides.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { stop } from '../runner.mjs';

const root = join('X:', 'co');
const ourNext = `"C:\\Program Files\\nodejs\\node.exe" ${join(root, 'web', 'node_modules', 'next', 'dist', 'bin', 'next')} start -H 127.0.0.1 -p 3000`;

const row = (addr, state, pid) => `  TCP    ${addr}    0.0.0.0:0    ${state}    ${pid}`;

/** run() fake: netstat prints `rows`; powershell prints `who[pid]` as base64 of "name\ncmdline", as stop() asks it to. */
function fakeRun(t, rows, who = {}, killStatus = 0) {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const calls = [];
  const run = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === 'netstat') return { status: 0, stdout: `\r\nActive Connections\r\n\r\n${rows.join('\r\n')}\r\n` };
    if (cmd === 'powershell') {
      const pid = /ProcessId=(\d+)/.exec(args.at(-1))[1];
      return { status: 0, stdout: `${Buffer.from((who[pid] || ['', '']).join('\n')).toString('base64')}\r\n` };
    }
    if (cmd === 'taskkill') return { status: killStatus, stdout: `SUCCESS: The process with PID ${args[1]} has been terminated.` };
    throw new Error(`unexpected ${cmd}`);
  };
  const kills = () => calls.filter(c => c[0] === 'taskkill').map(c => c.slice(1).join(' '));
  return { run, calls, kills };
}

test('kills this checkout\'s Next listener and returns taskkill\'s status', t => {
  const f = fakeRun(t, [row('127.0.0.1:3000', 'LISTENING', 28204)], { 28204: ['node.exe', ourNext] });
  assert.equal(stop({ root, run: f.run }), 0);
  assert.deepEqual(f.kills(), ['/pid 28204 /t /f']);
});

test('a failed taskkill is the exit code, and a missing status counts as 1', t => {
  for (const [status, want] of [[128, 128], [null, 1]]) {
    const f = fakeRun(t, [row('127.0.0.1:3000', 'LISTENING', 28204)], { 28204: ['node.exe', ourNext] }, status);
    assert.equal(stop({ root, run: f.run }), want);
    assert.deepEqual(f.kills(), ['/pid 28204 /t /f']);
  }
});

test('a non-ASCII checkout path still matches its own Next', t => {
  const uroot = join('X:', 'Jürgen 日本', 'co');
  const cmd = `"C:\\Program Files\\nodejs\\node.exe" ${join(uroot, 'web', 'node_modules', 'next', 'dist', 'bin', 'next')} start`;
  const f = fakeRun(t, [row('127.0.0.1:3000', 'LISTENING', 28204)], { 28204: ['node.exe', cmd] });
  assert.equal(stop({ root: uroot, run: f.run }), 0);
  assert.deepEqual(f.kills(), ['/pid 28204 /t /f']);
});

test('leaves a non-node listener running', t => {
  const f = fakeRun(t, [row('0.0.0.0:3000', 'LISTENING', 512)], { 512: ['grafana-server.exe', 'C:\\grafana\\bin\\grafana-server.exe'] });
  assert.equal(stop({ root, run: f.run }), 1);
  assert.deepEqual(f.kills(), []);
});

test('leaves another checkout\'s node.exe Next dev server running', t => {
  const other = `"C:\\Program Files\\nodejs\\node.exe" ${join('X:', 'other-app', 'node_modules', 'next', 'dist', 'bin', 'next')} dev`;
  const f = fakeRun(t, [row('127.0.0.1:3000', 'LISTENING', 900)], { 900: ['node.exe', other] });
  assert.equal(stop({ root, run: f.run }), 1);
  assert.deepEqual(f.kills(), []);
});

test('no LISTENING row on :3000 is a no-op that only asks netstat', t => {
  const f = fakeRun(t, [
    row('127.0.0.1:3000', 'ESTABLISHED', 28204),
    row('127.0.0.1:3000', 'TIME_WAIT', 0),
    row('127.0.0.1:30001', 'LISTENING', 77),
  ]);
  assert.equal(stop({ root, run: f.run }), 0);
  assert.deepEqual(f.calls.map(c => c[0]), ['netstat']);
});

test('a listener that exited before the identity lookup is not killed', t => {
  const f = fakeRun(t, [row('127.0.0.1:3000', 'LISTENING', 28204)]);
  assert.equal(stop({ root, run: f.run }), 1);
  assert.deepEqual(f.kills(), []);
});

test('with a foreign listener printed first, only ours is killed', t => {
  const f = fakeRun(t, [row('0.0.0.0:3000', 'LISTENING', 900), row('127.0.0.1:3000', 'LISTENING', 28204)], {
    900: ['node.exe', 'node C:\\elsewhere\\server.js'],
    28204: ['node.exe', ourNext],
  });
  assert.equal(stop({ root, run: f.run }), 0);
  assert.deepEqual(f.kills(), ['/pid 28204 /t /f']);
});

test('the command-line match ignores case', t => {
  const f = fakeRun(t, [row('127.0.0.1:3000', 'LISTENING', 28204)], { 28204: ['Node.exe', ourNext.toUpperCase()] });
  assert.equal(stop({ root, run: f.run }), 0);
  assert.deepEqual(f.kills(), ['/pid 28204 /t /f']);
});
