import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import {
  discardShare,
  SHARE_INTO_EXISTING_CHAT,
  useIncomingShare,
} from "../sharing/IncomingShareProvider";

/** While a share waits, Home asks which chat it goes into; tapping a chat puts it there. */
export function ShareTargetBanner() {
  const { pendingShare } = useIncomingShare();
  if (!SHARE_INTO_EXISTING_CHAT || !pendingShare) return null;
  const files = pendingShare.attachments.length;
  const preview = pendingShare.text.trim().replace(/\s+/g, " ").slice(0, 90);
  const what = [preview && `"${preview}${pendingShare.text.length > 90 ? "…" : ""}"`, files > 0 && `${files} file${files === 1 ? "" : "s"}`]
    .filter(Boolean)
    .join(" and ");
  return (
    <View className="px-4 pb-2 pt-1">
      <View className="gap-2 rounded-2xl bg-subtle px-4 py-3">
        <Text className="text-sm font-t3-bold text-foreground">
          Tap the chat to share into. Search to find it.
        </Text>
        {what ? (
          <Text className="text-xs text-foreground-muted" numberOfLines={2}>
            {what}
          </Text>
        ) : null}
        <Pressable
          accessibilityRole="button"
          className="min-h-11 justify-center self-start"
          onPress={() => void discardShare(pendingShare.id)}
          style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
        >
          <Text className="text-sm font-t3-medium text-primary">Cancel share</Text>
        </Pressable>
      </View>
    </View>
  );
}
