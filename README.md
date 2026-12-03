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
  - name: gateway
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
- `gateway` and `vpn` are labels for the machine and this entry point.
  Ephor doesn't infer a VPN protocol from either name.

Leave the `token` file next to the YAML. It lets the CLI talk to `serve`
and should stay private.

Inspect the plan before sending a check:

```sh
ephor config explain gateway
```

This reads the collector YAML and prints the destination, schedule and
countries without contacting the node or the provider. Then run one check:

```sh
ephor check gateway --probe reachability
```

Look for `gateway` in the output and check that the destination matches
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
and **i** opens unread incidents from Nodes. On the timeline, **Incidents**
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

A **bastion** in this guide is a server you can SSH into and leave running.
It can run the collector even if the monitored VPN servers don't accept
SSH from it. For reachability, the bastion only needs to reach the
provider's API; the external test points connect to your public entries.
On Windows, check that `ssh -V` works before setting up the remote viewer.
Enable the OpenSSH Client if it's missing.

1. **On the bastion:** install the same Ephor version, run `ephor init`,
   and put your inventory in its `config.yaml`. `ephor config explain`
   and `ephor check` on the bastion let you verify it before installing a
   service. The inventory and SQLite history belong on the collector.
2. **On your computer:** connect once with `ssh bastion`. If SSH asks
   you to trust a new host key, compare its fingerprint with a trusted
   source, such as the bastion's console. Then leave that SSH session.
   Keep Ephor's API bound to loopback: the desktop client reaches it
   through an SSH tunnel.

   For the first setup, use the reachability-only config from step 1,
   with no `ssh` entries on the nodes. If the bastion has nodes with
   SSH configured, `init --remote` also takes the alias list **from the
   bastion** and uses your existing SSH access to add the bastion's key
   to those accounts. That key can run commands as each account. Only
   use that automation with a trusted bastion and after verifying the
   list and what each alias resolves to on your computer.

   On a Linux bastion with systemd, stop any foreground `ephor serve`
   you started for testing: `init --remote` installs and starts a
   systemd user service. Then, **on your computer**, verify that a fresh
   SSH connection can run Ephor without an interactive prompt and
   connect the viewer:

   ```sh
   ssh -o BatchMode=yes -o ControlPath=none bastion ephor --version
   ephor init --remote bastion
   ephor watch
   ```

   Replace `bastion` with your SSH alias or `user@host`. `init --remote`
   writes a local `cli.yaml` with the remote address and API token.
3. **On the bastion:** confirm `systemctl --user status ephor` shows an
   active service. If installation couldn't enable `linger`, the service
   may stop when you log out or won't start at boot. After editing the
   config, use `systemctl --user restart ephor`. If the bastion has no
   systemd user manager, run `ephor serve` under a process manager there;
   `init --remote` cannot keep it running for you.
4. **Verify the move:** close the viewer, wait for a scheduled check, then open
   `ephor status` or `ephor watch` again. The bastion should have a newer
   measurement. Once it does, stop any `serve` still running on your own
   computer with **Ctrl+C** in its terminal so it doesn't run duplicate checks.

The default database is `~/.local/share/ephor/metrics.db` on macOS/Linux
or `%LOCALAPPDATA%\ephor\metrics.db` on Windows. XDG settings and
`storage.path` can change this. Moving only the YAML starts a new history
on the new collector; it does not transfer the SQLite database. Keep
`token` and `cli.yaml` private. `ephor service uninstall` stops and removes
the Linux service without deleting its config or database.

## 4. Add system metrics or another public entry

### Read Linux system metrics

First check SSH from the machine that runs `serve`, using the same account
that runs it:

```sh
ssh -o BatchMode=yes gateway-admin true
```

An SSH alias is a `Host` entry in that machine's SSH config. It can point
to a different address, use a custom SSH port or go through a jump host.
Use a dedicated, unprivileged login on a Linux node with Bash and system
tools such as `df` and `ss`. Ephor can read load, memory, disk, TCP listeners
and passive interface traffic. Preserve the public `host` and `endpoints`
and add the following to the `gateway` node:

```yaml
ssh: gateway-admin
probes:
  system:
    interval: 1m
thresholds:
  system.disk_percent:
    warn: 85
    critical: 95
```

Restart `serve` after changing the YAML, then use
`ephor check gateway --probe system`. If `serve` runs as a service, check
through that running collector: an SSH key unlocked in your terminal may
not be available to the service. No Ephor installation is needed on the
monitored machine, and a failed SSH login doesn't mean the public VPN
port is unreachable. To observe the Linux machine running `serve` itself,
use `local: true` instead of `ssh`. It reads Linux metrics only.

If you use `ephor setup-access gateway` to provision the bastion's key
from your computer, configure the node with an alias known on your
computer and verify the destination first. The helper does not copy
`ProxyJump` routes: it expects the bastion to reach that SSH destination
directly. If you need a more involved route, configure SSH from the
bastion yourself and use the alias in the collector's YAML.

### Check another public entry

Add it to the same node's `endpoints` map. For example, here are a
non-default TCP port, a public website behind a CDN, and a UDP entry
that Ephor will list without probing:

```yaml
endpoints:
  vpn: { tcp: 8443 }
  site: { https: "https://vpn.example.com/" }
  wireguard: { udp: 51820 }
```

`tcp` and `udp` use the node's `host`; `https` uses its own public URL.
Use a URL you intend to check publicly; Ephor sends the destination to the
external provider. The optional `ports` setting compares expected **local
TCP listeners on non-loopback addresses** against the system probe. It
does not choose the public endpoints or tell you what the firewall
allows. You can omit it.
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
| `ephor init --remote <ssh-host>` / `ephor setup-access [nodes...]` | Set up a trusted remote collector or give it its own SSH access for system checks. |

Run `ephor <command> --help` for options. Exit code `0` means the tool
returned an answer, even if that answer reports a monitored problem.
Exit code `2` means the command failed. For scripts, read the result in
`--json` rather than treating a monitored outage as a command failure.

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
