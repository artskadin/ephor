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
if (args.includes("-G")) {
  step = "resolve";
  output = fixture.destinations[target];
} else if (target === "bastion" && command === "ephor access-targets") {
  step = "inventory";
  output = JSON.stringify({ nodes: fixture.nodes });
} else if (target === "bastion" && command?.includes("ssh-keygen")) {
  step = "key";
  output = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample";
} else if (target === "bastion" && command?.includes("ephor-verify")) {
  step = "verify";
  output = fixture.nodes
    .map(({ alias }) => `ephor-verify ${alias} 0`)
    .join("\n");
} else if (target !== "bastion" && command?.includes("authorized_keys")) {
  step = "authorize";
  output = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHost";
}
appendFileSync(
  join(directory, "ssh.jsonl"),
  `${JSON.stringify({ step, target, args })}\n`,
);
if (output === undefined) process.exitCode = 255;
else process.stdout.write(`${output}\n`);
