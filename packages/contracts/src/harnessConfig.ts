import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const HarnessKind = Schema.Literals([
  "codex",
  "claude",
  "opencode",
  "cursor",
  "antigravity",
]);
export type HarnessKind = typeof HarnessKind.Type;

export const HarnessMcpTransportType = Schema.Literals(["stdio", "http", "sse"]);
export type HarnessMcpTransportType = typeof HarnessMcpTransportType.Type;

export const HarnessMcpServerSpec = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  type: HarnessMcpTransportType,
  command: Schema.optionalKey(Schema.String),
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  url: Schema.optionalKey(Schema.String),
  headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
export type HarnessMcpServerSpec = typeof HarnessMcpServerSpec.Type;

export const HarnessSyncStatus = Schema.Literals([
  "synced",
  "conflict",
  "kept_local",
  "missing",
  "error",
]);
export type HarnessSyncStatus = typeof HarnessSyncStatus.Type;

export const HarnessItemOrigin = Schema.Literals(["global", "local", "conflict", "kept_local"]);
export type HarnessItemOrigin = typeof HarnessItemOrigin.Type;

export const HarnessSkillLinkKind = Schema.Literals(["symlink", "directory", "copy"]);
export type HarnessSkillLinkKind = typeof HarnessSkillLinkKind.Type;

export const HarnessTargetMcpEntry = Schema.Struct({
  name: TrimmedNonEmptyString,
  origin: HarnessItemOrigin,
  spec: HarnessMcpServerSpec,
  conflictMessage: Schema.optionalKey(Schema.String),
});
export type HarnessTargetMcpEntry = typeof HarnessTargetMcpEntry.Type;

export const HarnessTargetSkillEntry = Schema.Struct({
  name: TrimmedNonEmptyString,
  description: Schema.optionalKey(Schema.String),
  origin: HarnessItemOrigin,
  path: Schema.String,
  symlinkTarget: Schema.optionalKey(Schema.String),
  linkKind: HarnessSkillLinkKind,
  conflictMessage: Schema.optionalKey(Schema.String),
});
export type HarnessTargetSkillEntry = typeof HarnessTargetSkillEntry.Type;

export const HarnessTargetSyncSummary = Schema.Struct({
  targetId: TrimmedNonEmptyString,
  harnessKind: HarnessKind,
  label: Schema.String,
  status: HarnessSyncStatus,
  error: Schema.optionalKey(Schema.String),
});
export type HarnessTargetSyncSummary = typeof HarnessTargetSyncSummary.Type;

export const GlobalMcpServerEntry = Schema.Struct({
  name: TrimmedNonEmptyString,
  spec: HarnessMcpServerSpec,
  targets: Schema.Array(HarnessTargetSyncSummary),
});
export type GlobalMcpServerEntry = typeof GlobalMcpServerEntry.Type;

export const GlobalSkillEntry = Schema.Struct({
  name: TrimmedNonEmptyString,
  description: Schema.optionalKey(Schema.String),
  path: Schema.String,
  managed: Schema.Boolean,
  targets: Schema.Array(HarnessTargetSyncSummary),
});
export type GlobalSkillEntry = typeof GlobalSkillEntry.Type;

export const HarnessTargetSnapshot = Schema.Struct({
  targetId: TrimmedNonEmptyString,
  harnessKind: HarnessKind,
  label: Schema.String,
  homeDir: Schema.String,
  mcpConfigPath: Schema.String,
  skillsDir: Schema.String,
  instanceIds: Schema.Array(Schema.String),
  instanceLabels: Schema.Array(Schema.String),
  detected: Schema.Boolean,
  mcpError: Schema.optionalKey(Schema.String),
  skillsError: Schema.optionalKey(Schema.String),
  mcpServers: Schema.Array(HarnessTargetMcpEntry),
  skills: Schema.Array(HarnessTargetSkillEntry),
});
export type HarnessTargetSnapshot = typeof HarnessTargetSnapshot.Type;

export const HarnessConfigSnapshot = Schema.Struct({
  globalSkillsDir: Schema.String,
  targets: Schema.Array(HarnessTargetSnapshot),
  globalMcpServers: Schema.Array(GlobalMcpServerEntry),
  globalSkills: Schema.Array(GlobalSkillEntry),
});
export type HarnessConfigSnapshot = typeof HarnessConfigSnapshot.Type;

