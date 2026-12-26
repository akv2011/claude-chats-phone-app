import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ServerProviderUsageLimits } from "@t3tools/contracts";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { environmentPresentations } from "../../state/presentation";

/** live-chats/cswap-hub.mjs labels each account "N. email", plus " (active)" on the one in use. */
function parseAccount(label: string | undefined, fallback: number) {
  const raw = label ?? "";
  const active = raw.endsWith(" (active)");
  const match = raw.replace(/ \(active\)$/, "").match(/^(\d+)\.\s*(.*)$/);
  return {
    number: match ? Number(match[1]) : fallback,
    email: match?.[2] ?? raw,
    active,
  };
}

// cswap's names for T3's Claude windows (apps/server/src/provider/claudeUsageLimits.ts).
const windowName = (label: string) =>
  label === "Session" ? "5h" : label === "Weekly" ? "7d" : label.replace(/^Weekly · /, "");

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n: number) => String(n).padStart(2, "0");
/** "resets Nov 25 05:29, in 3d 20h", as `cswap list` prints it, in the phone's time zone. */
function resets(resetsAt: string | undefined, now: number) {
  if (!resetsAt) return "";
  const at = new Date(resetsAt);
  const mins = Math.max(0, Math.round((at.getTime() - now) / 60_000));
  const left =
    mins >= 1440
      ? `${Math.floor(mins / 1440)}d ${Math.floor((mins % 1440) / 60)}h`
      : `${Math.floor(mins / 60)}h ${mins % 60}m`;
  return `resets ${MONTHS[at.getMonth()]} ${at.getDate()} ${pad(at.getHours())}:${pad(at.getMinutes())}, in ${left}`;
}

interface Account {
  readonly number: number;
  readonly email: string;
  readonly inUseOn: string[];
  limits: ServerProviderUsageLimits | undefined;
}

/**
 * The "chats" build's Accounts tab: each Claude account once, with what it has used as `cswap list`
 * shows it, and "remote" / "Mac" on the account each machine uses, listed first (Arun, 2026-11-21:
 * accounts showed once per machine and per server, as meters of what is left). Switching is asked
 * of a chat (`cswap switch N`); the mark follows within a refresh.
 */
export function ChatsAccounts(props: {
  readonly now: number;
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
}) {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const sources = [...presentations]
    .filter(([id]) => props.selectedEnvironmentIds === null || props.selectedEnvironmentIds.has(id))
    .flatMap(([, presentation]) => presentation.serverConfig?.usageLimitSources ?? []);
  if (sources.length === 0) {
    return (
      <Text className="py-12 text-center text-base text-foreground-muted">
        No accounts yet. They load from the remote once it is connected.
      </Text>
    );
  }
  // The remote's server and the Mac standby each read both machines, so one account arrives up to four times.
  // Only each machine's newest good reading counts: a server that was asleep or down keeps its last one, and
  // its old "in use" marks showed two Mac and two remote badges (12-05: account and account both "Mac").
  const machineOf = (source: (typeof sources)[number]) => source.label.replace(/ accounts$/, "");
  // A reading without an error outranks any with one (1e13 ms is past every timestamp), then the newer wins.
  const score = (source: (typeof sources)[number]) =>
    (source.error ? 0 : 1e13) + (Date.parse(source.checkedAt) || 0);
  const newest = new Map<string, (typeof sources)[number]>();
  for (const source of sources) {
    const held = newest.get(machineOf(source));
    if (!held || score(source) > score(held)) newest.set(machineOf(source), source);
  }
  const byEmail = new Map<string, Account>();
  const errors = new Set<string>();
  for (const [machine, source] of newest) {
    if (source.error) errors.add(`${machine}: ${source.error}`);
    source.accounts.forEach((account, index) => {
      const { number, email, active } = parseAccount(account.email, index + 1);
      const row: Account = byEmail.get(email) ?? { number, email, inUseOn: [], limits: undefined };
      byEmail.set(email, row);
      if (active && !row.inUseOn.includes(machine)) row.inUseOn.push(machine);
      // The Mac's numbers come from cswap's cache over ssh (no Keychain there), without Fable: keep the fullest.
      if (!row.limits || (account.usageLimits?.windows.length ?? 0) > row.limits.windows.length) {
        row.limits = account.usageLimits ?? row.limits;
      }
    });
  }
  const accounts = [...byEmail.values()].sort(
    (a, b) => Number(b.inUseOn.length > 0) - Number(a.inUseOn.length > 0) || a.number - b.number,
  );
  return (
    <View className="gap-3">
      {[...errors].map((error) => (
        <Text key={error} className="px-1 text-sm text-foreground-muted">
          {error}
        </Text>
      ))}
      <View className="overflow-hidden rounded-2xl bg-card">
        {accounts.map((account, index) => (
          <View
            key={account.email}
            className={index === 0 ? "gap-1.5 px-4 py-3" : "gap-1.5 border-t border-border-subtle px-4 py-3"}
          >
            <View className="flex-row items-center gap-2">
              <Text className="min-w-0 flex-1 text-base text-foreground" numberOfLines={1}>
                <Text className="font-t3-bold">{account.number}</Text>
                {`  ${account.email}`}
              </Text>
              {[...account.inUseOn].sort().map((machine) => (
                <Text
                  key={machine}
                  className="rounded-full bg-primary px-2.5 py-0.5 text-xs font-t3-bold text-primary-foreground"
                  accessibilityLabel={`In use on the ${machine}`}
                >
                  {machine}
                </Text>
              ))}
            </View>
            {/* A window whose reset has passed says nothing about now ("resets Dec 5 17:20, in 0h 0m", 12-05). */}
            {account.limits?.windows.some((window) => !window.resetsAt || Date.parse(window.resetsAt) > props.now) ? (
              account.limits.windows.filter((window) => !window.resetsAt || Date.parse(window.resetsAt) > props.now).map((window) => (
                <View key={window.id} className="flex-row items-baseline gap-2 pl-5">
                  <Text className="w-14 text-sm text-foreground-muted">{windowName(window.label)}</Text>
                  <Text className="w-12 text-right text-sm font-t3-medium tabular-nums text-foreground" numberOfLines={1}>
                    {Math.round(window.usedPercent)}%
                  </Text>
                  <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
                    {resets(window.resetsAt, props.now)}
                  </Text>
                </View>
              ))
            ) : (
              <Text className="pl-5 text-sm text-foreground-muted">
                {account.limits?.unavailable?.message ?? "No usage numbers yet"}
              </Text>
            )}
          </View>
        ))}
      </View>
    </View>
  );
}
