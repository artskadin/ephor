# Ephor

[Русская документация](README.ru.md) · [npm package](https://www.npmjs.com/package/ephorate)

**Is your VPN entry point reachable from the countries where your users are?**

Ephor keeps watch over self-hosted VPN nodes. **Nodes** shows which public
ports and HTTPS URLs respond now. **Journal** shows what changed while you
were away, even if the problem cleared before you opened `watch`.

For example, `RU 0/3 · DE 3/3` means three reporting points in Russia
couldn't connect, while three in Germany could. That's evidence of a
regional reachability problem. It doesn't tell you why the connections
failed or what every ISP in those countries can reach. A successful check
only confirms reachability of the entry point; it doesn't verify the VPN
handshake or tunnel.

[Install](#install) → [Check one server](#1-check-one-server-from-your-computer)
→ [Start monitoring](#2-keep-checking-and-read-the-journal) ·
[Run 24/7](#3-move-the-collector-to-an-always-on-machine)

## Install

Install [Node.js 24 or newer](https://nodejs.org/en/download), then open
a new terminal. On Windows, use PowerShell in Windows Terminal; on macOS
or Linux, use your usual shell. Some Linux distributions ship older Node.js
versions, so check the version before installing.

```sh
node --version
npm install --global ephorate
ephor --version
```

The npm package is **`ephorate`**; the command is **`ephor`**. The npm
package named `ephor` belongs to a different project.
Use `ephor --version` to confirm which version you're running.

- If PowerShell blocks a `.ps1` launcher, use `npm.cmd`, `pnpm.cmd` and
  `ephor.cmd` in place of `npm`, `pnpm` and `ephor`.
- If npm reports a permission error installing globally on macOS/Linux,
  use a [user-owned npm installation](https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally).
- If `ephor` isn't found, reopen the terminal and check that npm's global
  command directory is on `PATH`. If you already have another `ephor`
  command, `type -a ephor` on macOS/Linux or `Get-Command ephor -All` in
  PowerShell shows what your shell would run.

## 1. Check one server from your computer

Start with one TCP entry point. You need the public host and port from
the VPN client's profile; **you don't need SSH access to the VPN node**.
The [check-host](https://check-host.net/about/api) provider's external
points make the connections.

On your computer, create a config and a token:

```sh
ephor init
```

Open the `config.yaml` path printed by `init`. The defaults are
`~/.config/ephor/config.yaml` on macOS/Linux and
`%APPDATA%\ephor\config.yaml` on Windows. For a fresh setup, replace
the template with this complete example. If you already have a
config, keep your settings and use the example as a reference.

```yaml
probes:
  reachability:
    interval: 5m
    regions:
      targets: [ru]
      control: [de]

nodes:
  - name: my_vps_node
    host: 203.0.113.10
    endpoints:
      vpn: { tcp: 443 }
```

- Replace `203.0.113.10` with the public hostname or IP in your VPN
  client's profile. The example address is reserved for documentation.
  Use the actual TCP port from the profile, even if it's not 443.
- `targets` are the countries from which you expect the connection to
  work. Results are separate per country. `control` is optional and gives
  you another country to compare with. Ephor selects the test points;
  a country code doesn't guarantee the provider has points there.
- `my_vps_node` and `vpn` are labels for the machine and this entry point.
  Ephor doesn't infer a VPN protocol from either name.

Leave the `token` file next to the YAML. It lets the CLI talk to `serve`
and should stay private.

Inspect the plan before sending a check:

```sh
ephor config explain my_vps_node
```

This reads the collector YAML and prints the destination, schedule and
countries without contacting the node or the provider. Then run one check:

```sh
ephor check my_vps_node --probe reachability
```

Look for `my_vps_node` in the output and check that the destination matches
the VPN client's host and port. On a fresh local setup this runs once
without saving history. If a collector is running, `check` asks it to
run the probe and record the result. With a remote collector configured,
the check runs on that machine even when its `serve` process is stopped.

| What you see | How to read it |
|---|---|
| `ok` | All selected points in every target country reported success. |
| `blocked`, e.g. RU `0/3`, DE `3/3` | All selected target points reported failure, and at least one control point connected. |
| `down`, e.g. RU `0/3`, DE `0/3` | At least one control country is configured, and all selected points in every target and control country reported failure. This doesn't establish that the machine itself is powered off. |
| `partial` | The target countries produced at least one success and one failure. |
| `unknown` | There isn't enough evidence to classify the endpoint. For example, all targets can report failure while no control is configured. |

If you see `RU 0/3 (3/4 reported)`, three points failed and a fourth
didn't report. Ephor doesn't count the fourth as a failure. In a country
breakdown, `no provider points` means the provider had no points there;
`no results` means no selected point reported.

## 2. Keep checking and read the Journal

**`serve` measures and records; `watch` shows the results.** Both can run
on your computer while it stays awake.

In the first terminal, start the **collector**:

```sh
ephor serve
```

In a second terminal, start the **viewer**:

```sh
ephor watch
```

Use the same config location in both terminals. `serve` runs probes on
their schedules, writes to SQLite, and serves the local API at
`127.0.0.1:31556` by default. In `watch`, the UTC clock shows the current
time, and `updated` below the table shows the last successful poll.
The age below each measurement shows how old it is. Check that the age
resets after a scheduled run without calling `check` again.

- **Close `watch`:** the collector keeps checking and writing history.
- **Stop `serve` or put its computer to sleep:** measurements stop. Put
  the collector on an always-on machine for continuous monitoring.
- **Change `config.yaml`:** restart `serve` to load the new settings.

If all nodes look healthy in the morning but Journal shows `2 unread`,
press **Tab** to see what happened overnight and **Enter** to open a row.
**p** changes the period (`24h`, `7d`, or `30d`), **n** filters by node name,
and **i** opens unread incidents from Nodes. On the timeline, **Problems**
shows measured problems and **Observations** shows how much was measured.
A collector gap means there was a break in recorded collector activity;
it tells you nothing about whether the VPN was reachable at the time.
Press **h** when shown in the timeline legend for an explanation of the
symbols.
See the [Journal and timeline guide](docs/watch-journal.md) for all keys,
the legend and the rules for marking events read.

To print one snapshot instead of opening the interactive screen, use
`ephor status` or `ephor status --json`. Use `ephor watch --plain` to
disable colour or `ephor watch --theme terminal` to use your terminal's
palette. While `watch` is open, it can send desktop notifications on
macOS and Linux (Linux uses `notify-send`). Windows supports alert sounds
without desktop banners. `--no-notify` turns off both notifications and
sounds. The journal is written even without notifications.

## 3. Move the collector to an always-on machine

If `serve` and `watch` already work on your computer, **keep the working
`config.yaml`**. On a new bastion, Ephor can copy it for you. Only the
collector moves; you still run `watch` on your computer.

Already running on a bastion? [Add or edit nodes](#d-add-or-edit-nodes-after-the-move).

The steps below use the default config location and API port. If you
set `EPHOR_CONFIG` on your computer, use the same setting for
`init --remote`, `check` and `watch`: the client reads `cli.yaml` next to
that YAML. The bastion resolves its config location separately.
Clear any `EPHOR_API_URL` or `EPHOR_TOKEN` overrides from an earlier
setup unless you intend to use them; they override the new connection
or token.

For a direct API connection, `EPHOR_API_URL` accepts plain HTTP only
with a loopback IP such as `127.0.0.1` or `[::1]`. An external HTTPS
address requires `EPHOR_TOKEN` for that collector; Ephor won't use the
local token file or `cli.yaml` for it. Configure the final API address
directly: API requests do not follow redirects.
Loopback HTTP connects directly even if Node's environment proxy is enabled.

The API token can read state and history, trigger checks, acknowledge
nodes and mark incidents read. It does not grant SSH access.

### Why use a bastion?

A bastion is a server you can log into with SSH. For basic monitoring,
it runs `ephor serve` even when your computer is off. You don't have to
change how you administer the VPN servers.

```text
VIEW RESULTS     Your computer (watch) ──SSH──▶ Bastion (saved results)
REQUEST A CHECK  Bastion (serve) ──HTTPS──▶ check-host
TEST THE ENTRY   check-host points in selected countries ──TCP/HTTPS──▶ VPN node
```

For example, you can close a Windows laptop at night. The bastion still
asks check-host to run checks and saves the answers. In the morning `watch`
reads the history over SSH. Your VPN users still connect to the same entry
point; their traffic doesn't go through the bastion.

**Optional, for administration:** if you can't reach a VPN node directly
over SSH but the bastion can, use `ProxyJump` to log into that node through
the bastion. If you also enable system metrics, the collector needs its
own SSH access to the node. Neither is required for public TCP/HTTPS
checks.

Debian 12 and Ubuntu LTS are examples of Linux hosts for this setup.
The relevant requirements are **Node.js 24+**, an SSH login and a
**systemd user manager** for automatic startup. On Debian 12, don't
assume `apt install nodejs` supplies Node.js 24: check `node --version`
on the bastion and use a [Node.js installation method](https://nodejs.org/en/download)
that provides a supported version. `systemctl --user show-environment`
should succeed under the account that will run Ephor. On a Linux host
without a systemd user manager, keep `ephor serve` running with your own
process manager.

### A. Set up `ssh bastion` on your computer

Run `ssh -V` first. If it's missing on Windows, enable the
[OpenSSH Client](https://learn.microsoft.com/en-us/windows-server/administration/openssh/openssh_install_firstuse).
Open `~/.ssh/config` on macOS/Linux or `%USERPROFILE%\.ssh\config` on
Windows. Create the `.ssh` directory and the file if needed. The file
is named `config`, with no `.txt` extension. In PowerShell, you can
open it in Notepad like this:

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.ssh" | Out-Null
notepad "$env:USERPROFILE\.ssh\config"
```

If Notepad asks how to save a new file, choose **All files** and name
it `config`. Add a block without replacing your other SSH entries:

```sshconfig
Host bastion
    HostName 198.51.100.20
    User monitor
    Port 22
```

Replace `198.51.100.20`, `monitor` and `22` with your bastion's address,
SSH username and port. `Host bastion` is the nickname you type. If the
account uses a non-default key, add an `IdentityFile` line pointing to
that key on your computer. An alias doesn't grant access: the remote
account needs to accept your key. If you have only password access,
add your **public** key to that account, for example through your VPS
provider's console. Keep the private key on your computer.

On your computer, run `ssh bastion`. On the first connection, confirm
the host key fingerprint against a trusted source, such as the
provider's console. Type `exit` to return to your computer's terminal.
For optional management through the bastion, a
separate local alias can use `ProxyJump bastion`:

```sshconfig
Host my-vps-via-bastion
    HostName 203.0.113.10
    User monitor
    ProxyJump bastion
```

This second block is for `ssh my-vps-via-bastion` **from your computer**. A
collector that already runs on the bastion uses its own SSH config for
system metrics.

### B. Install the same version and transfer the config

1. **On your computer**, run `ephor --version`. Then use `ssh bastion`
   to enter the server.
2. **On the bastion**, check `node --version` and install the Ephor
   version printed on your computer. For example, if it was `0.9.1`, run:

   ```sh
   npm install --global ephorate@0.9.1
   ephor --version
   exit
   ```

3. **Back on your computer**, verify that Ephor will be able to log in
   unattended. This command prints the version **on the bastion** and
   exits. It doesn't open a shell or change the server config:

   ```sh
   ssh -o BatchMode=yes -o ControlPath=none bastion ephor --version
   ```

   `bastion` uses the address, username, port and key from your SSH
   alias. `BatchMode=yes` forbids password/passphrase prompts;
   `ControlPath=none` tests a new connection instead of reusing an old
   one. For daily interactive access, `ssh bastion` is enough.

   Expect the same version as on your computer. If your key has a
   passphrase, use the terminal where it is unlocked in `ssh-agent`.
   If `ephor` works inside an SSH session but isn't found here, make
   Node.js and Ephor available on the bastion's `PATH` for non-interactive
   SSH commands.

4. **Still on your computer**, use the
   [reachability-only config](#1-check-one-server-from-your-computer)
   for this walkthrough. Check the config that will be used before
   running the command: your local YAML on a fresh bastion, or the
   bastion's existing YAML if it already lists nodes. Neither needs
   `ssh` entries on the VPN nodes for reachability. The updated
   `init --remote` sets up the collector and local client without granting
   SSH access to monitored nodes. If you also use `system` over SSH, the
   service account on the bastion needs its own existing access to those
   nodes. Older releases, including `0.9.1`, can grant access automatically;
   use the reachability-only config for this walkthrough with those releases.

   If you started a foreground `serve` on the systemd bastion for
   testing, stop it before letting the user service take over. Then
   run this **on your computer**:

   ```sh
   ephor init --remote bastion
   ```

   **On a fresh bastion**, the command creates its config and token,
   copies your local `config.yaml` if no remote config exists, and starts
   a user service on Linux with systemd. The terminal prints `copied …`
   and the remote config path. **If the bastion already has a config**,
   Ephor keeps it, including an empty template. Edit that file on the
   bastion; running `init --remote` again doesn't sync changes.

   Once the remote config lists nodes, the installer can save a local
   `cli.yaml` with the bastion alias and API token. Clients exchange HTTP
   over `ssh -W` through the SSH process's input and output pipes.
   Ephor opens no listening TCP port on the client; the API port on the
   bastion can stay private. The bastion's SSH server must allow TCP
   forwarding for the tunnel (and for
   `ProxyJump` if you use it). The installer reads the API port after
   preparing the config. With systemd, it checks the running service's
   config, token source and ownership of the API listener over SSH. A
   failed check keeps any existing `cli.yaml`. The installer does not
   send the token over HTTP; `ephor status` checks API login explicitly.
   The tunnel reaches `127.0.0.1` on the bastion; an IPv6-only `api.bind`
   such as `::1` is rejected before restarting the service.

   On POSIX, `cli.yaml` is written with owner-only permissions from its
   first byte and published atomically. Ephor checks POSIX ownership and
   write permissions, rejects macOS ACL allow entries, and refuses a
   symlink in place of `cli.yaml` or its containing directory. Leave
   `.cli.yaml.lock` in place; concurrent updates use it for an OS lock.
   Tightening permissions does not revoke copies
   of the token; rotate it if it may have been exposed. On Windows, keep
   `cli.yaml` in a directory with a private ACL: Ephor does not validate
   Windows ACLs. The file system must support hard links to create
   `cli.yaml` and its lock file, and atomic rename for updates. Updates
   also require file locks visible to all writers; do not put `cli.yaml`
   on an NFS mount with `nolock`.

### C. Confirm the move

**On a systemd bastion**, `systemctl --user status ephor` should show an
active service. Check the `linger` result printed by the installer:
without it, the service may stop at logout or fail to start at boot.
If you don't have a systemd user manager, the installer prepares the
client without an API check. Start `ephor serve` with your own process
manager once the config has been copied.

**On your computer**, inspect the copied YAML, take one measurement, then
reopen `watch`:

```sh
ssh bastion ephor config explain my_vps_node
ephor check my_vps_node --probe reachability
ephor watch
```

Use the name from your YAML in place of `my_vps_node`. If SSH reports
that the API port refused the connection, `check` runs once over SSH.
If the connection drops after the request may have arrived, Ephor
reports the error without running the check again. If the collector
uses a non-default config, run `config explain --config` with its exact
path on the bastion. To confirm
scheduled monitoring, log out of the bastion, close `watch` and wait for
the next scheduled check. Reopen `watch` and look for a measurement made
while you were away. Once you see it, stop the old local `serve` with
**Ctrl+C** in its terminal so it doesn't run duplicate checks.

#### SSH output limits

The CLI accepts **32 MiB per HTTP response** through the SSH tunnel.
It counts the body bytes as they arrive, including chunked replies.
Each new request has its own allowance. SSH diagnostics have a separate
**256 KiB stderr limit per tunnel process**, including across idle periods
and repeated `watch` updates.

When running a one-off `check --json` over SSH, the CLI accepts **32 MiB
on stdout and 1 MiB on stderr**. Other SSH commands, including each
`ssh -G` inspection during `setup-access`, use **1 MiB on stdout and
256 KiB on stderr**. These limits include login banners and
lines without a final newline. The CLI shows remote check diagnostics
after the command finishes so it can discard both streams on overflow.
It stops the local SSH process on overflow and does not replay a possibly
delivered request. A later request can open a fresh tunnel.

These are local safeguards, not node quotas. In an offline fixture,
2,000 copies of a successful node snapshot (system, TCP and HTTPS)
used 21,389,010 bytes as pretty JSON and 11,668,982 bytes as compact
JSON. With 1,000 synthetic nodes, `access-targets` used 44,792 bytes and
`config explain` 145,978. A check with 50 simulated SSH login failures
wrote 9,861 bytes of diagnostics.

### D. Add or edit nodes after the move

**The collector on the bastion reads the bastion's `config.yaml`.** The
original file stays on your computer; changing it won't add a node to
the remote collector. Your local `cli.yaml` tells `watch` where to connect.
Running `init --remote` again doesn't upload updates to a populated
remote config.

The simplest route is to run `ssh bastion` from your computer, edit
`~/.config/ephor/config.yaml` **on the bastion** with an editor there
and add the server under `nodes`. If the path printed during setup
differs, use that path both when editing and validating the config.
On the bastion, validate it before restarting the service:

```sh
ephor config explain --config "$HOME/.config/ephor/config.yaml" &&
systemctl --user restart ephor
```

If you prefer your local editor, you can download, edit and upload the
working YAML. With the default path, run this **on your computer**
(PowerShell on Windows or your shell on macOS/Linux), choosing a new
local filename if `ephor-bastion.yaml` already exists:

```sh
scp bastion:.config/ephor/config.yaml ./ephor-bastion.yaml
```

Edit `ephor-bastion.yaml` locally, then upload it using a **new draft
name for each edit**. Proceed only if the upload succeeds. Use the same
draft name when applying it on the bastion:

```sh
scp ./ephor-bastion.yaml bastion:ephor-config-01.yaml
```

```sh
ssh bastion
```

In the SSH session, validate the draft, back up the active config, and
copy the draft to a temporary file next to the active one. If the copy
succeeds, replace the config and restart the collector. Set `config`
to the actual path if it differs from the default:

```sh
config="$HOME/.config/ephor/config.yaml"
draft="$HOME/ephor-config-01.yaml"
ephor config explain --config "$draft" &&
test -f "$config" &&
target="$(realpath "$config")" &&
cp -p "$target" "$target.$(date +%Y%m%d-%H%M%S).bak" &&
candidate="$(mktemp "$target.next.XXXXXXXX")" &&
cp "$draft" "$candidate" &&
mv "$candidate" "$target" &&
systemctl --user restart ephor
```

This sequence stops at the first failure. Reopen `watch` on your
computer and find the new node. It may show no measurement until its
first check. If `serve` is managed without systemd, restart it using
your process manager instead.

The initial move copies the configuration, not SQLite history.
Existing incidents stay in the
old database (`~/.local/share/ephor/metrics.db` on macOS/Linux or
`%LOCALAPPDATA%\ephor\metrics.db` on Windows by default). XDG settings
and `storage.path` can change this. Keep `token` and `cli.yaml` private.
`ephor service uninstall` removes the Linux service without deleting
its config or database.

## 4. Add system metrics or another public entry

### Read Linux system metrics

First check SSH from the machine that runs `serve`, using the same account
that runs it:

```sh
ssh -o BatchMode=yes my-vps-admin true
```

An SSH alias is a `Host` entry in that machine's SSH config. It can point
to a different address, use a custom SSH port or go through a jump host.
Use a dedicated, unprivileged login on a Linux node with Bash and system
tools such as `df` and `ss`. Ephor can read load, memory, disk, TCP listeners
and passive interface traffic. Preserve the public `host` and `endpoints`
and add the following to the `my_vps_node` node:

```yaml
ssh: my-vps-admin
probes:
  system:
    interval: 1m
thresholds:
  system.disk_percent:
    warn: 85
    critical: 95
```

Restart `serve` after changing the YAML, then use
`ephor check my_vps_node --probe system`. If `serve` runs as a service, check
through that running collector: an SSH key unlocked in your terminal may
not be available to the service. No Ephor installation is needed on the
monitored machine, and a failed SSH login doesn't mean the public VPN
port is unreachable.

To observe the Linux machine running the collector itself, omit `ssh` on
that node and set `source: local` in its `probes.system` section:

```yaml
nodes:
  - name: gateway
    host: 192.0.2.1
    probes:
      system: { source: local, interval: 1m }
```

Only one node may use this source, even if disabled. It reads Linux
metrics where the collector runs; it does not move the collector or
change where public checks originate. If reachability is enabled, keep
the node's public endpoints or disable reachability on that node.

When migrating, remove `local: false`. Replace `local: true` as above
only if you used `system`, keeping any existing timing and enablement
settings. Otherwise just remove the old key: adding `probes.system`
would switch the probe on. Keep the node name and the same database to
continue its incident history. Older system readings without a machine
identifier remain in history. Current status waits for a new measurement
instead of attributing those readings to the configured machine.

If the bastion still needs access, run `ephor setup-access my_vps_node`
from an interactive terminal on your computer. Name the nodes or pass
`--all` to review all targets. Ephor checks the collector's alias against
your local inventory, or asks you to enter the local alias if the node
is only configured on the collector. Before granting access, review the
displayed user, host and port for every node. The key can run commands as
that user. The helper requires direct SSH routes from your computer to
the collector and to the chosen nodes. For `ProxyJump`, `ProxyCommand`,
or an explicit node destination instead of an alias, configure access
from the bastion manually.
Publishing SSH profiles requires `flock` or `lockf` on the collector.
If the collector already has a `~/.ssh/config`, put
`Include ephor/*.conf` before its other directives and rerun `setup-access`.
The helper creates the file when absent and leaves existing files untouched.

If the collector already has SSH access, check it with
`ephor check my_vps_node --probe system` before running the helper.
`setup-access` reports the key change separately from the collector's
login. If login verification fails, the key can still be on the node.
The output names the account and public key to check in
`~/.ssh/authorized_keys`; remove that entry only if you intend to revoke
the collector's access.

### Check another public entry

Add it to the same node's `endpoints` map. For example, here are a
non-default TCP port, a public website behind a CDN, and a UDP entry
that Ephor will list without probing:

```yaml
endpoints:
  vpn: { tcp: 8443 }
  site: { https: "https://status.example.com/" }
  wireguard: { udp: 51820 }
```

| Check | What a success tells you |
|---|---|
| `vpn: { tcp: 8443 }` | A point connected to the node's `host` on TCP port `8443`. Ephor didn't speak the VPN protocol or ask for a web page. Use this for a direct TCP VPN entry. |
| `site: { https: "https://status.example.com/" }` | Check-host made an HTTPS request to that URL and reported success. Use this for a public website or public page you want to monitor separately. |

For example, the website's TCP port can be open while the requested
URL returns `404`. The [provider's API](https://check-host.net/about/api)
documents `404` as a failed HTTP check and shows `301` as a success.
Ephor uses the provider's result: it doesn't require a specific status
code, verify the page contents or check certificate expiry. Behind a
CDN, the result concerns the public URL and may come from an edge or
cache; it doesn't prove the original VPS or its VPN is healthy. A site
check is optional if all you want to monitor is the VPN entry.

The full HTTPS URL, including its path and query, goes to the external
provider. Ephor doesn't send its API token to check-host. Use a public
URL without tokens or other secrets. The optional `ports` setting audits **local
TCP listeners on non-loopback addresses**; it doesn't select public
endpoints or tell you what the firewall allows.
See the [full config example](examples/config.example.yaml) and the
[endpoint reference](docs/a4-endpoints.md).

## Command reference

| Command | When to use it |
|---|---|
| `ephor config explain [node]` | See what the local collector config would do, without probes. |
| `ephor check [node]` | Measure now. Use `--probe system` or `--probe reachability` to run a single kind of check. |
| `ephor serve` | Run scheduled checks and keep durable history. |
| `ephor status` / `ephor watch` | Read the collector once or follow it interactively. |
| `ephor ack <node>` | Suppress covered desktop notifications while you investigate. This doesn't change the verdict or mark journal entries as read. |
| `ephor init --remote <ssh-host>` / `ephor setup-access <nodes...>` | Set up a trusted remote collector or review and grant it SSH access to named nodes (`--all` reviews all targets). |

Run `ephor <command> --help` for options. Exit code `0` means the tool
returned an answer, even if that answer reports a monitored problem.
Exit code `2` means the command failed. For scripts, read the result in
`--json` rather than treating a monitored outage as a command failure.

### Waiting for a long `check`

`POST /api/check` waits up to 240 seconds. If it returns `complete: false`,
the CLI polls `GET /api/state` for up to another 240 seconds without
forcing a second run. `pending` lists nodes. `pendingTasks` identifies
the collector instance, request sequence and remaining node/probe pairs.
For example, once `system` finishes, the CLI waits only for the pending
`reachability` check on that node.

The collector keeps the latest finished forced sequence per pair in
memory (`checkProgress.completed`). A failed measurement counts as a
finished task. Scheduled samples do not advance these numbers. One run
can satisfy several queued requests, even in the same second. While the
POST is waiting, a failed write affects only requests sharing that task.
It cannot undo a result already recorded for another request.

During polling, `unrecordedThrough` marks the last sequence whose result
could not be stored. The CLI cannot confirm a still-pending pair across
a failed write for that pair or a collector restart. On timeout it
reports the remaining work with `complete: false`.

Older collectors return only `pending`. The CLI then needs a newer
`<probe>.up` timestamp for each selected probe on those nodes. This can
mean waiting for the next scheduled reading of an already finished
probe, or missing two measurements made in the same second.

## If something doesn't work

| What you see | What to check |
|---|---|
| `config explain` complains about `endpoints` | Every node with `reachability` enabled needs a named entry such as `vpn: { tcp: 443 }` under `endpoints`. Adding a port to `ports` will not fix this. |
| `watch` can't reach the collector | Make sure `serve` or the Linux user service is running. For a remote collector, try the `BatchMode` SSH check above and verify that the local `cli.yaml` points to the right bastion. |
| The API rejects the token | On a local setup, use the same config location in both terminals. `EPHOR_TOKEN`, if set, takes precedence over the token file or the remote client's `cli.yaml`. |
| `check` uses a different config than `watch` | `check` accepts `--config`, but `watch` and `status` use `EPHOR_CONFIG` for a non-default location. Set it before opening the client. `config explain` always reads a local YAML file; run it on the collector to see its plan. |

## What's not implemented yet

- **Active speed tests** are under consideration. Observed Mbit/s and
  bandwidth utilisation already show how much traffic passes through a
  Linux interface, not how much throughput the link could deliver.
- **VPN handshakes, through-tunnel traffic checks and UDP reachability**
  aren't implemented. A green TCP or HTTPS result is about that entry
  point, not the VPN session.
- **Unattended notifications** such as Telegram or email aren't
  implemented. The collector records history while you're away; desktop
  notifications come from the running `watch` viewer.

## Build and install from this repository

Use this route to test unreleased changes. It also requires Git and pnpm.
Run the commands in your shell on macOS/Linux or in PowerShell on Windows:

```sh
npm install --global pnpm@11.23.0
git clone https://github.com/artskadin/ephor.git
cd ephor
pnpm install --frozen-lockfile
pnpm build
pnpm --filter ephorate pack --out ephorate.tgz
npm install --global ./ephorate.tgz
ephor --version
```

`pack` creates `ephorate.tgz` in the repository root. You can also copy
that archive to another computer with Node.js and install it there
without Git or pnpm.

[Journal internals](docs/incident-journal.md) ·
[Collector API](docs/incident-journal-api.md) ·
[Development](AGENTS.md) · [MIT license](LICENSE)
