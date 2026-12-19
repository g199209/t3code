// oxlint-disable effecttsgo/node-builtin-import -- The fixture runs the native upload script in a shell.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { buildWslSshUploadScript } from "./DesktopWslSshUpload.ts";

const POSIX_SHELL = "/bin/sh";

it.skipIf(!NodeFS.existsSync(POSIX_SHELL))(
  "selects a different WSL alias by exact SSH endpoint",
  () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-wsl-upload-script."));
    const config = NodePath.join(root, "ssh config");
    const archive = NodePath.join(root, "runtime archive.tar.gz");
    try {
      NodeFS.writeFileSync(config, "Host wrong-user\nHost wrong-port\nHost= wsl-alias\n");
      NodeFS.writeFileSync(archive, new Uint8Array([0, 255, 10, 128]));
      NodeFS.writeFileSync(
        NodePath.join(root, "ssh"),
        `#!/bin/sh
if [ "$1" = "-vG" ]; then
  printf 'debug1: Reading configuration data %s\\r\\n' "$SSH_PROBE_CONFIG" >&2
  exit 0
fi
if [ "$1" = "-G" ]; then
  case "$3" in
    wrong-user) printf 'hostname devbox.example\\nuser wrong\\nport 2222\\n';;
    wrong-port) printf 'hostname devbox.example\\nuser owner\\nport 22\\n';;
    wsl-alias) printf 'hostname devbox.example.\\nuser owner\\nport 2222\\n';;
    *) printf 'hostname another.example\\nuser owner\\nport 2222\\n';;
  esac
  exit 0
fi
while [ "$1" != "--" ]; do shift; done
shift
test "$1" = wsl-alias || exit 23
shift
test "$1" = true && exit 0
exec sh -c "$1"
`,
        { mode: 0o700 },
      );
      const result = NodeChildProcess.spawnSync(POSIX_SHELL, ["-s"], {
        input: buildWslSshUploadScript({
          target: {
            alias: "windows-alias",
            hostname: "devbox.example",
            username: "owner",
            port: 2222,
          },
          archivePath: archive,
          remoteCommandArgs: ["sh", "-c", "'wc -c'", "sh", "--install-bundled-ssh-runtime"],
        }),
        env: { ...process.env, PATH: `${root}:${process.env.PATH}`, SSH_PROBE_CONFIG: config },
        encoding: "utf8",
      });
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe("4");
      expect(result.stderr).toContain("WSL SSH alias wsl-alias");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);
