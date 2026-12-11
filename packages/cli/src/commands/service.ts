import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { endianness, homedir, userInfo } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { UsageError } from "../exit-code";
import { terminalText } from "../render/journal-text";
import { posixShellWord } from "../shell-hints";
import { findToken, tokenPath } from "../token";
import { accepts, INCOMPATIBLE_API_BIND, tunnelAcceptsBind } from "../tunnel";
import {
  apiBindIn,
  apiPortIn,
  contentHashOf,
  type ServiceApiStatus,
} from "./api-access";

interface ServiceOptions {
  configPath: string;
  /** The node running this and ephor's own script: what systemd starts. */
  nodePath: string;
  scriptPath: string;
  print: (line: string) => void;
}

const SERVICE = "ephor.service";
const MARK = "# Written by `ephor service install`; rewritten when run again.";
const START_WAIT_MS = 15_000;

/** Attest the running service over SSH before a client sends its token. */
export async function verifyServiceApi(
  configPath: string,
  port: number,
  token: string | null,
): Promise<ServiceApiStatus> {
  const bind = apiBindIn(configPath);
  if (!(await tunnelAcceptsBind(bind))) return "bind-incompatible";
  if (process.platform !== "linux") return "service-unverified";
  try {
    const pid = await serviceMainPid();
    if (pid === undefined) return "service-unverified";
    if (pid === "0") {
      return (await apiListenerStatus(port, bind)) === "occupied"
        ? "listener-occupied"
        : "service-unverified";
    }

    const processDirectory = `/proc/${pid}`;
    const argv = readFileSync(`${processDirectory}/cmdline`, "utf8").split(
      "\0",
    );
    const [, script, command, end] = argv;
    if (command !== "serve" || end !== "" || argv.length !== 4)
      return "service-unverified";
    const environment = serviceEnvironment(processDirectory);
    if (
      !matchesServiceConfig(processDirectory, environment, resolve(configPath))
    )
      return "config-conflict";
    // Drop-ins can give the service a different view of the same file.
    const serviceToken = findToken({
      configPath: join(processDirectory, "root", resolve(configPath)),
      environment: { EPHOR_TOKEN: environment.get("EPHOR_TOKEN") },
    });
    if (token === null || token !== serviceToken?.token)
      return "token-conflict";
    const listener = await apiListenerStatus(port, bind, processDirectory);
    if (listener === "occupied") return "listener-occupied";
    // Detect conflicts even when a service still runs an older Node/Ephor.
    const scriptPath = process.argv[1];
    if (
      scriptPath === undefined ||
      script !== realpathSync(scriptPath) ||
      readlinkSync(`${processDirectory}/exe`) !== realpathSync(process.execPath)
    )
      return "service-unverified";
    return listener === "owned" ? "verified" : "listener-unverified";
  } catch {
    return "service-unverified";
  }
}

export async function apiListenerStatus(
  port: number,
  bind: string,
  processDirectory?: string,
): Promise<"free" | "owned" | "occupied"> {
  if (await accepts(port)) {
    try {
      if (
        processDirectory !== undefined &&
        readlinkSync(`${processDirectory}/ns/net`) ===
          readlinkSync("/proc/self/ns/net") &&
        ownsApiListener(processDirectory, port, bind)
      ) {
        return "owned";
      }
    } catch {
      // A reachable listener whose ownership cannot be read is occupied.
    }
    return "occupied";
  }

  // A wildcard bind can conflict with a listener on another interface.
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.destroy());
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") resolve("occupied");
      else
        reject(
          new UsageError(
            `cannot check API port ${port} on ${bind}: ${error.message}`,
          ),
        );
    });
    server.listen({ host: bind, port, exclusive: true }, () => {
      server.close((error) => {
        if (error) reject(error);
        else resolve("free");
      });
    });
  });
}

async function serviceMainPid(): Promise<string | undefined> {
  const result = await systemctl(
    "show",
    SERVICE,
    "--property=MainPID",
    "--value",
  );
  const pid = result.stdout.trim();
  return result.code === 0 && /^(?:0|[1-9]\d*)$/.test(pid) ? pid : undefined;
}

function serviceEnvironment(processDirectory: string): ManagerEnvironment {
  return parseEnvironment(
    readFileSync(`${processDirectory}/environ`, "utf8").split("\0"),
  );
}

