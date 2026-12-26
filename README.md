# Claude Chats Phone

Control and view your Claude Code / Codex terminal chats from your phone.

A customized fork of [pingdotgg/t3code](https://github.com/pingdotgg/t3code) that adds a
**live-chats bridge**: it mirrors the Claude Code sessions running in your terminals into the
T3 Code app as threads, so the phone app lists them, streams their output, and lets you steer
them, from anywhere.

## What's added on top of t3code

- `live-chats/live-chats-acp.mjs` — an ACP provider that lists your running terminal chats and
  drives them (type a message, switch model/effort, restart with history).
- `live-chats/live-chats-mirror.mjs` — streams new terminal messages into each chat's T3 thread.
- `live-chats/live-chats-t3-sync.mjs` — imports every running chat as a thread, and a watchdog
  that restarts the mirror or T3 if either stalls.
- `live-chats/standby.mjs` — a second machine takes over the T3 server if the primary is down.
- A usage screen in the mobile app for your model accounts.

## Setup (sketch)

1. `pnpm install`
2. Run the T3 Code server (see upstream t3code docs) on the machine next to your terminals.
3. Run the bridge: `node live-chats/live-chats-mirror.mjs` and the import timer
   `live-chats/live-chats-t3-sync.mjs` (a systemd timer or cron, once a minute).
4. Pair the phone app with the server's address and code.

Machine names in the bridge (`remote`, `worker`) are ssh host aliases you set in your own
`~/.ssh/config`; adapt them to your setup.

## License

MIT, as upstream. See `LICENSE`.
