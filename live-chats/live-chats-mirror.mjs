#!/usr/bin/env node
/**
 * live-chats-mirror: whatever happens in a chat's own terminal, on the Mac or the remote,
 * shows up in its T3 thread within seconds, so the phone views the chats the way the
 * Mac's terminals do (Arun, 2026-11-19: "it needs to be viewer").
 *
 * T3 copies a chat's history once, when the sync imports it. Every 3 s this reads only
 * the transcript bytes added since its last read (one script per machine, so one ssh
 * for every Mac chat) and appends the new user and assistant messages through
 * server.appendAcpRegistryMessages (this repo's T3 change), keyed by the transcript
 * entry's uuid, so a resend is a no-op. Bytes a phone turn covered are skipped: the
 * phone showed that turn as it streamed (PHONE_TURNS, noted by the bridge).
 *
 * A chat met for the first time resumes right after the last message its thread holds,
 * found by text in the transcript's tail; offsets persist in
 * ~/.local/state/live-chats/mirror-offsets.json.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { COMPACTED, HERE, PHONE_TURNS, allChats, chatsOn, isNamed, isTypedIn, phoneMarkdown, run, transcript, userWords } from './chats.mjs';
import { INSTANCE, T3_DB as DB, connect } from './t3rpc.mjs';

const TICK_MS = 3000;
// Away (the Mac's machine-link mode, which its recorder copies to the remote as mac-mode), the other machine's chats are
// listed and read every 10th tick, 30 s: each tick sent about 45 KB over the link, some 1.2 GB a day against the away
// cap (12-03, phone-overhaul-plan.md P7). The chats on this machine stay at 3 s.
const AWAY_EVERY = 10;
const otherAway = () => { try { return fs.readFileSync(path.join(os.homedir(), '.config/machine-link/mac-mode'), 'utf8').trim() === 'away'; } catch { return false; } };
let ticks = 0;
const MAX_READ = 512 * 1024; // per chat per tick; a burst catches up over the next ticks
const FIRST_LOOK = 1_000_000; // how far back a first look searches for the thread's last message
const OPEN_TURN_MAX_MS = 15 * 60_000; // a phone turn noted with no end is ignored after this
const STATE = path.join(os.homedir(), '.local/state/live-chats/mirror-offsets.json');

let offsets = {};
try { offsets = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { /* first run */ }
function saveOffsets() {
  fs.mkdirSync(path.dirname(STATE), { recursive: true });
  fs.writeFileSync(`${STATE}.tmp`, JSON.stringify(offsets));
  fs.renameSync(`${STATE}.tmp`, STATE);
}

/** The user and assistant text of one transcript entry, as thread messages. */
export function messagesOf(entry) {
  if (entry.isSidechain || entry.isMeta || !entry.uuid) return [];
  const content = entry.message?.content;
  const texts = typeof content === 'string' ? [content] : (content ?? []).filter((b) => b.type === 'text').map((b) => b.text);
  const createdAt = entry.timestamp ?? new Date().toISOString();
  if (entry.isCompactSummary) return [{ key: entry.uuid, role: 'assistant', text: COMPACTED, createdAt }];
  if (entry.type === 'user') {
    // "<command-name>", "<local-command-stdout>" and system notes are not what anyone typed.
    const words = texts.filter((t) => !t.startsWith('<')).map(userWords).filter((t) => t.trim());
    return words.length ? [{ key: entry.uuid, role: 'user', text: words.join('\n'), createdAt }] : [];
  }
  if (entry.type === 'assistant') {
    const text = texts.filter((t) => t.trim()).join('\n\n');
    return text ? [{ key: entry.uuid, role: 'assistant', text: phoneMarkdown(text), createdAt }] : [];
  }
  return [];
}

/** Complete lines of a chunk that starts at byte `start`, each with its own start byte. */
export function linesAt(chunk, start) {
  const out = [];
  let pos = 0;
  for (;;) {
    const nl = chunk.indexOf(0x0a, pos);
    if (nl === -1) break;
    out.push({ at: start + pos, end: start + nl + 1, text: chunk.subarray(pos, nl).toString('utf8') });
    pos = nl + 1;
  }
  return out;
}

