# Ephor

[Быстрый старт на русском](README.ru.md)

**Is your VPN entry point reachable from the countries where your users are?**

Ephor monitors self-hosted VPN nodes from the terminal. It reports what
external test points observed and, when you add SSH access, how the Linux
servers are doing. Leave the collector running overnight. In the morning,
`ephor watch` shows what's happening now, and its **Journal** shows what
happened while you were away.

For example, `RU 0/3 · DE 3/3` means three reporting points in Russia
couldn't connect, while three in Germany could. That's evidence of a
regional reachability problem. It doesn't tell you why the connections
failed or what every ISP in those countries can reach.

## What it can check

| What you want to know | What Ephor measures |
|---|---|
| Can clients reach the public entry point? | TCP connections to a host and port, or HTTPS responses from a public URL. External points operated by [check-host](https://check-host.net/about/api) perform the checks. No SSH access to the VPN node is needed. |
| How is the server doing? | Linux load, memory, disk, TCP listeners and passive interface traffic, over SSH or on the collector itself if it runs on that Linux node. Set thresholds if you want numeric metrics to raise incidents. |
| What changed while I was away? | The collector saves incidents, recovery observations and gaps in its own activity to SQLite. In `watch`, the Journal shows a timeline and a list for the last 24 hours, 7 days or 30 days. |

A successful TCP connection does **not** prove that the VPN handshake or
tunnel works. UDP entries, including AmneziaWG or WireGuard ports, can be
listed but are shown as **not measured**. The `TRAFFIC` column shows
measured interface traffic; it doesn't run a speed test.

## Install

Ephor needs **Node.js 24 or newer**. The npm package is called **`ephorate`**;
the command it installs is **`ephor`**. The npm package named `ephor`
belongs to a different project.

| Platform | Get Node.js | What to use |
|---|---|---|
| macOS | Install the macOS package from the [Node.js download page](https://nodejs.org/en/download). | Open Terminal or your usual terminal app. |
| Windows | Install Node.js with the Windows installer from the [Node.js download page](https://nodejs.org/en/download). | Open a new PowerShell tab in Windows Terminal. For SSH scenarios, check that `ssh -V` works; enable the Windows OpenSSH Client if it's missing. |
| Linux | Use a Linux install method from the [Node.js download page](https://nodejs.org/en/download). Some distro packages ship older Node versions. | Use your usual shell. `ephor service install` requires a systemd user manager. |

Open a new terminal and install the released package from npm. If npm
doesn't have a release yet, [build from source](#build-and-install-from-this-repository).

```sh
node --version
npm install --global ephorate
ephor --version
```

- If PowerShell blocks a `.ps1` launcher, use `npm.cmd`, `pnpm.cmd` and
  `ephor.cmd` in place of `npm`, `pnpm` and `ephor`.
- If npm reports a permission error installing globally on macOS/Linux,
  use a [user-owned npm installation](https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally).
- If `ephor` isn't found, reopen the terminal and check that npm's global
  command directory is on `PATH`. If you already have another `ephor`
  command, `type -a ephor` on macOS/Linux or `Get-Command ephor -All` in
  PowerShell shows what your shell would run.

### Build and install from this repository

Use this route to test unreleased changes or if there is no npm release
yet. It also requires Git and pnpm. The commands work in macOS/Linux
shells and Windows PowerShell.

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

## 1. Check one server from your computer

Create a config and a token for the local collector API:

```sh
ephor init
```

`init` prints the paths and keeps any existing files. Open the config in
your editor: by default it's `~/.config/ephor/config.yaml` on macOS/Linux
or `%APPDATA%\ephor\config.yaml` on Windows. The `token` file beside it is
a secret used by the CLI to talk to `serve`. Don't put it in your YAML
or commit it.

For a fresh setup, replace the template with this complete config:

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

Inspect the plan before sending a check:

```sh
ephor config explain gateway
```

This reads the collector YAML and prints the destination, schedule and
countries without contacting the node or the provider. Then run one check:

```sh
ephor check gateway --probe reachability
```

On a fresh local setup this runs once from your computer, without saving
history. If a collector is already running, `check` asks it to run the
probe and the collector records the result. If you've already configured
a remote SSH collector, the one-off check runs on that machine even
when its `serve` process is stopped.

| What you see | How to read it |
|---|---|
| `ok` | All selected points in every target country reported success. |
| `blocked`, e.g. RU `0/3`, DE `3/3` | All selected target points reported failure, and at least one control point connected. |
| `down`, e.g. RU `0/3`, DE `0/3` | All selected target and control points reported failure, with observations in every configured country. This doesn't establish that the machine itself is powered off. |
| `partial` | The target countries produced at least one success and one failure. |
| `unknown`, `no results` or `no provider points` | There isn't enough evidence for the corresponding conclusion. A check that never reported isn't a failed connection. |

If you see `RU 0/3 (3/4 reported)`, three points failed and a fourth
didn't report. Ephor doesn't count the fourth as a failure. You can also
see failures without control results, but you can't tell whether the
problem is regional.

## 2. Keep checking and read the Journal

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
`127.0.0.1:31556` by default. `watch` reads the API. Its update clock
shows when the viewer last heard from the collector; the age below a
measurement shows when the collector last measured it. Check that the
measurement age resets after a scheduled run without calling `check` again.

- **Close `watch`:** the collector keeps checking and writing history.
- **Stop `serve` or put its computer to sleep:** measurements stop. Put
  the collector on an always-on machine for continuous monitoring.
- **Change `config.yaml`:** restart `serve` to load the new settings.

In `watch`, press **Tab** for Journal, **Enter** to open a row, **p** to
change the period, or **n** to filter by node name. Press **i** from Nodes to
open unread incidents. A restored connection, missing results, and a
collector gap are different: the lower timeline track describes the
coverage of measurements, not whether the service was healthy.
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

1. **On the bastion:** install the same Ephor version, run `ephor init`,
   and put your inventory in its `config.yaml`. `ephor config explain`
   and `ephor check` on the bastion let you verify it before installing a
   service. The inventory and SQLite history belong on the collector.
2. **On the Linux bastion:** if you ran `ephor serve` manually, stop that
   process before running `ephor service install`. This starts a systemd
   user service. Check the `linger` line it prints: if linger couldn't be
   enabled, the service may stop at logout or fail to start on boot.
   `systemctl --user status ephor` shows the service state.
   After editing the config, run `systemctl --user restart ephor`.
   On systems without a systemd user manager, run `ephor serve` under
   your own process manager instead.
3. **On your computer:** verify the bastion's SSH host key before trusting
   it. Keep the API bound to loopback; the client opens an SSH tunnel.
   `init --remote` can populate an empty remote config, install or
   restart the user service, and writes a local `cli.yaml` with the
   remote address and API token.

   For the first setup, use the reachability-only config from step 1,
   with no `ssh` entries on the nodes. If the bastion has nodes with
   SSH configured, `init --remote` also takes the alias list **from the
   bastion** and uses your existing SSH access to add the bastion's key
   to those accounts. That key can run commands as each account. Only
   use that automation with a trusted bastion and after verifying the
   list and what each alias resolves to on your computer.

   Test that the bastion can run the same Ephor build without asking for
   a password or key passphrase, then connect:

   ```sh
   ssh -o BatchMode=yes bastion ephor --version
   ephor init --remote bastion
   ephor watch
   ```

   Replace `bastion` with your own SSH alias or `user@host`. A reachability-only
   inventory needs no SSH access from the bastion to the VPN nodes.
4. **Verify:** close the viewer, wait for a scheduled check, then open
   `ephor status` or `ephor watch` again. The bastion should have a newer
   measurement. The laptop does not need to stay on.

The default database is `~/.local/share/ephor/metrics.db` on macOS/Linux
or `%LOCALAPPDATA%\ephor\metrics.db` on Windows. XDG settings and
`storage.path` can change this. Moving only the YAML starts a new history
on the new collector; it does not transfer the SQLite database. Keep
`token` and `cli.yaml` private. `ephor service uninstall` stops and removes
the Linux service without deleting its config or database.

## 4. Add system metrics or another public entry

**System metrics:** first check SSH from the machine that runs `serve`,
using the same account that runs it:

```sh
ssh -o BatchMode=yes gateway-admin true
```

An SSH alias is a `Host` entry in that machine's SSH config. It can point
to a different address, use a custom SSH port or go through a jump host.
Use a dedicated, unprivileged login on a Linux node with Bash and system
tools such as `df` and `ss`. Preserve the public `host` and `endpoints`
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

The system probe reads the node over SSH; no Ephor installation is needed
on the monitored machine. A failed SSH login doesn't mean the public
VPN port is unreachable. Use `ephor check gateway --probe system` to
try just this probe. To observe the Linux machine running `serve` itself,
use `local: true` instead of `ssh`. The local system probe reads Linux
interfaces and tools, so don't use it to collect native macOS or Windows
metrics.

If you use `ephor setup-access gateway` to provision the bastion's key
from your computer, configure the node with an alias known on your
computer and verify the destination first. The helper does not copy
`ProxyJump` routes: it expects the bastion to reach that SSH destination
directly. If you need a more involved route, configure SSH from the
bastion yourself and use the alias in the collector's YAML.

**Another entry:** add it to the same node's `endpoints` map. For example,
here are a non-default TCP port, a public website behind a CDN, and a
UDP entry that Ephor will list without probing:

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

[Journal internals](docs/incident-journal.md) ·
[Collector API](docs/incident-journal-api.md) ·
[Development](AGENTS.md) · [MIT license](LICENSE)
