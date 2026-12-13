import { isLoopbackHostname } from "./client-config";
import { runOverSsh } from "./remote-command";
import { terminalText } from "./render/journal-text";
import { VERSION } from "./version";

/**
 * A line when ephor there is another version than this one: it works,
 * and here is how to bring the older one level. Nothing when they match.
 */
export function versionWarning(
  remote: string,
  there: string,
  here = VERSION,
): string | undefined {
  if (there === here) return undefined;
  const { where, command } = levelling(remote, there, here);
  return (
    `warning: ${terminalText(remote)} has ephor ${there}, this computer ephor ${here}. ` +
    `It works, but keep them the same; update it on ${where}:\n  ${command}`
  );
}

// What a collector says goes into a command to copy: a version only.
const VERSION_FORM = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** `undefined` for anything but a plain version: a name, not a command. */
export function versionIn(value: unknown): string | undefined {
  return typeof value === "string" && VERSION_FORM.test(value)
    ? value
    : undefined;
}

export interface CollectorAddress {
  /** The address used to distinguish local from remote collectors. */
  apiUrl?: string | undefined;
  /** The scheme, host and port shown in diagnostics. */
  displayApiUrl?: string | undefined;
  remote?: string | undefined;
}

/**
 * For a collector's answer: its ephor against this one. On this machine
 * the usual cause is an upgrade while `serve` kept running the old code.
 */
export function collectorVersionWarning(
  collector: CollectorAddress,
  answered: unknown,
  here = VERSION,
  // The same machine: its own way to restart a serve.
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const there = versionIn(answered);
  if (there === undefined || there === here) return undefined;

  const { remote, apiUrl, displayApiUrl = apiUrl } = collector;
  if (remote !== undefined) {
    // Installed but not restarted reads the old version: the restart too.
    const warning = versionWarning(remote, there, here);
    return compareVersions(there, here) < 0
      ? `${warning}\n${restartThereLine(remote)}`
      : warning;
  }
  if (apiUrl !== undefined && !isLoopback(apiUrl)) {
    return (
      `warning: the collector at ${displayApiUrl} runs ephor ${there}, this command ` +
      `ephor ${here}. It works, but keep them the same: ` +
      "install the newer version on the older side. If you update the collector, restart its serve."
    );
  }

  return compareVersions(there, here) < 0
    ? `warning: the ephor serve here runs ephor ${there}, this command ephor ` +
        `${here}: restart it to run this one:\n${restartHereLine(platform)}`
    : `warning: the ephor serve here runs ephor ${there}, this command ephor ` +
        `${here}, an older install:\n  npm i -g ephorate@${there}`;
}

/**
 * For a collector whose answer this client cannot use: which side to
 * update and how. `version` as the collector said it, when it did.
 */
export function incompatibleCollectorText(
  collector: CollectorAddress,
  version: string | undefined,
  here = VERSION,
  platform: NodeJS.Platform = process.platform,
): string {
  const { remote, apiUrl, displayApiUrl = apiUrl } = collector;
  if (remote !== undefined) {
    return `${incompatibilityText(remote, version, here)}\n${restartThereLine(remote)}`;
  }

  const who =
    apiUrl !== undefined && !isLoopback(apiUrl)
      ? `The collector at ${displayApiUrl}`
      : "The ephor serve here";
  if (version !== undefined && compareVersions(version, here) > 0) {
    return (
      `${who} runs ephor ${version}, this command ephor ${here}. Update ` +
      `this computer:\n  npm i -g ephorate@${version}`
    );
  }

  // Unknown or equal reads as older: such an answer came from older code.
  const runs =
    version === undefined
      ? "an ephor older than this command"
      : version === here
        ? `ephor ${version} as this command does, but an older build`
        : `ephor ${version}, older than this command's ${here}`;
  return apiUrl !== undefined && !isLoopback(apiUrl)
    ? `${who} runs ${runs}. Update it there and restart its serve:\n  npm i -g ephorate@${here}`
    : `${who} runs ${runs}. Restart it onto the ephor installed here:\n${restartHereLine(platform)}`;
}

