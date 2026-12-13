import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

// This stand-in records intended writes without executing any SSH commands.
const [directory, ...args] = process.argv.slice(2);
const target = args[args.indexOf("--") + 1];
const command = args[args.indexOf("--") + 2];
const fixture = JSON.parse(
  readFileSync(join(directory, "fixture.json"), "utf8"),
);
let step;
let output;
let exitCode = 0;
if (args.includes("-G")) {
  step = "resolve";
  output = fixture.destinations[target];
} else if (target === "bastion" && command === "ephor access-targets") {
  step = "inventory";
  output = JSON.stringify({ nodes: fixture.nodes });
} else if (target === "bastion" && command?.includes("ssh-keygen")) {
  step = "key";
  if (fixture.keyError) {
    exitCode = 1;
    output = "";
    process.stderr.write(`${fixture.keyError}\n`);
  } else {
    output = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample";
  }
} else if (target === "bastion" && command?.includes("ephor-verify")) {
  step = "verify";
  exitCode = fixture.verificationExit ?? 0;
  output =
    fixture.verificationOutput ??
    [...new Set(fixture.nodes.map(({ alias }) => alias))]
      .map((alias) =>
        alias === fixture.failedLogin
          ? `ephor-verify ${alias} 255 Permission denied (publickey).\n`
          : `ephor-verify ${alias} 0\n`,
      )
      .join("");
} else if (target !== "bastion" && command?.includes("authorized_keys")) {
  step = "authorize";
  const authorization = fixture.authorizations?.[target] ?? "added";
  output = `ephor-authorize ${authorization}\nssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHost`;
}
appendFileSync(
  join(directory, "ssh.jsonl"),
  `${JSON.stringify({ step, target, args })}\n`,
);
process.exitCode = output === undefined ? 255 : exitCode;
if (output !== undefined)
  process.stdout.write(step === "verify" ? output : `${output}\n`);
if (step === "resolve" && fixture.resolveStderr)
  process.stderr.write(fixture.resolveStderr);
