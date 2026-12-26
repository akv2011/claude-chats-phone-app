#!/usr/bin/env node
/**
 * live-chats-acp: an Agent Client Protocol agent over stdio whose sessions are the
 * Claude Code chats already running in terminals, so T3 Code's phone app can list
 * and drive them (Arun, 2026-11-19).
 *
 * T3 runs this as a "Local command" ACP provider on the remote. session/list returns
 * every live chat on the remote (tmux) and the Mac (VS Code terminals); importing one
 * makes a T3 thread. A prompt is typed into the chat's terminal the way
 * src/core/remote.js and src/core/vscode-bridge.js already do; images and files are
 * saved to ~/.claude-restore/inbox on the chat's machine and their paths go in the
 * message. The reply is read back from the chat's transcript until the registry
 * says the chat is no longer busy.
 *
 * Every machine action is a bash script run on the chat's machine: locally for the
 * remote, over `ssh mac` for the Mac. A new thread on the phone starts a real chat on the
 * remote (11-19: "I should be able to create new threads, should sync"), named after its
 * group and first words, the way `remote claude <name>` starts one. Nothing here resumes
 * or closes a chat.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';
import {
  COMPACTED, HERE, MACHINES, PHONE_TURNS, GROUPS, allChats, recentChats, unreachable, families, isNamed, isTypedIn, parseLines, phoneMarkdown, run, sq, transcript, userWords,
} from './chats.mjs';
import { INSTANCE, T3_DB } from './t3rpc.mjs';

// A phone turn polls its chat every 0.5 s (P6, 12-03: rows arrived a median 867 ms after their entry at 1.5 s), and
// ends once the chat is idle and its transcript has not grown for 1.5 s, as before.
const POLL_MS = 500;
const QUIET_MS = 1500;
const STARTING_MS = 15 * 60_000; // longest wait for a chat that is still starting before the 30 s "did not reach" clock runs
const HISTORY_BYTES = 3_000_000; // replay only the tail of a long transcript
let known = new Map(); // sessionId -> chat, refreshed on every list
async function liveChats() {
  const all = await allChats();
  known = new Map(all.map((c) => [c.sessionId, c]));
  return all;
}

// T3 session id -> the running chat it reaches, when they differ: a handoff (below) whose source chat
// still runs is carried on in that chat. Shared by T3's bridge processes and the mirror, so on disk.
const SESSION_ALIASES = path.join(os.homedir(), '.local/state/live-chats/aliases.json');
const readAliases = () => { try { return JSON.parse(fs.readFileSync(SESSION_ALIASES, 'utf8')); } catch { return {}; } };
function addAlias(from, to) {
  const all = readAliases();
  all[from] = { to, at: Date.now() };
  fs.mkdirSync(path.dirname(SESSION_ALIASES), { recursive: true });
  const tmp = `${SESSION_ALIASES}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all));
  fs.renameSync(tmp, SESSION_ALIASES);
}
const realId = (sessionId) => readAliases()[sessionId]?.to ?? sessionId;
const LOADS = path.join(os.homedir(), '.local/state/live-chats/loads.jsonl');
const logLoad = (line) => { try { fs.appendFileSync(LOADS, `${JSON.stringify(line)}\n`); } catch { /* a log, never a reason to fail a load */ } };

/**
 * The running chat for a T3 session. One listing can miss a chat that runs: a busy chat rewrites its
 * registry file all the time, and a half-written read is skipped. A miss here fails T3's session/load,
 * and T3 then hands the thread to a new session for good (11-25 03:40 IST: Remote_Claude (2) was running
 * on the Mac, one read missed it, and the phone's message went to a remote copy). So look three times.
 */
async function findChat(sessionId) {
  const id = realId(sessionId);
  for (let i = 0; i < 3; i += 1) {
    if (i || !known.has(id)) await liveChats();
    if (known.has(id)) return known.get(id);
    if (i < 2) await sleep(1000);
  }
  return undefined;
}
// A message sent from the phone while the Mac sleeps asks it to wake: tools/mac-wake on the Mac checks in every 10 min and
// then stays up 30 min (Arun 2026-11-29: "build a way such that remote can reach you even if sleep"). Only a sent message
// asks, never a background load or poll, or a Mac asleep in a bag would be kept awake (docs/mac-wake.md).
function askMacToWake(why) {
  if (HERE !== 'remote') return false;
  try {
    const f = path.join(os.homedir(), '.claude-restore', 'wake-mac');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(`${f}.tmp`, JSON.stringify({ at: Math.floor(Date.now() / 1000), minutes: 30, by: 'phone', why }));
    fs.renameSync(`${f}.tmp`, f);
    return true;
  } catch { return false; }
}
async function chat(sessionId, { wakeMac = false } = {}) {
  const c = await findChat(sessionId);
  if (!c && unreachable.size) {
    const woke = wakeMac && unreachable.has('mac') && askMacToWake('a phone message');
    throw rpcError(-32603, `The ${[...unreachable].map((m) => m[0].toUpperCase() + m.slice(1)).join(' and ')} did not answer, so this chat could not be reached. `
      + (woke ? 'Asked the Mac to wake: it checks in every 10 minutes, so send it again then.' : 'Try again in a minute.'));
  }
  if (!c) throw rpcError(-32002, `Chat ${sessionId} is not running in a terminal on ${MACHINES.join(' or ')}.`);
  return c;
}

// --- a new chat, started from the phone -------------------------------------------
// session/new only notes the group; T3 also opens sessions just to read models, so the
// chat starts on the first message, when its name can come from the words.
const NEW_CHATS = path.join(os.homedir(), '.local/state/live-chats/new-chats.json');
const readNew = () => { try { return JSON.parse(fs.readFileSync(NEW_CHATS, 'utf8')); } catch { return {}; } };
function writeNew(all) {
  // T3 runs probes and real sessions in separate bridge processes: write whole files by rename.
  fs.mkdirSync(path.dirname(NEW_CHATS), { recursive: true });
  const tmp = `${NEW_CHATS}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all));
  fs.renameSync(tmp, NEW_CHATS);
}
function noteNew(sessionId, cwd) {
  const day = Date.now() - 86_400_000;
  const all = Object.fromEntries(Object.entries(readNew()).filter(([, v]) => v.at > day));
  all[sessionId] = { cwd, at: Date.now() };
  writeNew(all);
}
// Once the chat runs it is an ordinary chat: a later message after it closes gets "not running",
// never a second `claude --session-id` with the same id.
function dropNew(sessionId) {
  const all = readNew();
  if (!(sessionId in all)) return;
  delete all[sessionId];
  writeNew(all);
}

/**
 * The chat a handoff continues: T3 sends a fresh session a summary ("Context handoff (...)", ending in
 * "User message:") when the thread's own chat did not answer, e.g. a Mac that slept or left the network.
 * Arun wants that copy (2026-11-24: "it started a new remote chat ... and did its work. That is good, but I
 * want better"): it now resumes the source chat's own transcript (synced both ways) with its whole
 * history, under the source's name plus "_dell" or "_mac", in the source's folder, so it files with its family.
 * It starts on the machine serving the phone (HERE): the remote, or the Mac standby while the remote is down
 * (Arun, 11-25: "if Mac or remote is down, then it starts one in one of the working environment").
 */
const MACHINE_LABEL = HERE === 'mac' ? 'Mac' : 'remote';
const attachHint = (t) => (HERE === 'mac' ? `tmux attach -t ${t}` : `remote attach ${t}`);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * The chat a T3 thread began as, when T3 has handed that thread to this new session: T3 keeps the thread id, which names
 * the chat it was imported from, and points its native session at the new id. The handoff text is not always sent
 * (12-05 20:01 IST: 2MC_Clone's Mac was asleep, the new session got only "Check visually", so it started as a fresh
 * chat with no history), so T3's own record is read too.
 */
async function threadSourceId(sessionId) {
  if (!UUID.test(sessionId)) return null;
  for (let i = 0; i < 4; i += 1) {
    try {
      const out = execFileSync('sqlite3', ['-readonly', T3_DB, `select thread_id from orchestration_v2_projection_provider_threads
        where provider_instance_id = '${INSTANCE.replace(/'/g, '')}' and json_extract(payload_json, '$.nativeThreadRef.nativeId') = '${sessionId}' limit 1`],
      { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
      const id = out.match(/native-thread:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*$/)?.[1];
      if (out.trim()) return id && id !== sessionId ? id : null;
    } catch { /* no database here, or busy: try again */ }
    await sleep(300);
  }
  return null;
}

async function handoffSource(raw, sessionId) {
  let id = raw.match(/native-thread:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/)?.[1];
  const withText = Boolean(id) && /Context handoff \(/.test(raw);
  if (!withText) id = await threadSourceId(sessionId);
  if (!id) return null;
  const r = await run(HERE, `f=$(ls ~/.claude/projects/*/${id}.jsonl 2>/dev/null | head -1); [ -n "$f" ] || exit 4; `
    + `grep -o '"customTitle":"[^"]*"' "$f" | tail -1; grep -o '"cwd":"[^"]*"' "$f" | tail -1`);
  if (!r.ok) return null; // no copy of its transcript here: fall back to a chat started from the summary
  const name = r.out.match(/"customTitle":"([^"]*)"/)?.[1] ?? null;
  const cwd = r.out.match(/"cwd":"([^"]*)"/)?.[1] ?? null;
  const at = raw.lastIndexOf('\n\nUser message:\n');
  return { id, name, cwd, message: withText ? (at >= 0 ? raw.slice(at + '\n\nUser message:\n'.length).trim() : '') : userWords(raw) };
}

