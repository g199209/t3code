import { useContext, useState } from "react";
import { AsyncResult } from "effect/reactivity";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  GlobalMcpServerEntry,
  GlobalSkillEntry,
  HarnessConfigReadSkillResult,
  HarnessConfigScope,
  HarnessConfigSnapshot,
  HarnessConflictResolution,
  HarnessItemOrigin,
  HarnessMcpServerSpec,
  HarnessMcpTransportType,
  HarnessSyncStatus,
  HarnessTargetMcpEntry,
  HarnessTargetSkillEntry,
  HarnessTargetSnapshot,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  BookOpenIcon,
  CheckCircle2Icon,
  EyeIcon,
  FolderInputIcon,
  GlobeIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  ServerIcon,
  Trash2Icon,
} from "lucide-react";

import { requestConfirmDialog } from "../../confirmDialog";
import {
  harnessConfigDeleteMcp,
  harnessConfigDeleteSkill,
  harnessConfigDemoteSkill,
  harnessConfigImportSkill,
  harnessConfigPromoteMcp,
  harnessConfigPromoteSkill,
  harnessConfigReadSkill,
  harnessConfigResolveMcpConflict,
  harnessConfigResolveSkillConflict,
  harnessConfigSnapshot,
  harnessConfigSyncAll,
  harnessConfigToggleMcp,
  harnessConfigUpsertMcp,
} from "../../state/harnessConfig";
import { formatEnvironmentQueryError } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { SettingsPageContainer } from "./settingsLayout";

type ViewMode = "overview" | "harnesses";

interface McpEditorState {
  readonly scope: HarnessConfigScope;
  readonly targetId?: string;
  readonly targetLabel?: string;
  readonly previousName?: string;
  readonly initialName: string;
  readonly initialSpec: HarnessMcpServerSpec;
}

interface SkillImportState {
  readonly scope: HarnessConfigScope;
  readonly targetId?: string;
  readonly targetLabel?: string;
}

function defaultMcpSpec(): HarnessMcpServerSpec {
  return {
    enabled: true,
    type: "stdio",
    command: "",
    args: [],
    env: {},
  };
}

function formatKeyValueLines(
  record: Readonly<Record<string, string>> | undefined,
  separator: "=" | ":",
): string {
  if (!record) return "";
  return Object.entries(record)
    .map(([k, v]) => (separator === "=" ? `${k}=${v}` : `${k}: ${v}`))
    .join("\n");
}

function parseKeyValueLines(
  text: string,
  separator: "=" | ":",
): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const idx = line.indexOf(separator);
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (key.length > 0) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function formatMcpSummary(spec: HarnessMcpServerSpec): string {
  if (spec.type === "stdio") {
    const parts = [spec.command ?? "", ...(spec.args ?? [])].filter((p) => p.length > 0);
    return parts.join(" ");
  }
  return spec.url ?? "";
}

function syncStatusBadgeVariant(
  status: HarnessSyncStatus,
): "success" | "warning" | "error" | "secondary" | "outline" {
  switch (status) {
    case "synced":
      return "success";
    case "conflict":
      return "warning";
    case "error":
      return "error";
    case "kept_local":
      return "secondary";
    case "missing":
      return "outline";
  }
}

function originBadgeVariant(
  origin: HarnessItemOrigin,
): "info" | "warning" | "secondary" | "outline" {
  switch (origin) {
    case "global":
      return "info";
    case "conflict":
      return "warning";
    case "kept_local":
      return "secondary";
    case "local":
      return "outline";
  }
}

function SyncStatusLabel({ status }: { readonly status: HarnessSyncStatus }) {
  switch (status) {
    case "synced":
      return <T>Synced</T>;
    case "conflict":
      return <T>Conflict</T>;
    case "kept_local":
      return <T>Kept local</T>;
    case "missing":
      return <T>Not synced</T>;
    case "error":
      return <T>Error</T>;
  }
}

function OriginLabel({ origin }: { readonly origin: HarnessItemOrigin }) {
  switch (origin) {
    case "global":
      return <T>Global</T>;
    case "conflict":
      return <T>Conflict</T>;
    case "kept_local":
      return <T>Local override</T>;
    case "local":
      return <T>Local</T>;
  }
}

