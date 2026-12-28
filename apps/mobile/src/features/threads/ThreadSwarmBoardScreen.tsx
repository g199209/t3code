import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView, type WebViewMessageEvent } from "react-native-webview";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { webViewDecelerationRate } from "../../lib/webViewDecelerationRate";
import { useProjects, useQuietThreadShell } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { usePreparedConnection } from "../../state/session";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

type ThreadSwarmBoardScreenProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly threadId: string;
}>;

function relativeWorkspacePathFromFileUri(
  uri: string,
  workspaceRoot: string | null,
): string | null {
  if (!workspaceRoot) return null;
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return null;
  }
  if (parsed.protocol !== "file:") return null;
  const decoded = decodeURIComponent(parsed.pathname).replace(/^\/([A-Za-z]:\/)/, "$1");
  const normalizedRoot = workspaceRoot.replace(/\\/g, "/").replace(/\/+$/, "");
  const normalizedPath = decoded.replace(/\\/g, "/");
  const prefix = `${normalizedRoot}/`;
  if (normalizedPath === normalizedRoot) return "";
  if (normalizedPath.startsWith(prefix)) {
    return normalizedPath.slice(prefix.length);
  }
  return null;
}

function buildThemeTokens(vars: Readonly<Record<string, string>>): Record<string, string> {
  return {
    "--background":
      vars[Platform.OS === "android" ? "--color-thread-canvas" : "--color-screen"] ?? "",
    "--card": vars["--color-card"] ?? "",
    "--secondary": vars["--color-secondary"] ?? "",
    "--muted": vars["--color-subtle"] ?? "",
    "--foreground": vars["--color-foreground"] ?? "",
    "--secondary-foreground": vars["--color-secondary-foreground"] ?? "",
    "--muted-foreground": vars["--color-foreground-muted"] ?? "",
    "--placeholder": vars["--color-foreground-muted"] ?? "",
    "--border": vars["--color-border"] ?? "",
    "--card-border": vars["--color-border"] ?? "",
    "--primary": vars["--color-primary"] ?? "",
    "--primary-foreground": vars["--color-primary-foreground"] ?? "",
    "--error": vars["--color-danger"] ?? "",
  };
}

function buildThemeInjectionScript(
  tokens: Readonly<Record<string, string>>,
  scheme: "dark" | "light",
): string {
  const payload = JSON.stringify({
    type: "t3:swarm-board:theme",
    scheme,
    tokens,
  });
  return `try { window.postMessage(${payload}, "*"); } catch (_) {} true;`;
}

export function ThreadSwarmBoardScreen({ route }: ThreadSwarmBoardScreenProps) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId, threadId } = route.params;
  if (!environmentId?.trim() || !threadId?.trim()) {
    return (
      <View className="flex-1 bg-screen">
        <AppBar
          title={gt`Swarm Board`}
          onClose={() => navigation.goBack()}
          closeAccessibilityLabel={gt`Close Swarm Board`}
        />
        <View className="flex-1 items-center justify-center p-6">
          <Text className="text-center text-sm text-foreground-muted">
            <T>Swarm Board is unavailable for this thread.</T>
          </Text>
        </View>
      </View>
    );
  }
  return (
    <ThreadSwarmBoardBody
      environmentId={EnvironmentId.make(environmentId)}
      threadId={ThreadId.make(threadId)}
    />
  );
}