/** Starts the chat a new phone thread asked for, in tmux on the machine serving the phone, and waits until it is ready. */
async function startChat(sessionId, cwd, text, model = null, effort = null, fork = null) {
  const live = (await liveChats()).filter(isNamed);
  const family = cwd && path.dirname(cwd) === GROUPS ? path.basename(cwd) : 'Others';
  const words = (text.match(/[A-Za-z0-9]+/g) ?? []).slice(0, 3);
  // In Others the words are joined with spaces: "Check_the_logs" would start a "Check" family.
  const base = fork
    ? `${(fork.name ?? `Chat_${fork.id.slice(0, 8)}`).replace(/\s+\(\d+\)$/, '').replace(/\s+/g, '_')}_${HERE}`
    : family === 'Others'
      ? (words.join(' ') || 'chat').replace(/^./, (ch) => ch.toUpperCase())
      : `${family}_${words.join('_') || 'chat'}`;
  const names = new Set(live.map((c) => c.name));
  // A tmux session of that name blocks the start too, even one whose chat never came up (12-05: a 2MC_Clone_dell left at
  // the folder-trust prompt).
  const sessions = new Set((await run(HERE, "PATH=/opt/homebrew/bin:$PATH; tmux ls -F '#{session_name}' 2>/dev/null")).out.split('\n'));
  const tmuxOf = (n) => n.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 50);
  let name = base;
  for (let n = 2; names.has(name) || sessions.has(tmuxOf(name)); n += 1) name = `${base}_${n}`;
  // The folder the group's chats run in (most of them), else Projects.
  const groupOf = families(live.map((c) => c.name));
  const folders = live.filter((c) => groupOf(c.name) === family).map((c) => c.cwd);
  const folder = fork?.cwd
    ?? folders.sort((a, b) => folders.filter((f) => f === b).length - folders.filter((f) => f === a).length)[0]
    ?? path.join(os.homedir(), 'Desktop/Projects');
  const tmuxName = tmuxOf(name);
  const resume = fork ? ` --resume ${sq(fork.id)} --fork-session` : '';
  const shell = `zsh -lc ${sq(`claude --name ${sq(name)}${resume} --session-id ${sq(sessionId)}${model ? ` --model ${sq(launchModel(model))}` : ''}${effort ? ` --effort ${sq(effort)}` : ''}`)}`;
  const r = await run(HERE, `PATH=/opt/homebrew/bin:$PATH; tmux has-session -t ${sq(`=${tmuxName}`)} 2>/dev/null && { echo "a tmux session ${tmuxName} already exists; see it with: ${attachHint(tmuxName)}" >&2; exit 3; }; tmux -u new-session -d -s ${sq(tmuxName)} -c ${sq(folder)} ${sq(shell)}`);
  if (!r.ok) throw rpcError(-32603, `Could not start ${name} on the ${MACHINE_LABEL}: ${r.err}`);
  notify(sessionId, say(fork
    ? `${fork.name ?? 'This chat'}'s computer did not answer, so it continues on the ${MACHINE_LABEL} as ${name}, with its full history, in ${path.basename(folder)}…\n\n`
    : `Starting ${name} on the ${MACHINE_LABEL} in ${path.basename(folder)}…\n\n`));
  let trusted = false;
  for (const started = Date.now(); Date.now() - started < 90_000; await sleep(2000)) {
    await liveChats();
    const c = known.get(sessionId);
    if (c && c.status !== 'busy') { dropNew(sessionId); return c; }
    // A copy of a chat opens in the folder that chat already worked in, so its folder-trust question is answered yes
    // (12-05 20:02 IST: 2MC_Clone's copy sat at "Yes, I trust this folder" for 2Specter-adult, never came up, and T3's
    // retry started an empty chat instead). A brand-new chat's folder is left for Arun to trust.
    if (fork && !trusted) {
      const t = sq(`=${tmuxName}:`);
      const pane = await run(HERE, `PATH=/opt/homebrew/bin:$PATH; tmux capture-pane -p -t ${t}`);
      if (/Yes, I trust this folder/.test(pane.out)) {
        await run(HERE, `PATH=/opt/homebrew/bin:$PATH; tmux send-keys -t ${t} Down && sleep 0.3 && tmux send-keys -t ${t} Enter`);
        trusted = true;
      }
    }
  }
  throw rpcError(-32603, `${name} did not get ready on the ${MACHINE_LABEL} within 90 s; it may be asking whether to trust ${folder}. Attach with: ${attachHint(tmuxName)}`);
}

// --- models ----------------------------------------------------------------------
// A pick is typed into the chat as `/model X` and `/effort Y` (slashSwitch), which Claude Code applies at once, even
// mid-turn, from its next request (Arun 12-12: "model change effort is simple slash command"). A typed /model also
// saves X as the default for every new chat, so the saved defaults are put back right after. A restart with `--model`
// (claude-session-restore restart.js) is the fallback when the typed switch cannot be confirmed. "default" never
// switches anything, so a thread that never picked a model leaves the chat as it runs.
// The rows the chat's own /model shows: modelPicker in ~/.claude/settings.json on its machine
// (claude-session-restore docs/cli-proxy.md, 11-12/13): every Claude version, Mythos on the example
// accounts, and on the Mac the Gemini models through the model router; the remote gets no Gemini rows.
// (Arun, 11-21: "not the full list ... even Gemini added".) The four current models keep their short
// ids, which threads already store as their pick.
const KEEP = { modelId: 'default', name: 'Keep current', description: 'Leave the chat on the model it runs' };
const ALIASES = { 'claude-opus-5-5': 'opus', 'claude-sonnet-5-5': 'sonnet', 'claude-haiku-5-5': 'haiku', 'claude-fable-5-2': 'fable' };
// The rows /model shows first on the laptop (Claude Code 2.1.336), in its order and words, then the saved modelPicker
// entries (replaceBuiltInOptions is false) without the four these rows already point to (Arun 12-04: "model picker in
// phone should be same as /model we use in laptops"). "Default (recommended)" restarts with `--model default`, which
// Claude Code resolves to the saved default (claude-opus-5-5 since 12-04); its own id keeps it apart from KEEP.
const BUILTIN = [
  { modelId: 'recommended', name: 'Default (recommended)', description: 'Opus 5.5 · Best for everyday, complex tasks' },
  { modelId: 'opus', name: 'Opus', description: 'Opus 5.5 · Best for everyday, complex tasks' },
  { modelId: 'fable', name: 'Fable', description: 'Fable 5.2 · Most capable for your hardest and longest-running tasks' },
  { modelId: 'sonnet', name: 'Sonnet', description: 'Sonnet 5.5 · Efficient for routine tasks' },
  { modelId: 'haiku', name: 'Haiku', description: 'Haiku 5.5 · Fastest for quick answers' },
];
const COVERED = new Set(BUILTIN.map((m) => m.modelId));
const modelId = (launched) => (!launched ? 'default' : launched.toLowerCase() === 'default' ? 'recommended' : ALIASES[launched.toLowerCase()] ?? launched);
const launchModel = (picked) => (picked === 'recommended' ? 'default' : picked);
const PICKER = `/usr/bin/python3 -c ${sq('import json,os;s=json.load(open(os.path.expanduser("~/.claude/settings.json")));print(json.dumps([{"modelId":o["model"],"name":o.get("label") or o["model"],"description":o.get("description")} for o in (s.get("modelPicker") or {}).get("options",[]) if o.get("model")]))')}`;
const pickers = new Map(); // machine -> { at, rows }
async function modelsOn(machine) {
  const hit = pickers.get(machine);
  if (hit && Date.now() - hit.at < 60_000) return hit.rows;
  const r = await run(machine, PICKER);
  let rows = [];
  try { rows = JSON.parse(r.out.trim().split('\n').pop()).map((m) => ({ ...m, modelId: ALIASES[m.modelId] ?? m.modelId })).filter((m) => !COVERED.has(m.modelId)); } catch { /* unreadable: the built-in rows alone */ }
  rows = [...BUILTIN, ...rows];
  pickers.set(machine, { at: Date.now(), rows });
  return rows;
}
// Every model carries the Reasoning levels itself: T3 gives a thought_level option only to the model
// the session is on, and other models only the levels they advertise (provider-acp-registry
// driver.ts capabilitiesFor), so with Opus picked there was no Reasoning (Arun, 11-21).
// The picker shows one list per folder, not per chat, so it holds the remote's rows plus what only the Mac
// has (Gemini through its model router), marked; a remote chat that picks one is told why it cannot.
async function allModels() {
  const [remote, mac] = await Promise.all([modelsOn('remote'), modelsOn('mac')]);
  const onDell = new Set(remote.map((m) => m.modelId));
  return [...remote, ...mac.filter((m) => !onDell.has(m.modelId)).map((m) => ({ ...m, description: `Mac chats only. ${m.description ?? ''}`.trim() }))];
}
// The phone opens on "Keep current" (Arun 12-09: "Keep current should be default in app"): reporting the running model
// as current made T3 select it and mark it Default, and a thread that stored that pick could switch a chat back to it
// after the chat was changed in its terminal. The running model is named in the Keep current row instead.
async function modelState(current, effort, running) {
  const others = await allModels();
  const now = running && running !== 'default' ? others.find((m) => m.modelId === running)?.name ?? running : null;
  const rows = [now ? { ...KEEP, description: `${KEEP.description} (now ${now})` } : KEEP, ...others];
  const all = rows.some((m) => m.modelId === current) ? rows : [...rows, { modelId: current, name: current }];
  const _meta = { reasoningEfforts: EFFORTS.map((e) => ({ value: e.value, label: e.name })), reasoningEffort: effort };
  return { currentModelId: current, availableModels: all.map((m) => ({ ...m, _meta })) };
}
const effortOf = (sessionId) => wantEffort.get(sessionId) ?? 'default';
// The registry keeps the launch flags; a typed switch is remembered here until the chat restarts.
const switched = new Map(); // sessionId -> { model, effort }
const nowModel = (sessionId, c) => switched.get(realId(sessionId))?.model ?? modelId(c?.model);
const nowEffort = (sessionId, c) => switched.get(realId(sessionId))?.effort ?? c?.effort;
const runningEffort = (sessionId, c) => EFFORTS.find((e) => e.value === nowEffort(sessionId, c) && e.value !== 'default')?.name ?? null;
// `--effort` on restart, like the model. Ultrathink is not a level: like T3's own provider, it puts
// the word in front of each message while it is picked, with no restart.
const EFFORTS = [
  { value: 'default', name: 'Keep current', description: 'Leave the chat at the effort it runs' },
  { value: 'low', name: 'Low' },
  { value: 'medium', name: 'Medium' },
  { value: 'high', name: 'High' },
  { value: 'xhigh', name: 'Extra High' },
  { value: 'max', name: 'Max' },
  { value: 'ultrathink', name: 'Ultrathink', description: 'Puts "ultrathink" in front of each message' },
];
const configOptions = (sessionId, c) => [{
  id: 'effort',
  name: 'Reasoning',
  category: 'thought_level',
  type: 'select',
  currentValue: effortOf(sessionId),
  options: runningEffort(sessionId, c) ? EFFORTS.map((e) => (e.value === 'default' ? { ...e, description: `${e.description} (now ${runningEffort(sessionId, c)})` } : e)) : EFFORTS,
}];
const wantModel = new Map(); // sessionId -> model picked on the phone, applied before the next message
const wantEffort = new Map(); // sessionId -> Reasoning picked on the phone, likewise

// The defaults a typed /model or /effort saves (settings.json model, effortLevel, each model's modelSettings level),
// read before typing and put back after, so a pick for one chat never changes what new chats start on.
const DEFAULTS_READ = `/usr/bin/python3 -c ${sq('import json,os;d=json.load(open(os.path.expanduser("~/.claude/settings.json")));print(json.dumps({"model":d.get("model"),"effortLevel":d.get("effortLevel"),"levels":{k:v.get("effortLevel") for k,v in (d.get("modelSettings") or {}).items()}}))')}`;
const DEFAULTS_PUT = `/usr/bin/python3 -c ${sq(`import json,os,sys
p=os.path.expanduser("~/.claude/settings.json");s=json.loads(sys.stdin.read());d=json.load(open(p));n=0
for k in ("model","effortLevel"):
    if d.get(k)!=s.get(k):
        n+=1
        if s.get(k) is None: d.pop(k,None)
        else: d[k]=s[k]
