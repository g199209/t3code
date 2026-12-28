# Remote access

Use T3 Code from Android, iOS, a browser or another desktop while your agents run on a host computer or server. The host must stay awake and running while you work.

## Pair a phone with Desktop Hub

1. Keep Desktop running. Connect the SSH and WSL environments you want on your phone. Turn on **Settings → Sharing & access → Network access** to include the local server.
2. Choose **Settings → Sharing & access → Mobile devices → Pair new device**. Only scan the QR code on a trusted device. It works once for five minutes.
3. On Android or iOS, open **Settings → Environments → Add environment**, scan the code and tap the checkmark. Allow camera and local network access if prompted.

Pairing authorizes the phone for all current and future shared environments on this Desktop, including terminal and file access. The phone checks for changes on launch, on return to the foreground and every 30 seconds while active. To remove a phone, choose **Revoke** under **Mobile devices**. The Hub immediately stops issuing sessions to that phone and retries revocation for offline environments when they return.

For an Android upgrade, install the new APK over the old one using the same application ID and signing key. Keep the app data and saved environments. Scan once through **Add environment**. Existing records match by environment ID. Leave offline hosts in the list so they can be authorized when available.

Closing the desktop app's last window stops its local server unless you turn on **Settings → Labs → Keep running in tray** on Windows or Linux; then T3 Code keeps running in the system tray until you choose **Quit** from the tray icon. On Linux, **Keep running in tray** needs a desktop with a system tray. While hidden in the tray, T3 Code can still notify you when a thread finishes or needs you.

The phone needs a route to the Desktop LAN address on TCP 38658 for enrollment and discovery, plus each shared environment's port for its own session. Use a trusted LAN or VPN. Hub messages are encrypted, but a forwarded HTTP connection carries thread content without TLS. If the Desktop address changes, scan a fresh code.

## Connect from Desktop or a browser

Desktop signs in to its local and WSL servers automatically. For a remote machine, add its SSH alias in **Settings → Environments → Add environment → SSH**. Desktop uses SSH to set up the session. You do not need a T3 account or a pairing code.

### Upgrading from an address-only build

Keep your saved environments. Desktop uses the existing SSH profile to obtain a session on reconnect. Upgrade independently managed servers before connecting. Desktop does not forward older anonymous SSH or WSL backends to the LAN.

For an address-only connection, choose **Add route** on the saved environment and add SSH or pair once with a new code. An address alone cannot establish the identity of the connecting device.

### Pair a direct connection

- On a Desktop host, enable **Settings → Sharing & access → Network access** if needed, then create a pairing link under **Authorized clients**.
- On a CLI host, use the pairing URL printed by `t3 serve --lan`. For a background service, run `t3 pair` on the host.
- Open the pairing URL in the browser you want to authorize, or paste it into **Remote link** in Desktop. For a forwarded environment, use its reachable address with a code issued by that environment. Prefer HTTPS or SSH. Plain HTTP sends credentials in clear text.
- Revoke unused sessions in **Settings → Sharing & access**.

### Reach one machine several ways

A machine can have multiple routes through LAN, Tailscale, VPN or SSH. Add or reorder them in **Settings → Environments → Add route**. T3 Code can use a working alternative when the preferred address is unavailable. Android tries routes in the saved order.

### Tailscale HTTPS

