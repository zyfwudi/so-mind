#!/usr/bin/env node
// Restart a command when watched files change.
// Usage: watch-run.mjs [--ext js,py] <dir>... -- <cmd> [args...]
import { spawn } from 'node:child_process';
import { watch } from 'node:fs';

const argv = process.argv.slice(2);
const sep = argv.indexOf('--');
if (sep < 0 || sep === argv.length - 1) {
  console.error('usage: watch-run.mjs [--ext js,py] <dir>... -- <cmd> [args...]');
  process.exit(2);
}
const head = argv.slice(0, sep);
const cmd = argv.slice(sep + 1);

let exts = null;
const dirs = [];
for (let i = 0; i < head.length; i++) {
  if (head[i] === '--ext') exts = head[++i].split(',').map((e) => `.${e}`);
  else dirs.push(head[i]);
}

// tsup cleans dist before each rebuild, so wait for the writes to settle before restarting.
const DEBOUNCE_MS = 1000;
const KILL_GRACE_MS = 3000;

let child = null;
let stopping = false;
let timer = null;

const relevant = (file) => {
  if (!file) return true;
  if (file.includes('node_modules') || file.includes('__pycache__')) return false;
  return !exts || exts.some((e) => file.endsWith(e));
};

// The child leads its own process group so wrappers such as `pnpm` die with it.
const killChild = () =>
  new Promise((resolve) => {
    if (!child) return resolve();
    const c = child;
    const force = setTimeout(() => signal(c, 'SIGKILL'), KILL_GRACE_MS);
    c.once('exit', () => {
      clearTimeout(force);
      resolve();
    });
    signal(c, 'SIGTERM');
  });

const signal = (c, sig) => {
  try {
    process.kill(-c.pid, sig);
  } catch {}
};

const start = () => {
  const c = spawn(cmd[0], cmd.slice(1), { stdio: 'inherit', detached: true });
  child = c;
  c.on('exit', (code, sig) => {
    if (child === c) child = null;
    if (!stopping && code !== 0 && code !== null) {
      console.error(`[watch-run] exited (${sig ?? code}); waiting for changes`);
    }
  });
};

const restart = async () => {
  await killChild();
  if (!stopping) start();
};

const onChange = (_event, file) => {
  if (!relevant(file)) return;
  clearTimeout(timer);
  timer = setTimeout(restart, DEBOUNCE_MS);
};

for (const dir of dirs) {
  try {
    watch(dir, { recursive: true }, onChange);
  } catch (err) {
    // A dir that does not exist yet (first build) is fine: the build creates it.
    console.error(`[watch-run] cannot watch ${dir}: ${err.message}`);
  }
}

const stop = async () => {
  stopping = true;
  await killChild();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

start();