for m,v in (d.get("modelSettings") or {}).items():
    if v.get("effortLevel")!=s["levels"].get(m):
        n+=1
        if s["levels"].get(m) is None: v.pop("effortLevel",None)
        else: v["effortLevel"]=s["levels"][m]
if n:
    t=p+".live-chats-tmp";json.dump(d,open(t,"w"),indent=2);os.replace(t,p)
print(n)`)} < "$__in"`;

/**
 * Types `/model X` and `/effort Y` into the chat. Claude Code runs both at once, busy or not (2.1.242+): the model from
 * its next request, the effort from the next message. A model switch with a warm cache would ask "Switch model?"; a
 * PreModelSwitch hook allows the bridge's switches without asking (marker below). Returns
 * true once the chat's transcript reports the change, or at once when the chat is working (the line comes at the turn's
 * end). Tested on throwaway chats on the remote (tmux) and the Mac (VS Code), idle and mid-turn, 12-12.
 */
async function slashSwitch(sessionId, c, { model, effort }) {
  const saved = (await run(c.machine, DEFAULTS_READ)).out.trim().split('\n').pop();
  JSON.parse(saved); // unreadable settings: no switch, the caller falls back to a restart
  const size = Number((await run(c.machine, `wc -c < ${transcript(c)}`)).out.trim()) || 0;
  // Mid-turn, Claude Code writes the "Set model" line only when the turn ends (Mac e2e 12-12: the switch applied, the line
  // came 20 s later), so a working chat counts as switched once the commands are typed in. An idle chat must show each
  // line before the next command goes in: /effort typed 0.8 s after /model was lost on the Mac (12-12 e2e).
  const st = await readState(c).catch(() => null);
  const busy = Boolean(st?.reg && st.reg.status !== 'idle');
  const shows = async (re) => {
    for (let i = 0; i < 15; i += 1) {
      const out = (await run(c.machine, `tail -c +${size + 1} ${transcript(c)} | grep -o 'Set model to[^<]*\\|Kept model as[^<]*\\|Set effort level to [a-z]*'`)).out;
      if (/Kept model as/.test(out)) return false;
      if (re.test(out)) return true;
      await sleep(1000);
    }
    return false;
  };
  const step = async (re) => (busy ? (await sleep(1500), true) : shows(re));
  try {
    if (model) {
      // The PreModelSwitch hook ~/.claude/hooks/allow_bridge_switch.py lets a switch with this marker skip the "Switch
      // model?" cache question, which mid-turn stayed open and swallowed the next message (Mac e2e 12-12). /model typed by
      // hand, with no marker, still asks.
      await run(c.machine, `mkdir -p "$HOME/.local/state/live-chats" && touch "$HOME/.local/state/live-chats/switch-${c.sessionId ?? realId(sessionId)}"`);
      await typeInto(c, `/model ${launchModel(model)}`);
      // For a model Claude Code has no canonical name for (Gemini, GPT through the router) it still asks, whatever the
      // hook says (remote throwaway 12-12: the hook used the marker, the question showed). Answer Yes with 1: on an idle
      // chat once its status shows the question; mid-turn, where the status stays busy, after 2.5 s, with a backspace for
      // the 1 when no question came.
      if (!/^(claude-|opus|sonnet|haiku|fable|default)/.test(launchModel(model))) {
        if (busy) {
          await sleep(2500);
          await typeInto(c, '1', { enter: false });
          await sleep(300);
          await typeInto(c, '\x7f', { enter: false });
        } else {
          for (let i = 0; i < 12; i += 1) {
            await sleep(500);
            if ((await readState(c).catch(() => null))?.reg?.status === 'waiting') { await typeInto(c, '1', { enter: false }); break; }
          }
        }
      }
      if (!(await step(/Set model to/))) { process.stderr.write(`live-chats: /model for ${c.name} not confirmed\n`); return false; }
    }
    if (effort) {
      await typeInto(c, `/effort ${effort}`);
      if (!(await step(/Set effort level to/))) { process.stderr.write(`live-chats: /effort for ${c.name} not confirmed\n`); return false; }
    }
    switched.set(realId(sessionId), { model: model ?? nowModel(sessionId, c), effort: effort ?? nowEffort(sessionId, c) });
    return true;
  } finally {
    // A /model the chat ran late would save its pick as the default; put the saved defaults back after every step.
    await run(c.machine, DEFAULTS_PUT, saved).catch(() => {});
  }
}

/**
 * Restarts the chat with `--model` and `--effort` through the restore app on the Mac (Mac chats
 * directly, remote chats over ssh). Both flags go every time: a restart with one alone would put the
 * other back to its default.
 */
async function relaunch(sessionId, c, { model, effort }) {
  const rows = await modelsOn(c.machine);
  const label = [model && (rows.find((m) => m.modelId === modelId(model))?.name ?? model), effort && `${EFFORTS.find((e) => e.value === effort)?.name ?? effort} reasoning`].filter(Boolean).join(', ');
  notify(sessionId, say(`Switching ${c.name} to ${label}: it restarts with the same conversation.\n\n`));
  const js = `const m=await import(process.env.HOME+'/.claude-restore/recorder/src/core/restart.js');const fs=await import('node:fs');console.log(JSON.stringify(await m.restartWith(JSON.parse(fs.readFileSync(0,'utf8')))))`;
  const r = await run('mac', `cd "$HOME" && /opt/homebrew/bin/node --input-type=module -e ${sq(js)} < "$__in"`, JSON.stringify({ sessionId: c.sessionId ?? realId(sessionId), machine: c.machine, model: model ? launchModel(model) : undefined, effort: effort ?? undefined }), { timeoutMs: 180_000 });
  // c.sessionId, not the T3 session id: after a handoff T3 talks to the chat under a new id that only the alias file
  // maps (12-01 19:04 IST: both of Arun's switches failed with "it is not open on this Mac" while it was).
  const res = (() => { try { return JSON.parse(r.out.trim().split('\n').pop()); } catch { return { ok: false, error: r.err || 'no answer from the Mac' }; } })();
  if (!res.ok) throw rpcError(-32603, `Could not switch ${c.name} to ${label}: ${res.error}`);
  for (const started = Date.now(); Date.now() - started < 60_000; await sleep(2000)) {
    await liveChats();
    const now = known.get(realId(sessionId));
    if (now && modelId(now.model) === modelId(model) && (now.effort ?? null) === (effort ?? null)) { switched.delete(realId(sessionId)); return now; }
  }
  throw rpcError(-32603, `${c.name} restarted but is not listed with ${label} after 60 s.`);
}

// --- transcript lines to ACP updates -------------------------------------------
const TOOL_KIND = { Bash: 'execute', Read: 'read', Edit: 'edit', Write: 'edit', MultiEdit: 'edit', Grep: 'search', Glob: 'search', WebFetch: 'fetch', WebSearch: 'fetch' };
function toolTitle(name, input = {}) {
  const arg = input.command ?? input.file_path ?? input.pattern ?? input.url ?? input.query ?? input.description ?? '';
  return `${name}${arg ? `: ${String(arg).split('\n')[0].slice(0, 120)}` : ''}`;
}
function updatesFor(entry) {
  if (entry.isSidechain || entry.isMeta) return [];
  if (entry.isCompactSummary) return [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${COMPACTED}\n\n` } }];
  const content = entry.message?.content;
  if (entry.type === 'user') {
    if (typeof content === 'string') return content.startsWith('<') ? [] : [{ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: content } }];
    return (content ?? []).flatMap((b) => {
      if (b.type === 'text' && !b.text.startsWith('<')) return [{ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: b.text } }];
      if (b.type === 'tool_result') return [{ sessionUpdate: 'tool_call_update', toolCallId: b.tool_use_id, status: b.is_error ? 'failed' : 'completed' }];
      return [];
    });
  }
  if (entry.type === 'assistant') {
    return (content ?? []).flatMap((b) => {
      // Each entry is a whole message; T3 joins consecutive chunks, so without the break two replies
      // ran together ("change.The critic approved").
      if (b.type === 'text' && b.text.trim()) return [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${phoneMarkdown(b.text)}\n\n` } }];
      // rawInput lets T3 label the row from the real command or file, as it does for its own agents.
      if (b.type === 'tool_use') return [{ sessionUpdate: 'tool_call', toolCallId: b.id, title: toolTitle(b.name, b.input), kind: TOOL_KIND[b.name] ?? 'other', status: 'in_progress', rawInput: b.input }];
      return [];
    });
  }
  return [];
}
// --- typing into the chat's terminal ---------------------------------------------
const MIME_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/heic': 'heic', 'application/pdf': 'pdf', 'text/plain': 'txt' };

async function saveToInbox(c, name, base64) {
  const file = `.claude-restore/inbox/${Date.now()}-${name.replace(/[^A-Za-z0-9._-]/g, '_')}`;
  const r = await run(c.machine, `mkdir -p "$HOME/.claude-restore/inbox" && cp "$__in" "$HOME"/${sq(file)} && echo "$HOME"/${sq(file)}`, Buffer.from(base64, 'base64'), { timeoutMs: 120_000 });
  if (!r.ok) throw rpcError(-32603, `Could not save ${name} on the ${c.machine}: ${r.err}`);
  return r.out.trim();
}