Join both devices to a tailnet with [MagicDNS and HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) enabled. On Linux, grant [operator permission](https://tailscale.com/docs/reference/linux/tailscale-operator-permission).

- **Desktop**: Enable **Settings → Sharing & access → Tailscale HTTPS** and copy the resulting address. In WSL-only mode, sign in to Tailscale on Windows and keep WSL localhost forwarding enabled.
- **CLI**: Run `t3 serve --tailscale-serve`. Use `--tailscale-serve-port` to choose a different port if needed (remove with `tailscale serve --https=443 --set-path=/ off`).

### Balance new threads across machines

On web and desktop with two or more connected machines, enable **Settings → Environments → Load balancing** to auto-select a host for new threads in shared projects. Set each machine to **Prefer**, **Normal**, **Less often**, or **Manual only**.

### Machines that are often offline

T3 Code learns which machines stay online. A machine that is online less than 22 hours on most days, such as a laptop, counts as often offline after two days of use. While another machine is connected or connecting, mobile loads without waiting for it and does not report it as failing to connect. Load balancing picks it only when no other machine can take the thread, also while it is online. There is no setting.

## Desktop-managed SSH

In Desktop, open **Settings → Environments → Add environment → SSH** and enter a host or alias such as `user@example.com`. Desktop starts or reuses the Server and manages forwarding over SSH.

Removing a connection stops a Server that Desktop launched. An independently started Server stays available. If you open the T3 Code app on the host itself while a server started over SSH uses the host's default T3 home, the app stops that server and uses the home, and the SSH environment reconnects to the app's server (leaving a server from a newer version running). For Antigravity's Google callback, see [remote sign-in](./providers-antigravity.md#sign-in-from-a-remote-device).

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

Link two T3 Code machines so agents on one can launch, message, delegate to, and manage threads on the other.

1. On the source machine, open **Settings → Environments → Linked environments → Link** (or drag from one machine's `+` to another on the Environments map, or run `t3 environment link <address> --pairing-code <code> --access <mode>`). Use **Link several…** or `--from <file>` for batch linking. Update both machines first: older versions refuse links unless **Settings → Labs → Linked environments** is on (or `"linkedEnvironmentsEnabled": true` in `userdata/settings.json`).
2. Desktop requests a one-time code from a connected peer when permitted. Otherwise enter a code from that peer. Use HTTPS or a Tailscale hostname for remote peer links.
3. Links are one-way (tick **Also link … back** for two-way) and do not chain. Links expire after 30 days of inactivity and can be revoked in **Settings → Sharing & access** or **Forget**.

- **Access boundary**: Agents never get more permissions on the target than the link's access level or their own thread mode. Below Full access, linked agents can only modify threads they started and skip project setup scripts.
- **Delegation**: Agents can target a linked machine with `delegate_task`, or ask you to link an unlinked machine via an in-thread approval card.
- **Plain HTTP on a LAN**: A link can use a machine's plain `http://` IP address in a private range (`10.x`, `172.16–31.x`, `192.168.x`) when it is the only kind of address offered. If you also offer an HTTPS, Tailscale, or T3 Connect address, as picking a machine from the list does when it has one, the link uses only that and never falls back to plain HTTP. Forget an existing encrypted link before switching to plain HTTP. Plain HTTP to any other address or hostname is refused, except loopback and Tailscale addresses. If the server sends its requests through a proxy, add the exact LAN address to `NO_PROXY` (ranges like `192.168.0.0/16` don't work). Otherwise the link's credentials pass through the proxy unencrypted.

### Read a linked machine's threads

Open a delegated task or thread link on a linked machine to follow it live (read-only) in the right panel over the existing link. Click **Connect to interact** to pair with the environment and take action. Files, images, and HTML renders stay on the remote machine until you connect directly.

### Continue a thread on another machine

A thread can move to a linked machine with its conversation and its code: commits you have not pushed, uncommitted edits and new files. Choose **Continue on another machine** from the thread's menu or the command palette (the thread's long-press menu on mobile), then pick the machine. The thread has to be idle.

You can also tell the agent to move it, for example "I need to wrap up, move this to my VPS". The agent can only ask: a card in the thread lets you pick the machine and confirm, or decline. Once you accept, the agent finishes its reply, then the thread moves and picks up where it said it would. Sending a message before then cancels the move.

If you choose a machine this app is connected to and it still needs a link, you can set up that link from the move card. If the project is missing, choose **Add project and move** to clone it on the destination as part of the move.

