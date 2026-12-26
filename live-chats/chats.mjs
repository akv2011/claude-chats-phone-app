/**
 * The Claude Code chats running in terminals on the remote and the Mac: listing them,
 * reading their transcripts and running a script on their machine. Shared by the ACP
 * bridge (live-chats-acp.mjs), the T3 sync and the transcript mirror.
 *
 * Every machine action is a bash script run on the chat's machine: locally for the
 * remote, over `ssh mac` for the Mac.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

export const HERE = process.env.LIVE_CHATS_HOST ?? 'remote'; // the machine this process runs on
export const MACHINES = (process.env.LIVE_CHATS_MACHINES ?? 'remote,mac,worker').split(',');
export const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// T3 groups threads by project folder, so each family gets an empty folder here and
// every chat is listed under its family's folder instead of the folder it runs in.
export const GROUPS = path.join(os.homedir(), 'apps/live-chats/groups');
// The bridge notes the transcript bytes each phone turn covered; the mirror skips them,
// since the phone already showed that turn as it streamed.
export const PHONE_TURNS = path.join(os.homedir(), '.local/state/live-chats/phone-turns.jsonl');

// ConnectTimeout bounds only the connect: an ssh whose connection died under it (a Mac asleep, a shared master gone)
// waits for minutes, and with it readState's 2-minute notice and every listing (phone-latency-critic.md #4). A
// timed-out call answers ok: false; callers that run long on purpose pass a larger timeoutMs.
// One shared connection per machine (12-02, from the remote: `ssh mac true` 319 ms median, 41 ms over the shared one).
// Its own ControlPath, so mutagen and every other `ssh mac` keep theirs. ServerAlive drops a master whose peer went
// to sleep within ~15 s, and run()'s timeout covers the calls caught in that window. Past the Mac's MaxSessions (10)
// ssh opens a plain connection instead (20 at once: no failures).
const SHARED = ['-o', 'ControlMaster=auto', '-o', `ControlPath=${os.homedir()}/.ssh/cm-live-chats-%C`, '-o', 'ControlPersist=10m',
  '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2'];

export function run(machine, script, input = '', { timeoutMs = 20_000 } = {}) {
  const [cmd, args] = machine === HERE
    ? ['bash', ['-s']]
    : ['ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', ...SHARED, machine, 'bash', '-s']];
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    // Decode across chunks: `out += buffer` split a character that straddled two ssh reads (12-03: 1 em dash in 30,000).
    p.stdout.setEncoding('utf8');
    p.stderr.setEncoding('utf8');
    const timer = setTimeout(() => {
      err += `\ntimed out after ${timeoutMs / 1000} s`;
      p.kill('SIGKILL');
    }, timeoutMs);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.stdin.on('error', () => {}); // a killed or failed ssh closes its stdin under the write
    p.on('close', (code, signal) => { clearTimeout(timer); resolve({ ok: code === 0 && !signal, out, err: err.trim() }); });
    // The script itself arrives on bash's stdin, so input rides along as base64 in a
    // here-doc and lands in a temp file ("$__in"): no quoting, no added newline.
    const b64 = Buffer.from(input).toString('base64').replace(/.{76}/g, '$&\n');
    p.stdin.end(input ? `__in=$(mktemp)\nbase64 -d > "$__in" <<'__B64__'\n${b64}\n__B64__\n${script}\nrm -f "$__in"\n` : script);
  });
}

// Live chats on one machine: registry files whose pid is alive, plus the pid of the
// shell each runs in (the VS Code bridge on the Mac addresses a terminal by it).
const LIST_END = '__LIST_END__';
const listScript = (files) => `
for f in ${files}; do
  [ -f "$f" ] || continue
  p=$(basename "$f" .json)
  kill -0 "$p" 2>/dev/null || continue
  printf 'PID:%s\\n' "$p"
  printf 'PPID:%s\\n' "$(ps -o ppid= -p "$p" | tr -d ' ')"
  printf 'ARGS:%s\\n' "$(ps -o args= -p "$p")"
  cat "$f"; echo
done
echo ${LIST_END}`;

// Machines the last allChats() could not reach: their chats are unknown, not closed (2026-11-21: the
// remote lost the Mac at 10:05 IST, the sync took every Mac chat for closed, and 28 threads were deleted).
export const unreachable = new Set();

/** The chats a listing's output holds, and the pids whose registry file did not parse (a busy chat rewrites it). */
function parseListing(out, machine) {
  const chats = [];
  const torn = [];
  let pid = null;
  let ppid = null;
  let args = '';
  for (const line of out.split('\n')) {
    if (line.startsWith('PID:')) { pid = line.slice(4); continue; }
    if (line.startsWith('PPID:')) { ppid = Number(line.slice(5)) || null; continue; }
    if (line.startsWith('ARGS:')) { args = line.slice(5); continue; }
    if (!line.startsWith('{')) continue;
    let s;
    try { s = JSON.parse(line); } catch { if (/^\d+$/.test(pid ?? '')) torn.push(pid); continue; }
    // Background chats (`claude --bg`) show too when someone named them (Arun W29, 12-15: "only named chats"):
    // OF_Normal ran for days without appearing on the phone. Unnamed ones are scripted runs.
    if (s.kind && s.kind !== 'interactive' && !(s.kind === 'bg' && s.name && s.nameSource !== 'derived')) continue;
    // The model it was started with (`--model sonnet`), the only per-chat choice that is not
    // also saved as the default for every new chat (memory slash-model-saves-global-default).
    const model = args.match(/\s--model[= ](\S+)/)?.[1] ?? null;
    const effort = args.match(/\s--effort[= ](\S+)/)?.[1] ?? null;
    chats.push({ ...s, machine, shellPid: ppid, model, effort });
  }
  return { chats, torn };
}

