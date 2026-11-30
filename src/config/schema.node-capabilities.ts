export const NODE_CAPABILITY_FIELD_HELP: Record<string, string> = {
  "gateway.nodes.pluginTools":
    "Controls whether paired nodes may publish agent-visible plugin tool descriptors.",
  "gateway.nodes.pluginTools.enabled":
    "Accept agent-visible plugin tool descriptors published by paired nodes (default: true). Set false to ignore and remove all node-published plugin tools.",
  "gateway.nodes.allowSkills":
    "Accept skills published by paired nodes while they are connected (default: true). Set false to ignore node-published skills.",
  "gateway.nodes.localNetwork":
    "Optional agent permissions for enrolled local links reported by specific paired nodes. Node pairing and the command allowlist are still required.",
  "gateway.nodes.localNetwork.contexts":
    "Owned network contexts, each with a paired node ID, enrolled link ID, private IPv4 subnet, and agent grants. No context or node fallback is inferred.",
  "gateway.nodes.localNetwork.contexts.*.grants":
    "Agents granted local access. Admin can discover standard local services and probe hosts in the enrolled subnet. Approved access can probe only the configured host addresses.",
};

export const NODE_CAPABILITY_FIELD_LABELS: Record<string, string> = {
  "gateway.nodes.pluginTools": "Gateway Node Plugin Tools",
  "gateway.nodes.pluginTools.enabled": "Gateway Node Plugin Tools Enabled",
  "gateway.nodes.allowSkills": "Gateway Node Skills Enabled",
  "gateway.nodes.localNetwork": "Enrolled Node Local Networks",
  "gateway.nodes.commands.allow": "Gateway Node Allowlist (Extra Commands)",
};