function ThreadSwarmBoardBody(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const { environmentId, threadId } = props;
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const webViewRef = useRef<WebView<object> | null>(null);
  const [webViewKey, setWebViewKey] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  // Keep the first minted URL per thread/refresh so background token refreshes don't reload the board.
  const [pinnedUrl, setPinnedUrl] = useState<{ readonly key: string; readonly uri: string } | null>(
    null,
  );

  const { themeAppearance, themeVariables } = useAppearancePreferences();
  const scheme: "dark" | "light" = themeAppearance === "dark" ? "dark" : "light";

  const preparedConnection = usePreparedConnection(environmentId);
  const threadShell = useQuietThreadShell(scopeThreadRef(environmentId, threadId));
  const projects = useProjects();
  const workspaceRoot =
    threadShell?.worktreePath ??
    (threadShell?.projectId !== undefined
      ? (projects.find(
          (project) =>
            project.environmentId === environmentId && project.id === threadShell.projectId,
        )?.workspaceRoot ?? null)
      : null);

  const query = useEnvironmentQuery(
    orchestrationEnvironment.swarmBoard({
      environmentId,
      input: { threadId },
    }),
  );
  const data = query.data;
  const httpBaseUrl =
    preparedConnection._tag === "Some" ? preparedConnection.value.httpBaseUrl : null;

  const computedUrl = (() => {
    if (!data?.available || !data.relativeUrl || !httpBaseUrl) return null;
    try {
      const resolved = new URL(data.relativeUrl, httpBaseUrl);
      resolved.searchParams.set("t3Scheme", scheme);
      return resolved.toString();
    } catch {
      return null;
    }
  })();

  const pinKey = `${environmentId}:${threadId}:${webViewKey}`;
  if (pinnedUrl !== null && pinnedUrl.key !== pinKey) {
    setPinnedUrl(null);
  }
  if (pinnedUrl === null && computedUrl !== null) {
    setPinnedUrl({ key: pinKey, uri: computedUrl });
  }
  const activeUrl = pinnedUrl?.key === pinKey ? pinnedUrl.uri : computedUrl;

  const activeOrigin = (() => {
    if (!activeUrl) return null;
    try {
      return new URL(activeUrl).origin;
    } catch {
      return null;
    }
  })();

  const pushTheme = () => {
    webViewRef.current?.injectJavaScript(
      buildThemeInjectionScript(buildThemeTokens(themeVariables), scheme),
    );
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes theme tokens into the mounted WebView when the app's appearance changes
  useEffect(() => {
    if (!loaded) return;
    webViewRef.current?.injectJavaScript(
      buildThemeInjectionScript(buildThemeTokens(themeVariables), scheme),
    );
  }, [loaded, scheme, themeVariables]);

  const handleRefresh = () => {
    setLoadFailed(false);
    setLoaded(false);
    setPinnedUrl(null);
    setWebViewKey((current) => current + 1);
    query.refresh();
  };

  const handleMessage = (event: WebViewMessageEvent) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(event.nativeEvent.data);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    const msg = parsed as {
      readonly type?: unknown;
      readonly conversationId?: unknown;
      readonly uri?: unknown;
    };

    if (msg.type === "t3:swarm-board:ready") {
      pushTheme();
      return;
    }

    if (msg.type === "t3:swarm-board:open-conversation" && typeof msg.conversationId === "string") {
      const targetThreadId = data?.conversationThreads[msg.conversationId];
      if (targetThreadId === undefined) {
        query.refresh();
        return;
      }
      if (targetThreadId !== threadId) {
        navigation.dispatch(
          StackActions.push("Thread", {
            environmentId,
            threadId: targetThreadId,
          }),
        );
      }
      return;
    }

    if (msg.type === "t3:swarm-board:open-file" && typeof msg.uri === "string") {
      const relativePath = relativeWorkspacePathFromFileUri(msg.uri, workspaceRoot);
      if (relativePath !== null && relativePath.length > 0) {
        navigation.dispatch(
          StackActions.push("ThreadFile", {
            environmentId: String(environmentId),
            threadId: String(threadId),
            path: projectPanelPath(relativePath)
              .split("/")
              .filter((segment) => segment.length > 0),
          }),
        );
      }
    }
  };

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt`Swarm Board`}
        onClose={() => navigation.goBack()}
        closeAccessibilityLabel={gt`Close Swarm Board`}
        refresh={{
          accessibilityLabel: gt`Refresh Swarm Board`,
          onPress: handleRefresh,
        }}
      />
      <View className="flex-1" style={{ paddingBottom: insets.bottom }}>
        {query.isPending && data === null ? (
          <View className="flex-1 items-center justify-center gap-3 p-6">
            <AppActivityIndicator />
            <Text className="text-sm text-foreground-muted">
              <T>Loading Swarm Board…</T>
            </Text>
          </View>
        ) : (query.error !== null && data === null) || loadFailed ? (
          <View className="flex-1 items-center justify-center gap-3 p-6">
            <Text className="text-center text-base font-t3-medium text-foreground">
              <T>Could not load Swarm Board</T>
            </Text>
            {query.error ? (
              <Text className="text-center text-xs text-foreground-muted">{query.error}</Text>
            ) : null}
            <Button label={gt`Retry`} tone="secondary" size="compact" onPress={handleRefresh} />
          </View>
        ) : activeUrl === null ? (
          <View className="flex-1 items-center justify-center gap-3 p-6">
            <Text className="text-center text-base font-t3-medium text-foreground">
              <T>Swarm Board unavailable</T>
            </Text>
            <Text className="text-center text-xs text-foreground-muted">
              <T>Start an Antigravity session with /swarm to view the live board here.</T>
            </Text>
            <Button label={gt`Refresh`} tone="secondary" size="compact" onPress={handleRefresh} />
          </View>
        ) : (
          <View className="relative flex-1">
            <WebView<object>
              key={pinKey}
              ref={webViewRef}
              source={{ uri: activeUrl }}
              accessibilityLabel={gt`Swarm Board`}
              style={{ flex: 1, backgroundColor: "transparent" }}
              nestedScrollEnabled
              decelerationRate={webViewDecelerationRate}
              originWhitelist={["http://*", "https://*", "about:*", "data:*"]}
              setSupportMultipleWindows={false}
              onShouldStartLoadWithRequest={(request) => {
                const url = request.url;
                if (
                  url === "about:blank" ||
                  url.startsWith("about:srcdoc") ||
                  url.startsWith("data:")
                ) {
                  return true;
                }
                if (activeOrigin !== null) {
                  try {
                    const parsed = new URL(url);
                    if (
                      parsed.origin === activeOrigin &&
                      parsed.pathname.startsWith("/api/swarm-board/")
                    ) {
                      return true;
                    }
                  } catch {
                    return false;
                  }
                }
                if (request.isTopFrame === false) {
                  return true;
                }
                if (url.startsWith("https://") || url.startsWith("http://")) {
                  void tryOpenExternalUrl(url);
                }
                return false;
              }}
              onLoadEnd={() => {
                setLoaded(true);
                pushTheme();
              }}
              onError={() => setLoadFailed(true)}
              onHttpError={(event) => {
                if (event.nativeEvent.statusCode >= 400) {
                  setLoadFailed(true);
                }
              }}
              onContentProcessDidTerminate={handleRefresh}
              onRenderProcessGone={handleRefresh}
              onMessage={handleMessage}
            />
            {!loaded ? (
              <View pointerEvents="none" className="absolute inset-0 items-center justify-center">
                <AppActivityIndicator />
              </View>
            ) : null}
          </View>
        )}
      </View>
    </View>
  );
}
