import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { NetworkIcon, RefreshCwIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef } from "react";

import { useTheme } from "~/hooks/useTheme";
import { openSideThread } from "~/lib/sideChatPane";
import { useRightPanelStore } from "~/rightPanelStore";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { usePreparedConnection } from "~/state/session";
import { buildThreadRouteParams } from "~/threadRoutes";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";

const SWARM_THEME_TOKEN_MAP = [
  ["--background", "--background"],
  ["--card", "--card"],
  ["--secondary", "--secondary"],
  ["--muted", "--muted"],
  ["--foreground", "--foreground"],
  ["--secondary-foreground", "--secondary-foreground"],
  ["--muted-foreground", "--muted-foreground"],
  ["--muted-foreground", "--placeholder"],
  ["--border", "--border"],
  ["--border", "--card-border"],
  ["--primary", "--primary"],
  ["--primary-foreground", "--primary-foreground"],
  ["--destructive", "--error"],
] as const;

function readHostThemeTokens(): Record<string, string> {
  if (typeof window === "undefined") return {};
  const computed = window.getComputedStyle(document.documentElement);
  const tokens: Record<string, string> = {};
  for (const [source, target] of SWARM_THEME_TOKEN_MAP) {
    const value = computed.getPropertyValue(source).trim();
    if (value.length > 0) {
      tokens[target] = value;
    }
  }
  return tokens;
}

function relativeWorkspacePathFromFileUri(
  uri: string,
  workspaceRoot: string | undefined,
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

export function SwarmBoardPanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string | undefined;
  readonly onOpenFile?: ((relativePath: string) => void) | undefined;
}) {
  const { threadRef, workspaceRoot, onOpenFile } = props;
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const navigate = useNavigate();
  const { resolvedTheme, theme } = useTheme();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  const preparedConnection = usePreparedConnection(environmentId);
  const query = useEnvironmentQuery(
    orchestrationEnvironment.swarmBoard({
      environmentId,
      input: { threadId },
    }),
  );

  const data = query.data;
  const httpBaseUrl =
    preparedConnection._tag === "Some" ? preparedConnection.value.httpBaseUrl : null;
  const boardUrl = (() => {
    if (!data?.available || !data.relativeUrl || !httpBaseUrl) return null;
    try {
      const resolved = new URL(data.relativeUrl, httpBaseUrl);
      resolved.searchParams.set("t3Scheme", resolvedTheme);
      return resolved.toString();
    } catch {
      return null;
    }
  })();

  const pushThemeToFrame = () => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage(
      {
        type: "t3:swarm-board:theme",
        scheme: resolvedTheme,
        theme,
        tokens: readHostThemeTokens(),
      },
      "*",
    );
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes host theme CSS variables into the embedded Swarm Board iframe when the theme changes
  useEffect(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage(
      {
        type: "t3:swarm-board:theme",
        scheme: resolvedTheme,
        theme,
        tokens: readHostThemeTokens(),
      },
      "*",
    );
  }, [theme, resolvedTheme]);

  const refreshBoard = query.refresh;

  const onMessage = useEffectEvent((event: MessageEvent) => {
    if (event.source !== iframeRef.current?.contentWindow) return;
    const msg = event.data;
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;

    if (msg.type === "t3:swarm-board:ready") {
      pushThemeToFrame();
      return;
    }

    if (msg.type === "t3:swarm-board:open-conversation" && typeof msg.conversationId === "string") {
      const targetThreadId: ThreadId | undefined = data?.conversationThreads[msg.conversationId];
      if (targetThreadId === undefined) {
        refreshBoard();
        useRightPanelStore.getState().open(threadRef, "subagents");
        return;
      }
      if (targetThreadId === threadId) {
        useRightPanelStore.getState().open(threadRef, "subagents");
        return;
      }
      openSideThread({
        threadRef: scopeThreadRef(environmentId, targetThreadId),
        panelRef: threadRef,
        intent: "primary",
        navigate: (ref) =>
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(ref),
          }),
      });
      return;
    }

    if (msg.type === "t3:swarm-board:open-file" && typeof msg.uri === "string") {
      const relativePath = relativeWorkspacePathFromFileUri(msg.uri, workspaceRoot);
      if (relativePath !== null) {
        if (onOpenFile) {
          onOpenFile(relativePath);
        } else {
          useRightPanelStore.getState().openFile(threadRef, relativePath);
        }
      }
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes window message listener for postMessage bridge events from the embedded Swarm Board iframe
  useEffect(() => {
    const listener = (event: MessageEvent) => onMessage(event);
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, []);

  if (query.isPending && data === null) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
        <Spinner size="sm" />
        <p className="text-xs text-muted-foreground">
          <T>Loading Swarm Board…</T>
        </p>
      </div>
    );
  }

  if (query.error !== null && data === null) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <NetworkIcon aria-hidden className="size-6 text-muted-foreground/60" />
        <p className="text-sm font-medium">
          <T>Could not load Swarm Board</T>
        </p>
        <p className="max-w-xs text-xs text-muted-foreground">{query.error}</p>
        <Button size="xs" variant="outline" onClick={refreshBoard}>
          <RefreshCwIcon className="mr-1.5 size-3" />
          <T>Retry</T>
        </Button>
      </div>
    );
  }

  if (!boardUrl) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
        <NetworkIcon aria-hidden className="size-6 text-muted-foreground/60" />
        <p className="text-sm font-medium">
          <T>Swarm Board unavailable</T>
        </p>
        <p className="max-w-xs text-xs text-muted-foreground">
          <T>Start an Antigravity session with /swarm to view the live board here.</T>
        </p>
        <Button size="xs" variant="outline" onClick={refreshBoard}>
          <RefreshCwIcon className="mr-1.5 size-3" />
          <T>Refresh</T>
        </Button>
      </div>
    );
  }

  return (
    <div
      data-testid="swarm-board-panel"
      className="relative flex h-full min-h-0 flex-col bg-background"
    >
      <iframe
        ref={iframeRef}
        src={boardUrl}
        title={gt`Swarm Board`}
        onLoad={pushThemeToFrame}
        className="h-full w-full flex-1 border-0 bg-background"
        // oxlint-disable-next-line react/iframe-missing-sandbox -- hosts T3's own signed /api/swarm-board/ route (Antigravity's built-in UI) which fetches same-origin API endpoints
        sandbox="allow-scripts allow-same-origin allow-downloads allow-popups allow-popups-to-escape-sandbox"
      />
    </div>
  );
}