function matchesServiceConfig(
  processDirectory: string,
  environment: ManagerEnvironment,
  configPath: string,
): boolean {
  const hash = contentHashOf(configPath);
  return (
    environment.get("EPHOR_CONFIG") === configPath &&
    hash !== null &&
    contentHashOf(join(processDirectory, "root", configPath)) === hash
  );
}

// /proc/PID/net reports the network namespace. An inode in the process's
// own fd directory ties a listening socket to this process.
export function ownsApiListener(
  processDirectory: string,
  port: number,
  bind = "127.0.0.1",
): boolean {
  const portHex = port.toString(16).padStart(4, "0").toUpperCase();
  // Linux prints each 32-bit address word in native byte order.
  const littleEndian = endianness() === "LE";
  const addresses = new Set([
    `${littleEndian ? "0100007F" : "7F000001"}:${portHex}`,
    `00000000:${portHex}`,
    `00000000000000000000000000000000:${portHex}`,
    `${littleEndian ? "0000000000000000FFFF00000100007F" : "00000000000000000000FFFF7F000001"}:${portHex}`,
  ]);
  const listeners = ["tcp", "tcp6"].flatMap((table) => {
    const path = `${processDirectory}/net/${table}`;
    if (table === "tcp6" && !existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .split("\n")
      .flatMap((line) => {
        const [, address, , state, , , , , , inode] = line.trim().split(/\s+/);
        // A rebind can cover more addresses than the old loopback socket.
        // Only assume that stopping this process frees the wider binding
        // if there are no other listeners on the shared port.
        const couldConflict =
          address !== undefined &&
          (bind === "127.0.0.1"
            ? addresses.has(address)
            : address.endsWith(`:${portHex}`));
        return couldConflict && state === "0A" && inode !== undefined
          ? [inode]
          : [];
      });
  });
  if (listeners.length === 0) return false;
  const descriptors = new Set(
    readdirSync(`${processDirectory}/fd`).flatMap((fd) => {
      try {
        return [readlinkSync(`${processDirectory}/fd/${fd}`)];
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          error.code === "ENOENT"
        )
          return [];
        throw error;
      }
    }),
  );
  return listeners.every((inode) => descriptors.has(`socket:[${inode}]`));
}

/**
 * `serve` as a user service: started at boot and after a crash, with no
 * root. A config error (exit 2) is not retried: it would fail every 10 s.
 * Its log goes to a file: measured on Debian 12, a user's services log
 * into the system journal, which only root and `adm` can read.
 */
