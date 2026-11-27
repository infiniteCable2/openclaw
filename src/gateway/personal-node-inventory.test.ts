import { describe, expect, it, vi } from "vitest";
import * as channels from "../channels/plugins/index.js";
import type { OpenClawConfig } from "../config/config.js";
import * as profiles from "../state/user-channel-identity-operations.js";
import * as nodeCatalog from "./node-catalog-read.js";
import { readPersonalNodeInventory } from "./personal-node-inventory.js";
import type { GatewayRequestContext } from "./server-methods/shared-types.js";

describe("readPersonalNodeInventory", () => {
  it("reports currently approved waiting features without surfacing denied or pending commands", async () => {
    const profileId = "fixture-owner";
    const identity = { channelId: "matrix", accountId: "default", senderId: "@owner:example.org" };
    const nodeId = "fixture-phone";
    const commands = ["location.get", "phone.dial", "network.device.history.v1", "system.run"];
    let config: OpenClawConfig = {
      gateway: { nodes: { commands: { allow: commands, deny: ["phone.dial"] } } },
    };
    const gateway = { getRuntimeConfig: () => config } as GatewayRequestContext;
    const channel = {
      id: identity.channelId,
      config: {
        listPersonalNodeBindings: () => [
          { nodeId, accountId: identity.accountId, senderId: identity.senderId },
        ],
      },
    } as ReturnType<typeof channels.listChannelPlugins>[number];
    using loaded = vi.spyOn(channels, "getLoadedChannelPlugin").mockReturnValue(channel);
    using plugins = vi.spyOn(channels, "listChannelPlugins").mockReturnValue([channel]);
    using links = vi
      .spyOn(profiles, "listCanonicalUserChannelIdentities")
      .mockImplementation(async (requester) =>
        requester === profileId ? [{ profileId, identity }] : [],
      );
    using authority = vi.spyOn(profiles, "prepareUserChannelIdentityAuthority").mockResolvedValue({
      linked: { profileId, displayName: null, role: null, emails: [], loginIdentities: [] },
      isCurrent: () => true,
    });
    let pairingCurrent = true;
    using catalog = vi.spyOn(nodeCatalog, "readKnownNodeCatalog").mockResolvedValue({
      nodes: [
        {
          nodeId,
          platform: "android",
          connected: false,
          paired: true,
          approvalState: "pending-reapproval",
          commands,
          pendingDeclaredCommands: ["device.status"],
        },
      ],
      connectedNodes: [],
      isPairingCurrent: () => pairingCurrent,
    });
    const read = (requester = profileId) =>
      readPersonalNodeInventory({ gateway, agentId: "fixture", profileId: requester });
    const devices = await read();
    expect(devices).toMatchObject([{ connected: false, waitingActions: ["location.get"] }]);
    expect(await read("another-profile")).toEqual([]);
    pairingCurrent = false;
    expect(devices[0]?.isCurrent()).toBe(false);
    expect(await read()).toEqual([]);
    pairingCurrent = true;
    config = { gateway: { nodes: { ...config.gateway?.nodes, pluginTools: { enabled: false } } } };
    expect(await read()).toMatchObject([{ connected: false, waitingActions: undefined }]);
  });
});
