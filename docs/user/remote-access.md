# Remote access

Use T3 Code from Android, a browser or another desktop while your agents run on a host computer or server. The host must stay awake and running while you work.

## Connect by address

- **Desktop host**: Enable **Settings → Sharing & access → Network access**, then copy the host's connection address.
- **CLI host**: Run `t3 serve --lan` in the foreground or `t3 up --lan` for the background service. Use the host's address and the server port from its startup output.
- **Other devices**: Open **Settings → Environments**, add the host address, or open that address directly in a browser. HTTP and HTTPS work through your LAN or VPN. The network and the server's bind address determine which devices can connect.

### Reach one machine several ways

A machine can have multiple routes through LAN, Tailscale, VPN or SSH. Add or reorder them in **Settings → Environments → Add route**. T3 Code can use a working alternative when the preferred address is unavailable. Android tries routes in the saved order.

### Tailscale HTTPS

Join both devices to a tailnet with [MagicDNS and HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) enabled. On Linux, grant [operator permission](https://tailscale.com/docs/reference/linux/tailscale-operator-permission).

- **Desktop**: Enable **Settings → Sharing & access → Tailscale HTTPS** and copy the resulting address.
- **CLI**: Run `t3 serve --tailscale-serve`. Use `--tailscale-serve-port` to choose a different port if needed.

### Balance new threads across machines

On web and desktop with two or more connected machines, enable **Settings → Environments → Load balancing** to auto-select a host for new threads in shared projects. Set each machine to **Prefer**, **Normal**, **Less often**, or **Manual only**.

## Desktop-managed SSH

In Desktop, open **Settings → Environments → Add environment → SSH** and enter a host or alias such as `user@example.com`. Desktop starts or reuses the Server and manages forwarding over SSH.

Windows Desktop uploads its bundled Linux runtime when the host architecture matches and the corresponding release is absent. The host checks SHA-256, then caches the archive contents by version under `~/.t3/runtime/versions/`. For other hosts, install the matching HomeLab `t3` on the remote `PATH` or configure your own fork release mirror with `T3CODE_RELEASE_BASE_URL` on Desktop.

When a WSL distro is available, Desktop uses its native SSH client to upload the archive. The distro needs a working SSH key and an SSH route to the same host, user, and port. The WSL alias can have a different name. Desktop continues to use the configured Windows SSH route for the regular connection and forwarding.

Provider CLIs need to be on the remote non-interactive login shell's `PATH`. Check with `ssh user@example.com 'sh -lc "command -v codex opencode"'`. On macOS and Linux, a host that requires Duo or another interactive second factor can use an existing SSH ControlMaster connection. Configure `ControlMaster auto` and `ControlPath ~/.ssh/cm-%C` for the alias, and open a terminal SSH session before connecting in Desktop.

Desktop publishes a LAN address for each WSL and saved SSH environment in **Settings → Environments**. Add that address once on your other device. Each environment keeps its Desktop port across restarts. Keep Desktop running to serve these addresses.

Removing a connection stops a Server that Desktop launched. An independently started Server stays available. For Antigravity's Google callback, see [remote sign-in](./providers-antigravity.md#sign-in-from-a-remote-device).

## Update Android from your Desktop

On Windows Desktop, copy **Settings → Sharing & access → Android updates → Update source address**. On Android, open **Settings → About → Android updates** and save this address as your update source. Tap **Check for updates** when you want to look for a new APK. If one is available, tap **Install** and confirm in Android's installer. On first use, Android may ask you to allow T3 Code to install apps. Desktop must be running and reachable over LAN or VPN.

## Browser on a remote environment

Browser tabs belong to the host environment so you and your agents share them from any device.

- **Streaming & local loading**: Web and mobile stream tabs from the host. In the desktop app, tabs you open for a remote environment load locally while routing `localhost` requests to the host over the **preview tunnel** (so element picker and annotations work locally).
- **Port forwarding (desktop)**: Forward any remote host port to your local `localhost` via the thread's **Servers** list or **Forwarded ports** in the command palette (`Cmd/Ctrl-click` forwards and opens in your browser).
- **Open on this device (mobile)**: Tap **Open on this device** on a streamed `localhost` tab or long-press a `localhost` link in chat for native touch scrolling.
- **Disable preview tunnel**: Turn off **Settings → Sharing & access → Preview tunnel** on the host (or via [managed policy](./managed-policy.md#other-capabilities)) to disable port forwarding and **Open on this device** (streamed tabs continue working).
- **Take control**: Click **Take control** before typing into an agent's tab, and release control when done.
- **Local servers**: T3 Code lists listening ports from your terminals and agents as `http://localhost:<port>` (set a script's **Preview URL** for HTTPS or subpaths). Disable discovery with `T3CODE_PORT_DISCOVERY=0`.

### Browser host setup

The first server browser tab downloads ~120 MB headless Chromium (shared with [HTML renders](./html-renders.md)). On Ubuntu 23.10+ or minimal Linux containers, run the one-time setup command on the host:

```sh
sudo t3 browser setup
```

This installs an AppArmor profile for Chrome's sandbox plus missing libraries and fonts. Never run the T3 server as root (Chrome's sandbox rejects root); if sandboxing is impossible on your host, set `T3CODE_SERVER_BROWSER_SANDBOX=0` in the server environment and restart.

## Link another environment

Link two T3 Code machines (beta) so agents on one can launch, message, delegate to, and manage threads on the other.

1. Enable **Settings → Labs → Linked environments** on **both** machines (or `"linkedEnvironmentsEnabled": true` in `userdata/settings.json`).
2. On the source machine, open **Settings → Environments → Linked environments → Link** (or drag from one machine's `+` to another on the Environments map, or run `t3 environment link <address> --access <mode>`). Use **Link several…** or `--from <file>` for batch linking.
3. Links are one-way (tick **Also link … back** for two-way) and do not chain. Links expire after 30 days of inactivity and can be revoked in **Settings → Sharing & access** or **Forget**.

- **Access boundary**: Agents never get more permissions on the target than the link's access level or their own thread mode. Below Full access, linked agents can only modify threads they started and skip project setup scripts.
- **Delegation**: Agents can target a linked machine with `delegate_task`, or ask you to link an unlinked machine via an in-thread approval card.

### Read a linked machine's threads

Open a delegated task or thread link on a linked machine to follow it live (read-only) in the right panel over the existing link. Click **Connect to interact** to add the environment by address and take action. Files, images, and HTML renders stay on the remote machine until you connect directly.

### Continue a thread on another machine

A thread can move to a linked machine with its conversation and its code: commits you have not pushed, uncommitted edits and new files. Choose **Continue on another machine** from the thread's menu or the command palette (the thread's long-press menu on mobile), then pick the machine. The thread has to be idle.

You can also tell the agent to move it, for example "I need to wrap up, move this to my VPS". The agent can only ask: a card in the thread lets you pick the machine and confirm, or decline. Once you accept, the agent finishes its reply, then the thread moves and picks up where it said it would. Sending a message before then cancels the move.

If you choose a machine this app is connected to and it still needs a link, you can set up that link from the move card. If the project is missing, choose **Add project and move** to clone it on the destination as part of the move.

The thread continues there in a new worktree of the project with the same repository, and the copy here becomes read-only with a way to open it there. Ignored files such as `.env` stay behind, and a move larger than 50 MB asks you to push the branch first. A long conversation arrives with its most recent messages. Thread moves require a repository without Git submodules.

If the other machine's branch has commits this one lacks, the move is refused and nothing changes on either side. Repositories with Git LFS files stay on the source machine.

Over a link with less than full access, the thread arrives limited the way that link's delegated work is: it runs at most in the link's mode, and its agent cannot change your other threads there or use that machine's links. Moving it from an app that is also connected to the other machine lifts this. Otherwise open the thread there and choose **Make it a normal thread**.

## Desktop app as a remote only

Switch off **Settings → Environments → Local environment** in the desktop app to run with no local server, WSL backend, or incoming connections while continuing to drive remote hosts (if a local background service uses the same T3 home, **Open in** still works locally).

## Troubleshooting

For a direct connection, check the host's listening address and port. Open the same address in a browser on the client device to check LAN or VPN connectivity. For MCP connections, see [Outside agents](./outside-agents.md).
