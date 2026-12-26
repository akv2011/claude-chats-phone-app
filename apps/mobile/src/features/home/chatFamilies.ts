import Constants from "expo-constants";

import { threadListV2ListItemsAreEqual, type ThreadListV2ListItem } from "../threads/threadListV2";

/** The "chats" build (APP_VARIANT=chats), Arun's viewer for his terminal chats. */
export const CHATS_BUILD = Constants.expoConfig?.extra?.appVariant === "chats";

export interface ChatHeaderItem {
  readonly type: "chat-header";
  /** A folder (where the chat runs, as opened in VS Code) holds families (name prefixes). */
  readonly level: "folder" | "family";
  readonly key: string;
  readonly title: string;
  readonly count: number;
}

export type HomeListItem = ThreadListV2ListItem | ChatHeaderItem;

const FOLDER_TAG = "folder:";
const folderRank = (folder: string) => (folder === "Projects" ? 0 : 1);
const familyRank = (family: string) => (family === "2MC" ? 0 : family === "Others" ? 2 : 1);

/** The folder the sync tagged the chat with (live-chats-t3-sync.mjs), e.g. "Projects". */
export function chatFolder(item: ThreadListV2ListItem): string | null {
  if (item.type !== "v2-thread") return null;
  const tag = item.item.thread.source.tags?.find((value) => value.startsWith(FOLDER_TAG));
  return tag ? tag.slice(FOLDER_TAG.length) : null;
}

/**
 * A chat's family from its current name, by the bridge's rule (live-chats/chats.mjs `families`): the
 * prefix before the first "_" when at least two chats share it, else Others. The sync files a thread
 * under a family project once, when it imports it, and T3 cannot move a thread; chats imported while
 * still unnamed (2MC_Clone, MailSuite_Normal) stayed in Others after their rename (2026-11-24).
 */
export function familyByName(
  items: ReadonlyArray<ThreadListV2ListItem>,
): (item: ThreadListV2ListItem) => string | null {
  const PREFIX = /^([A-Za-z0-9]{2,12})_\S/;
  const base = (title: string) =>
    title.replace(/^[★■]\s*/, "").replace(/\s+\(\d+\)$/, "").trim();
  const groups = new Map<string, { names: Set<string>; casing: Map<string, number> }>();
  for (const item of items) {
    if (item.type !== "v2-thread") continue;
    const name = base(item.item.thread.title);
    const prefix = name.match(PREFIX)?.[1];
    if (!prefix) continue;
    const group = groups.get(prefix.toLowerCase()) ?? { names: new Set(), casing: new Map() };
    groups.set(prefix.toLowerCase(), group);
    group.names.add(name.toLowerCase());
    group.casing.set(prefix, (group.casing.get(prefix) ?? 0) + 1);
  }
  return (item) => {
    if (item.type !== "v2-thread") return null;
    const prefix = base(item.item.thread.title).match(PREFIX)?.[1];
    const group = prefix ? groups.get(prefix.toLowerCase()) : undefined;
    if (!group || group.names.size < 2) return "Others";
    return [...group.casing].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "Others";
  };
}

/**
 * Chats as Arun files them (2026-11-19): folder (Projects first), then family (2MC first,
 * Others last, the rest by name), then chats in the list's recent-first order. A chat being
 * started stays on top; a list with shelves (T3's own builds) stays as it is.
 */
export function groupChatsByFolderAndFamily(
  items: ReadonlyArray<ThreadListV2ListItem>,
  familyOf: (item: ThreadListV2ListItem) => string | null,
): ReadonlyArray<HomeListItem> {
  if (items.some((item) => item.type !== "v2-thread" && item.type !== "v2-pending")) return items;
  const out: HomeListItem[] = items.filter((item) => item.type === "v2-pending");
  const folders = new Map<string, Map<string, ThreadListV2ListItem[]>>();
  for (const item of items) {
    if (item.type !== "v2-thread") continue;
    const folder = chatFolder(item) ?? "Other folders";
    const family = familyOf(item) ?? "Others";
    const families = folders.get(folder) ?? new Map<string, ThreadListV2ListItem[]>();
    folders.set(folder, families);
    const rows = families.get(family);
    if (rows) rows.push(item);
    else families.set(family, [item]);
  }
  const folderNames = [...folders.keys()].sort(
    (a, b) => folderRank(a) - folderRank(b) || a.localeCompare(b),
  );
  for (const folder of folderNames) {
    const families = folders.get(folder) ?? new Map<string, ThreadListV2ListItem[]>();
    const count = [...families.values()].reduce((sum, rows) => sum + rows.length, 0);
    out.push({ type: "chat-header", level: "folder", key: `folder:${folder}`, title: folder, count });
    const familyNames = [...families.keys()].sort(
      (a, b) => familyRank(a) - familyRank(b) || a.localeCompare(b),
    );
    for (const family of familyNames) {
      const rows = families.get(family) ?? [];
      out.push({
        type: "chat-header",
        level: "family",
        key: `family:${folder}/${family}`,
        title: family,
        count: rows.length,
      });
      out.push(...rows);
    }
  }
  return out;
}

export function homeListItemsAreEqual(previous: HomeListItem, item: HomeListItem): boolean {
  if (item.type === "chat-header") {
    return (
      previous.type === "chat-header" &&
      previous.level === item.level &&
      previous.title === item.title &&
      previous.count === item.count
    );
  }
  return previous.type !== "chat-header" && threadListV2ListItemsAreEqual(previous, item);
}
