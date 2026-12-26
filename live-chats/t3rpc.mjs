/**
 * T3 Code's WebSocket RPC, for the sync and the mirror: Effect RPC, JSON-encoded,
 * Request -> Exit (or Chunk ... Exit), and a Ping answered with Pong. Authenticates with
 * the bearer token in ~/.config/live-chats/t3-token (`t3 auth session issue --label
 * live-chats-sync`, orchestration and providers scopes).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SERVER = process.env.T3_SERVER ?? 'ws://10.0.0.2:3773';
// "chats" since 2026-11-21: "terminal-chats" lost 35 threads to a forced project removal, and a deleted
// thread's id can never be imported again (README traps 1 and 21), so every chat was imported afresh here.
export const INSTANCE = process.env.LIVE_CHATS_INSTANCE ?? 'chats';
const TOKEN_FILE = process.env.LIVE_CHATS_T3_TOKEN ?? path.join(os.homedir(), '.config/live-chats/t3-token');
const token = () => fs.readFileSync(TOKEN_FILE, 'utf8').trim();
// The T3 data folder this server keeps its state in (T3CODE_HOME, as T3 itself reads it).
export const T3_DB = path.join(process.env.T3CODE_HOME ?? path.join(os.homedir(), '.t3'), 'userdata/statev2.sqlite');

// Effect RPC over a WebSocket, JSON-encoded: Request -> Exit (or Chunk ... Exit); answer Ping with Pong.
export function connect() {
  const ws = new WebSocket(`${SERVER}/ws?orchestrationProtocol=2`, { headers: { authorization: `Bearer ${token()}` } });
  const pending = new Map();
  let next = 0;
  ws.addEventListener('message', (ev) => {
    for (const m of [].concat(JSON.parse(ev.data))) {
      if (m._tag === 'Ping') ws.send(JSON.stringify({ _tag: 'Pong' }));
      else if (m._tag === 'Exit' && pending.has(String(m.requestId))) {
        const { resolve, reject } = pending.get(String(m.requestId));
        pending.delete(String(m.requestId));
        if (m.exit._tag === 'Success') resolve(m.exit.value);
        else reject(new Error(JSON.stringify(m.exit.cause).slice(0, 400)));
      } else if (m._tag === 'Defect') {
        for (const p of pending.values()) p.reject(new Error(`server defect: ${JSON.stringify(m.defect).slice(0, 300)}`));
        pending.clear();
      }
    }
  });
  const opened = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', (e) => reject(new Error(`cannot reach T3 at ${SERVER}: ${e.message ?? 'connection failed'}`)), { once: true });
  });
  const call = (tag, payload) => new Promise((resolve, reject) => {
    const id = String(++next);
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ _tag: 'Request', id, tag, payload, headers: [] }));
  });
  const closed = new Promise((resolve) => ws.addEventListener('close', () => {
    for (const p of pending.values()) p.reject(new Error('T3 connection closed'));
    pending.clear();
    resolve();
  }, { once: true }));
  return { opened, closed, call, close: () => ws.close() };
}