async function promptText(c, blocks) {
  const parts = [];
  let n = 0;
  for (const b of blocks) {
    if (b.type === 'text') { const words = userWords(b.text); if (words.trim()) parts.push(words); }
    else if (b.type === 'image' || b.type === 'audio') {
      n += 1;
      parts.push(await saveToInbox(c, `attachment-${n}.${MIME_EXT[b.mimeType] ?? 'bin'}`, b.data));
    } else if (b.type === 'resource') {
      const r = b.resource ?? {};
      const name = (r.uri ?? `file-${n += 1}`).split('/').pop() || 'file';
      parts.push(await saveToInbox(c, name, r.blob ?? Buffer.from(r.text ?? '').toString('base64')));
    } else if (b.type === 'resource_link') {
      parts.push(String(b.uri).replace(/^file:\/\//, ''));
    }
  }
  return parts.join('\n').trim();
}

// A background chat (`claude --bg`) has no terminal. `claude attach` gives it one in a detached tmux session on its
// machine, which is then typed into like a remote chat's pane (tested 12-15 on a throwaway: a message went in, it answered).
async function bgPane(c) {
  const s = `bg-${String(c.sessionId).slice(0, 8)}`;
  const r = await run(c.machine, `PATH=/opt/homebrew/bin:$HOME/.local/bin:$PATH; if ! tmux has-session -t ${s} 2>/dev/null; then tmux new-session -d -s ${s} -x 200 -y 50 ${sq(`claude attach ${String(c.sessionId).slice(0, 8)}`)} && sleep 5; fi; tmux display-message -p -t ${s} '#{pane_id}'`);
  const pane = r.out.trim().split('\n').pop();
  if (!r.ok || !pane.startsWith('%')) throw rpcError(-32603, `Could not open ${c.name} (a background chat) on the ${c.machine}: ${r.err || 'no tmux pane'}`);
  return pane; // typeInto takes the part after the last "." as the pane: the bare id is that part
}

async function typeInto(c, text, { enter = true } = {}) {
  if (c.kind === 'bg') c = { ...c, tmux: await bgPane(c) };
  // A Mac chat in tmux (a fallback copy the Mac standby started) is typed into like a remote one.
  if (c.machine === 'mac' && !String(c.tmux ?? '').includes('%')) {
    // The csr-keys extension types into the VS Code terminal whose shell is c.shellPid. The restore
    // app's deployed copy, since a launchd job (the Mac standby) cannot read ~/Desktop.
    // Every message goes in as a bracketed paste, so the chat knows where it ends: unmarked, a long
    // message and the Enter after it read together (a slow chat, or both in one write) became one
    // paste with a new line in it, and the message sat unsent (11-21: Video at 20:33 IST; on a
    // throwaway, 181 characters plus Enter in one write never sent, the same inside markers did).
    // Enter still goes 0.3 s later as its own key. A bare key (Esc, an option number) is not a message.
    const typed = enter ? `\x1b[200~${text}\x1b[201~` : text;
    const js = `const m=await import(process.env.HOME+'/.claude-restore/recorder/src/core/vscode-bridge.js');const fs=await import('node:fs');const q=JSON.parse(fs.readFileSync(0,'utf8'));let res=await m.typeIntoTerminal({shellPid:q.shellPid,text:q.text,newline:false});if(res.ok&&q.enter){await new Promise((f)=>setTimeout(f,300));res=await m.typeIntoTerminal({shellPid:q.shellPid,text:String.fromCharCode(13),newline:false});}console.log(JSON.stringify(res))`;
    const r = await run('mac', `/opt/homebrew/bin/node --input-type=module -e ${sq(js)} < "$__in"`, JSON.stringify({ shellPid: c.shellPid, text: typed, enter }), { timeoutMs: 60_000 });
    const res = (() => { try { return JSON.parse(r.out.trim().split('\n').pop()); } catch { return { ok: false, error: r.err || 'no answer from the Mac' }; } })();
    if (!res.ok) throw rpcError(-32603, `Could not type into ${c.name} on the Mac: ${res.error}`);
    return;
  }
  // tmux: the registry's "session:@window.%pane" ends in the pane id, the exact target.
  const pane = String(c.tmux ?? '').split('.').pop();
  if (!pane.startsWith('%')) throw rpcError(-32603, `${c.name} on the ${c.machine} is not in tmux, so it cannot be typed into.`);
  // -r keeps LF, which paste-buffer otherwise turns into CR, so a new line stays a new line.
  // A message goes in with -p: tmux adds the bracketed-paste markers when the chat asked for them.
  // Markers written here reached the chat as literal "^[[200~" text (11-21 throwaway test).
  // A bare key (an option number) goes in without -p, as a key press.
  const key = { '\x1b': 'Escape', '\x18': 'C-x', '\x13': 'C-s', '\x7f': 'BSpace', '\x1b[B': 'Down' }[text];
  const keys = key
    ? `PATH=/opt/homebrew/bin:$PATH; tmux send-keys -t ${sq(pane)} ${key}`
    : `PATH=/opt/homebrew/bin:$PATH; tmux load-buffer -b live-chats - < "$__in" && tmux paste-buffer -r${enter ? ' -p' : ''} -d -b live-chats -t ${sq(pane)}${enter ? ` && sleep 0.3 && tmux send-keys -t ${sq(pane)} Enter` : ''}`;
  const r = await run(c.machine, keys, text);
  if (!r.ok) throw rpcError(-32603, `Could not type into ${c.name}: ${r.err}`);
}

// --- following a turn ---------------------------------------------------------------
// With `from`, the same call also brings the transcript's bytes from there to SIZE: one ssh per poll, not two (P6).
const DATA = '\n__DATA__\n';
const STATUS = (c, from) => `cat "$HOME/.claude/sessions/${c.pid}.json" 2>/dev/null; echo; echo "HOOKQ:$(cat "$HOME/.claude-restore/phone-prompts/${c.sessionId}.json" 2>/dev/null | base64 | tr -d '\\n')"; f=${transcript(c)}; s=$(( $(wc -c < "$f" 2>/dev/null || echo 0) + 0 )); echo "SIZE:$s"${
  from === undefined ? '' : `; if [ "$s" -gt ${from} ]; then printf '__DATA__\\n'; tail -c +${from + 1} "$f" | head -c $((s - ${from})); fi`}`;
// A machine that does not answer has unknown chats, not closed ones (trap 21). 11-24: the Mac at load
// 95 took 19 s to answer ssh, past ConnectTimeout=5, and the phone said Sdk_monitor_mode "closed in its
// terminal" while it worked on the message. Only an answer without the registry file means closed.
const NO_ANSWER_MS = 2 * 60_000;
async function readState(c, from, { recheck = true } = {}) {
  const started = Date.now();
  for (;;) {
    const r = await run(c.machine, STATUS(c, from));
    const cut = r.out.indexOf(DATA);
    const head = cut < 0 ? r.out : r.out.slice(0, cut);
    const size = head.match(/SIZE:\s*(\d+)/)?.[1];
    if (size !== undefined) {
      let reg = null;
      try { reg = JSON.parse(head.split('\n').find((l) => l.startsWith('{'))); } catch { /* chat closed */ }
      // A prompt the chat's phone_prompt hook holds for the phone (12-18): the chat reads busy, but it waits on Arun.
      const hq = head.match(/HOOKQ:(\S+)/)?.[1];
      if (reg && hq) {
        try {
          const hookPrompt = JSON.parse(Buffer.from(hq, 'base64').toString('utf8'));
          reg = { ...reg, status: 'waiting', waitingFor: `phone:${hookPrompt.tool_name}`, statusUpdatedAt: hookPrompt.id, hookPrompt };
        } catch { /* half written */ }
      }
      // A permission dialog shows while the chat's phone_prompt hook starts: look once more before taking it as a
      // screen prompt, so a held prompt is answered through the hook.
      if (recheck && reg?.status === 'waiting' && !reg.hookPrompt && !/^phone:/.test(reg.waitingFor ?? '')) {
        await sleep(1500);
        const again = await readState(c, from, { recheck: false });
        if (again.reg?.hookPrompt) return again;
      }
      return { reg, size: Number(size), data: cut < 0 ? '' : r.out.slice(cut + DATA.length) };
    }
    if (Date.now() - started > NO_ANSWER_MS) throw rpcError(-32603, `${({ mac: 'The Mac', worker: 'worker' })[c.machine] ?? 'The remote'} has not answered for 2 minutes, so ${c.name} could not be reached.`);
    await sleep(3000);
  }
}

const cancelled = new Set();
const waiting = new Map(); // sessionId -> { text, dropped }: the message waiting for its chat to be free
// A cancel drops the waiting message, and Send now is that cancel plus the newer message within
// milliseconds, so the newer message takes the dropped words along (11-21: a second Send now on
// MS_UI dropped the first message, which had waited 4 minutes for the chat).
const carried = new Map(); // sessionId -> { text, at }
const following = new Set(); // sessions whose phone turn is still being followed
// T3 has no way to steer this agent, so its "Send now" on a queued message is a cancel and then that
// message as a new prompt (supportsSteeringByInterruptRestart). Esc goes in only when no prompt
// follows within 3 s, so Send now never stops the chat's work (11-21: it interrupted a working chat).
const STOP_GRACE_MS = 3000;
const pendingStop = new Map(); // sessionId -> timer that presses Esc
const held = new Map(); // sessionId -> { at, head }: the phone's message, from its byte offset, while it waits in the chat's own queue
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A model or Reasoning switch restarts the chat, so a message that asks for one waits until the chat is free
// and its transcript has stopped growing. Null when the waiting message `w` is dropped.
// With `restart`, also wait out a background command ('shell') and a prompt ('waiting'): restart.js refuses both, since
// a restart would end the command or drop the prompt (12-04: Novel_UI's switch to Opus failed as "working"). Past 30
// minutes of those, the message goes in at the setting the chat runs (`noSwitch`), never dropped.
async function waitUntilFree(sessionId, c, w, { restart = false } = {}) {
  const started = Date.now();
  let told = false;
  let last = null;
  for (;;) {
    const state = await readState(c);
    if (!state.reg) throw rpcError(-32002, `${c.name} closed in its terminal.`);
    const status = state.reg.status;
    const held = restart && (status === 'shell' || status === 'waiting');
    if (status !== 'busy' && !held && last?.size === state.size) return state;
    if ((status === 'busy' || held) && !told) {
      const why = status === 'shell' ? 'is running a background command' : status === 'waiting' ? 'is waiting at a prompt in its terminal' : 'is working';
      notify(sessionId, say(`Queued: ${c.name} ${why}. The switch and your message go in when it finishes.\n\n`));
      told = true;
    }
    if (w.dropped) return null;
    if (Date.now() - started > 30 * 60_000) {
      if (status !== 'busy') return { ...state, noSwitch: true };
      throw rpcError(-32603, `${c.name} stayed busy for 30 minutes, so the message was not sent.`);
    }
    last = state;
    await sleep(status === 'busy' || held ? 3000 : 1500);
  }
}

// The entry that carries the message typed in: a user entry while the chat was free, or the queue
// entry Claude Code writes when it comes in while the chat works. Matching the words, not any user
// entry, keeps a background agent's report from passing for the message (11-21: Video's took its place).
function carries(entry, head) {
  if (entry.type === 'queue-operation') return entry.operation === 'enqueue' && String(entry.content ?? '').includes(head);
  if (!isTypedIn(entry)) return false;
  const content = entry.message.content;
  return (typeof content === 'string' ? content : content.filter((b) => b.type === 'text').map((b) => b.text).join('\n')).includes(head);
}

// The queued message reached the chat: taken from the queue mid-turn, or typed in as a new turn.
function delivered(entry, head) {
  if (entry.type === 'queue-operation') return ['remove', 'dequeue'].includes(entry.operation) && Boolean(entry.content) && String(entry.content).includes(head);
  if (entry.type === 'attachment') return entry.attachment?.type === 'queued_command' && String(entry.attachment.prompt ?? '').includes(head);
  return entry.type !== 'queue-operation' && carries(entry, head);
}

// Read from the transcript, not from followTurn: a Stop can come before it has read the queue entry.
async function stillHeld(sessionId, c) {
  const h = held.get(sessionId);
  if (!h) return false;
  const r = await run(c.machine, `tail -c +${h.at + 1} ${transcript(c)}`, '', { timeoutMs: 60_000 });
  const entries = parseLines(r.out);
  if (entries.some((e) => delivered(e, h.head))) { held.delete(sessionId); return false; }
  return entries.some((e) => e.type === 'queue-operation' && e.operation === 'enqueue' && String(e.content ?? '').includes(h.head));
}

const headOf = (words) => words.split('\n').map((l) => l.trim()).find(Boolean)?.slice(0, 60) ?? '';

/**
 * Streams the chat's reply to the message just typed in, from the entry that carries it; what
 * came before belongs to earlier activity and is left to the mirror. A digit answering a
 * permission prompt adds no entry, so `answering` starts the turn at `fromByte`.
 */
async function followTurn(sessionId, c, fromByte, { answering = false, words = '' } = {}) {
  let offset = fromByte;
  let turnFrom = answering ? fromByte : null;
  const head = headOf(words);
  let pressedAgain = false;
  let sawBusy = false;
  let sawReply = false;
  let lastSize = -1;
  let changedAt = Date.now();
  let answered = answering;
  const tools = new Set();
  const started = Date.now();
  let freeSince = null;
  const result = (stopReason) => {
    if (stopReason !== 'cancelled') held.delete(sessionId); // a Stop still needs to know
    return { stopReason, from: turnFrom ?? offset, to: offset };
  };
  for (;;) {
    await sleep(POLL_MS);
    if (cancelled.delete(sessionId)) return result('cancelled');
    let state;
    try { state = await readState(c, offset); } catch (e) {
      // Ending the turn hands the rest of the reply to the mirror, which copies it once the machine answers.
      notify(sessionId, say(`\n\n${e.message} The rest of its reply comes here once it answers.`));
      return result('end_turn');
    }
    const { reg, size, data } = state;
    if (size !== lastSize) { lastSize = size; changedAt = Date.now(); }
    if (size > offset) {
      const complete = data.slice(0, data.lastIndexOf('\n') + 1); // keep a half-written line for next tick
      let at = offset;
      for (const line of complete.split('\n').slice(0, -1)) {
        const lineStart = at;
        at += Buffer.byteLength(line) + 1;
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        if (turnFrom === null) {
          if (carries(entry, head)) turnFrom = lineStart;
          continue;
        }
        if (delivered(entry, head)) held.delete(sessionId);
        for (const update of updatesFor(entry)) {
          if (update.sessionUpdate === 'user_message_chunk') continue; // T3 already shows what was sent
          if (update.sessionUpdate === 'agent_message_chunk') sawReply = true;
          // A queued message joins mid-turn: the result of a tool started before it has no row here,
          // and T3 would show it as a nameless "Tool call".
          if (update.sessionUpdate === 'tool_call') tools.add(update.toolCallId);
          if (update.sessionUpdate === 'tool_call_update' && !tools.has(update.toolCallId)) continue;
          notify(sessionId, update);
        }
      }
      offset += Buffer.byteLength(complete);
    }
    if (!reg) { notify(sessionId, say('The chat closed in its terminal.')); return result('end_turn'); }
    if (reg.status === 'waiting') {
      const how = await askOnPhone(sessionId, c, reg);
      if (how === null) {
        notify(sessionId, say(`\n\n${await promptCard(c, reg)}`));
        return result('end_turn');
      }
      notify(sessionId, say(`\n\n${answeredSay(how)}`));
      if (how === 'left') return result('end_turn'); // still waiting in the terminal
      if (how.sendKept) await sendKept(sessionId, c);
      answered = true;
      changedAt = Date.now();
      continue;
    }
    if (turnFrom === null) {
      // The clock runs only while the chat is free. A chat still starting has no status yet, and one running its
      // startup hooks reads busy; both take the words when done (12-06: a new remote chat under a memory stall took
      // minutes, and the phone was told at 30 s that the message did not reach it).
      if ((!reg.status || reg.status === 'busy') && Date.now() - started < STARTING_MS) { freeSince = null; pressedAgain = false; continue; }
      freeSince ??= Date.now();
      // Not in yet: the words may sit in the input box with the Enter lost. One more Enter sends
      // them; on an empty input box it does nothing.
      const waited = Date.now() - freeSince;
      if (waited > 10_000 && !pressedAgain) { pressedAgain = true; await typeInto(c, '\r', { enter: false }).catch(() => {}); }
      if (waited > 30_000) {
        notify(sessionId, say(`Your message did not reach ${c.name}. It may be sitting in its input box: send it again from here, or press Enter in its terminal.`));
        return result('end_turn');
      }
      continue;
    }
    if (reg.status === 'busy') { sawBusy = true; continue; }
    // Done once it has worked or replied and the transcript has not grown for QUIET_MS. An answered prompt may
    // end with neither: "no" (Esc) interrupts the tool and the chat goes idle at once, with no reply.
    if ((sawBusy || sawReply || answered) && Date.now() - changedAt >= QUIET_MS) return result('end_turn');
  }
}
const say = (text) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });

