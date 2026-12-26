#!/usr/bin/env node
/**
 * Import every Claude Code chat running in a terminal into T3 Code as a thread, so
 * T3's phone app lists them (Arun, 2026-11-19). Runs on the remote next to T3's server,
 * once a minute from a systemd timer; importing a chat that is already a thread is a
 * no-op.
 *
 * T3 imports an ACP agent's sessions only per project and only when asked (its web
 * sidebar does it one at a time; the phone app has no import screen). This asks for
 * all of them: the "live-chats" provider (bin/live-chats-acp.mjs) lists the chats,
 * and server.importAcpRegistrySession binds each to a thread and copies its history.
 * Threads are grouped by family, as the desktop app files chats (2MC, AZ, Hentai,
 * Others): the bridge lists each named chat under ~/apps/live-chats/groups/<family>,
 * and each such folder is a T3 project. A chat that closes has its thread archived;
 * it comes back when the chat does.
 *
 * Auth: a bearer token scoped to orchestration and providers, issued with
 * `t3 auth session issue --label live-chats-sync`, read from ~/.config/live-chats/t3-token.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { GROUPS } from './chats.mjs';
import { INSTANCE, T3_DB as DB, connect } from './t3rpc.mjs';

const T3 = [process.execPath, process.env.T3_BIN ?? path.join(os.homedir(), 'apps/t3code/apps/server/dist/bin.mjs')];
const BRIDGE = new URL('./live-chats-acp.mjs', import.meta.url).pathname;

function projects() {
  const out = execFileSync('sqlite3', ['-readonly', '-json', DB,
    'select project_id as id, workspace_root as root from projection_projects where deleted_at is null and archived_at is null'], { encoding: 'utf8' });
  // A project whose folder is gone (an old test) cannot hold chats.
  return (out.trim() ? JSON.parse(out) : []).filter((p) => fs.existsSync(p.root));
}

function liveChats() {
  const out = execFileSync(process.execPath, [BRIDGE], { input: '{"jsonrpc":"2.0","id":1,"method":"session/list","params":{}}\n', encoding: 'utf8', timeout: 60_000 });
  return JSON.parse(out.split('\n')[0]).result;
}

const ONLY = process.env.LIVE_CHATS_ONLY; // one family, for a careful first run

function sqliteJson(sql) {
  const out = execFileSync('sqlite3', ['-readonly', '-json', DB, sql], { encoding: 'utf8' });
  return out.trim() ? JSON.parse(out) : [];
}

// The bridge lists each named chat under its family's folder, groups/<family>.
// Each folder must exist and be a T3 project, so the phone shows one group per family.
const listing = liveChats();
const listed = listing.sessions.filter((s) => !ONLY || s.cwd === path.join(GROUPS, ONLY));
// A machine that did not answer has unknown chats: its threads are neither archived nor counted gone.
const down = new Set(listing._meta?.unreachable ?? []);
// Title marks: '★ ' remote, '■ ' worker (the MacBook Air compute box, 2026-12-18), none the Mac.
const machineOf = (t) => (t.title?.startsWith('★ ') ? 'remote' : t.title?.startsWith('■ ') ? 'worker' : 'mac');
for (const dir of new Set(listed.map((s) => s.cwd))) {
  fs.mkdirSync(dir, { recursive: true });
  if (!projects().some((p) => p.root === dir)) execFileSync(T3[0], [T3[1], 'project', 'add', dir], { stdio: 'ignore' });
}
const groups = projects().filter((p) => p.root.startsWith(`${GROUPS}/`) && (!ONLY || p.root === path.join(GROUPS, ONLY)));

const rpc = connect();
await rpc.opened;
const call = (type, extra) => rpc.call('orchestration.dispatchCommand', { type, commandId: crypto.randomUUID(), ...extra });

// T3 can lose the bridge's session list (12-06 18:31-19:04 IST, after the remote ran out of memory) and keeps
// it lost: it skips its provider check while any phone session of the agent is open
// (AcpRegistryRuntimeCoordinator runBackgroundProbe), so asking it to recheck does nothing. Ten minutes
// without the list on the remote: restart T3 (about 6 s; its check runs before the phone reopens sessions),
// at most every 30 minutes.
// LIVE_CHATS_WATCHDOG_TEST=<dir>: the marker lives there and a restart only touches <dir>/restarted.
const TEST = process.env.LIVE_CHATS_WATCHDOG_TEST;
const LOST = TEST ? path.join(TEST, 'lost.json') : path.join(os.homedir(), '.local/state/live-chats/session-list-lost.json');
// --no-block: a restart that waits gets this oneshot killed before it saves the marker, and the next run
// restarts T3 again (19:39 and 19:40 IST, 12-06).
const RESTART = TEST ? ['touch', path.join(TEST, 'restarted')] : ['systemctl', '--user', '--no-block', 'restart', 't3code'];
function listLost() {
  const now = Date.now();
  let s = {};
  try { s = JSON.parse(fs.readFileSync(LOST, 'utf8')); } catch {}
  s.since ??= now;
  fs.mkdirSync(path.dirname(LOST), { recursive: true });
  if (process.env.LIVE_CHATS_HOST !== 'mac' && now - s.since >= 10 * 60_000 && now - (s.restartedAt ?? 0) >= 30 * 60_000) {
    s.restartedAt = now;
    s.since = now;
    fs.writeFileSync(LOST, JSON.stringify(s));
    execFileSync(RESTART[0], RESTART.slice(1), { stdio: 'ignore' });
    console.log(`${new Date().toISOString()} T3 had no session list for ${INSTANCE} for 10 minutes; restarted it`);
    if (!TEST) try { execFileSync('/usr/bin/python3', [path.join(os.homedir(), '.claude/hooks/notify.sh'), 'Done: restarted the remote T3, it had lost the chats list for 10 min']); } catch {}
  }
  fs.writeFileSync(LOST, JSON.stringify(s));
}
// After a T3 start the bridge's capability check does not publish until something asks: one refreshProviders
// brought the list back within 11 s at 19:43 and 20:22 IST (12-06), while waiting 2 minutes did not.
let refreshed = false;
async function relist() {
  refreshed = true;
  await rpc.call('server.refreshProviders', { instanceId: INSTANCE });
  for (let i = 0; i < 15; i++) {
    await new Promise((f) => setTimeout(f, 2000));
    const p = ((await rpc.call('server.getConfig', {})).providers ?? []).find((x) => x.instanceId === INSTANCE);
    if (p?.nativeSessions?.canList) return true;
  }
  return false;
}
const listPage = (project, cursor) => rpc.call('server.listAcpRegistrySessions', { instanceId: INSTANCE, projectId: project.id, ...(cursor ? { cursor } : {}) })
  .catch(async (e) => {
    if (!String(e.message).includes('session_list_unsupported')) throw e;
    if (!refreshed && await relist()) return listPage(project, cursor);
    listLost();
    throw e;
  });
const wanted = [];
for (const project of groups) {
  let cursor;
  do {
    const page = await listPage(project, cursor);
    for (const s of page.sessions) if (s.cwd === project.root) wanted.push({ project, s });
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
}
fs.rmSync(LOST, { force: true });

// An imported thread's id comes from its chat's session id, and T3 never frees the id
// of a deleted thread, so a chat that closes is archived, never deleted: restore
// reopens chats under the same session id, and its thread is unarchived then.
const threads = new Map(sqliteJson(`select thread_id as id, title, archived_at as archivedAt, created_at as createdAt from orchestration_v2_projection_threads where provider_instance_id = '${INSTANCE}' and deleted_at is null`).map((t) => [t.id, t]));
const live = new Set();
let imported = 0;
let already = 0;
let archived = 0;
let unarchived = 0;
let renamed = 0;
let foldered = 0;
// The folder tag each thread got last (the phone groups folder, then family, then chat).
const FOLDER_TAGS = path.join(os.homedir(), '.local/state/live-chats/folder-tags.json');
let folderTags = {};
try { folderTags = JSON.parse(fs.readFileSync(FOLDER_TAGS, 'utf8')); } catch { /* first run */ }
const folderOf = new Map(listed.map((s) => [s.sessionId, s.folder]));
const failed = [];
for (const { project, s } of wanted) {
  try {
    let id = s.importedThreadId;
    if (!id || s.nativeHistoryPending) {
      const r = await rpc.call('server.importAcpRegistrySession', { instanceId: INSTANCE, projectId: project.id, sessionId: s.sessionId, title: s.title, updatedAt: s.updatedAt });
      id = r.threadId;
      if (r.imported) imported += 1; else already += 1;
    } else already += 1;
    live.add(id);
    if (threads.get(id)?.archivedAt) { await call('thread.unarchive', { threadId: id }); unarchived += 1; }
    // Import sets a title once; a chat renamed or marked differently later is renamed here.
    const had = threads.get(id)?.title;
    if (had && had !== s.title) { await call('thread.metadata.update', { threadId: id, title: s.title }); renamed += 1; }
    const folder = folderOf.get(s.sessionId)?.slice(0, 50);
    if (folder && folderTags[id] !== `folder:${folder}`) {
      if (folderTags[id]) await call('thread.tag.set', { threadId: id, tag: folderTags[id], tagged: false });
      await call('thread.tag.set', { threadId: id, tag: `folder:${folder}`, tagged: true });
      folderTags[id] = `folder:${folder}`;
      foldered += 1;
    }
  } catch (e) { failed.push(`${s.title}: ${e.message}`); }
}
// After T3 restarts it reports no session support for this provider until a full check
// runs, and nothing else asks for one; every import fails until then (11-19, after a restart).
if (failed.some((f) => f.includes('session_resume_unsupported'))) {
  await rpc.call('server.refreshProviders', { instanceId: INSTANCE, refreshModels: true }).catch(() => {});
  failed.push('asked T3 to recheck the provider; the next run imports these');
}
// T3 keeps a model list per project folder (a workspace snapshot), and every family is a folder. When
// the bridge changes, each folder is rescanned, or the phone keeps the old list (11-21: five models
// and no Reasoning after the bridge offered 23 and Reasoning).
const STAMP = path.join(os.homedir(), '.local/state/live-chats/bridge-stamp');
const bridgeAt = String(fs.statSync(BRIDGE).mtimeMs);
let rescanned = 0;
if (!ONLY && (fs.existsSync(STAMP) ? fs.readFileSync(STAMP, 'utf8') : '') !== bridgeAt) {
  await rpc.call('server.refreshProviders', { instanceId: INSTANCE, refreshModels: true }).catch(() => {});
  for (const p of groups) {
    try { await rpc.call('server.refreshProviders', { instanceId: INSTANCE, cwd: p.root, fresh: true }); rescanned += 1; } catch (e) { failed.push(`rescan ${path.basename(p.root)}: ${e.message}`); }
  }
  if (rescanned === groups.length) { fs.mkdirSync(path.dirname(STAMP), { recursive: true }); fs.writeFileSync(STAMP, bridgeAt); }
}
if (!ONLY) {
  // A machine under load can answer with a partial list: on 11-24 at 16:39 IST the Mac listed almost none of its
  // chats, 33 threads were archived and every one came back 90 s later, so chats blinked out of the phone. A chat
  // is archived only after it has been missing for MISSING_MS (three passes), and never in a pass where a machine
  // lost more than half of the chats it listed last time.
  const MISSING_MS = 5 * 60_000;
  const MISSING = path.join(os.homedir(), '.local/state/live-chats/missing.json');
  let missing = {};
  try { missing = JSON.parse(fs.readFileSync(MISSING, 'utf8')); } catch { /* first run */ }
  const before = missing._listed ?? {};
  const nowListed = { mac: 0, remote: 0, worker: 0 };
  for (const s of listed) nowListed[machineOf(s)] += 1;
  const shaky = new Set(Object.keys(nowListed).filter((m) => (before[m] ?? 0) >= 4 && nowListed[m] < before[m] / 2));
  if (shaky.size) failed.push(`${[...shaky].join(' and ')} listed under half its chats; nothing archived for it this pass`);
  // Compared with the previous pass only: a real mass close (VS Code quit) is shaky for one pass, then archives.
  const seen = { _listed: nowListed };
  for (const t of threads.values()) {
    if (live.has(t.id) || t.archivedAt || down.has(machineOf(t)) || shaky.has(machineOf(t))) continue;
    // A thread made on the phone has no chat until its first message starts one (live-chats-acp.mjs);
    // the sync has never seen it live (no folder tag yet), so it is left alone for a while.
    if (!folderTags[t.id] && Date.now() - Date.parse(t.createdAt) < 6 * 3_600_000) continue;
    seen[t.id] = missing[t.id] ?? Date.now();
    if (Date.now() - seen[t.id] < MISSING_MS) continue;
    try { await call('thread.archive', { threadId: t.id }); archived += 1; delete seen[t.id]; } catch (e) { failed.push(`archive ${t.id}: ${e.message}`); }
  }
  fs.mkdirSync(path.dirname(MISSING), { recursive: true });
  fs.writeFileSync(`${MISSING}.tmp`, JSON.stringify(seen));
  fs.renameSync(`${MISSING}.tmp`, MISSING);
}
// ponytail: a chat whose family changes later (a second "Mail_" chat appears) keeps its
// thread in the old group; T3 cannot move threads. Archive and re-import if that matters.

