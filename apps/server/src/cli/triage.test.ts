// oxlint-disable effecttsgo/node-builtin-import -- Exercise the disabled CLI entry in an isolated process.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { expect, it } from "vite-plus/test";

it("rejects upstream triage before creating state or launching a provider", () => {
  const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-triage-disabled-"));
  try {
    const cliPath = NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url));
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [cliPath, "triage", "--base-dir", baseDir],
      {
        cwd: baseDir,
        encoding: "utf8",
        env: { ...process.env, PATH: baseDir, T3CODE_HOME: baseDir },
        timeout: 10_000,
      },
    );

    expect(result.status, result.error?.message).toBe(1);
    expect(result.stdout + result.stderr).toMatch(/Unknown (?:command|subcommand) "triage"/);
    expect(NodeFS.readdirSync(baseDir)).toEqual([]);
  } finally {
    NodeFS.rmSync(baseDir, { recursive: true, force: true });
  }
});
