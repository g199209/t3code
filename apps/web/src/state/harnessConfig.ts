import { WS_METHODS } from "@t3tools/contracts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../connection/runtime";

export const harnessConfigSnapshot = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:harness-config:snapshot",
  tag: WS_METHODS.harnessConfigGetSnapshot,
  staleTimeMs: 10_000,
  idleTtlMs: 5 * 60_000,
});

export const harnessConfigReadSkill = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:harness-config:read-skill",
  tag: WS_METHODS.harnessConfigReadSkill,
});

export const harnessConfigUpsertMcp = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:harness-config:upsert-mcp",
  tag: WS_METHODS.harnessConfigUpsertMcp,
});

export const harnessConfigDeleteMcp = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:harness-config:delete-mcp",
  tag: WS_METHODS.harnessConfigDeleteMcp,
});

export const harnessConfigToggleMcp = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:harness-config:toggle-mcp",
  tag: WS_METHODS.harnessConfigToggleMcp,
});

export const harnessConfigPromoteMcp = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:harness-config:promote-mcp",
  tag: WS_METHODS.harnessConfigPromoteMcp,
});

export const harnessConfigResolveMcpConflict = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:harness-config:resolve-mcp-conflict",
  tag: WS_METHODS.harnessConfigResolveMcpConflict,
});

export const harnessConfigPromoteSkill = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:harness-config:promote-skill",
  tag: WS_METHODS.harnessConfigPromoteSkill,
});

export const harnessConfigDemoteSkill = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:harness-config:demote-skill",
  tag: WS_METHODS.harnessConfigDemoteSkill,
});

export const harnessConfigDeleteSkill = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:harness-config:delete-skill",
  tag: WS_METHODS.harnessConfigDeleteSkill,
});

export const harnessConfigImportSkill = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:harness-config:import-skill",
  tag: WS_METHODS.harnessConfigImportSkill,
});

export const harnessConfigResolveSkillConflict = createEnvironmentRpcCommand(
  connectionAtomRuntime,
  {
    label: "environment-data:harness-config:resolve-skill-conflict",
    tag: WS_METHODS.harnessConfigResolveSkillConflict,
  },
);

export const harnessConfigSyncAll = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:harness-config:sync-all",
  tag: WS_METHODS.harnessConfigSyncAll,
});
