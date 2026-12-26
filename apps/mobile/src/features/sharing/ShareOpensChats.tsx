import { useEffect } from "react";

import { useSelectWorkspaceTab } from "../layout/workspace/useSelectWorkspaceTab";
import { SHARE_INTO_EXISTING_CHAT, useIncomingShare } from "./IncomingShareProvider";

/** A share that arrives on another tab (Accounts, Settings) switches to Chats, where it is placed. */
export function ShareOpensChats() {
  const { pendingShare } = useIncomingShare();
  const selectTab = useSelectWorkspaceTab();
  const shareId = SHARE_INTO_EXISTING_CHAT ? (pendingShare?.id ?? null) : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a share arrives from another app (Android's share sheet), outside React
  useEffect(() => {
    if (shareId) selectTab("threads");
    // Once per share; selectTab is rebuilt on every render.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [shareId]);
  return null;
}