// --- prompts the chat waits on (permission, a question) ---------------------------------------
// Arun, 11-25: "I need to be able to allow such things from phone". The phone gets the prompt itself:
// the bottom of the tmux pane (exact options), or for a Mac chat in VS Code, whose screen the bridge
// cannot read, the tool call that waits. In Claude Code's permission prompts 1 is always "Yes" (once)
// and Esc is always "No", so yes and no are safe without the screen.
const KEPT = path.join(os.homedir(), '.local/state/live-chats/kept.json');
const readKept = () => { try { return JSON.parse(fs.readFileSync(KEPT, 'utf8')); } catch { return {}; } };
function writeKept(all) {
  fs.mkdirSync(path.dirname(KEPT), { recursive: true });
  const tmp = `${KEPT}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all));
  fs.renameSync(tmp, KEPT);
}
function keep(sessionId, text) {
  const all = readKept();
  const before = all[sessionId]?.text;
  all[sessionId] = { text: before ? `${before}\n\n${text}` : text, at: Date.now() };
  writeKept(all);
}
function takeKept(sessionId) {
  const all = readKept();
  const k = all[sessionId];
  if (!k) return null;
  delete all[sessionId];
  writeKept(all);
  return Date.now() - k.at < 6 * 3_600_000 ? k.text : null;
}

// The prompt each phone chat was last shown, by its registry status time. A word ("ok", "yes") answers only a prompt the
// phone has seen: on 12-08 a chat stopped at a permission prompt outside any phone turn, so no card came, and Arun's "Ok"
// to its last message allowed a command he never saw. Unseen, the message brings up the card and waits.
const shownPrompt = new Map();
const promptKey = (reg) => `${reg.waitingFor ?? ''}@${reg.statusUpdatedAt ?? ''}`;

function keyFor(text, reg, seen = true) {
  const t = text.trim();
  if (/^\d$/.test(t)) return t;
  if (!seen || !/permission/i.test(reg.waitingFor ?? '')) return null;
  if (/^(y|yes|allow|ok|okay)$/i.test(t)) return '1';
  if (/^(n|no|deny|refuse|esc)$/i.test(t)) return '\x1b';
  return null;
}

/** The last tool call the chat made that has no result yet, from its transcript, or null. */
async function pendingTool(c) {
  const r = await run(c.machine, `tail -c 400000 ${transcript(c)}`, '', { timeoutMs: 60_000 });
  const done = new Set();
  let last = null;
  for (const e of parseLines(r.out, { dropFirst: true })) {
    for (const b of Array.isArray(e.message?.content) ? e.message.content : []) {
      if (b.type === 'tool_result') done.add(b.tool_use_id);
      if (b.type === 'tool_use') last = b;
    }
  }
  return last && !done.has(last.id) ? last : null;
}
// A question (AskUserQuestion) is shown from its tool call, not the screen: the screen is 24 rows and cuts its options,
// and a separator inside the box cut the card to "6. Chat about this" (Arun 12-05, "Check visually" waiting). Claude
// Code numbers the options 1..N, then "N+1. Type something.", then "N+2. Chat about this".
const questionsOf = (tool) => (tool?.name === 'AskUserQuestion' && Array.isArray(tool.input?.questions) ? tool.input.questions : null);
function questionCard(qs) {
  return qs.map((q) => {
    const opts = (q.options ?? []).map((o, i) => `${i + 1}. **${o.label}**${o.description ? `: ${o.description}` : ''}`);
    opts.push(`${opts.length + 1}. Type something (or just send your own words)`, `${opts.length + 2}. Chat about this`);
    return `${q.question}${q.multiSelect ? '\n\n(Several answers: reply with their numbers, for example 1,3.)' : ''}\n\n${opts.join('\n')}`;
  }).join('\n\n');
}

/**
 * A prompt the chat's phone_prompt hook holds (Claude Code's own data, 12-18), as a card: every question with its
 * options, a plan with approve / keep planning, or a permission with allow / deny.
 */
function hookCard(c, hq) {
  const input = hq.tool_input ?? {};
  if (hq.tool_name === 'AskUserQuestion') {
    const qs = input.questions ?? [];
    const how = qs.length > 1 ? `Reply with one answer per question, separated by ";" (for example 2; 1,3), or your own words.` : 'Reply with a number, or send your own answer.';
    return `**${c.name} is asking you:**\n\n${questionCard(qs)}\n\n${how}`;
  }
  if (hq.tool_name === 'ExitPlanMode') return `**${c.name} has a plan for you to approve:**\n\n${String(input.plan ?? '').slice(0, 6000)}\n\n1. Yes, go ahead\n2. No, keep planning\n\nReply 1 or 2, or send what to change.`;
  const body = [toolTitle(hq.tool_name, input), input.command ? String(input.command).slice(0, 1500) : '', input.description].filter(Boolean).join('\n');
  return `**${c.name} asks to run this:**\n\n${body}\n\n1. Allow\n2. Deny\n\nReply 1 or 2, or send what to do instead.`;
}

/** The hook's answer file for the phone's reply `text`, written on the chat's machine; returns what the phone is told. */
async function hookAnswer(c, hq, text) {
  const t = String(text ?? '').trim();
  const nums = (part) => (/^\d+(\s*[,\s]\s*\d+)*$/.test(part) ? part.match(/\d+/g).map(Number) : null);
  let ans; let said;
  if (hq.tool_name === 'AskUserQuestion') {
    const qs = hq.tool_input?.questions ?? [];
    const parts = qs.length > 1 ? t.split(/\s*[;\n]\s*/) : [t];
    const answers = {};
    qs.forEach((q, i) => {
      const part = parts[i] ?? parts[parts.length - 1] ?? '';
      const opts = q.options ?? [];
      const picked = (nums(part) ?? []).filter((n) => n >= 1 && n <= opts.length).map((n) => opts[n - 1].label);
      answers[q.question] = picked.length ? (q.multiSelect ? picked : picked.slice(0, 1)).join(', ') : part;
    });
    ans = { answers };
    said = `Answered: ${Object.values(answers).join('; ')}`;
  } else if (hq.tool_name === 'ExitPlanMode') {
    const yes = /^(1|y|yes|ok|okay|go|approve)$/i.test(t);
    ans = yes ? { approve: true } : { approve: false, message: /^(2|n|no)$/i.test(t) ? 'Arun wants to keep planning.' : t };
    said = yes ? 'Plan approved.' : 'Sent back to keep planning.';
  } else {
    const yes = /^(1|y|yes|ok|okay|allow)$/i.test(t);
    ans = yes ? { allow: true } : { allow: false, message: /^(2|n|no|deny)$/i.test(t) ? '' : t };
    said = yes ? 'Allowed.' : 'Denied.';
  }
  const dir = `$HOME/.claude-restore/phone-prompts`;
  // Written whole, then renamed, so the hook never reads half a file; then wait for the hook to take it (it removes the
  // held prompt), or the next status read shows the same card again.
  const r = await run(c.machine, `cat "$__in" > "${dir}/.${hq.id}.tmp" && mv "${dir}/.${hq.id}.tmp" "${dir}/${c.sessionId}.${hq.id}.answer.json" && for i in $(seq 1 20); do [ -e "${dir}/${c.sessionId}.json" ] || exit 0; sleep 0.5; done; exit 0`, JSON.stringify(ans), { timeoutMs: 30_000 });
  if (!r.ok) throw rpcError(-32603, `Could not answer ${c.name}: ${r.err}`);
  return `${said}\n\n`;
}

async function promptCard(c, reg) {
  if (reg.hookPrompt) return hookCard(c, reg.hookPrompt);
  const what = reg.waitingFor ?? 'a prompt';
  // The registry says "waiting" a moment before the question's tool call reaches the transcript: look for up to 6 s.
  let qs = null;
  for (let i = 0; i < 12 && !qs; i += 1) {
    qs = questionsOf(await pendingTool(c).catch(() => null));
    if (qs || /permission/i.test(what)) break;
    await sleep(500);
  }
  if (qs) {
    const more = qs.length > 1 ? `\n\nIt asks these ${qs.length} one at a time; your reply answers the first still open.` : '';
    return `**${c.name} is asking you:**\n\n${questionCard(qs)}${more}\n\nReply with a number, or send your own answer.`;
  }
  // LIVE_CHATS_NO_SCREEN: tests take the VS Code path on a tmux chat.
  const pane = process.env.LIVE_CHATS_NO_SCREEN ? '' : String(c.tmux ?? '').split('.').pop();
  let body = '';
  if (pane.startsWith('%')) {
    const r = await run(c.machine, `PATH=/opt/homebrew/bin:$PATH; tmux capture-pane -p -J -t ${sq(pane)} -S -80`);
    const lines = r.out.split('\n').map((l) => l.replace(/[│╭╮╰╯]/g, '').trimEnd());
    let end = lines.findLastIndex((l) => /Esc to cancel/.test(l));
    if (end < 0) end = lines.length;
    // The prompt box starts below its solid top border (─); dotted lines (╌) are separators inside it.
    const top = lines.slice(0, end).findLastIndex((l) => /^\s*\u2500{20,}\s*$/.test(l));
    body = lines.slice(top + 1, end).filter((l) => l.trim() && !/^[\s\u2500-\u257F-]+$/.test(l)).slice(-28).join('\n').slice(-2000);
  } else {
    const r = await run(c.machine, `tail -c 400000 ${transcript(c)}`, '', { timeoutMs: 60_000 });
    const done = new Set();
    let last = null;
    for (const e of parseLines(r.out, { dropFirst: true })) {
      for (const b of Array.isArray(e.message?.content) ? e.message.content : []) {
        if (b.type === 'tool_result') done.add(b.tool_use_id);
        if (b.type === 'tool_use') last = b;
      }
    }
    if (last && !done.has(last.id)) {
      const input = last.input ?? {};
      body = (input.command ? [last.name, String(input.command).slice(0, 1500), input.description] : [toolTitle(last.name, input), input.description])
        .filter(Boolean).join('\n');
    }
  }
  const how = /permission/i.test(what)
    ? 'Reply **yes** (or 1) to allow it once, **no** to refuse, or another option number shown.'
    : 'Reply with the option number to choose it.';
  return `**${c.name} is waiting for you** (${what}):\n\n${body ? `\`\`\`\n${body}\n\`\`\`\n\n` : ''}${how}`;
}

// Every prompt a chat waits at comes to the phone as a question card with the options Claude Code itself shows, not a
// fixed set (Arun 12-06: "make sure you are not hard coding the buttons ... it asks both, so make sure you are rendering
// everything"): an ACP form elicitation, which T3 shows as a user question and never answers by itself. The options come
// from the question's tool call (AskUserQuestion), else from the numbered menu on the chat's screen (permission prompts,
// plan approval, any other menu). A Mac chat in VS Code has no readable screen: its permission prompt shows the two
// answers Claude Code always has (1 is Yes, Esc is No) and a box for any other option's number.
let clientForms = false;
const MENU_LINE = /^\s*(?:[❯›>]\s*)?(\d{1,2})\.\s+(\S.*?)\s*$/;
/** The numbered menu at the bottom of a chat's screen: its lead-in text and its options, or null when there is none. */
function screenMenu(screen) {
  const lines = screen.split('\n').map((l) => l.replace(/[│╭╮╰╯]/g, '').trimEnd());
  let end = lines.findLastIndex((l) => /Esc to cancel|Enter to (select|confirm)/.test(l));
  if (end < 0) end = lines.length;
  const top = lines.slice(0, end).findLastIndex((l) => /^\s*─{20,}\s*$/.test(l));
  const box = lines.slice(top + 1, end).filter((l) => l.trim() && !/^[\s─-╿-]+$/.test(l));
  const options = [];
  const lead = [];
  let indent = 0;
  for (const line of box) {
    const m = line.match(MENU_LINE);
    if (m && Number(m[1]) === options.length + 1) {
      options.push({ key: m[1], label: m[2] });
      indent = line.search(/\S/);
    } else if (options.length > 0 && line.search(/\S/) > indent) {
      options[options.length - 1].label += ` ${line.trim()}`; // a long option wraps onto the next line
    } else if (options.length === 0 && !/^\s*[↑↓] \d+ more lines?\s*$/.test(line)) lead.push(line.trim());
  }
  return options.length >= 2 ? { lead: lead.join('\n').slice(-1500), options } : null;
}

/**
 * The card for the prompt `c` waits at: { title, text, options: [{ key, label, description? }], other }, where `other`
 * says what free words do ("type" into a question's "Type something", else "refuse" and send them as a message).
 */
async function promptOptions(c, reg) {
  const what = reg.waitingFor ?? 'a prompt';
  let tool = null;
  for (let i = 0; i < 12; i += 1) { // the registry says "waiting" a moment before the tool call reaches the transcript
    tool = await pendingTool(c).catch(() => null);
    if (tool || /permission/i.test(what)) break;
    await sleep(500);
  }
  const qs = questionsOf(tool);
  if (qs?.length && !qs[0].multiSelect) {
    const q = qs[0];
    const options = (q.options ?? []).map((o, i) => ({ key: String(i + 1), label: o.label, ...(o.description ? { description: o.description } : {}) }));
    options.push({ key: String(options.length + 2), label: 'Chat about this' });
    const more = qs.length > 1 ? `\n\n(${qs.length} questions; this is the first still open.)` : '';
    return { title: q.header || `${c.name} asks`, text: `${q.question}${more}`, options, other: { kind: 'type', key: String((q.options ?? []).length + 1) } };
  }
  const pane = process.env.LIVE_CHATS_NO_SCREEN ? '' : String(c.tmux ?? '').split('.').pop();
  if (pane.startsWith('%')) {
    const r = await run(c.machine, `PATH=/opt/homebrew/bin:$PATH; tmux capture-pane -p -J -t ${sq(pane)} -S -80`);
    const menu = screenMenu(r.out);
    if (menu) return { title: `${c.name} is waiting for you`, text: menu.lead || what, options: menu.options, other: { kind: 'refuse' } };
  }
  if (/permission/i.test(what) && tool) {
    const input = tool.input ?? {};
    const body = [toolTitle(tool.name, input), input.command ? String(input.command).slice(0, 1500) : '', input.description].filter(Boolean).join('\n');
    return {
      title: `${c.name} is waiting for you`,
      text: `${body}\n\nThis chat's screen is not readable from here, so only the two answers Claude Code always has are shown. For another option, write its number.`,
      options: [{ key: '1', label: 'Yes' }, { key: '\x1b', label: 'No' }],
      other: { kind: 'refuse' },
    };
  }
  return null;
}

