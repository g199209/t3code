// oxlint-disable-next-line effecttsgo/node-builtin-import -- test asserts real symlinks on disk.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- test joins temp paths outside Effect Path service.
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, type ServerSettings } from "@t3tools/contracts";

import { ServerConfig } from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { HarnessConfigService, makeHarnessConfigService } from "./HarnessConfigService.ts";

function makeTestLayer(input: {
  readonly userHome: string;
  readonly providerInstances?: ServerSettings["providerInstances"];
}) {
  const providerInstances = input.providerInstances ?? {};
  const configLayer = ServerConfig.layerTest(input.userHome, {
    prefix: "t3-harness-state-",
  }).pipe(Layer.provide(NodeServices.layer));
  const settingsLayer = Layer.mock(ServerSettingsService)({
    getSettings: Effect.succeed({
      providerInstances,
    } as ServerSettings),
  });
  const serviceLayer = Layer.effect(
    HarnessConfigService,
    makeHarnessConfigService({
      userHome: input.userHome,
      env: {},
      platform: "linux",
    }),
  ).pipe(Layer.provide(Layer.mergeAll(configLayer, settingsLayer, NodeServices.layer)));
  return Layer.mergeAll(serviceLayer, NodeServices.layer);
}

describe("HarnessConfigService", () => {
  it.effect(
    "syncs global MCP servers across all 5 harnesses and handles Claude disable stash",
    () =>
      Effect.gen(function* () {
        const tempRoot = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-harness-cfg-")),
        );
        const userHome = NodePath.join(tempRoot, "home");

        // Prepare all 5 harness home directories + OpenCode JSONC with comments.
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.join(userHome, ".codex"), { recursive: true });
          await NodeFSP.mkdir(NodePath.join(userHome, ".claude"), { recursive: true });
          await NodeFSP.mkdir(NodePath.join(userHome, ".config", "opencode"), { recursive: true });
          await NodeFSP.mkdir(NodePath.join(userHome, ".cursor"), { recursive: true });
          await NodeFSP.mkdir(NodePath.join(userHome, ".gemini", "config"), { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(userHome, ".config", "opencode", "opencode.jsonc"),
            `{\n  // user comment\n  "theme": "dark",\n}\n`,
          );
        });

        const layer = makeTestLayer({ userHome });
        yield* Effect.gen(function* () {
          const service = yield* HarnessConfigService;
          const fs = yield* FileSystem.FileSystem;

          const snap1 = yield* service.upsertMcp({
            scope: "global",
            name: "context7",
            server: {
              enabled: true,
              type: "stdio",
              command: "npx",
              args: ["-y", "@upstash/context7-mcp"],
            },
          });

          expect(snap1.globalMcpServers).toHaveLength(1);
          expect(snap1.globalMcpServers[0]!.targets.every((t) => t.status === "synced")).toBe(true);

          // Verify native config formats on disk
          const codexToml = yield* fs.readFileString(
            NodePath.join(userHome, ".codex", "config.toml"),
          );
          expect(codexToml).toContain("[mcp_servers.context7]");
          expect(codexToml).toContain('command = "npx"');

          const claudeJson = yield* fs.readFileString(NodePath.join(userHome, ".claude.json"));
          expect(JSON.parse(claudeJson).mcpServers.context7.command).toBe("npx");

          const opencodeJsonc = yield* fs.readFileString(
            NodePath.join(userHome, ".config", "opencode", "opencode.jsonc"),
          );
          expect(JSON.parse(opencodeJsonc).mcp.context7).toEqual({
            type: "local",
            command: ["npx", "-y", "@upstash/context7-mcp"],
            enabled: true,
          });

          const cursorJson = yield* fs.readFileString(
            NodePath.join(userHome, ".cursor", "mcp.json"),
          );
          expect(JSON.parse(cursorJson).mcpServers.context7.command).toBe("npx");

          const agyJson = yield* fs.readFileString(
            NodePath.join(userHome, ".gemini", "config", "mcp_config.json"),
          );
          expect(JSON.parse(agyJson).mcpServers.context7.command).toBe("npx");

          // Disabling globally removes from ~/.claude.json (stashed) and re-enabling restores it.
          const snapDisabled = yield* service.toggleMcp({
            scope: "global",
            name: "context7",
            enabled: false,
          });
          const claudeAfterDisable = JSON.parse(
            yield* fs.readFileString(NodePath.join(userHome, ".claude.json")),
          );
          expect(claudeAfterDisable.mcpServers.context7).toBeUndefined();
          const claudeTarget = snapDisabled.targets.find((t) => t.harnessKind === "claude")!;
          expect(claudeTarget.mcpServers.find((m) => m.name === "context7")?.spec.enabled).toBe(
            false,
          );

          yield* service.toggleMcp({ scope: "global", name: "context7", enabled: true });
          const claudeAfterEnable = JSON.parse(
            yield* fs.readFileString(NodePath.join(userHome, ".claude.json")),
          );
          expect(claudeAfterEnable.mcpServers.context7.command).toBe("npx");
        }).pipe(Effect.provide(layer));

        yield* Effect.promise(() => NodeFSP.rm(tempRoot, { recursive: true, force: true }));
      }),
  );

  it.effect(
    "promotes local skills to the global skills store, syncs managed copies to harnesses, and flags conflicts",
    () =>
      Effect.gen(function* () {
        const tempRoot = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-harness-skills-")),
        );
        const userHome = NodePath.join(tempRoot, "home");

        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.join(userHome, ".codex", "skills", "my-skill"), {
            recursive: true,
          });
          await NodeFSP.writeFile(
            NodePath.join(userHome, ".codex", "skills", "my-skill", "SKILL.md"),
            `---\nname: my-skill\ndescription: Codex version\n---\n# Hello\n`,
          );

          // Claude already has a conflicting local directory with the same name
          await NodeFSP.mkdir(NodePath.join(userHome, ".claude", "skills", "my-skill"), {
            recursive: true,
          });
          await NodeFSP.writeFile(
            NodePath.join(userHome, ".claude", "skills", "my-skill", "SKILL.md"),
            `---\nname: my-skill\ndescription: Local Claude version\n---\n# Local\n`,
          );

          // Cursor and Antigravity exist without the skill
          await NodeFSP.mkdir(NodePath.join(userHome, ".cursor"), { recursive: true });
          await NodeFSP.mkdir(NodePath.join(userHome, ".gemini", "config"), { recursive: true });
        });

        const layer = makeTestLayer({ userHome });
        yield* Effect.gen(function* () {
          const service = yield* HarnessConfigService;
          const initial = yield* service.getSnapshot;
          const codexTarget = initial.targets.find((t) => t.harnessKind === "codex")!;
          const claudeTarget = initial.targets.find((t) => t.harnessKind === "claude")!;
          const cursorTarget = initial.targets.find((t) => t.harnessKind === "cursor")!;
          const agyTarget = initial.targets.find((t) => t.harnessKind === "antigravity")!;

          // Promote from Codex
          const promoted = yield* service.promoteSkill({
            targetId: codexTarget.targetId,
            name: "my-skill",
          });

          const globalSkill = promoted.globalSkills.find((s) => s.name === "my-skill")!;
          expect(globalSkill.managed).toBe(true);
          expect(globalSkill.targets.find((t) => t.targetId === codexTarget.targetId)?.status).toBe(
            "synced",
          );
          expect(
            globalSkill.targets.find((t) => t.targetId === cursorTarget.targetId)?.status,
          ).toBe("synced");
          expect(globalSkill.targets.find((t) => t.targetId === agyTarget.targetId)?.status).toBe(
            "synced",
          );
          expect(
            globalSkill.targets.find((t) => t.targetId === claudeTarget.targetId)?.status,
          ).toBe("conflict");

          // Verify Cursor and Antigravity received real directory copies (not symlinks into userdata)
          for (const skillDir of [
            NodePath.join(userHome, ".cursor", "skills", "my-skill"),
            NodePath.join(userHome, ".gemini", "config", "skills", "my-skill"),
          ]) {
            const stat = yield* Effect.promise(() => NodeFSP.lstat(skillDir));
            expect(stat.isSymbolicLink()).toBe(false);
            expect(stat.isDirectory()).toBe(true);
            const content = yield* Effect.promise(() =>
              NodeFSP.readFile(NodePath.join(skillDir, "SKILL.md"), "utf8"),
            );
            expect(content).toContain("# Hello");
          }
          expect(
            promoted.targets
              .find((t) => t.targetId === agyTarget.targetId)
              ?.skills.find((s) => s.name === "my-skill")?.linkKind,
          ).toBe("copy");

          // Updating the canonical global skill refreshes managed copies on syncAll
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(promoted.globalSkillsDir, "my-skill", "SKILL.md"),
              `---\nname: my-skill\ndescription: Updated version\n---\n# Updated\n`,
            ),
          );
          yield* service.syncAll;
          const refreshedAgy = yield* Effect.promise(() =>
            NodeFSP.readFile(
              NodePath.join(userHome, ".gemini", "config", "skills", "my-skill", "SKILL.md"),
              "utf8",
            ),
          );
          expect(refreshedAgy).toContain("# Updated");

          // Legacy symlinks pointing to global-skills are migrated to real directory copies on syncAll
          const legacyLinkPath = NodePath.join(userHome, ".gemini", "config", "skills", "my-skill");
          yield* Effect.promise(async () => {
            await NodeFSP.rm(legacyLinkPath, { recursive: true, force: true });
            await NodeFSP.symlink(
              NodePath.join(promoted.globalSkillsDir, "my-skill"),
              legacyLinkPath,
              "dir",
            );
          });
          yield* service.syncAll;
          const migratedStat = yield* Effect.promise(() => NodeFSP.lstat(legacyLinkPath));
          expect(migratedStat.isSymbolicLink()).toBe(false);
          expect(migratedStat.isDirectory()).toBe(true);

          // Resolve conflict on Claude by keeping local
          const kept = yield* service.resolveSkillConflict({
            targetId: claudeTarget.targetId,
            name: "my-skill",
            resolution: "keep_local",
          });
          expect(
            kept.globalSkills
              .find((s) => s.name === "my-skill")
              ?.targets.find((t) => t.targetId === claudeTarget.targetId)?.status,
          ).toBe("kept_local");

          // Resolve by overwriting with global
          const overwritten = yield* service.resolveSkillConflict({
            targetId: claudeTarget.targetId,
            name: "my-skill",
            resolution: "overwrite_with_global",
          });
          expect(
            overwritten.globalSkills
              .find((s) => s.name === "my-skill")
              ?.targets.find((t) => t.targetId === claudeTarget.targetId)?.status,
          ).toBe("synced");
          const claudeStat = yield* Effect.promise(() =>
            NodeFSP.lstat(NodePath.join(userHome, ".claude", "skills", "my-skill")),
          );
          expect(claudeStat.isSymbolicLink()).toBe(false);
          expect(claudeStat.isDirectory()).toBe(true);

          // Preview skill works inside managed dirs and rejects paths outside
          const preview = yield* service.readSkill({
            path: NodePath.join(promoted.globalSkillsDir, "my-skill"),
          });
          expect(preview.content).toContain("# Updated");

          const rejected = yield* service
            .readSkill({ path: NodePath.join(tempRoot, "outside") })
            .pipe(Effect.exit);
          expect(rejected._tag).toBe("Failure");

          // Demoting cleans up managed copies on all targets
          yield* service.demoteSkill({ name: "my-skill", deleteGlobalCopy: true });
          for (const skillDir of [
            NodePath.join(userHome, ".codex", "skills", "my-skill"),
            NodePath.join(userHome, ".claude", "skills", "my-skill"),
            NodePath.join(userHome, ".cursor", "skills", "my-skill"),
            NodePath.join(userHome, ".gemini", "config", "skills", "my-skill"),
          ]) {
            const exists = yield* Effect.promise(() =>
              NodeFSP.lstat(skillDir).then(
                () => true,
                () => false,
              ),
            );
            expect(exists).toBe(false);
          }
        }).pipe(Effect.provide(layer));

        yield* Effect.promise(() => NodeFSP.rm(tempRoot, { recursive: true, force: true }));
      }),
  );

  it.effect("resolves custom provider instance homePath and syncs global config into it", () =>
    Effect.gen(function* () {
      const tempRoot = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-harness-custom-")),
      );
      const userHome = NodePath.join(tempRoot, "home");
      const customCodexHome = NodePath.join(tempRoot, "codex-work");

      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(customCodexHome, { recursive: true });
      });

      const layer = makeTestLayer({
        userHome,
        providerInstances: {
          [ProviderInstanceId.make("codex-work")]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Codex Work",
            config: { homePath: customCodexHome },
          },
        },
      });

      yield* Effect.gen(function* () {
        const service = yield* HarnessConfigService;
        const snap = yield* service.upsertMcp({
          scope: "global",
          name: "linear",
          server: {
            enabled: true,
            type: "http",
            url: "https://mcp.linear.app/mcp",
          },
        });
        const customTarget = snap.targets.find((t) => t.homeDir === customCodexHome);
        expect(customTarget).toBeDefined();
        expect(customTarget!.label).toBe("Codex (Codex Work)");
        expect(customTarget!.mcpServers.some((m) => m.name === "linear")).toBe(true);
      }).pipe(Effect.provide(layer));

      yield* Effect.promise(() => NodeFSP.rm(tempRoot, { recursive: true, force: true }));
    }),
  );
});
