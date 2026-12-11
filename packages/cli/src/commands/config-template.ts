// What `ephor init` writes. Every setting not shown has a default; the
// full reference is examples/config.example.yaml in the repository.
export const CONFIG_TEMPLATE = `# ephor: what the collector measures, read by \`ephor serve\` and
# \`ephor check\` on this machine. Written by \`ephor init\`; edit freely.
# Every setting left out has a default. The full reference, with every
# setting explained: examples/config.example.yaml in the ephor repository.
#
# Check what you wrote at any time: \`ephor check\` reads this file, probes
# every node once and prints the table, or says what is wrong and where.

# A probe runs only while its section is written, here for every node or
# under a node's own \`probes:\` for that node. To stop one, take out
# every section of it, or write \`enabled: false\` where it should not run.
# \`ephor serve\` says at its start where each probe runs.
probes:
  # Asks outside vantage points (check-host.net) whether each public
  # endpoint answers. TCP and HTTPS checks do not test a VPN tunnel.
  reachability:
    interval: 5m

    # Countries whose networks should reach the endpoint. Set at least
    # one target. Optional control countries help distinguish a regional
    # failure from a wider outage. Each country is reported separately:
    #
    #   RU 0/3   DE 3/3   ->  blocked   (control points still connect)
    #   RU 0/3   DE 0/3   ->  down      (neither country connects)
    #   RU 2/3   DE 3/3   ->  partial
    #   RU 3/3   DE 3/3   ->  ok
    #
    # Use two-letter country codes. The provider chooses how many points
    # are available; no returned result does not mean a failed connection.
    regions:
      targets: [ru]
      control: [de, nl, fi]

  # Linux load, memory, disk and listening ports. Use ssh on remote nodes.
  # Only the node running the collector can use system's local source.
  system:
    interval: 1m

# A value is shown and never warns until it has a threshold: none are set
# by default. By metric id, in the metric's unit; a node's own
# \`thresholds:\` replace these, and \`null\` there drops one. For example:
#
# thresholds:
#   system.disk_percent: { warn: 85, critical: 95 }
#   system.received_percent: { warn: 80, critical: 100 }
#   system.sent_percent: { warn: 80, critical: 100 }
#
# A percent of \`bandwidth\` can pass 100: more than promised is in use,
# and the hoster may cut the port back to it any day.

nodes:
  # Your servers, one entry each. Uncomment one form and fill it in; the
  # addresses below are documentation examples, not real servers.
  # A node with reachability enabled needs at least one named endpoint.
  # Use the actual public port or URL, not a management port. For a
  # system-only node, disable reachability there and omit endpoints.
  #
  # The usual form: \`ssh:\` is a Host alias from ~/.ssh/config, so the
  # user, port, key and jump host are taken from there.
  #
  # - name: amsterdam
  #   host: 203.0.113.10
  #   ssh: amsterdam
  #   endpoints:
  #     vpn: { tcp: 443 }
  #
  # The collector's own Linux machine, without ssh. At most one node
  # can use this source, including disabled nodes. The public endpoint
  # is still checked from outside.
  #
  # - name: gateway
  #   host: 203.0.113.13
  #   probes:
  #     system: { source: local }
  #   endpoints:
  #     vpn: { tcp: 443 }
  #
  # Without ssh or a local source: only reachability.
  #
  # - name: frankfurt
  #   host: 203.0.113.11
  #   endpoints:
  #     vpn: { tcp: 8443 }
  #     site: { https: "https://vpn.example.com/" }
  #
  # Without an alias: ssh connects to \`host\` as this user, on this port,
  # through this jump host (itself a name ssh resolves). \`key\` is tried
  # first and the agent's keys are not; the jump host itself still logs
  # in through ~/.ssh/config and the agent.
  #
  # - name: helsinki
  #   host: 203.0.113.12
  #   ssh:
  #     user: monitor
  #     port: 22
  #     key: ~/.ssh/id_ed25519
  #     jump: bastion       # ProxyJump; leave out to connect directly
  #   endpoints:
  #     vpn: { udp: 51820 }  # Described, but not measured; no TCP fallback.
  #
  # Ports are optional. Left out, the PORTS column lists the TCP ports
  # that listen on the node beyond loopback, for reference. Listed, one
  # that stops listening warns (say, the VPN on 443 went down), and so
  # does one that is not listed: list every such port. UDP is not seen.
  # This local audit never chooses a public endpoint.
  #
  #   ports: [443, 2222]
  #
  # Bandwidth is optional: TRAFFIC shows Mbit/s without it. Given, it
  # adds how full the port is as a percent of it, and the metrics
  # system.received_percent and system.sent_percent can take thresholds.
  # Write the speed you plan by: the tariff, to hear when users lean on
  # more than the hoster promises (a percent past 100), or the port's
  # real speed, to see how full it really is. \`1Gbit\` for both
  # directions, else \`{ received: 1Gbit, sent: 300Mbit }\`.
  #
  #   bandwidth: 1Gbit
`;