/**
 * Asks the phone to answer the prompt `c` waits at and types the answer. Returns what it did ({ said }), "gone" when the
 * prompt was answered or timed out in the terminal first, "left" when the card was dismissed, or null when the phone
 * cannot be asked this way (the caller then sends the text card).
 */
async function askOnPhone(sessionId, c, reg) {
  shownPrompt.set(sessionId, promptKey(reg)); // the text card the caller sends instead counts as shown too
  if (!clientForms || reg.hookPrompt) return null; // a hook-held prompt: the text card, answered by the next message
  const card = await promptOptions(c, reg).catch(() => null);
  if (!card) return null;
  const asking = request('elicitation/create', {
    sessionId,
    mode: 'form',
    message: card.title,
    requestedSchema: {
      type: 'object',
      properties: {
        choice: {
          type: 'string',
          title: card.title,
          description: card.text,
          oneOf: card.options.map((o) => ({ const: o.key, title: o.label, ...(o.description ? { description: o.description } : {}) })),
        },
        // An optional companion text field: T3 folds it into the question as "your own answer".
        choice__other: { type: 'string', title: 'Your own answer' },
      },
    },
  });
  // The prompt may be answered at the terminal, or blocked by Claude Code's unattended timeout, before the phone answers.
  let left = 0;
  let settled = false;
  const gone = (async () => {
    while (!settled) {
      await sleep(1500);
      const now = await readState(c).catch(() => null);
      left = now?.reg?.status === 'waiting' ? 0 : left + 1;
      if (left >= 2) return 'gone';
    }
    return null;
  })();
  let outcome;
  try { outcome = await Promise.race([asking, gone]); } catch { return null; } finally { settled = true; }
  if (outcome === 'gone') return 'gone';
  if (outcome?.action !== 'accept') return 'left';
  const now = await readState(c).catch(() => null);
  if (now?.reg?.status !== 'waiting') return 'gone';
  const picked = card.options.find((o) => o.key === outcome.content?.choice);
  const words = String(outcome.content?.choice__other ?? '').trim();
  if (picked) {
    await typeInto(c, picked.key, { enter: false });
    return { said: `Picked: ${picked.label}\n\n` };
  }
  if (!words) return 'left';
  const number = card.options.find((o) => o.key === words) ?? (/^\d$/.test(words) ? { key: words, label: `option ${words}` } : null);
  if (number) {
    await typeInto(c, number.key, { enter: false });
    return { said: `Picked: ${number.label}\n\n` };
  }
  if (card.other.kind === 'type') {
    // Its "Type something" number opens the text field, the words go in as typed (not a bracketed paste), and Enter submits.
    await typeInto(c, card.other.key, { enter: false });
    await sleep(500);
    await typeInto(c, words.replace(/\s*\n\s*/g, ' '), { enter: false });
    await sleep(300);
    await typeInto(c, '\r', { enter: false });
    return { said: 'Answered with your words.\n\n' };
  }
  // A permission prompt or a menu: refuse it, as Claude Code's own "No, and tell Claude what to do differently" does, and
  // send the words as the next message.
  keep(sessionId, words);
  await typeInto(c, '\x1b', { enter: false });
  return { said: `Refused, and your words go in as a message.\n\n`, sendKept: true };
}
const answeredSay = (how) => (how === 'gone'
  ? 'The prompt was answered or timed out in the terminal before your answer.\n\n'
  : how === 'left' ? 'Left it waiting in the terminal.\n\n' : how.said);