A **No project** thread continues in its own new folder under **No project** on the other machine. Update T3 Code on both machines first. The folder can contain up to 10,000 files and folders and must fit in a 50 MiB transfer. Files excluded by `.gitignore`, `.env` files and their variants, and `node_modules` stay behind. The move stops if the folder contains links, special files, nested Git repositories, or names with colons or backslashes. If the other machine treats two names as the same file, the move also stops. In both cases the original thread stays active.

A Git checkout continues in a new worktree of the project with the same repository. After either kind of move, the copy here becomes read-only with a way to open it there.

If the thread's branch is already checked out on the other machine, that checkout is left alone and the new worktree starts without a branch, on the thread's commit. Scheduled tasks that send to the thread stay on this machine and turn off the next time they run, so create them again on the other machine. Ignored files such as `.env` stay behind, and a move larger than 50 MB asks you to push the branch first. A long conversation arrives with its most recent messages. Submodules are checked out on the other machine from their remotes according to its worktree submodule setting (a move with uncommitted submodule or parent gitlink changes is refused if that setting is **Skip**—commit the parent gitlink change or choose another submodule setting on the other machine), so commit and push any changes inside a submodule first; run `git submodule init -- <path>` there if you later run Git submodule commands in the moved worktree.

If the other machine's branch is not checked out there and has commits this one lacks, the move is refused and nothing changes on either side. Outside **No project**, the thread's folder must be a Git repository with at least one commit.

Update T3 Code on both machines before moving a thread with Git LFS files or subagent branches. Stage any renames, copies or deletions of LFS files before moving. Commit and push new or changed LFS content first. LFS files inside a submodule cannot move.

Git LFS files arrive as pointers. To download their contents, the other machine needs Git LFS installed and a trusted LFS endpoint. If the agent cannot verify the endpoint, it will ask you to confirm it before downloading.

Let subagents finish or stop them before moving. Their threads stay on the original machine. The conversation brings their tasks and last reports, with shorter summaries for older tasks when space is limited.

If a subagent’s separate checkout has only pushed commits that the thread’s branch lacks, the report gives the remote commit. Unpushed work travels as a branch named `t3code/moved/…`. Its last commit includes any uncommitted changes. If the staged version differed, the preceding commit preserves it. These branches travel with the thread on later moves. The report lists work left behind, for example when a checkout contains unpushed LFS files or the bundle would exceed 50 MB.

If the other machine has one of these subagent branches checked out at a different commit, the move is refused. Switch that worktree to another branch before you try again.

Over a link with less than full access, the thread arrives limited the way that link's delegated work is: it runs at most in the link's mode, and its agent cannot change your other threads there or use that machine's links. Moving it from an app that is also connected to the other machine lifts this. Otherwise open the thread there and choose **Make it a normal thread**.

## Manage or revoke access

Manage pairing links and active client sessions in **Settings → Sharing & access** or via `t3 auth --help`.

The page covers every environment at once. It lists each client once, with when it last connected to each environment, followed by the pairing links still open. Pick one environment at the top on web and desktop, or in the filter on mobile, to see only that one; on web and desktop this also shows what belongs to that computer, such as network access and its MCP address.

Open a device to revoke it on every environment shown that lists it and that you can manage. **Sign out all other clients** signs out every client except this one, ends unused pairing links, and breaks the links other machines have to these environments.

- **Scoped tokens**: Pass `--scope <scope>` (repeatable) to `t3 pair`, `t3 auth pairing create`, or `t3 auth session issue` to restrict permissions (e.g. `orchestration:read`, `source-control:write`, `filesystem:read`, `filesystem:write`, `terminal:operate`). Re-pair with a fresh link to change an existing client's scopes.
- Treat pairing URLs and codes as passwords—never paste them into logs or screenshots.

## Desktop app as a remote only

Switch off **Settings → Environments → Local environment** in the desktop app to run with no local server, WSL backend, or incoming connections while continuing to drive remote hosts (if a local background service uses the same T3 home, **Open in** still works locally).

## Troubleshooting

For a direct connection, check the host's listening address and port. Open the same address in a browser on the client device to check LAN or VPN connectivity. For MCP connections, see [Outside agents](./outside-agents.md).