export const HarnessConfigScope = Schema.Literals(["global", "target"]);
export type HarnessConfigScope = typeof HarnessConfigScope.Type;

export const HarnessConflictResolution = Schema.Literals(["overwrite_with_global", "keep_local"]);
export type HarnessConflictResolution = typeof HarnessConflictResolution.Type;

export const HarnessConfigGetSnapshotInput = Schema.Struct({});
export type HarnessConfigGetSnapshotInput = typeof HarnessConfigGetSnapshotInput.Type;

export const HarnessConfigReadSkillInput = Schema.Struct({
  path: TrimmedNonEmptyString,
});
export type HarnessConfigReadSkillInput = typeof HarnessConfigReadSkillInput.Type;

export const HarnessConfigReadSkillResult = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  content: Schema.String,
  description: Schema.optionalKey(Schema.String),
});
export type HarnessConfigReadSkillResult = typeof HarnessConfigReadSkillResult.Type;

export const HarnessConfigUpsertMcpInput = Schema.Struct({
  scope: HarnessConfigScope,
  targetId: Schema.optionalKey(TrimmedNonEmptyString),
  name: TrimmedNonEmptyString,
  previousName: Schema.optionalKey(TrimmedNonEmptyString),
  server: HarnessMcpServerSpec,
});
export type HarnessConfigUpsertMcpInput = typeof HarnessConfigUpsertMcpInput.Type;

export const HarnessConfigDeleteMcpInput = Schema.Struct({
  scope: HarnessConfigScope,
  targetId: Schema.optionalKey(TrimmedNonEmptyString),
  name: TrimmedNonEmptyString,
});
export type HarnessConfigDeleteMcpInput = typeof HarnessConfigDeleteMcpInput.Type;

export const HarnessConfigToggleMcpInput = Schema.Struct({
  scope: HarnessConfigScope,
  targetId: Schema.optionalKey(TrimmedNonEmptyString),
  name: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
});
export type HarnessConfigToggleMcpInput = typeof HarnessConfigToggleMcpInput.Type;

export const HarnessConfigPromoteMcpInput = Schema.Struct({
  targetId: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
});
export type HarnessConfigPromoteMcpInput = typeof HarnessConfigPromoteMcpInput.Type;

export const HarnessConfigResolveConflictInput = Schema.Struct({
  targetId: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  resolution: HarnessConflictResolution,
});
export type HarnessConfigResolveConflictInput = typeof HarnessConfigResolveConflictInput.Type;

export const HarnessConfigPromoteSkillInput = Schema.Struct({
  targetId: Schema.optionalKey(TrimmedNonEmptyString),
  name: TrimmedNonEmptyString,
});
export type HarnessConfigPromoteSkillInput = typeof HarnessConfigPromoteSkillInput.Type;

export const HarnessConfigDemoteSkillInput = Schema.Struct({
  name: TrimmedNonEmptyString,
  deleteGlobalCopy: Schema.optionalKey(Schema.Boolean),
});
export type HarnessConfigDemoteSkillInput = typeof HarnessConfigDemoteSkillInput.Type;

export const HarnessConfigDeleteSkillInput = Schema.Struct({
  scope: HarnessConfigScope,
  targetId: Schema.optionalKey(TrimmedNonEmptyString),
  name: TrimmedNonEmptyString,
});
export type HarnessConfigDeleteSkillInput = typeof HarnessConfigDeleteSkillInput.Type;

export const HarnessConfigImportSkillInput = Schema.Struct({
  sourceDir: TrimmedNonEmptyString,
  name: Schema.optionalKey(TrimmedNonEmptyString),
  scope: HarnessConfigScope,
  targetId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type HarnessConfigImportSkillInput = typeof HarnessConfigImportSkillInput.Type;

export const HarnessConfigSyncInput = Schema.Struct({});
export type HarnessConfigSyncInput = typeof HarnessConfigSyncInput.Type;

export class HarnessConfigError extends Schema.TaggedError<HarnessConfigError>()(
  "HarnessConfigError",
  {
    message: Schema.String,
  },
) {}