/** After an answer, the message kept while the prompt waited goes in, unless a new prompt took its place. */
async function sendKept(sessionId, c) {
  const text = takeKept(sessionId);
  if (!text) return;
  for (const started = Date.now(); Date.now() - started < 15_000; await sleep(500)) {
    const { reg, size } = await readState(c);
    if (!reg) return;
    if (reg.status === 'waiting') continue;
    await typeInto(c, text, { enter: true });
    held.set(sessionId, { at: size, head: headOf(text) });
    notify(sessionId, say(`Sent the message you wrote while it waited.\n\n`));
    return;
  }
  keep(sessionId, text); // still on a prompt (a second one): it goes in after that one
}

/**
 * The transcript bytes a phone turn covers, read by live-chats-mirror.mjs: noted with `to`
 * null when the message is typed in, and again under the same id once the turn is done.
 */
function noteTurn(turn) {
  fs.mkdirSync(path.dirname(PHONE_TURNS), { recursive: true });
  fs.appendFileSync(PHONE_TURNS, `${JSON.stringify({ ...turn, at: Date.now() })}\n`);
}

// --- ACP methods ---------------------------------------------------------------------
const handlers = {
  initialize: ({ clientCapabilities } = {}) => {
    // T3 takes form elicitations (its question card); a client that does not gets prompts as text cards.
    clientForms = Boolean(clientCapabilities?.elicitation?.form);
    return {
      protocolVersion: 1,
      agentInfo: { name: 'live-chats', title: 'Terminal chats', version: '0.1.0' },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, embeddedContext: true },
        sessionCapabilities: { list: {}, resume: {} },
      },
      authMethods: [],
    };
  },
  authenticate: () => ({}),
  // T3 probes a provider by opening a session (to read models and modes) before it
  // records load/resume support. Hand it an empty one; a prompt there is refused below.
  'session/new': async ({ cwd } = {}) => {
    const sessionId = crypto.randomUUID();
    noteNew(sessionId, cwd);
    return { sessionId, models: await modelState('default', 'default'), configOptions: configOptions(sessionId, null) };
  },
  'session/list': async ({ cwd } = {}) => {
    const named = (await liveChats()).filter(isNamed);
    const groupOf = families(named.map((c) => c.name));
    const all = named.map((c) => ({ ...c, groupCwd: path.join(GROUPS, groupOf(c.name)) }));
    const under = cwd ? all.filter((c) => c.groupCwd === cwd || c.groupCwd.startsWith(`${cwd}/`)) : all;
    under.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    return {
      // The sync must not take an unreachable machine's chats for closed.
      _meta: { unreachable: [...unreachable] },
      sessions: under.map((c) => ({
        sessionId: c.sessionId,
        cwd: c.groupCwd,
        // Marked as in Arun's VS Code tabs (11-14): a star in front means a remote chat, none a Mac chat.
        title: `${({ mac: '', worker: '■ ' })[c.machine] ?? '★ '}${c.name ?? c.sessionId.slice(0, 8)}`,
        // The VS Code folder the chat runs in (Projects, ArmorIO, ...); the sync tags its thread
        // with it, so the phone lists folder, then family, then chat. T3 ignores the field.
        folder: path.basename(c.cwd ?? '') || 'Home',
        updatedAt: new Date(c.updatedAt ?? c.startedAt ?? Date.now()).toISOString(),
      })),
    };
  },
  'session/resume': async ({ sessionId }) => {
    const c = await chat(sessionId);
    return { models: await modelState(wantModel.get(sessionId) ?? 'default', effortOf(sessionId), nowModel(sessionId, c)), configOptions: configOptions(sessionId, c) };
  },
  'session/load': async ({ sessionId }) => {
    const t0 = Date.now();
    const log = { sessionId: sessionId.slice(0, 8) };
    const took = (key, p) => { const t = Date.now(); return p.then((v) => { log[key] = Date.now() - t; return v; }); };
    try {
      // A new bridge takes the chat from a listing at most 30 s old (load only reads); sending, stopping and the rest
      // still list live. Falls back to a live listing when the chat is not in it.
      const id = realId(sessionId);
      const listed = known.size ? null : recentChats(30_000)?.find((x) => x.sessionId === id);
      log.cached = Boolean(listed);
      const c = listed ?? await took('lookup', chat(sessionId));
      log.machine = c.machine;
      // Over ssh the tail goes gzipped (12-03: 3 MB 422-444 ms plain, 241-273 ms gzip -1 | base64).
      const zip = c.machine !== HERE;
      const [r, models] = await Promise.all([
        took('read', run(c.machine, `f=${transcript(c)}; wc -c < "$f"; tail -c ${HISTORY_BYTES} "$f"${zip ? ' | gzip -1 | base64' : ''}`, '', { timeoutMs: 90_000 })),
        took('models', modelState(wantModel.get(sessionId) ?? 'default', effortOf(sessionId), nowModel(sessionId, c))),
      ]);
      const nl = r.out.indexOf('\n');
      const truncated = Number(r.out.slice(0, nl)) > HISTORY_BYTES;
      const body = nl < 0 ? '' : r.out.slice(nl + 1);
      // A cut-off read replays what arrived, as before the gzip.
      const text = zip ? zlib.gunzipSync(Buffer.from(body, 'base64'), { finishFlush: zlib.constants.Z_SYNC_FLUSH }).toString('utf8') : body;
      const t = Date.now();
      let updates = 0;
      for (const entry of parseLines(text, { dropFirst: truncated })) {
        for (const update of updatesFor(entry)) { notify(sessionId, update); updates += 1; }
      }
      Object.assign(log, { replay: Date.now() - t, bytes: text.length, truncated, updates, ok: true });
      return { models, configOptions: configOptions(sessionId, c) };
    } catch (e) {
      log.error = String(e.message ?? e).slice(0, 120);
      throw e;
    } finally {
      // One line per load, phases in ms (phone-overhaul-plan.md P5); read and models run side by side.
      logLoad({ at: new Date(t0).toISOString(), ...log, total: Date.now() - t0 });
    }
  },
  'session/prompt': async ({ sessionId, prompt }) => {
    if (pendingStop.has(sessionId)) {
      // Send now: no Esc. Let the cancelled turn end, then drop its stale cancel mark.
      clearTimeout(pendingStop.get(sessionId));
      pendingStop.delete(sessionId);
      for (let i = 0; i < 25 && following.has(sessionId); i += 1) await sleep(200);
      cancelled.delete(sessionId);
    }
    let pending = (await findChat(sessionId)) ? null : readNew()[sessionId];
    const raw = (prompt ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
    let fork = pending ? await handoffSource(raw, sessionId) : null;
    const handoff = fork;
    // T3 hands a thread to a new session after any failed resume, even when its chat still runs. Then
    // the message belongs in that chat: no copy, and this session id reaches it from now on.
    if (fork && (await findChat(fork.id))) {
      addAlias(sessionId, fork.id);
      dropNew(sessionId);
      pending = null;
      fork = null;
    }
    const first = pending ? userWords(raw) : '';
    const startEffort = wantEffort.get(sessionId) === 'ultrathink' ? null : wantEffort.get(sessionId) ?? null;
    let c = pending ? await startChat(sessionId, pending.cwd, first, wantModel.get(sessionId) ?? null, startEffort, fork) : await chat(sessionId, { wakeMac: true });
    // The chat (or its forked copy) already holds the whole conversation: send only what Arun typed, not T3's summary.
    if (handoff) prompt = [...(prompt ?? []).filter((b) => b.type !== 'text'), { type: 'text', text: handoff.message || 'Carry on from where this chat stopped.' }];
    // The chat is driven from the phone now: its phone_prompt hook holds questions, plans and permissions for the phone
    // (12-18). Marked on the chat's own machine, where the hook runs; best effort.
    run(c.machine, `mkdir -p ~/.claude-restore/phone-chats ~/.claude-restore/phone-prompts && touch ~/.claude-restore/phone-chats/${c.sessionId}`).catch(() => {});
    let text = await promptText(c, prompt ?? []);
    const carry = carried.get(sessionId);
    carried.delete(sessionId);
    if (carry && Date.now() - carry.at < STOP_GRACE_MS) text = text ? `${carry.text}\n\n${text}` : carry.text;
    if (!text) return { stopReason: 'end_turn' };
    const wantM = wantModel.get(sessionId);
    const wantE = wantEffort.get(sessionId);
    let deferred = false;
    let model = wantM && wantM !== nowModel(sessionId, c) ? wantM : null;
    let effort = wantE && wantE !== 'ultrathink' && wantE !== nowEffort(sessionId, c) ? wantE : null;
    // Typed as /model and /effort first: no restart and no wait, even while the chat works (12-12). Only when that
    // cannot be confirmed does the pick fall back to the restart below.
    if (model || effort) {
      const ok = await slashSwitch(sessionId, c, { model, effort }).catch((err) => { process.stderr.write(`live-chats: typed switch failed for ${c.name}: ${err.message}\n`); return false; });
      if (ok) {
        wantModel.delete(sessionId);
        if (effort) wantEffort.delete(sessionId);
        model = null;
        effort = null;
      }
    }
    // A switch restarts the chat, so it waits for the chat to be free; the message never does. A chat that is
    // working, running a background command or at a prompt gets the message now at its current setting, and the
    // pick stays for a later message that finds it free (12-07: Remote_Claude (2) always holds a background
    // wait, so "Change both remote mac to ashutosh in 4 mins" and "Continue" sat Queued for minutes).
    if (model || effort) {
      const now = await readState(c);
      if (now.reg && now.reg.status !== 'idle') {
        deferred = true;
        notify(sessionId, say(`${c.name} is busy, so your message goes in now on its current model; the switch happens on a later message once it is free.\n\n`));
        model = null;
        effort = null;
      }
    }
    let state;
    if (model || effort) {
      const w = { text, dropped: false };
      waiting.set(sessionId, w);
      try {
        state = await waitUntilFree(sessionId, c, w, { restart: true });
        if (state?.noSwitch) {
          wantModel.delete(sessionId);
          if (effort) wantEffort.delete(sessionId);
          notify(sessionId, say(`${c.name} kept a background command or a prompt open for 30 minutes, so it stays on its model. Your message goes in now; pick the model again once it is free.\n\n`));
          state = await waitUntilFree(sessionId, c, w);
        } else if (state) {
          wantModel.delete(sessionId);
          if (effort) wantEffort.delete(sessionId);
          try {
            c = await relaunch(sessionId, c, { model: model ?? nowModel(sessionId, c), effort: effort ?? nowEffort(sessionId, c) });
          } catch (err) {
            // A switch that fails must not lose the message (12-01: two phone messages were dropped this way).
            notify(sessionId, say(`${err.message} Your message goes in at the setting it runs now.\n\n`));
          }
          state = await waitUntilFree(sessionId, c, w);
        }
      } finally { if (waiting.get(sessionId) === w) waiting.delete(sessionId); }
      if (!state) return { stopReason: 'cancelled' };
    } else {
      if (!deferred) {
        wantModel.delete(sessionId);
        if (wantE && wantE !== 'ultrathink') wantEffort.delete(sessionId);
      }
      // Typed in now, busy or not, as typing in its terminal does: Claude Code holds a message that
      // comes in while it works and adds it at its next step (11-21, throwaways on the remote and the
      // Mac: a running 20 s command finished, then the message went in). Waiting for the turn to end
      // left phone messages "Queued" for as long as a chat worked (Arun: "it looks stalled").
      state = await readState(c);
      if (!state.reg) throw rpcError(-32002, `${c.name} closed in its terminal.`);
    }
    const { reg, size } = state;
    if (wantEffort.get(sessionId) === 'ultrathink') text = `ultrathink ${text}`;
    // A bare option number (or yes / no on a permission prompt) answers the prompt; Enter after it would
    // land in the input box.
    if (reg.hookPrompt && shownPrompt.get(sessionId) === promptKey(reg)) {
      const from = size;
      const said = await hookAnswer(c, reg.hookPrompt, text);
      notify(sessionId, say(said));
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      noteTurn({ id, sessionId: c.sessionId, from, to: null });
      following.add(sessionId);
      let turn;
      try { turn = await followTurn(sessionId, c, from, { answering: true }); } finally { following.delete(sessionId); }
      noteTurn({ id, sessionId: c.sessionId, from: turn.from, to: turn.to });
      return { stopReason: turn.stopReason };
    }
    const seen = reg.status === 'waiting' && shownPrompt.get(sessionId) === promptKey(reg);
    const openQs = reg.status === 'waiting' && seen ? questionsOf(await pendingTool(c).catch(() => null)) : null;
    // A question that takes several answers (Arun 12-18: one blocked a chat while he was on the phone): numbers like
    // "1,3" tick each, Down once per option plus once for "Type something" reaches Submit, and Enter sends them.
    const picks = openQs?.length === 1 && openQs[0].multiSelect && /^\s*\d+(\s*[,\s]\s*\d+)*\s*$/.test(text)
      ? [...new Set(text.match(/\d+/g))] : null;
    const answerKey = reg.status === 'waiting' && !picks ? keyFor(text, reg, seen) : null;
    // Words that are not an option number answer a single question through its "Type something" option.
    const qs = answerKey === null && !picks ? openQs : null;
    const typedAnswer = qs?.length === 1 && !qs[0].multiSelect && text.trim() ? String((qs[0].options ?? []).length + 1) : null;
    const answering = answerKey !== null || typedAnswer !== null || picks !== null;
    // Anything else would go into the prompt, and its Enter would pick the highlighted option: keep it,
    // show the prompt, and send the message once it is answered.
    if (reg.status === 'waiting' && !answering) {
      keep(sessionId, text);
      const how = await askOnPhone(sessionId, c, reg);
      if (how === null) {
        notify(sessionId, say(`${await promptCard(c, reg)}\n\nYour message is kept and goes in once you answer.`));
        return { stopReason: 'end_turn' };
      }
      notify(sessionId, say(answeredSay(how)));
      if (how === 'left') return { stopReason: 'end_turn' }; // the message stays kept until the prompt is answered
      const keptId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const keptFrom = (await readState(c)).size;
      noteTurn({ id: keptId, sessionId: c.sessionId, from: keptFrom, to: null });
      await sendKept(sessionId, c);
      following.add(sessionId);
      let keptTurn;
      try { keptTurn = await followTurn(sessionId, c, keptFrom, { answering: true }); } finally { following.delete(sessionId); }
      noteTurn({ id: keptId, sessionId: c.sessionId, from: keptTurn.from, to: keptTurn.to });
      return { stopReason: keptTurn.stopReason };
    }
    cancelled.delete(sessionId);
    // Noted before typing: a mirror tick that sees the message in the transcript must also see the
    // turn, or it reads past the message and copies the replies the phone streams (11-22).
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    noteTurn({ id, sessionId: c.sessionId, from: size, to: null });
    try {
      if (picks) {
        for (const n of picks) { await typeInto(c, n, { enter: false }); await sleep(300); }
        for (let i = 0; i <= (openQs[0].options ?? []).length; i += 1) { await typeInto(c, '\x1b[B', { enter: false }); await sleep(150); }
        await typeInto(c, '\r', { enter: false });
      } else if (typedAnswer) {
        // Its number opens the text field, the words go in as typed (not a bracketed paste), and Enter submits.
        await typeInto(c, typedAnswer, { enter: false });
        await sleep(500);
        await typeInto(c, text.trim().replace(/\s*\n\s*/g, ' '), { enter: false });
        await sleep(300);
        await typeInto(c, '\r', { enter: false });
      } else await typeInto(c, answerKey ?? text, { enter: !answering });
    } catch (e) { noteTurn({ id, sessionId: c.sessionId, from: size, to: size }); throw e; }
    if (!answering) held.set(sessionId, { at: size, head: headOf(text) });
    else {
      // A refusal ends with no reply at all, so say what the answer did.
      notify(sessionId, say(picks ? `Picked ${picks.join(', ')}.\n\n` : typedAnswer ? 'Answered with your words.\n\n'
        : answerKey === '\x1b' ? `Refused. ${c.name} skipped that step and waits for your next message.\n\n`
        : answerKey === '1' && /permission/i.test(reg.waitingFor ?? '') ? 'Allowed.\n\n' : `Picked option ${answerKey}.\n\n`));
      await sendKept(sessionId, c);
    }
    following.add(sessionId);
    let turn;
    try { turn = await followTurn(sessionId, c, size, { answering, words: text }); } finally { following.delete(sessionId); }
    const { stopReason, from, to } = turn;
    noteTurn({ id, sessionId: c.sessionId, from, to });
    return { stopReason };
  },
  'session/cancel': async ({ sessionId }) => {
    const w = waiting.get(sessionId);
    if (w) { // drop the waiting message; the chat's own work goes on
      w.dropped = true;
      waiting.delete(sessionId);
      carried.set(sessionId, { text: w.text, at: Date.now() });
      return;
    }
    cancelled.add(sessionId);
    clearTimeout(pendingStop.get(sessionId));
    pendingStop.set(sessionId, setTimeout(() => {
      pendingStop.delete(sessionId);
      // Stop while the phone's message still waits in the chat's queue sends it now: Claude Code's
      // Ctrl+X Ctrl+S moves a running command to the background, where it keeps going, and hands the
      // chat the message (Esc would also send it, but kills the command). Otherwise Esc stops the chat.
      chat(sessionId).then(async (c) => {
        if (!(await stillHeld(sessionId, c))) return typeInto(c, '\x1b', { enter: false });
        await typeInto(c, '\x18', { enter: false });
        await sleep(150);
        return typeInto(c, '\x13', { enter: false });
      }).catch(() => {});
    }, STOP_GRACE_MS));
  },
  'session/set_mode': () => ({}),
  'session/set_config_option': ({ sessionId, configId, value }) => {
    if (configId !== 'effort' || !EFFORTS.some((e) => e.value === value)) throw rpcError(-32602, `Unknown option ${configId}=${value}.`);
    if (value === 'default') wantEffort.delete(sessionId);
    else wantEffort.set(sessionId, value);
    return { configOptions: configOptions(sessionId, known.get(realId(sessionId))) };
  },
  'session/set_model': async ({ sessionId, modelId: picked }) => {
    const machine = known.get(realId(sessionId))?.machine ?? 'remote';
    if (picked !== 'default' && !(await modelsOn(machine)).some((m) => m.modelId === picked)) {
      if ((await allModels()).some((m) => m.modelId === picked)) throw rpcError(-32602, `${picked} runs only in Mac chats (the model router is on the Mac); this chat runs on the remote.`);
      throw rpcError(-32602, `Unknown model ${picked}.`);
    }
    if (picked === 'default') wantModel.delete(sessionId);
    else wantModel.set(sessionId, picked);
    return {};
  },
};