/**
 * The thread messages of `lines` the mirror appends, and the byte it reached. Skips the bytes a
 * finished phone turn covered. While one runs, stops at the first message typed in or queued
 * after it began: by the bridge's own rule that one is the phone's. A message sent to a busy
 * chat is only queued (no user entry) and the bridge streams the turn from there, so going past
 * it showed every reply twice (11-22).
 */
export function pickMessages(lines, turns, offset, now = Date.now()) {
  const mine = turns.filter((t) => t.to !== null || now - t.at < OPEN_TURN_MAX_MS);
  const openFrom = Math.min(...mine.filter((t) => t.to === null).map((t) => t.from));
  const messages = [];
  let reached = offset;
  for (const line of lines) {
    let entry;
    try { entry = JSON.parse(line.text); } catch { entry = null; }
    if (line.at >= openFrom && entry && (isTypedIn(entry) || (entry.type === 'queue-operation' && entry.operation === 'enqueue'))) break;
    reached = line.end;
    if (!entry || mine.some((t) => t.to !== null && line.at >= t.from && line.at < t.to)) continue;
    messages.push(...messagesOf(entry));
  }
  return { messages, reached };
}

export function phoneTurns() {
  const bySession = new Map();
  let text = '';
  try { text = fs.readFileSync(PHONE_TURNS, 'utf8'); } catch { return bySession; }
  for (const line of text.split('\n')) {
    let t;
    try { t = JSON.parse(line); } catch { continue; }
    if (!bySession.has(t.sessionId)) bySession.set(t.sessionId, []);
    const list = bySession.get(t.sessionId);
    // A turn's end note shares its start note's id; notes before ids shared `from`.
    const open = list.find((x) => x.to === null && (t.id ? x.id === t.id : x.from === t.from));
    if (open) Object.assign(open, t); else list.push(t);
  }
  return bySession;
}

const sqlite = (sql, ...args) => {
  const out = execFileSync('sqlite3', ['-readonly', '-json', DB, sql.replace(/\?/g, () => `'${String(args.shift()).replace(/'/g, "''")}'`)], { encoding: 'utf8' });
  return out.trim() ? JSON.parse(out) : [];
};

// A thread T3 handed to a new session while its chat still ran keeps that session id; the bridge
// notes it in aliases.json (new id -> chat id), and the chat's terminal turns go to that thread.
const SESSION_ALIASES = path.join(os.homedir(), '.local/state/live-chats/aliases.json');
function threadSessionOf(chatId) {
  let best = null;
  try {
    for (const [from, { to, at }] of Object.entries(JSON.parse(fs.readFileSync(SESSION_ALIASES, 'utf8')))) {
      if (to === chatId && (!best || at > best.at)) best = { from, at };
    }
  } catch { /* none yet */ }
  return best?.from ?? chatId;
}

/** The text of the newest user or assistant message the chat's thread holds; undefined when not imported. */
function lastThreadText(sessionId) {
  const [thread] = sqlite(`select t.thread_id as id from orchestration_v2_projection_provider_threads p
    join orchestration_v2_projection_threads t on t.thread_id = p.thread_id
    where p.provider_instance_id = ? and json_extract(p.payload_json, '$.nativeThreadRef.nativeId') = ? and t.deleted_at is null`, INSTANCE, sessionId);
  if (!thread) return undefined;
  const [last] = sqlite(`select payload_json as p from orchestration_v2_projection_messages
    where thread_id = ? and role in ('user', 'assistant') order by created_at desc limit 1`, thread.id);
  return last ? JSON.parse(last.p).text ?? '' : '';
}

// One script per machine: "@@ <session> <size> <from>", then the bytes from there, base64.
const readScript = (items) => items.map(({ c, from, look }) =>
  `f=${transcript(c)}; s=$(wc -c < "$f" 2>/dev/null || echo 0); s=$((s+0)); `
  + (look
    ? `b=$(( s > ${FIRST_LOOK} ? s - ${FIRST_LOOK} : 0 )); echo "@@ ${c.sessionId} $s $b"; tail -c +$((b+1)) "$f" | base64 | tr -d '\\n'; echo`
    // A line longer than MAX_READ (a pasted image, a big tool result) is read whole: cut at MAX_READ
    // it never ended in the chunk, so the offset never moved and the chat's thread froze (11-22).
    : `echo "@@ ${c.sessionId} $s ${from}"; if [ "$s" -gt ${from} ]; then n=$(tail -c +${from + 1} "$f" | head -n1 | wc -c); tail -c +${from + 1} "$f" | head -c $(( n > ${MAX_READ} ? n : ${MAX_READ} )) | base64 | tr -d '\\n'; fi; echo`),
).concat('echo @@END').join('\n');

