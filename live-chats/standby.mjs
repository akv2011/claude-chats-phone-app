#!/usr/bin/env node
/**
 * standby: the Mac takes over the phone's server while the remote's is down (Arun, 2026-11-19:
 * "I want to still connect even if memory killed", "and vice versa").
 *
 * Runs on the Mac under launchd. Every 30 s it asks the remote's T3 for its page; after two
 * misses in a row it starts T3 on the Mac (its own data folder, ~/.t3-standby, on the
 * Mac's Tailscale address) with the same bridge, mirror and accounts service, and runs
 * the sync every 2 minutes (a miss counts only while the Mac reaches the internet; away, 4 misses); after ten answers in a row from the remote (5 minutes) it stops
 * them. Two was too few: on 2026-11-24 the remote was out of memory and answered one check in
 * three, so the Mac took over and stood down four times in an hour and the phone had neither. The
 * phone is paired with both servers, so it reaches whichever is up. The remote needs no
 * standby for the Mac: it is the primary, and only the Mac's own chats go dark with it.
 *
 * Children are stopped by the pids this process started, never by name.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = os.homedir();
const remote = process.env.STANDBY_WATCH_URL ?? 'http://10.0.0.2:3773/';
const HOST = process.env.STANDBY_HOST ?? '10.0.0.3';
const PORT = 3773;
const CHECK_MS = Number(process.env.STANDBY_CHECK_MS ?? 30_000);
const STEADY_ANSWERS = 10; // answers in a row before the Mac hands back
const SYNC_MS = 120_000;
const HERE = path.dirname(new URL(import.meta.url).pathname);
const NODE = process.execPath;
const LOG_DIR = path.join(HOME, '.local/state/live-chats/standby');
const env = {
  ...process.env,
  PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${HOME}/.local/bin`,
  T3CODE_HOME: path.join(HOME, '.t3-standby'),
  LIVE_CHATS_HOST: 'mac',
  LIVE_CHATS_INSTANCE: 'terminal-chats', // the standby's T3 has no "chats" instance yet (README trap 21)
  T3_SERVER: `ws://${HOST}:${PORT}`,
  T3_BIN: path.join(HOME, 'apps/t3-standby/src/apps/server/dist/bin.mjs'),
  LIVE_CHATS_T3_TOKEN: path.join(HOME, '.config/live-chats/t3-token-mac'),
  T3CODE_TELEMETRY_ENABLED: 'false',
  OTEL_SDK_DISABLED: 'true',
  T3CODE_CLAUDE_VOICE: '1', // voice by Claude's speech service (apps/server/src/speech/claudeVoice.ts)
};
delete env.ANTHROPIC_API_KEY;
delete env.ANTHROPIC_AUTH_TOKEN;

const say = (msg) => console.log(`${new Date().toISOString()} ${msg}`);
fs.mkdirSync(LOG_DIR, { recursive: true });

const children = new Map(); // name -> ChildProcess
function start(name, args) {
  const out = fs.openSync(path.join(LOG_DIR, `${name}.log`), 'a');
  const child = spawn(NODE, args, { env, stdio: ['ignore', out, out] });
  children.set(name, child);
  child.on('exit', (code, signal) => {
    if (children.get(name) === child) children.delete(name);
    say(`${name} exited (${signal ?? code})`);
  });
  say(`started ${name}, pid ${child.pid}`);
}
function stopAll() {
  for (const [name, child] of children) {
    say(`stopping ${name}, pid ${child.pid}`);
    child.kill('SIGTERM');
  }
}

// A miss counts only while the Mac itself is online. Away, the Mac's link is usually the weak one (a captive portal, a
// hotel drop): it took over while the phone still reached the remote, or started a T3 no phone could reach (critic
// finding 6, phone-overhaul-plan.md P7). generate_204 answers 204 only on a real internet path, not through a portal.
const ONLINE_URL = process.env.STANDBY_ONLINE_URL ?? 'http://connectivitycheck.gstatic.com/generate_204';
async function macOnline() {
  try {
    const r = await fetch(ONLINE_URL, { signal: AbortSignal.timeout(5000), redirect: 'manual' });
    return r.status === 204;
  } catch { return false; }
}
// Away, a relayed path drops checks more often: wait 4 misses (about 2 minutes), not 2.
const away = () => { try { return fs.readFileSync(path.join(HOME, '.config/machine-link/mode'), 'utf8').trim() === 'away'; } catch { return false; } };

// A remote starved of memory still answers, only slowly (5 s at 18:21 IST on 12-06, while the phone timed out on it), so
// an answer slower than SLOW_MS counts as a miss: the Mac takes the phone while the remote is slow, not only when it is down.
const SLOW_MS = Number(process.env.STANDBY_SLOW_MS ?? 3000);
async function dellAnswers() {
  const started = Date.now();
  try {
    const r = await fetch(remote, { signal: AbortSignal.timeout(8000) });
    if (r.status >= 500) return false;
    const took = Date.now() - started;
    if (took > SLOW_MS) { say(`the remote answered in ${took} ms, slower than ${SLOW_MS}: counted as a miss`); return false; }
    return true;
  } catch { return false; }
}

let misses = 0;
let answers = 0;
let active = false;
let offline = false;
let lastSync = 0;

async function tick() {
  if (await dellAnswers()) { answers += 1; misses = 0; offline = false; } else if (await macOnline()) { misses += 1; answers = 0; offline = false; } else if (!offline) {
    offline = true;
    say('the remote did not answer, but the Mac is offline itself: not counted');
  }
  if (!active && misses >= (away() ? 4 : 2)) {
    say('the remote is not answering; the Mac takes over');
    active = true;
    start('t3', [env.T3_BIN, 'serve', '--host', HOST, '--port', String(PORT), '--no-browser', path.join(HOME, 'apps/live-chats')]);
    start('cswap-hub', [path.join(HERE, 'cswap-hub.mjs')]);
    setTimeout(() => { if (active) start('mirror', [path.join(HERE, 'live-chats-mirror.mjs')]); }, 20_000);
    lastSync = Date.now() - SYNC_MS + 25_000; // first sync once T3 is up
  } else if (active && answers >= STEADY_ANSWERS) {
    say('the remote answers again; the Mac stands down');
    active = false;
    stopAll();
  }
  if (active) {
    // T3 itself restarts if it died.
    if (!children.has('t3')) start('t3', [env.T3_BIN, 'serve', '--host', HOST, '--port', String(PORT), '--no-browser', path.join(HOME, 'apps/live-chats')]);
    if (Date.now() - lastSync >= SYNC_MS && !children.has('sync')) {
      lastSync = Date.now();
      start('sync', [path.join(HERE, 'live-chats-t3-sync.mjs')]);
    }
  }
}

for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { stopAll(); process.exit(0); });
say(`watching ${remote}`);
for (;;) {
  await tick();
  await new Promise((r) => setTimeout(r, CHECK_MS));
}