export function unitText(options: {
  nodePath: string;
  scriptPath: string;
  configPath: string;
  logPath: string;
}): string {
  return [
    MARK,
    "[Unit]",
    "Description=ephor collector (ephor serve)",
    "",
    "[Service]",
    `ExecStart=${quoteForCommand(options.nodePath)} ${quoteForCommand(options.scriptPath)} serve`,
    `Environment=${quoteForUnit(`EPHOR_CONFIG=${options.configPath}`)}`,
    "Restart=on-failure",
    "RestartSec=10",
    "RestartPreventExitStatus=2",
    `StandardOutput=append:${options.logPath.replaceAll("%", "%%")}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

// `%` is a specifier in every line. Measured: `Environment=` keeps `$`
// as written, `ExecStart=` reads it as a variable, so only there doubled.
function quoteForUnit(text: string): string {
  const escaped = text
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("%", "%%");
  return `"${escaped}"`;
}

function quoteForCommand(text: string): string {
  return quoteForUnit(text).replaceAll("$", "$$$$");
}

/** The user manager's own environment: a `.bashrc` export is not in it. */
type ManagerEnvironment = ReadonlyMap<string, string>;

function unitPath(manager: ManagerEnvironment): string {
  const configHome =
    manager.get("XDG_CONFIG_HOME") || posix.join(homedir(), ".config");
  return posix.join(configHome, "systemd/user", SERVICE);
}

function logPath(manager: ManagerEnvironment): string {
  const stateHome =
    manager.get("XDG_STATE_HOME") || posix.join(homedir(), ".local/state");
  return posix.join(stateHome, "ephor/serve.log");
}

export async function runServiceInstall(
  options: ServiceOptions,
): Promise<void> {
  const { print } = options;
  const manager = await requireSystemd();
  // The service starts in the home directory: a relative path would move.
  const configPath = resolve(options.configPath);

  // npx's cache is cleared at will, and the service would fail every 10 s.
  if (options.scriptPath.includes("/_npx/")) {
    throw new UsageError(
      "this ephor runs from npx's cache, which can vanish under the " +
        "service: `npm i -g ephorate`, then `ephor service install`",
    );
  }

  if (!existsSync(configPath)) {
    throw new UsageError(
      `no config at ${configPath}: run \`ephor init\` here first`,
    );
  }
  // The service has no shell: an EPHOR_TOKEN exported here never reaches it.
  const token = tokenPath(configPath);
  if (!existsSync(token)) {
    throw new UsageError(
      `no token file at ${token}, and the service cannot see EPHOR_TOKEN: ` +
        "run `ephor init` here to write one",
    );
  }

  const path = unitPath(manager);
  refuseForeign(path);

  const configHash = contentHashOf(configPath);
  if (configHash === null) throw new UsageError(`cannot read ${configPath}`);
  const port = apiPortIn(configPath);
  const bind = apiBindIn(configPath);
  if (!(await tunnelAcceptsBind(bind)))
    throw new UsageError(INCOMPATIBLE_API_BIND);
  const wasActive = (await systemctl("is-active", SERVICE)).stdout.trim();
  let processDirectory: string | undefined;
  if (
    ["active", "activating", "reloading", "deactivating"].includes(wasActive)
  ) {
    const pid = await serviceMainPid();
    if (pid !== undefined && pid !== "0") processDirectory = `/proc/${pid}`;
    let hasSameConfig = false;
    try {
      if (processDirectory !== undefined) {
        const argv = readFileSync(`${processDirectory}/cmdline`, "utf8").split(
          "\0",
        );
        hasSameConfig =
          argv.length === 4 &&
          argv[2] === "serve" &&
          argv[3] === "" &&
          matchesServiceConfig(
            processDirectory,
            serviceEnvironment(processDirectory),
            configPath,
          );
      }
    } catch {
      // Do not replace an active service when its config cannot be read.
    }
    if (!hasSameConfig) {
      throw new UsageError(
        "the active ephor.service uses a different or unknown EPHOR_CONFIG: use its config or stop it before reinstalling",
      );
    }
  }
  if ((await apiListenerStatus(port, bind, processDirectory)) === "occupied") {
    throw new UsageError(
      `API port ${port} on ${bind} is already occupied by another or unverified listener; ` +
        "free it before installing or restarting ephor.service",
    );
  }

  // `append:` takes the rest of the line as the path: no quoting there.
  const log = logPath(manager);
  if (/\s/.test(log)) {
    throw new UsageError(
      `the service's log would be ${log}: systemd takes no whitespace in that path`,
    );
  }
  mkdirSync(dirname(log), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(path), { recursive: true });
  requireUnchangedConfig(configPath, configHash);
  writeFileSync(path, unitText({ ...options, configPath, logPath: log }), {
    mode: 0o644,
  });

  for (const step of [
    ["daemon-reload"],
    ["enable", SERVICE],
    ["restart", SERVICE],
  ]) {
    if (step[0] === "restart") requireUnchangedConfig(configPath, configHash);
    const result = await systemctl(...step);
    if (result.code !== 0) {
      throw new UsageError(
        `systemctl --user ${step.join(" ")} failed: ${result.stderr.trim()}`,
      );
    }
  }

  if (!(await isServing(port))) {
    const lines = existsSync(log)
      ? readFileSync(log, "utf8").trimEnd().split("\n").slice(-15)
      : [];
    for (const line of lines) print(`  ${line}`);
    throw new UsageError(
      `${SERVICE} did not start: the last lines of ${log} are above`,
    );
  }

  print(`${path}: written`);
  print(
    `ephor serve runs as a service, API on 127.0.0.1:${port}; restarted ` +
      "after a crash, started on boot",
  );
  print(await lingerLine());
  print("");
  const logWord = posixShellWord(log);
  print(
    logWord === undefined
      ? "  its log            open serve.log in the Ephor state directory"
      : `  to follow its log in a POSIX shell:\n    tail -f -- ${logWord}`,
  );
  print("  after an upgrade, restart:\n    systemctl --user restart ephor");
  print("  to stop it until the next boot:\n    systemctl --user stop ephor");
  print("  to remove it:\n    ephor service uninstall");
}