// The other machine's listing goes gzipped: 27,740 B -> 5,605 B for 43 Mac chats (12-03), on the mirror's 3 s tick,
// the sync and every bridge. A cut-off or garbled stream decodes short, without LIST_END, so it reads unreachable.
async function listOn(machine, files) {
  if (machine === HERE) return (await run(machine, listScript(files))).out;
  const r = await run(machine, `{ ${listScript(files)}\n} | gzip -6 | base64`);
  try { return zlib.gunzipSync(Buffer.from(r.out, 'base64'), { finishFlush: zlib.constants.Z_SYNC_FLUSH }).toString('utf8'); } catch { return ''; }
}

export async function chatsOn(machine) {
  const out = await listOn(machine, '"$HOME"/.claude/sessions/*.json');
  // Only a listing that reached its end counts: a cut-off one (timeout, a connection dropped mid-listing) would
  // read every chat after the cut as closed.
  if (!out.includes(LIST_END)) { unreachable.add(machine); return []; }
  const { chats, torn } = parseListing(out, machine);
  // A registry file caught mid-write: read it once more, or its chat looks closed for one listing, and a phone
  // load that lands then hands the thread to a new session (11-25 03:40 IST).
  if (torn.length) {
    await new Promise((res) => setTimeout(res, 150));
    const again = await listOn(machine, torn.map((p) => `"$HOME"/.claude/sessions/${p}.json`).join(' '));
    if (again.includes(LIST_END)) chats.push(...parseListing(again, machine).chats);
  }
  return chats;
}