// --- JSON-RPC over stdio, one message per line ----------------------------------------
function rpcError(code, message) { return Object.assign(new Error(message), { rpc: { code, message } }); }
const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
const notify = (sessionId, update) => send({ method: 'session/update', params: { sessionId, update } });
// Requests to T3 (elicitation/create), answered by a message with our id and no method.
const asked = new Map();
let askedSeq = 0;
const request = (method, params) => new Promise((resolve, reject) => {
  const id = `live-chats-${(askedSeq += 1)}`;
  asked.set(id, { resolve, reject });
  send({ id, method, params });
});

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg.method) {
    const ask = asked.get(msg.id);
    if (!ask) return;
    asked.delete(msg.id);
    if (msg.error) ask.reject(Object.assign(new Error(msg.error.message ?? 'request failed'), { rpc: msg.error }));
    else ask.resolve(msg.result);
    return;
  }
  const handler = handlers[msg.method];
  if (!handler) {
    if (msg.id !== undefined) send({ id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
    return;
  }
  try {
    const result = await handler(msg.params ?? {});
    if (msg.id !== undefined) send({ id: msg.id, result: result ?? null });
  } catch (e) {
    if (msg.id !== undefined) send({ id: msg.id, error: e.rpc ?? { code: -32603, message: String(e.message ?? e) } });
  }
});