async function readMachine(machine, items) {
  const r = await run(machine, readScript(items), '', { timeoutMs: 60_000 });
  const reads = new Map();
  // A read cut off mid-way (timeout, a dropped connection) ends inside some chat's base64: decoding it would
  // append half a line to that thread. Drop the whole read; the next tick takes it again from the same offsets.
  if (!/(^|\n)@@END(\n|$)/.test(r.out)) return reads;
  const lines = r.out.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(/^@@ (\S+) (\d+) (\d+)$/);
    if (m) reads.set(m[1], { size: Number(m[2]), from: Number(m[3]), bytes: Buffer.from(lines[i + 1] ?? '', 'base64') });
  }
  return reads;
}

async function tick(rpc) {
  ticks += 1;
  const chats = (otherAway() && ticks % AWAY_EVERY ? await chatsOn(HERE) : await allChats()).filter(isNamed);
  const byMachine = new Map();
  for (const c of chats) {
    if (!byMachine.has(c.machine)) byMachine.set(c.machine, []);
    byMachine.get(c.machine).push({ c, from: offsets[c.sessionId] ?? 0, look: offsets[c.sessionId] === undefined });
  }
  let appended = 0;
  for (const [machine, items] of byMachine) {
    const reads = await readMachine(machine, items);
    // Read after the bytes: the bridge notes a turn before typing, so a message in these bytes
    // always has its turn in here.
    const turns = phoneTurns();
    for (const { c, look } of items) {
      const read = reads.get(c.sessionId);
      if (!read) continue;
      let lines = linesAt(read.bytes, read.from);
      if (look) {
        // Resume after the last message the import (or an earlier mirror run) wrote.
        const last = lastThreadText(threadSessionOf(c.sessionId));
        if (last === undefined) continue; // not imported yet; the sync imports it within 2 min
        let resume = read.size;
        if (last) {
          for (let i = lines.length - 1; i >= 0; i -= 1) {
            let entry;
            try { entry = JSON.parse(lines[i].text); } catch { continue; }
            if (messagesOf(entry).some((m) => m.text === last)) { resume = lines[i].end; break; }
          }
        }
        offsets[c.sessionId] = resume;
        lines = lines.filter((l) => l.at >= resume);
      }
      const picked = pickMessages(lines, turns.get(c.sessionId) ?? [], offsets[c.sessionId]);
      const { messages } = picked;
      let { reached } = picked;
      for (let i = 0; i < messages.length; i += 200) {
        try {
          const r = await rpc.call('server.appendAcpRegistryMessages', { instanceId: INSTANCE, sessionId: threadSessionOf(c.sessionId), messages: messages.slice(i, i + 200) });
          appended += r.appended;
        } catch (e) {
          if (/not been imported/.test(e.message)) delete offsets[c.sessionId]; // look again once it is
          else console.error(`${c.name}: ${e.message}`);
          reached = undefined;
          break;
        }
      }
      if (reached !== undefined && offsets[c.sessionId] !== undefined) offsets[c.sessionId] = Math.max(offsets[c.sessionId], reached);
    }
  }
  // Chats that closed leave their offsets; restore reopens them under the same id.
  saveOffsets();
  return appended;
}

if (import.meta.url === `file://${process.argv[1]}` && process.argv[2] === '--once') {
  const rpc = connect();
  await rpc.opened;
  console.log(`appended ${await tick(rpc)}`);
  rpc.close();
} else if (import.meta.url === `file://${process.argv[1]}`) {
  for (;;) {
    const rpc = connect();
    try {
      await rpc.opened;
      console.log(`${new Date().toISOString()} connected to T3`);
      for (;;) {
        const started = Date.now();
        const n = await Promise.race([tick(rpc), rpc.closed.then(() => { throw new Error('T3 connection closed'); })]);
        if (n) console.log(`${new Date().toISOString()} appended ${n}`);
        await new Promise((r) => setTimeout(r, Math.max(0, TICK_MS - (Date.now() - started))));
      }
    } catch (e) {
      console.error(`${new Date().toISOString()} ${e.message}; reconnecting in 10 s`);
      rpc.close();
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }
}