function requireUnchangedConfig(configPath: string, hash: string): void {
  if (contentHashOf(configPath) !== hash)
    throw new UsageError(
      `${configPath} changed during service setup; retry with the intended config`,
    );
}

export async function runServiceUninstall(
  options: Pick<ServiceOptions, "print">,
): Promise<void> {
  const { print } = options;
  const manager = await requireSystemd();

  const path = unitPath(manager);
  if (!existsSync(path)) {
    print(`no ${path}: no ephor service here, nothing to remove`);
    return;
  }
  refuseForeign(path);

  const disabled = await systemctl("disable", "--now", SERVICE);
  if (disabled.code !== 0) {
    throw new UsageError(
      `systemctl --user disable --now ${SERVICE} failed, nothing removed: ` +
        disabled.stderr.trim(),
    );
  }
  rmSync(path);
  await systemctl("daemon-reload");
  // A unit that ended failed stays listed after its file is gone.
  await systemctl("reset-failed", SERVICE);

  print(`${SERVICE} stopped and removed; its log stays: ${logPath(manager)}`);
  print(
    "linger is left as it is: `loginctl disable-linger` if nothing else of " +
      "yours needs to run while you are logged out",
  );
}

async function requireSystemd(): Promise<ManagerEnvironment> {
  if (process.platform !== "linux") {
    throw new UsageError(
      "`ephor service` needs systemd, which is Linux's: here keep " +
        "`ephor serve` running another way (a terminal tab, a container)",
    );
  }
  const result = await systemctl("show-environment");
  if (result.code !== 0) {
    throw new UsageError(
      `no systemd user manager for ${userInfo().username} here: ${
        result.stderr.trim() || `exit code ${result.code}`
      }`,
    );
  }

  return parseEnvironment(result.stdout.split("\n"));
}

function parseEnvironment(entries: string[]): ManagerEnvironment {
  return new Map(
    entries
      .filter((line) => line.includes("="))
      .map((line) => {
        const at = line.indexOf("=");
        return [line.slice(0, at), line.slice(at + 1)] as const;
      }),
  );
}

function refuseForeign(path: string): void {
  if (existsSync(path) && !readFileSync(path, "utf8").startsWith(MARK)) {
    throw new UsageError(
      `${path} is not one ephor wrote: move it away to let ephor write its own`,
    );
  }
}

// Running is not serving: a bad config exits after a second or two. A
// crash shows as a restart: measured, `restart` zeroes NRestarts.
async function isServing(port: number): Promise<boolean> {
  const deadline = Date.now() + START_WAIT_MS;
  while (Date.now() < deadline) {
    const state = (await systemctl("is-active", SERVICE)).stdout.trim();
    if (state === "failed" || state === "inactive") return false;
    const restarts = await systemctl(
      "show",
      SERVICE,
      "--property",
      "NRestarts",
      "--value",
    );
    if (Number(restarts.stdout.trim()) > 0) return false;
    if (state === "active" && (await accepts(port))) return true;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

// Without linger a user's services stop with their last login and do not
// start on boot. Debian's polkit lets a user turn it on for themselves.
async function lingerLine(): Promise<string> {
  const user = userInfo().username;
  const shown = await run("loginctl", [
    "show-user",
    user,
    "--property",
    "Linger",
    "--value",
  ]);
  if (shown.stdout.trim() === "yes") return "linger: already on";

  const enabled = await run("loginctl", ["enable-linger", user]);
  if (enabled.code === 0) {
    return "linger: on, so it runs while you are logged out and starts on boot";
  }
  return (
    `linger is off and could not be turned on (${terminalText(enabled.stderr.trim())}): ` +
    `the service stops when you log out. Ask an admin to enable lingering for ${terminalText(user)}.`
  );
}

function systemctl(...args: string[]) {
  return run("systemctl", ["--user", ...args]);
}

function run(
  command: string,
  args: readonly string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(command, args, (error, stdout, stderr) => {
      const code =
        error === null ? 0 : typeof error.code === "number" ? error.code : 127;
      resolve({ code, stdout, stderr: stderr || (error?.message ?? "") });
    });
  });
}
