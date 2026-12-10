import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { quoteForShell, type SshDestination } from "./remote-command";

// Under the collector's ~/.ssh: it and one Include line are all there is
// to remove there; the nodes keep a line in authorized_keys each.
const DIRECTORY = "ephor";
const KEY = `~/.ssh/${DIRECTORY}/id_ed25519`;
const INCLUDE_LINE = `Include ${DIRECTORY}/*.conf`;

/** The node script's exit when no host key can be read: nothing let in. */
export const NO_HOST_KEY_EXIT = 3;

// The probes run a command; nothing else is the collector's to do there.
const KEY_OPTIONS =
  "no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-pty";

const PUBLIC_KEY = /^(ssh-ed25519) ([A-Za-z0-9+/]+={0,2})(?: .*)?$/;
const HOST_KEY = /^((?:ssh|ecdsa|sk)-[a-z0-9@.-]+) ([A-Za-z0-9+/]+={0,2})/;
const VERIFY_MARK = "ephor-verify";
const AUTHORIZE_MARK = "ephor-authorize";

/** A name for a file and a Host line alike: no path, no pattern. */
export const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const REQUIRE_INCLUDE = [
  "requireInclude() {",
  '  if [ ! -f "$config" ] || [ ! -r "$config" ]; then',
  '    echo "cannot read $config as a regular file" >&2',
  "    return 1",
  "  fi",
  `  if ! awk -v include=${quoteForShell(`${DIRECTORY}/*.conf`)} '
    NF == 0 || $1 ~ /^#/ { next }
    { found = (NF == 2 && tolower($1) == "include" && $2 == include); exit }
    END { exit !found }
    ' "$config"; then`,
  `    echo "add '${INCLUDE_LINE}' before other directives in $config on the collector, then retry" >&2`,
  "    return 1",
  "  fi",
  "}",
];

/** Prepares the collector's SSH config and prints its public key. */
export const KEY_SCRIPT = [
  "set -e",
  'sshDir="$HOME/.ssh"',
  'config="$sshDir/config"',
  `dir="$HOME/.ssh/${DIRECTORY}"`,
  "umask 077",
  'if [ ! -e "$config" ] && [ ! -L "$config" ]; then (',
  '  mkdir -p "$sshDir"',
  '  candidate=$(mktemp -d "$sshDir/.ephor-include.XXXXXXXX")',
  `  trap 'rm -f -- "$candidate/config"; rmdir -- "$candidate"' 0`,
  "  trap 'exit 1' HUP INT TERM",
  `  printf '%s\\n' ${quoteForShell(INCLUDE_LINE)} > "$candidate/config"`,
  // Linking into the parent uses the staged basename, even if a directory
  // has appeared at the config path.
  '  if ! ln "$candidate/config" "$sshDir"; then',
  '    echo "could not create $config without replacing it; check the file and retry" >&2',
  "    exit 1",
  "  fi",
  "); fi",
  ...REQUIRE_INCLUDE,
  "requireInclude",
  'mkdir -p "$dir"',
  'chmod 700 "$sshDir" "$dir"',
  'if [ ! -f "$dir/id_ed25519" ]; then',
  '  ssh-keygen -q -t ed25519 -N "" -C "ephor@$(hostname)" -f "$dir/id_ed25519"',
  "fi",
  'cat "$dir/id_ed25519.pub"',
].join("\n");

export interface PublicKey {
  type: string;
  body: string;
}

/** The last line that is an ed25519 public key: a login banner may come first. */
export function publicKeyIn(stdout: string): PublicKey | undefined {
  for (const line of stdout.trim().split("\n").reverse()) {
    const match = PUBLIC_KEY.exec(line.trim());
    if (match?.[1] !== undefined && match[2] !== undefined) {
      return { type: match[1], body: match[2] };
    }
  }
  return undefined;
}

/**
 * Reports whether the key was added, along with the node's host keys.
 */
export function authorizeScript(
  key: PublicKey,
  comment: string,
  hostKeys = "/etc/ssh/ssh_host_*_key.pub",
): string {
  const line = `${KEY_OPTIONS} ${key.type} ${key.body} ${comment}`;

  return [
    "set -e",
    `keys=$(cat ${hostKeys} 2>/dev/null) || true`,
    `if [ -z "$keys" ]; then exit ${NO_HOST_KEY_EXIT}; fi`,
    'mkdir -p "$HOME/.ssh"',
    'chmod 700 "$HOME/.ssh"',
    'file="$HOME/.ssh/authorized_keys"',
    'touch "$file"',
    'chmod 600 "$file"',
    // The optional first field may contain quoted spaces. Ignore comments
    // after the key: a matching string there does not grant access.
    `if awk -v type=${quoteForShell(key.type)} -v body=${quoteForShell(key.body)} '
      { sub(/\\r$/, "") }
      /^[[:space:]]*#/ { next }
      $1 == type && $2 == body { found = 1; exit }
      {
        sub(/^[[:space:]]*([^"[:space:]]|"([^"\\\\]|\\\\.)*")+[[:space:]]+/, "")
        if ($1 == type && $2 == body) { found = 1; exit }
      }
      END { if (!found) exit 3 }
    ' "$file"; then`,
    "  authorization=present",
    "else",
    '  [ "$?" -eq 3 ] || exit 1',
    '  if [ -s "$file" ] && [ -n "$(tail -c 1 "$file")" ]; then echo >> "$file"; fi',
    `  printf '%s\\n' ${quoteForShell(line)} >> "$file"`,
    "  authorization=added",
    "fi",
    `printf '${AUTHORIZE_MARK} %s\\n' "$authorization"`,
    `printf '%s\\n' "$keys"`,
  ].join("\n");
}

export function authorizationIn(
  stdout: string,
): "added" | "present" | undefined {
  const marker = stdout
    .split("\n")
    .findLast((line) => line.startsWith(`${AUTHORIZE_MARK} `));
  if (marker === `${AUTHORIZE_MARK} added`) return "added";
  if (marker === `${AUTHORIZE_MARK} present`) return "present";
  return undefined;
}

export function hostKeysIn(stdout: string): string[] {
  return stdout
    .split("\n")
    .map((line) => HOST_KEY.exec(line.trim()))
    .filter((match) => match !== null)
    .map((match) => `${match[1]} ${match[2]}`);
}

/** From `ssh -G <alias>`: where this machine's ssh goes for the alias. */
export function destinationIn(
  sshG: string,
): (SshDestination & { route: string | undefined }) | undefined {
  const values = new Map<string, string>();
  for (const line of sshG.split("\n")) {
    const [key, ...rest] = line.trim().split(" ");
    if (key !== undefined && !values.has(key)) values.set(key, rest.join(" "));
  }

  const hostname = values.get("hostname");
  const port = Number(values.get("port"));
  const user = values.get("user");
  if (
    !hostname ||
    (!ALIAS.test(hostname) &&
      !(isIP(hostname) === 6 && !hostname.includes("%"))) ||
    !user ||
    !/^[a-z0-9_][a-z0-9_.-]*$/i.test(user) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    return undefined;

  const route = [values.get("proxyjump"), values.get("proxycommand")]
    .filter((value) => value && value !== "none")
    .join("\n");
  return { hostname, port, user, route: route || undefined };
}

export interface NodeAccess {
  alias: string;
  destination: SshDestination;
  hostKeys: string[];
}

/** One node's Host block: straight there, with the collector's own key. */
function hostBlock(access: NodeAccess, hostsFile: string): string {
  const { alias, destination } = access;

  return [
    "# Written by `ephor setup-access`; rewritten on each run.",
    `Host ${alias}`,
    `  HostName ${destination.hostname}`,
    `  Port ${destination.port}`,
    `  User ${destination.user}`,
    `  IdentityFile ${KEY}`,
    "  IdentitiesOnly yes",
    `  UserKnownHostsFile ~/.ssh/${DIRECTORY}/${hostsFile}`,
    "  UpdateHostKeys no",
    "  CheckHostIP no",
    "",
  ].join("\n");
}

/** As ssh looks a host up: `[host]:port` off port 22. */
function knownHosts(access: NodeAccess): string {
  const { hostname, port } = access.destination;
  const host = port === 22 ? hostname : `[${hostname}]:${port}`;

  return access.hostKeys.map((key) => `${host} ${key}\n`).join("");
}

/**
 * Each node's files go in place only once the collector logs in with them
 * (ssh -F on the new ones, in parallel): a failed node keeps what it had.
 * The Include must still be in place when publishing verified profiles.
 */
export function installScript(nodes: readonly NodeAccess[]): string {
  const writes = nodes.flatMap((access) => {
    const hosts = knownHosts(access);
    // Publishing the profile switches to a new snapshot without changing
    // the keys used by the old profile or one already opened by ssh.
    const digest = createHash("sha256").update(hosts).digest("hex");
    const hostsFile = `hosts-${digest}.known_hosts`;
    return [
      `printf '%s' ${quoteForShell(hostBlock(access, hostsFile))} > "$staging/${access.alias}.conf"`,
      `printf '%s' ${quoteForShell(hosts)} > "$staging/${access.alias}.known_hosts"`,
      `printf '%s' ${quoteForShell(hostsFile)} > "$staging/${access.alias}.hosts-file"`,
    ];
  });
  const aliases = nodes.map((access) => quoteForShell(access.alias)).join(" ");

  return [
    "set -e",
    `dir="$HOME/.ssh/${DIRECTORY}"`,
    'config="$HOME/.ssh/config"',
    "umask 077",
    'lock="$dir/.setup.lock"',
    'if [ -L "$lock" ] || { [ -e "$lock" ] && [ ! -f "$lock" ]; }; then',
    '  echo "invalid setup lock file: $lock" >&2',
    "  exit 1",
    "fi",
    // The shell holds this lock across profile publication.
    // The OS releases it on exit, even if a cleanup trap cannot run.
    'exec 9>>"$lock"',
    'cannotLock() { echo "cannot lock $config: another setup may be updating it" >&2; exit 1; }',
    "if command -v flock >/dev/null 2>&1; then",
    "  flock -n 9 || cannotLock",
    "elif command -v lockf >/dev/null 2>&1; then",
    "  lockf -s -t 0 9 || cannotLock",
    "else",
    '  echo "setup-access needs flock or lockf on the collector; configure SSH access manually" >&2',
    "  exit 1",
    "fi",
    ...REQUIRE_INCLUDE,
    "requireInclude",
    'staging=$(mktemp -d "$dir/.setup.XXXXXXXX")',
    `trap 'rm -f -- "$staging/"*; rmdir -- "$staging"' 0`,
    "trap 'exit 1' HUP INT TERM",
    ...writes,
    "publish() {",
    '  if [ -e "$hosts" ]; then',
    '    cmp -s "$staging/$1.known_hosts" "$hosts" || return 1',
    "  else",
    '    mv -f "$staging/$1.known_hosts" "$hosts" || return 1',
    "  fi",
    '  mv -f "$staging/$1.conf" "$profile"',
    "}",
    "verify() {",
    '  said=$(ssh -F "$staging/$1.conf" -o UserKnownHostsFile="$staging/$1.known_hosts" \\',
    '    -o BatchMode=yes -o ForwardAgent=no -o ConnectTimeout=10 -- "$1" true 2>&1 < /dev/null)',
    "  code=$?",
    '  if [ "$code" -eq 0 ]; then',
    '    hosts="$dir/$(cat "$staging/$1.hosts-file")"',
    '    profile="$dir/$1.conf"',
    "    if ! includeError=$(requireInclude 2>&1); then",
    "      code=1",
    '      said="login succeeded, but the SSH config is not ready: $includeError"',
    '    elif [ -L "$hosts" ] || [ -L "$profile" ] ||',
    '      { [ -e "$hosts" ] && [ ! -f "$hosts" ]; } ||',
    '      { [ -e "$profile" ] && [ ! -f "$profile" ]; }; then',
    "      code=1",
    '      said="login succeeded, but an SSH file destination is not a regular file"',
    '    elif ! publish "$1"; then',
    "      code=1",
    '      said="login succeeded, but publishing the SSH files failed"',
    "    fi",
    "  fi",
    `  printf '${VERIFY_MARK} %s %s %s\\n' "$1" "$code" "$(printf '%s' "$said" | tail -n 1)" > "$staging/$1.verified"`,
    "}",
    "set +e",
    `for alias in ${aliases}; do verify "$alias" & done`,
    "wait",
    "set -e",
    `for alias in ${aliases}; do`,
    '  cat "$staging/$alias.verified" 2>/dev/null || true',
    "done",
  ].join("\n");
}

export interface Verified {
  alias: string;
  code: number;
  said: string;
}

export function verifiedIn(stdout: string): Verified[] {
  const results = new Map<string, Verified | undefined>();
  // A dropped SSH stream may end in the middle of the last record.
  for (const line of stdout.split("\n").slice(0, -1)) {
    const [marker, alias] = line.trimStart().split(/\s+/, 2);
    if (marker !== VERIFY_MARK || alias === undefined || !ALIAS.test(alias))
      continue;
    const prefix = `${VERIFY_MARK} ${alias} `;
    const [, code, said = ""] = line.startsWith(prefix)
      ? (/^(\d{1,3})(?: (.*))?$/.exec(line.slice(prefix.length)) ?? [])
      : [];
    results.set(
      alias,
      code !== undefined && Number(code) <= 255 && !results.has(alias)
        ? { alias, code: Number(code), said }
        : undefined,
    );
  }
  return [...results.values()].filter((result) => result !== undefined);
}