// The last complete listing, for a new bridge's first lookup on session/load: listing both machines was 500-750 ms of a
// 0.8-1.3 s cold load (12-03), and the sync lists every few seconds anyway. Per machine set, so a test bridge's
// remote-only listing is never read as the real one.
const LISTING = path.join(os.homedir(), `.local/state/live-chats/listing-${MACHINES.join('-')}.json`);
export async function allChats() {
  unreachable.clear();
  const all = (await Promise.all(MACHINES.map(chatsOn))).flat();
  if (!unreachable.size) {
    try {
      const tmp = `${LISTING}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ at: Date.now(), chats: all }));
      fs.renameSync(tmp, LISTING);
    } catch { /* only a shortcut */ }
  }
  return all;
}
/** The chats of a complete listing taken in the last maxAgeMs, or null. */
export function recentChats(maxAgeMs) {
  try {
    const l = JSON.parse(fs.readFileSync(LISTING, 'utf8'));
    return Date.now() - l.at < maxAgeMs ? l.chats : null;
  } catch { return null; }
}

/** A chat's transcript, as a shell word for a script on its machine. */
export const transcript = (c) => `"$HOME"/.claude/projects/${sq(c.cwd.replace(/[^A-Za-z0-9]/g, '-'))}/${sq(c.sessionId)}.jsonl`;

export function parseLines(text, { dropFirst = false } = {}) {
  const lines = text.split('\n');
  if (dropFirst) lines.shift(); // tail -c starts mid-line
  return lines.flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
}

// T3 wraps the user's words in 6 KB of its own agent instructions
// (<t3_code_instructions>, <user_request>, then <runtime_info> and <pull_request_linking>
// blocks; provider-core orchestrationInstructions.ts). A terminal chat gets only the words.
// A message with an attachment also carries a <t3_context> block and an "[Attached image
// ... is saved at: <path on the remote>]" line; the chat gets the attachment's own copy.
export function userWords(text) {
  const m = text.match(/<user_request>\n([\s\S]*)\n<\/user_request>/);
  if (m) return m[1];
  if (/^\s*<(t3_code_[a-z_]*|runtime_info|pull_request_linking)>/.test(text)) return '';
  return text
    .replace(/<t3_context\b[\s\S]*?<\/t3_context>/g, '')
    .replace(/^\[Attached (?:image|file) "[^"\n]*" is saved at: [^\]\n]*\]$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const LIST_LINE = /^\s*(\d+[.)]|[-*+])\s/;
/**
 * The terminal keeps every line break; the phone renders CommonMark, where a list line
 * right under a line of text (a list starting at 11, or "- ") joins that paragraph.
 * A blank line before it keeps the terminal's layout. Code fences are left alone.
 */
export function phoneMarkdown(text) {
  const out = [];
  let fence = false;
  let prev = '';
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    else if (!fence && LIST_LINE.test(line) && prev.trim() && !LIST_LINE.test(prev)) out.push('');
    out.push(line);
    prev = line;
  }
  return out.join('\n');
}

/** A message typed into the chat: a user entry that is neither a tool result nor a note of its own. */
// Claude Code writes its compaction summary as a user entry; its own screen shows a marker instead.
export const COMPACTED = '_Context compacted: the chat continues from a summary of what came before._';
export const isTypedIn = (entry) => entry.type === 'user' && !entry.isMeta && !entry.isSidechain && !entry.isCompactSummary
  && (typeof entry.message?.content === 'string' || (entry.message?.content ?? []).some((b) => b.type !== 'tool_result'));

/** Chats someone named; a name Claude derived from the folder marks a background or scripted run. */
export const isNamed = (c) => Boolean(c.name) && c.nameSource !== 'derived';

/**
 * The family of each name, as the desktop app files them (claude-session-restore
 * src/core/families.js): the code prefix before "_" once two different names share
 * it, in its most common casing ("2MC", "AZ"); every other chat is in "Others".
 */
export function families(names) {
  const PREFIX = /^([A-Za-z0-9]{2,12})_\S/;
  const base = (n) => n.replace(/\s+\(\d+\)$/, '').trim();
  const byKey = new Map();
  for (const n of names) {
    const p = base(n).match(PREFIX)?.[1];
    if (!p) continue;
    const key = p.toLowerCase();
    if (!byKey.has(key)) byKey.set(key, { names: new Set(), casing: new Map() });
    const g = byKey.get(key);
    g.names.add(base(n).toLowerCase());
    g.casing.set(p, (g.casing.get(p) ?? 0) + 1);
  }
  return (n) => {
    const g = byKey.get(base(n).match(PREFIX)?.[1]?.toLowerCase());
    return g && g.names.size >= 2 ? [...g.casing].sort((a, b) => b[1] - a[1])[0][0] : 'Others';
  };
}