/** A serve on this machine, restarted onto the ephor installed now. */
export function restartHereLine(
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === "linux"
    ? "  systemctl --user restart ephor\n  Or stop it and run `ephor serve` again."
    : "  stop it (Ctrl-C in its tab) and run `ephor serve` again";
}

/** Installed but not restarted, a serve there runs the old code. */
export function restartThereLine(remote: string): string {
  const ssh = sshCommandForHint(remote);
  if (ssh === undefined) {
    return "  log in over SSH and run `systemctl --user restart ephor` if it runs as a service";
  }
  return `  If it runs as a service, restart it:\n  ${ssh} systemctl --user restart ephor`;
}

/**
 * For an ephor there that does not do what this one asks of it: both
 * versions, and the one command that brings the older one level.
 */
export async function olderEphorMessage(
  remote: string,
  ssh?: string | undefined,
  /** Already read from it (`api-access`): no second trip over ssh. */
  known?: string | undefined,
): Promise<string> {
  if (known !== undefined) return incompatibilityText(remote, known);

  const asked = await runOverSsh({
    remote,
    command: "ephor --version",
    timeoutMs: 30_000,
    ssh,
  });
  if (asked.outputLimit) return asked.stderr;
  const there = versionIn(asked.stdout.trim().split("\n").at(-1)?.trim());
  return incompatibilityText(remote, there);
}

export function incompatibilityText(
  remote: string,
  there: string | undefined,
  here = VERSION,
): string {
  const remoteText = terminalText(remote);
  if (there === here) {
    return (
      `${remoteText} has ephor ${there} as this computer does, yet a different ` +
      `build. Install this computer's build on ${remoteText}, then run this again`
    );
  }
  // A link lost or a timeout reads no version too: no claim which is older.
  const has =
    there === undefined
      ? `The version of ephor on ${remoteText} could not be read; this computer has ephor ${here}`
      : `${remoteText} has ephor ${there}, this computer ephor ${here}`;
  const { where, command } = levelling(remote, there ?? "0.0.0", here);
  return `${has}. Update it on ${where}, then run this again:\n  ${command}`;
}

/** The older one is updated, to the newer one's version. */
function levelling(
  remote: string,
  there: string,
  here: string,
): { where: string; command: string } {
  if (compareVersions(there, here) > 0) {
    return {
      where: "this computer",
      command: `npm i -g ephorate@${there}`,
    };
  }
  // npm sits beside the node that runs ephor there.
  const ssh = sshCommandForHint(remote);
  return {
    where: terminalText(remote),
    command:
      ssh !== undefined
        ? `${ssh} npm i -g ephorate@${here}`
        : `log in over SSH and run \`npm i -g ephorate@${here}\` there`,
  };
}

// The same literal word in POSIX shells, PowerShell and cmd. Use prose
// for destinations that would need shell-specific quoting.
function sshCommandForHint(remote: string): string | undefined {
  return /^[a-z0-9_.+][a-z0-9_.+:/@-]*$/i.test(remote)
    ? `ssh -- ${remote}`
    : undefined;
}

function isLoopback(apiUrl: string): boolean {
  try {
    return isLoopbackHostname(new URL(apiUrl).hostname);
  } catch {
    return false;
  }
}

/**
 * By major, minor and patch; on a tie, as semver: no suffix is newer than
 * one (1.0.0 > 1.0.0-rc.1), two suffixes by their numbers (rc.10 > rc.9).
 */
function compareVersions(left: string, right: string): number {
  const parts = (version: string) => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?/.exec(version);
    return {
      numbers: (match?.slice(1, 4) ?? []).map(Number),
      suffix: match?.[4],
    };
  };
  const [a, b] = [parts(left), parts(right)];

  for (let part = 0; part < 3; part += 1) {
    const difference = (a.numbers[part] ?? 0) - (b.numbers[part] ?? 0);
    if (difference !== 0) return difference;
  }
  if (a.suffix === b.suffix) return 0;
  if (a.suffix === undefined) return 1;
  if (b.suffix === undefined) return -1;
  return a.suffix.localeCompare(b.suffix, "en", { numeric: true });
}
