import { requireOptionalNativeModule } from "expo";
import * as Application from "expo-application";
import Constants from "expo-constants";
import { useEffect, useState } from "react";
import { AppState, Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";

/** latest.json beside the APKs on the Dell, written by live-chats/build-apk-mac.sh --publish. */
interface LatestBuild {
  readonly versionCode: number;
  readonly versionName?: string;
  readonly apk: string;
  readonly notes?: string;
}

const UPDATE_URL: string | null = Constants.expoConfig?.extra?.chatsUpdateUrl ?? null;
const CURRENT = Number(Application.nativeBuildVersion ?? 0);
const installer = requireOptionalNativeModule<{
  install(fileUri: string, allowPrompt: boolean): void;
}>("T3ApkInstaller");

async function newerBuild(): Promise<LatestBuild | null> {
  if (!UPDATE_URL) return null;
  const response = await fetch(UPDATE_URL, { cache: "no-store" });
  if (!response.ok) return null;
  const latest = (await response.json()) as LatestBuild;
  return latest.versionCode > CURRENT ? latest : null;
}

/** Downloads a build into the cache, replacing any older download; returns its file URI. */
async function download(latest: LatestBuild): Promise<string> {
  const { Directory, File, Paths } = await import("expo-file-system");
  for (const entry of new Directory(Paths.cache).list()) {
    if (entry instanceof File && /^chats-\d+\.apk$/.test(entry.name)) entry.delete();
  }
  const target = new File(Paths.cache, `chats-${latest.versionCode}.apk`);
  const apk = await File.downloadFileAsync(new URL(latest.apk, UPDATE_URL ?? "").toString(), target);
  return apk.uri;
}

type UpdateState =
  | { readonly kind: "none" }
  | { readonly kind: "downloading"; readonly latest: LatestBuild }
  | { readonly kind: "ready"; readonly latest: LatestBuild; readonly uri: string }
  | { readonly kind: "failed"; readonly latest: LatestBuild; readonly message: string };

/**
 * The "chats" build updates itself (Arun, 2026-11-19: "add auto update, so you can push updates"):
 * it checks the Dell on open and on each return, downloads a newer build quietly, and installs it
 * when the user leaves the app; the next open runs the new build. Android asks once, on the first
 * update after a hand install; after that it installs without asking (Android 12+).
 */
export function ChatsUpdateBanner() {
  const [state, setState] = useState<UpdateState>({ kind: "none" });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the Dell for a newer build on open and on every return to the app
  useEffect(() => {
    if (!UPDATE_URL || !installer) return;
    let busy = false;
    let ready: string | null = null;
    const check = async () => {
      if (busy || ready) return;
      busy = true;
      let latest: LatestBuild | null = null;
      try {
        latest = await newerBuild();
        if (!latest) return;
        setState({ kind: "downloading", latest });
        ready = await download(latest);
        setState({ kind: "ready", latest, uri: ready });
      } catch (error) {
        if (latest) {
          setState({
            kind: "failed",
            latest,
            message: `The update did not download: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      } finally {
        busy = false;
      }
    };
    void check();
    const subscription = AppState.addEventListener("change", (appState) => {
      if (appState === "active") void check();
      // Leaving the app is the quiet moment to install: Android restarts it on the new build.
      else if (appState === "background" && ready) {
        try {
          installer.install(ready, false);
        } catch {
          // Offered again in the banner on the next open.
        }
      }
    });
    return () => subscription.remove();
  }, []);

  if (state.kind === "none" || !installer) return null;
  const name = state.latest.versionName ? ` (${state.latest.versionName})` : "";
  const installNow = () => {
    if (state.kind !== "ready") return;
    try {
      installer.install(state.uri, true);
    } catch (error) {
      setState({
        kind: "failed",
        latest: state.latest,
        message: `The update did not install: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  };
  const label =
    state.kind === "downloading"
      ? `Downloading an update${name}…`
      : state.kind === "failed"
        ? state.message
        : `Update ready${name}. It installs when you leave Chats, or tap to install now.`;
  return (
    <View className="px-4 pb-2 pt-1">
      <Pressable
        accessibilityRole="button"
        disabled={state.kind !== "ready"}
        onPress={installNow}
        className="rounded-2xl bg-subtle px-4 py-3"
        style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
      >
        <Text className="text-sm font-t3-bold text-foreground">{label}</Text>
        {state.latest.notes && state.kind === "ready" ? (
          <Text className="mt-1 text-xs text-foreground-muted">{state.latest.notes}</Text>
        ) : null}
      </Pressable>
    </View>
  );
}
