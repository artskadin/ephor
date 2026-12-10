import { describe, expect, it } from "vitest";
import { buildSshArgs, sshTargetArgs } from "../ssh-args";
import { inspectSshOptions, parseSshOptions } from "../ssh-route";

describe("sshTargetArgs", () => {
  it("uses alias and ignores other fields", () => {
    const args = sshTargetArgs(
      { alias: "achilles", port: 6666, user: "bruce" },
      "1.2.3.4",
    );

    expect(args).toEqual(["--", "achilles"]);
    expect(args).not.toContain("-p");
    expect(args).not.toContain("bruce@1.2.3.4");
  });

  // In the schema since the start, and silently dropped until 2026-10-05.
  it("passes a key, and no agent keys, with or without an alias", () => {
    for (const ssh of [
      { user: "root", key: "~/.ssh/id_ephor" },
      { alias: "achilles", key: "~/.ssh/id_ephor" },
    ]) {
      const args = sshTargetArgs(ssh, "203.0.113.10");
      const at = args.indexOf("-i");

      expect(args.slice(at, at + 4)).toEqual([
        "-i",
        "~/.ssh/id_ephor",
        "-o",
        "IdentitiesOnly=yes",
      ]);
      // Options go before the destination, or ssh takes them as the command.
      expect(at).toBeLessThan(args.indexOf(ssh.alias ?? "root@203.0.113.10"));
    }
  });

  it("leaves the key to ssh's own config when none is written", () => {
    const args = sshTargetArgs({ user: "root" }, "203.0.113.10");

    expect(args).not.toContain("-i");
    expect(args).not.toContain("IdentitiesOnly=yes");
  });

  it("builds explicit connection when alias is absent", () => {
    const args = sshTargetArgs(
      { port: 6666, user: "pupa", jump: "bastion" },
      "1.2.3.4",
    );

    expect(args).toEqual(["-p", "6666", "-J", "bastion", "--", "pupa@1.2.3.4"]);
  });

  // Left out, ssh's own: 22, or what ~/.ssh/config says for the host.
  it("passes a port only when one is written, 22 included", () => {
    expect(sshTargetArgs({ user: "root" }, "203.0.113.10")).not.toContain("-p");
    expect(sshTargetArgs({ port: 22, user: "root" }, "203.0.113.10")).toEqual(
      expect.arrayContaining(["-p", "22"]),
    );
  });

  it.each([
    "ops@bastion",
    "ops+read@example.test@dev+lab",
    "2001:db8::10",
    "ops@[2001:db8::10]",
    "fe80::1%en0",
  ])("keeps %s after the option terminator", (alias) => {
    expect(sshTargetArgs({ alias }, "203.0.113.10")).toEqual(["--", alias]);
  });

  it("passes an explicit login qualified with a domain", () => {
    expect(
      sshTargetArgs({ user: "ops+read@example.test" }, "192.0.2.10"),
    ).toEqual(["--", "ops+read@example.test@192.0.2.10"]);
  });

  it.each([
    {
      configuration: { user: String.raw`DOMAIN\monitor` },
      destination: String.raw`DOMAIN\monitor@192.0.2.10`,
      user: String.raw`DOMAIN\monitor`,
      hostname: "192.0.2.10",
      port: "22",
    },
    {
      configuration: { alias: String.raw`DOMAIN\monitor@192.0.2.10` },
      destination: String.raw`DOMAIN\monitor@192.0.2.10`,
      user: String.raw`DOMAIN\monitor`,
      hostname: "192.0.2.10",
      port: "22",
    },
    {
      configuration: { alias: "ssh://first%40realm@bastion:2222" },
      destination: "ssh://first%40realm@bastion:2222",
      user: "first@realm",
      hostname: "bastion",
      port: "2222",
    },
  ])(
    "lets OpenSSH resolve the direct destination $destination",
    async ({ configuration, destination, user, hostname, port }) => {
      const args = sshTargetArgs(configuration, "192.0.2.10");
      expect(args).toEqual(["--", destination]);
      const options = parseSshOptions(
        await inspectSshOptions(["-F", "/dev/null", ...args]),
      );
      expect(options.get("user")).toBe(user);
      expect(options.get("hostname")).toBe(hostname);
      expect(options.get("port")).toBe(port);
    },
  );

  it.each([
    "ops@bastion:2222",
    "ops+ci@example.test@dev+lab",
    "ops@[2001:db8::1]:2222,reader@next:22",
    "ssh://ops@bastion:2222",
    "gateway:3com-tsmux",
    "none",
  ])("passes the jump configuration %s as a single option value", (jump) => {
    expect(sshTargetArgs({ jump }, "203.0.113.10")).toEqual([
      "-J",
      jump,
      "--",
      "203.0.113.10",
    ]);
  });

  it.each([
    [{ alias: "-v" }, "203.0.113.10"],
    [{ user: "two words" }, "203.0.113.10"],
    [{}, "host\n"],
    [{}, "user@@host"],
    [{ alias: "ssh://first%0Arealm@bastion:2222" }, "203.0.113.10"],
    [{ jump: "gateway:65536" }, "203.0.113.10"],
    [{ jump: "gateway,,next" }, "203.0.113.10"],
    [{ jump: "gateway,ops@-next" }, "203.0.113.10"],
    [{ jump: "gateway,ssh://ops@next/other" }, "203.0.113.10"],
    [{ jump: "gateway;other" }, "203.0.113.10"],
    [{ jump: String.raw`DOMAIN\monitor@gateway` }, "203.0.113.10"],
    [{ jump: "ssh://first%40realm@gateway:2222" }, "203.0.113.10"],
  ] as const)(
    "rejects an invalid SSH setting (%j, %s)",
    (configuration, host) => {
      expect(() => sshTargetArgs(configuration, host)).toThrow(/invalid SSH/);
    },
  );
});

describe("buildSshArgs", () => {
  it("disables password prompts and agent forwarding before the destination", () => {
    const args = buildSshArgs(sshTargetArgs({}, "203.0.113.10"), 10);
    const endOfOptions = args.indexOf("--");
    expect(args.slice(0, endOfOptions)).toEqual(
      expect.arrayContaining(["BatchMode=yes", "ForwardAgent=no"]),
    );
    expect(args.slice(endOfOptions)).toEqual(["--", "203.0.113.10", "bash -s"]);
  });
});