// A family whose chats all closed leaves an empty group behind; remove it, but only when it holds no
// thread at all. `--force` deleted every thread in it, archived ones too, and a deleted thread's id can
// never be imported again (trap 1): 35 chats vanished from the phone on 2026-11-21 (trap 21).
if (!ONLY && !down.size) {
  for (const p of groups) {
    if (listed.some((s) => s.cwd === p.root)) continue;
    try { execFileSync(T3[0], [T3[1], 'project', 'remove', p.root], { stdio: 'ignore' }); } catch { continue; /* it still holds threads */ }
    try { fs.rmdirSync(p.root); } catch { /* not empty: leave it */ }
  }
}
if (foldered) { fs.mkdirSync(path.dirname(FOLDER_TAGS), { recursive: true }); fs.writeFileSync(FOLDER_TAGS, JSON.stringify(folderTags)); }
rpc.close();
console.log(`${new Date().toISOString()} imported ${imported}, already threads ${already}, renamed ${renamed}, foldered ${foldered}, archived ${archived}, unarchived ${unarchived}${rescanned ? `, rescanned ${rescanned} folders` : ""}, failed ${failed.length}${down.size ? `, unreachable ${[...down].join(' ')}` : ''}`);
for (const f of failed) console.log(`  ${f}`);
process.exitCode = failed.length ? 1 : 0;