function McpServerEditorDialog({
  editor,
  busy,
  onSave,
  onClose,
}: {
  readonly editor: McpEditorState;
  readonly busy: boolean;
  readonly onSave: (input: {
    readonly scope: HarnessConfigScope;
    readonly targetId?: string;
    readonly name: string;
    readonly previousName?: string;
    readonly server: HarnessMcpServerSpec;
  }) => Promise<void>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [name, setName] = useState(editor.initialName);
  const [transportType, setTransportType] = useState<HarnessMcpTransportType>(
    editor.initialSpec.type,
  );
  const [enabled, setEnabled] = useState(editor.initialSpec.enabled);
  const [command, setCommand] = useState(editor.initialSpec.command ?? "");
  const [argsText, setArgsText] = useState((editor.initialSpec.args ?? []).join("\n"));
  const [envText, setEnvText] = useState(formatKeyValueLines(editor.initialSpec.env, "="));
  const [url, setUrl] = useState(editor.initialSpec.url ?? "");
  const [headersText, setHeadersText] = useState(
    formatKeyValueLines(editor.initialSpec.headers, ":"),
  );
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async () => {
    const trimmedName = name.trim();
    if (trimmedName.length === 0) {
      setError(gt`Server name is required.`);
      return;
    }
    if (transportType === "stdio" && command.trim().length === 0) {
      setError(gt`Command is required for stdio servers.`);
      return;
    }
    if (transportType !== "stdio" && url.trim().length === 0) {
      setError(gt`URL is required for HTTP/SSE servers.`);
      return;
    }
    setError(null);

    const args = argsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const env = parseKeyValueLines(envText, "=");
    const headers = parseKeyValueLines(headersText, ":");

    const server: HarnessMcpServerSpec =
      transportType === "stdio"
        ? {
            enabled,
            type: "stdio",
            command: command.trim(),
            ...(args.length > 0 ? { args } : {}),
            ...(env ? { env } : {}),
          }
        : {
            enabled,
            type: transportType,
            url: url.trim(),
            ...(headers ? { headers } : {}),
          };

    await onSave({
      scope: editor.scope,
      ...(editor.targetId ? { targetId: editor.targetId } : {}),
      name: trimmedName,
      ...(editor.previousName ? { previousName: editor.previousName } : {}),
      server,
    });
  };

  return (
    <Dialog open onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {editor.previousName ? (
              <T>Edit MCP server</T>
            ) : editor.scope === "global" ? (
              <T>Add global MCP server</T>
            ) : (
              <T>
                Add MCP server for <Var>{editor.targetLabel ?? ""}</Var>
              </T>
            )}
          </DialogTitle>
          <DialogDescription>
            {editor.scope === "global" ? (
              <T>
                Global MCP servers are automatically synced to every active harness configuration.
              </T>
            ) : (
              <T>Writes directly to this harness user-level MCP configuration file.</T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="harness-mcp-name">
                <T>Name</T>
              </Label>
              <Input
                id="harness-mcp-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="context7"
              />
            </div>

            <div className="flex items-center justify-between gap-4">
              <div className="space-y-1">
                <Label>
                  <T>Transport</T>
                </Label>
                <div className="flex items-center gap-1.5">
                  {(["stdio", "http", "sse"] as const).map((option) => (
                    <Button
                      key={option}
                      type="button"
                      size="xs"
                      variant={transportType === option ? "default" : "outline"}
                      onClick={() => setTransportType(option)}
                    >
                      {option.toUpperCase()}
                    </Button>
                  ))}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Label htmlFor="harness-mcp-enabled">
                  <T>Enabled</T>
                </Label>
                <Switch id="harness-mcp-enabled" checked={enabled} onCheckedChange={setEnabled} />
              </div>
            </div>

            {transportType === "stdio" ? (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor="harness-mcp-command">
                    <T>Command</T>
                  </Label>
                  <Input
                    id="harness-mcp-command"
                    value={command}
                    onChange={(event) => setCommand(event.target.value)}
                    placeholder="npx"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="harness-mcp-args">
                    <T>Arguments (one per line)</T>
                  </Label>
                  <Textarea
                    id="harness-mcp-args"
                    rows={3}
                    value={argsText}
                    onChange={(event) => setArgsText(event.target.value)}
                    placeholder={"-y\n@upstash/context7-mcp"}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="harness-mcp-env">
                    <T>Environment variables (KEY=VALUE per line)</T>
                  </Label>
                  <Textarea
                    id="harness-mcp-env"
                    rows={3}
                    value={envText}
                    onChange={(event) => setEnvText(event.target.value)}
                    // oxlint-disable-next-line t3code/no-untranslated-copy -- example env assignment syntax
                    placeholder="API_KEY=..."
                  />
                </div>
              </>
            ) : (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor="harness-mcp-url">
                    <T>Server URL</T>
                  </Label>
                  <Input
                    id="harness-mcp-url"
                    value={url}
                    onChange={(event) => setUrl(event.target.value)}
                    placeholder="https://example.com/mcp"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="harness-mcp-headers">
                    <T>HTTP headers (Header: Value per line)</T>
                  </Label>
                  <Textarea
                    id="harness-mcp-headers"
                    rows={3}
                    value={headersText}
                    onChange={(event) => setHeadersText(event.target.value)}
                    // oxlint-disable-next-line t3code/no-untranslated-copy -- example HTTP header syntax
                    placeholder="Authorization: Bearer ..."
                  />
                </div>
              </>
            )}

            {error ? <p className="text-xs text-destructive">{error}</p> : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button type="button" variant="outline" size="sm" />}>
            <T>Cancel</T>
          </DialogClose>
          <Button type="button" size="sm" disabled={busy} onClick={() => void handleSubmit()}>
            <T>Save</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function SkillImportDialog({
  importState,
  busy,
  onImport,
  onClose,
}: {
  readonly importState: SkillImportState;
  readonly busy: boolean;
  readonly onImport: (input: {
    readonly sourceDir: string;
    readonly name?: string;
    readonly scope: HarnessConfigScope;
    readonly targetId?: string;
  }) => Promise<void>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [sourceDir, setSourceDir] = useState("");
  const [customName, setCustomName] = useState("");
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async () => {
    const trimmed = sourceDir.trim();
    if (trimmed.length === 0) {
      setError(gt`Skill directory path is required.`);
      return;
    }
    setError(null);
    await onImport({
      sourceDir: trimmed,
      ...(customName.trim().length > 0 ? { name: customName.trim() } : {}),
      scope: importState.scope,
      ...(importState.targetId ? { targetId: importState.targetId } : {}),
    });
  };

  return (
    <Dialog open onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {importState.scope === "global" ? (
              <T>Import global skill</T>
            ) : (
              <T>
                Import skill into <Var>{importState.targetLabel ?? ""}</Var>
              </T>
            )}
          </DialogTitle>
          <DialogDescription>
            <T>
              Enter the path to a folder containing a SKILL.md file on this environment. Global
              skills are stored in T3 Code's isolated global-skills store and symlinked into every
              active harness.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="harness-skill-source-dir">
                <T>Source directory path</T>
              </Label>
              <Input
                id="harness-skill-source-dir"
                value={sourceDir}
                onChange={(event) => setSourceDir(event.target.value)}
                placeholder="/path/to/my-skill"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="harness-skill-custom-name">
                <T>Skill name (optional, defaults to folder name)</T>
              </Label>
              <Input
                id="harness-skill-custom-name"
                value={customName}
                onChange={(event) => setCustomName(event.target.value)}
                placeholder="my-skill"
              />
            </div>
            {error ? <p className="text-xs text-destructive">{error}</p> : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button type="button" variant="outline" size="sm" />}>
            <T>Cancel</T>
          </DialogClose>
          <Button type="button" size="sm" disabled={busy} onClick={() => void handleSubmit()}>
            <T>Import</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function SkillPreviewDialog({
  preview,
  onClose,
}: {
  readonly preview: HarnessConfigReadSkillResult;
  readonly onClose: () => void;
}) {
  return (
    <Dialog open onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{preview.name}</DialogTitle>
          <DialogDescription>
            <code className="font-mono text-xs break-all">{preview.path}</code>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <pre className="max-h-[60vh] overflow-auto rounded-md border border-border bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap break-words">
            {preview.content}
          </pre>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button type="button" variant="outline" size="sm" />}>
            <T>Close</T>
          </DialogClose>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function HarnessConfigSettings({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const registry = useContext(RegistryContext);

  const queryAtom = harnessConfigSnapshot({ environmentId, input: {} });
  const queryResult = useAtomValue(queryAtom);
  const canManage = useAtomValue(harnessConfigUpsertMcp.permissionAtom(environmentId));

  const readSkillCmd = useAtomCommand(harnessConfigReadSkill, "read skill");
  const upsertMcpCmd = useAtomCommand(harnessConfigUpsertMcp, "save MCP server");
  const deleteMcpCmd = useAtomCommand(harnessConfigDeleteMcp, "delete MCP server");
  const toggleMcpCmd = useAtomCommand(harnessConfigToggleMcp, "toggle MCP server");
  const promoteMcpCmd = useAtomCommand(harnessConfigPromoteMcp, "promote MCP server");
  const resolveMcpConflictCmd = useAtomCommand(
    harnessConfigResolveMcpConflict,
    "resolve MCP conflict",
  );
  const promoteSkillCmd = useAtomCommand(harnessConfigPromoteSkill, "promote skill");
  const demoteSkillCmd = useAtomCommand(harnessConfigDemoteSkill, "demote skill");
  const deleteSkillCmd = useAtomCommand(harnessConfigDeleteSkill, "delete skill");
  const importSkillCmd = useAtomCommand(harnessConfigImportSkill, "import skill");
  const resolveSkillConflictCmd = useAtomCommand(
    harnessConfigResolveSkillConflict,
    "resolve skill conflict",
  );
  const syncAllCmd = useAtomCommand(harnessConfigSyncAll, "sync harness config");

  const [overrideSnapshot, setOverrideSnapshot] = useState<HarnessConfigSnapshot | null>(null);
  const [viewMode, setViewMode] = useState<ViewMode>("overview");
  const [selectedTargetId, setSelectedTargetId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [mcpEditor, setMcpEditor] = useState<McpEditorState | null>(null);
  const [skillImport, setSkillImport] = useState<SkillImportState | null>(null);
  const [skillPreview, setSkillPreview] = useState<HarnessConfigReadSkillResult | null>(null);

  const fetchedSnapshot = AsyncResult.getOrElse(queryResult, () => null);
  const snapshot = overrideSnapshot ?? fetchedSnapshot;
  const queryError =
    queryResult._tag === "Failure" ? formatEnvironmentQueryError(queryResult.cause, resolve) : null;
  const isInitialLoading =
    snapshot === null && (queryResult.waiting || queryResult._tag === "Initial");

  const applyMutationResult = (
    result:
      | { readonly _tag: "Success"; readonly value: HarnessConfigSnapshot }
      | { readonly _tag: "Failure" },
  ) => {
    if (result._tag === "Success") {
      setOverrideSnapshot(result.value);
      registry.refresh(queryAtom);
    }
  };

  const handleRefresh = () => {
    setOverrideSnapshot(null);
    registry.refresh(queryAtom);
  };

  const handleSyncAll = async () => {
    setBusy(true);
    const result = await syncAllCmd({ environmentId, input: {} });
    applyMutationResult(result);
    setBusy(false);
  };

  const handlePreviewSkill = async (skillPath: string) => {
    setBusy(true);
    const result = await readSkillCmd({ environmentId, input: { path: skillPath } });
    if (result._tag === "Success") {
      setSkillPreview(result.value);
    }
    setBusy(false);
  };

  const handleSaveMcp = async (input: {
    readonly scope: HarnessConfigScope;
    readonly targetId?: string;
    readonly name: string;
    readonly previousName?: string;
    readonly server: HarnessMcpServerSpec;
  }) => {
    setBusy(true);
    const result = await upsertMcpCmd({ environmentId, input });
    applyMutationResult(result);
    if (result._tag === "Success") {
      setMcpEditor(null);
    }
    setBusy(false);
  };

  const handleDeleteMcp = async (scope: HarnessConfigScope, name: string, targetId?: string) => {
    const confirmed = await requestConfirmDialog(
      scope === "global"
        ? gt`Remove global MCP server "${{ name }}" and delete its synced copies from all harnesses?`
        : gt`Remove MCP server "${{ name }}" from this harness?`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    setBusy(true);
    const result = await deleteMcpCmd({
      environmentId,
      input: { scope, name, ...(targetId ? { targetId } : {}) },
    });
    applyMutationResult(result);
    setBusy(false);
  };

  const handleToggleMcp = async (
    scope: HarnessConfigScope,
    name: string,
    enabled: boolean,
    targetId?: string,
  ) => {
    setBusy(true);
    const result = await toggleMcpCmd({
      environmentId,
      input: { scope, name, enabled, ...(targetId ? { targetId } : {}) },
    });
    applyMutationResult(result);
    setBusy(false);
  };

  const handlePromoteMcp = async (targetId: string, name: string) => {
    setBusy(true);
    const result = await promoteMcpCmd({ environmentId, input: { targetId, name } });
    applyMutationResult(result);
    setBusy(false);
  };

  const handleResolveMcpConflict = async (
    targetId: string,
    name: string,
    resolution: HarnessConflictResolution,
  ) => {
    setBusy(true);
    const result = await resolveMcpConflictCmd({
      environmentId,
      input: { targetId, name, resolution },
    });
    applyMutationResult(result);
    setBusy(false);
  };

  const handlePromoteSkill = async (name: string, targetId?: string) => {
    setBusy(true);
    const result = await promoteSkillCmd({
      environmentId,
      input: { name, ...(targetId ? { targetId } : {}) },
    });
    applyMutationResult(result);
    setBusy(false);
  };

  const handleDemoteSkill = async (name: string, deleteGlobalCopy = false) => {
    if (deleteGlobalCopy) {
      const confirmed = await requestConfirmDialog(
        gt`Delete global skill "${{ name }}" from the global skills store and remove all synced links?`,
        { variant: "destructive" },
      );
      if (!confirmed) return;
    }
    setBusy(true);
    const result = await demoteSkillCmd({
      environmentId,
      input: { name, deleteGlobalCopy },
    });
    applyMutationResult(result);
    setBusy(false);
  };

  const handleDeleteTargetSkill = async (targetId: string, name: string) => {
    const confirmed = await requestConfirmDialog(
      gt`Remove skill "${{ name }}" from this harness?`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    setBusy(true);
    const result = await deleteSkillCmd({
      environmentId,
      input: { scope: "target", targetId, name },
    });
    applyMutationResult(result);
    setBusy(false);
  };

  const handleImportSkill = async (input: {
    readonly sourceDir: string;
    readonly name?: string;
    readonly scope: HarnessConfigScope;
    readonly targetId?: string;
  }) => {
    setBusy(true);
    const result = await importSkillCmd({ environmentId, input });
    applyMutationResult(result);
    if (result._tag === "Success") {
      setSkillImport(null);
    }
    setBusy(false);
  };

  const handleResolveSkillConflict = async (
    targetId: string,
    name: string,
    resolution: HarnessConflictResolution,
  ) => {
    setBusy(true);
    const result = await resolveSkillConflictCmd({
      environmentId,
      input: { targetId, name, resolution },
    });
    applyMutationResult(result);
    setBusy(false);
  };

  const activeTarget: HarnessTargetSnapshot | null =
    snapshot && snapshot.targets.length > 0
      ? (snapshot.targets.find((t) => t.targetId === selectedTargetId) ??
        snapshot.targets.find((t) => t.detected) ??
        snapshot.targets[0] ??
        null)
      : null;

  return (
    <SettingsPageContainer>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <h2 className="text-base font-semibold tracking-tight">
              <T>MCP &amp; Skills</T>
            </h2>
            <p className="text-xs text-muted-foreground">
              <T>
                Manage user-level MCP servers and skills across Codex, Claude Code, OpenCode,
                Cursor, and Antigravity. Global skills are stored in{" "}
                <code className="font-mono text-foreground">
                  <Var>{snapshot?.globalSkillsDir ?? "~/.t3/userdata/global-skills"}</Var>
                </code>{" "}
                and synced automatically.
              </T>
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={handleRefresh}
            >
              <RefreshCwIcon className="size-3.5" />
              <T>Refresh</T>
            </Button>
            <Button
              type="button"
              size="xs"
              disabled={busy || !canManage}
              onClick={() => void handleSyncAll()}
            >
              <GlobeIcon className="size-3.5" />
              <T>Sync all</T>
            </Button>
          </div>
        </div>

        <div className="flex items-center gap-1 border-b border-border pb-2">
          <Button
            type="button"
            size="xs"
            variant={viewMode === "overview" ? "default" : "ghost"}
            onClick={() => setViewMode("overview")}
          >
            <GlobeIcon className="size-3.5" />
            <T>Overview &amp; Global</T>
          </Button>
          <Button
            type="button"
            size="xs"
            variant={viewMode === "harnesses" ? "default" : "ghost"}
            onClick={() => setViewMode("harnesses")}
          >
            <ServerIcon className="size-3.5" />
            <T>By Harness</T>
          </Button>
        </div>

        {queryError ? (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
            {queryError}
          </div>
        ) : null}

        {isInitialLoading ? (
          <p className="py-6 text-sm text-muted-foreground">
            <T>Loading harness configurations…</T>
          </p>
        ) : null}

        {snapshot && viewMode === "overview" ? (
          <div className="space-y-6">
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
              {snapshot.targets.map((target) => {
                const conflicts =
                  target.mcpServers.filter((m) => m.origin === "conflict").length +
                  target.skills.filter((s) => s.origin === "conflict").length;
                return (
                  <button
                    key={target.targetId}
                    type="button"
                    onClick={() => {
                      setSelectedTargetId(target.targetId);
                      setViewMode("harnesses");
                    }}
                    className="flex flex-col gap-1.5 rounded-lg border border-border bg-card p-3 text-left transition-colors hover:bg-accent/50"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-sm font-medium">{target.label}</span>
                      {conflicts > 0 ? (
                        <Badge variant="warning" size="sm">
                          <AlertTriangleIcon className="size-3" />
                          <Var>{conflicts}</Var>
                        </Badge>
                      ) : target.detected ? (
                        <Badge variant="success" size="sm">
                          <CheckCircle2Icon className="size-3" />
                          <T>Detected</T>
                        </Badge>
                      ) : (
                        <Badge variant="outline" size="sm">
                          <T>Not detected</T>
                        </Badge>
                      )}
                    </div>
                    <div className="flex items-center gap-3 text-xs text-muted-foreground">
                      <span>
                        <T>
                          <Var>{target.mcpServers.length}</Var> MCP
                        </T>
                      </span>
                      <span>
                        <T>
                          <Var>{target.skills.length}</Var> Skills
                        </T>
                      </span>
                    </div>
                    <span className="truncate font-mono text-2xs text-muted-foreground">
                      {target.homeDir}
                    </span>
                  </button>
                );
              })}
            </div>

            <section className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-medium">
                    <T>Global MCP Servers</T>
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    <T>Synced into every active harness in its native config format.</T>
                  </p>
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={busy || !canManage}
                  onClick={() =>
                    setMcpEditor({
                      scope: "global",
                      initialName: "",
                      initialSpec: defaultMcpSpec(),
                    })
                  }
                >
                  <PlusIcon className="size-3.5" />
                  <T>Add global MCP</T>
                </Button>
              </div>

              {snapshot.globalMcpServers.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border p-4 text-xs text-muted-foreground">
                  <T>
                    No global MCP servers configured yet. Add one here or promote an existing MCP
                    server from the By Harness tab.
                  </T>
                </div>
              ) : (
                <div className="divide-y divide-border rounded-lg border border-border bg-card">
                  {snapshot.globalMcpServers.map((entry: GlobalMcpServerEntry) => (
                    <div key={entry.name} className="space-y-2 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex items-center gap-2">
                            <span className="font-mono text-sm font-medium">{entry.name}</span>
                            <Badge variant="outline" size="sm">
                              {entry.spec.type.toUpperCase()}
                            </Badge>
                          </div>
                          <p className="truncate font-mono text-xs text-muted-foreground">
                            {formatMcpSummary(entry.spec)}
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          <Switch
                            checked={entry.spec.enabled}
                            disabled={busy || !canManage}
                            onCheckedChange={(checked) =>
                              void handleToggleMcp("global", entry.name, checked)
                            }
                          />
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            disabled={busy || !canManage}
                            title={gt`Edit`}
                            onClick={() =>
                              setMcpEditor({
                                scope: "global",
                                previousName: entry.name,
                                initialName: entry.name,
                                initialSpec: entry.spec,
                              })
                            }
                          >
                            <PencilIcon className="size-3.5" />
                          </Button>
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            disabled={busy || !canManage}
                            title={gt`Delete`}
                            onClick={() => void handleDeleteMcp("global", entry.name)}
                          >
                            <Trash2Icon className="size-3.5" />
                          </Button>
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {entry.targets.map((summary) => (
                          <div
                            key={summary.targetId}
                            className="flex items-center gap-1 rounded border border-border/70 px-1.5 py-0.5 text-2xs"
                          >
                            <span className="text-muted-foreground">{summary.label}</span>
                            <Badge variant={syncStatusBadgeVariant(summary.status)} size="sm">
                              <SyncStatusLabel status={summary.status} />
                            </Badge>
                            {summary.status === "conflict" && canManage ? (
                              <>
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="ghost"
                                  disabled={busy}
                                  onClick={() =>
                                    void handleResolveMcpConflict(
                                      summary.targetId,
                                      entry.name,
                                      "overwrite_with_global",
                                    )
                                  }
                                >
                                  <T>Use global</T>
                                </Button>
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="ghost"
                                  disabled={busy}
                                  onClick={() =>
                                    void handleResolveMcpConflict(
                                      summary.targetId,
                                      entry.name,
                                      "keep_local",
                                    )
                                  }
                                >
                                  <T>Keep local</T>
                                </Button>
                              </>
                            ) : null}
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-medium">
                    <T>Global Skills</T>
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Stored in T3 Code's isolated global-skills directory and synced via symlinks
                      to every active harness.
                    </T>
                  </p>
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={busy || !canManage}
                  onClick={() => setSkillImport({ scope: "global" })}
                >
                  <FolderInputIcon className="size-3.5" />
                  <T>Import skill</T>
                </Button>
              </div>

              {snapshot.globalSkills.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border p-4 text-xs text-muted-foreground">
                  <T>
                    No global skills configured yet. Import a skill folder (for example from
                    ~/.agents/skills) or promote a local skill from the By Harness tab.
                  </T>
                </div>
              ) : (
                <div className="divide-y divide-border rounded-lg border border-border bg-card">
                  {snapshot.globalSkills.map((entry: GlobalSkillEntry) => (
                    <div key={entry.name} className="space-y-2 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex items-center gap-2">
                            <BookOpenIcon className="size-3.5 shrink-0 text-muted-foreground" />
                            <span className="font-mono text-sm font-medium">{entry.name}</span>
                            {entry.managed ? (
                              <Badge variant="info" size="sm">
                                <T>Auto-synced</T>
                              </Badge>
                            ) : (
                              <Badge variant="outline" size="sm">
                                <T>Not synced</T>
                              </Badge>
                            )}
                          </div>
                          {entry.description ? (
                            <p className="line-clamp-2 text-xs text-muted-foreground">
                              {entry.description}
                            </p>
                          ) : null}
                        </div>
                        <div className="flex items-center gap-1.5">
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            disabled={busy}
                            onClick={() => void handlePreviewSkill(entry.path)}
                          >
                            <EyeIcon className="size-3.5" />
                            <T>Preview</T>
                          </Button>
                          {entry.managed ? (
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={busy || !canManage}
                              onClick={() => void handleDemoteSkill(entry.name, false)}
                            >
                              <T>Stop syncing</T>
                            </Button>
                          ) : (
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={busy || !canManage}
                              onClick={() => void handlePromoteSkill(entry.name)}
                            >
                              <GlobeIcon className="size-3.5" />
                              <T>Sync globally</T>
                            </Button>
                          )}
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            disabled={busy || !canManage}
                            title={gt`Delete`}
                            onClick={() => void handleDemoteSkill(entry.name, true)}
                          >
                            <Trash2Icon className="size-3.5" />
                          </Button>
                        </div>
                      </div>
                      {entry.managed ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          {entry.targets.map((summary) => (
                            <div
                              key={summary.targetId}
                              className="flex items-center gap-1 rounded border border-border/70 px-1.5 py-0.5 text-2xs"
                            >
                              <span className="text-muted-foreground">{summary.label}</span>
                              <Badge variant={syncStatusBadgeVariant(summary.status)} size="sm">
                                <SyncStatusLabel status={summary.status} />
                              </Badge>
                              {summary.status === "conflict" && canManage ? (
                                <>
                                  <Button
                                    type="button"
                                    size="xs"
                                    variant="ghost"
                                    disabled={busy}
                                    onClick={() =>
                                      void handleResolveSkillConflict(
                                        summary.targetId,
                                        entry.name,
                                        "overwrite_with_global",
                                      )
                                    }
                                  >
                                    <T>Use global</T>
                                  </Button>
                                  <Button
                                    type="button"
                                    size="xs"
                                    variant="ghost"
                                    disabled={busy}
                                    onClick={() =>
                                      void handleResolveSkillConflict(
                                        summary.targetId,
                                        entry.name,
                                        "keep_local",
                                      )
                                    }
                                  >
                                    <T>Keep local</T>
                                  </Button>
                                </>
                              ) : null}
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        ) : null}

        {snapshot && viewMode === "harnesses" ? (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center gap-1.5">
              {snapshot.targets.map((target) => {
                const isSelected = activeTarget?.targetId === target.targetId;
                return (
                  <Button
                    key={target.targetId}
                    type="button"
                    size="xs"
                    variant={isSelected ? "default" : "outline"}
                    onClick={() => setSelectedTargetId(target.targetId)}
                  >
                    <span>{target.label}</span>
                    <span className="opacity-70">
                      ({target.mcpServers.length}/{target.skills.length})
                    </span>
                  </Button>
                );
              })}
            </div>

            {activeTarget ? (
              <div className="space-y-6">
                <div className="rounded-lg border border-border bg-muted/30 p-3 text-xs space-y-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-sm">{activeTarget.label}</span>
                    <div className="flex items-center gap-1.5">
                      {activeTarget.instanceLabels.map((inst) => (
                        <Badge key={inst} variant="secondary" size="sm">
                          {inst}
                        </Badge>
                      ))}
                      <Badge variant={activeTarget.detected ? "success" : "outline"} size="sm">
                        {activeTarget.detected ? <T>Detected</T> : <T>Not detected</T>}
                      </Badge>
                    </div>
                  </div>
                  <div className="font-mono text-2xs text-muted-foreground break-all">
                    <div>
                      <T>
                        MCP config: <Var>{activeTarget.mcpConfigPath}</Var>
                      </T>
                    </div>
                    <div>
                      <T>
                        Skills dir: <Var>{activeTarget.skillsDir}</Var>
                      </T>
                    </div>
                  </div>
                </div>

                {activeTarget.mcpError ? (
                  <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
                    {activeTarget.mcpError}
                  </div>
                ) : null}

                <section className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-medium">
                      <T>MCP Servers</T>
                    </h3>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={busy || !canManage}
                      onClick={() =>
                        setMcpEditor({
                          scope: "target",
                          targetId: activeTarget.targetId,
                          targetLabel: activeTarget.label,
                          initialName: "",
                          initialSpec: defaultMcpSpec(),
                        })
                      }
                    >
                      <PlusIcon className="size-3.5" />
                      <T>Add MCP</T>
                    </Button>
                  </div>

                  {activeTarget.mcpServers.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-border p-4 text-xs text-muted-foreground">
                      <T>No user-level MCP servers configured for this harness.</T>
                    </div>
                  ) : (
                    <div className="divide-y divide-border rounded-lg border border-border bg-card">
                      {activeTarget.mcpServers.map((entry: HarnessTargetMcpEntry) => (
                        <div key={entry.name} className="space-y-2 p-3">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-mono text-sm font-medium">{entry.name}</span>
                                <Badge variant="outline" size="sm">
                                  {entry.spec.type.toUpperCase()}
                                </Badge>
                                <Badge variant={originBadgeVariant(entry.origin)} size="sm">
                                  <OriginLabel origin={entry.origin} />
                                </Badge>
                              </div>
                              <p className="truncate font-mono text-xs text-muted-foreground">
                                {formatMcpSummary(entry.spec)}
                              </p>
                              {entry.conflictMessage ? (
                                <p className="text-xs text-warning-foreground">
                                  {entry.conflictMessage}
                                </p>
                              ) : null}
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              {entry.origin === "conflict" && canManage ? (
                                <>
                                  <Button
                                    type="button"
                                    size="xs"
                                    variant="outline"
                                    disabled={busy}
                                    onClick={() =>
                                      void handleResolveMcpConflict(
                                        activeTarget.targetId,
                                        entry.name,
                                        "overwrite_with_global",
                                      )
                                    }
                                  >
                                    <T>Use global</T>
                                  </Button>
                                  <Button
                                    type="button"
                                    size="xs"
                                    variant="ghost"
                                    disabled={busy}
                                    onClick={() =>
                                      void handleResolveMcpConflict(
                                        activeTarget.targetId,
                                        entry.name,
                                        "keep_local",
                                      )
                                    }
                                  >
                                    <T>Keep local</T>
                                  </Button>
                                </>
                              ) : null}
                              {entry.origin === "local" && canManage ? (
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="outline"
                                  disabled={busy}
                                  onClick={() =>
                                    void handlePromoteMcp(activeTarget.targetId, entry.name)
                                  }
                                >
                                  <GlobeIcon className="size-3.5" />
                                  <T>Make global</T>
                                </Button>
                              ) : null}
                              <Switch
                                checked={entry.spec.enabled}
                                disabled={busy || !canManage}
                                onCheckedChange={(checked) =>
                                  void handleToggleMcp(
                                    "target",
                                    entry.name,
                                    checked,
                                    activeTarget.targetId,
                                  )
                                }
                              />
                              <Button
                                type="button"
                                size="icon-xs"
                                variant="ghost"
                                disabled={busy || !canManage}
                                title={gt`Edit`}
                                onClick={() =>
                                  setMcpEditor({
                                    scope: "target",
                                    targetId: activeTarget.targetId,
                                    targetLabel: activeTarget.label,
                                    previousName: entry.name,
                                    initialName: entry.name,
                                    initialSpec: entry.spec,
                                  })
                                }
                              >
                                <PencilIcon className="size-3.5" />
                              </Button>
                              <Button
                                type="button"
                                size="icon-xs"
                                variant="ghost"
                                disabled={busy || !canManage}
                                title={gt`Delete`}
                                onClick={() =>
                                  void handleDeleteMcp("target", entry.name, activeTarget.targetId)
                                }
                              >
                                <Trash2Icon className="size-3.5" />
                              </Button>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                <section className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-medium">
                      <T>Skills</T>
                    </h3>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={busy || !canManage}
                      onClick={() =>
                        setSkillImport({
                          scope: "target",
                          targetId: activeTarget.targetId,
                          targetLabel: activeTarget.label,
                        })
                      }
                    >
                      <FolderInputIcon className="size-3.5" />
                      <T>Import skill</T>
                    </Button>
                  </div>

                  {activeTarget.skills.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-border p-4 text-xs text-muted-foreground">
                      <T>No user-level skills installed for this harness.</T>
                    </div>
                  ) : (
                    <div className="divide-y divide-border rounded-lg border border-border bg-card">
                      {activeTarget.skills.map((entry: HarnessTargetSkillEntry) => (
                        <div
                          key={entry.name}
                          className="flex flex-wrap items-center justify-between gap-2 p-3"
                        >
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono text-sm font-medium">{entry.name}</span>
                              <Badge variant={originBadgeVariant(entry.origin)} size="sm">
                                <OriginLabel origin={entry.origin} />
                              </Badge>
                              <Badge variant="outline" size="sm">
                                {entry.linkKind}
                              </Badge>
                            </div>
                            {entry.description ? (
                              <p className="line-clamp-2 text-xs text-muted-foreground">
                                {entry.description}
                              </p>
                            ) : null}
                            {entry.conflictMessage ? (
                              <p className="text-xs text-warning-foreground">
                                {entry.conflictMessage}
                              </p>
                            ) : null}
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              disabled={busy}
                              onClick={() => void handlePreviewSkill(entry.path)}
                            >
                              <EyeIcon className="size-3.5" />
                              <T>Preview</T>
                            </Button>
                            {entry.origin === "conflict" && canManage ? (
                              <>
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="outline"
                                  disabled={busy}
                                  onClick={() =>
                                    void handleResolveSkillConflict(
                                      activeTarget.targetId,
                                      entry.name,
                                      "overwrite_with_global",
                                    )
                                  }
                                >
                                  <T>Use global</T>
                                </Button>
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="ghost"
                                  disabled={busy}
                                  onClick={() =>
                                    void handleResolveSkillConflict(
                                      activeTarget.targetId,
                                      entry.name,
                                      "keep_local",
                                    )
                                  }
                                >
                                  <T>Keep local</T>
                                </Button>
                              </>
                            ) : null}
                            {entry.origin === "local" && canManage ? (
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                disabled={busy}
                                onClick={() =>
                                  void handlePromoteSkill(entry.name, activeTarget.targetId)
                                }
                              >
                                <GlobeIcon className="size-3.5" />
                                <T>Make global</T>
                              </Button>
                            ) : null}
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              disabled={busy || !canManage}
                              title={gt`Delete`}
                              onClick={() =>
                                void handleDeleteTargetSkill(activeTarget.targetId, entry.name)
                              }
                            >
                              <Trash2Icon className="size-3.5" />
                            </Button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {mcpEditor ? (
        <McpServerEditorDialog
          editor={mcpEditor}
          busy={busy}
          onSave={handleSaveMcp}
          onClose={() => setMcpEditor(null)}
        />
      ) : null}

      {skillImport ? (
        <SkillImportDialog
          importState={skillImport}
          busy={busy}
          onImport={handleImportSkill}
          onClose={() => setSkillImport(null)}
        />
      ) : null}

      {skillPreview ? (
        <SkillPreviewDialog preview={skillPreview} onClose={() => setSkillPreview(null)} />
      ) : null}
    </SettingsPageContainer>
  );
}
