import { isValidAgentId } from "@openclaw/normalization-core/agent-id";
import { z } from "zod";
import { isLocalNetworkHost, parseLocalNetworkSubnet } from "../infra/local-network-addresses.js";

export const LocalNetworkContextIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/u);
export const LocalNetworkLinkIdSchema = z.string().regex(/^[0-9a-f]{64}$/u);
const LocalNetworkNodeIdSchema = z.string().regex(/^[0-9a-f]{64}$/u);
const AgentId = z.string().refine(isValidAgentId, "Invalid agent id");
const HostAddress = z.string().min(7).max(15);

const GatewayLocalNetworkContextSchema = z
  .strictObject({
    id: LocalNetworkContextIdSchema,
    nodeId: LocalNetworkNodeIdSchema,
    linkId: LocalNetworkLinkIdSchema,
    subnet: z
      .string()
      .refine(
        (cidr) => parseLocalNetworkSubnet(cidr) !== undefined,
        "Expected an RFC1918 /24 to /30 network",
      ),
    grants: z
      .discriminatedUnion("mode", [
        z.strictObject({ agentId: AgentId, mode: z.literal("admin") }),
        z.strictObject({
          agentId: AgentId,
          mode: z.literal("approved"),
          addresses: z.array(HostAddress).min(1).max(32),
        }),
      ])
      .array()
      .min(1)
      .max(32),
  })
  .superRefine((context, issues) => {
    const subnet = parseLocalNetworkSubnet(context.subnet);
    const agents = new Set<string>();
    for (const [index, grant] of context.grants.entries()) {
      if (agents.has(grant.agentId)) {
        issues.addIssue({
          code: "custom",
          path: ["grants", index, "agentId"],
          message: "Duplicate agent grant",
        });
      }
      agents.add(grant.agentId);
      if (
        grant.mode === "approved" &&
        grant.addresses.some((address) => !isLocalNetworkHost(address, subnet))
      ) {
        issues.addIssue({
          code: "custom",
          path: ["grants", index, "addresses"],
          message: "Approved addresses must be hosts inside the enrolled subnet",
        });
      }
    }
  });

export const GatewayLocalNetworkSchema = z.strictObject({
  contexts: z
    .array(GatewayLocalNetworkContextSchema)
    .max(32)
    .refine(
      (contexts) => new Set(contexts.map(({ id }) => id)).size === contexts.length,
      "Local network context IDs must be unique",
    ),
});
