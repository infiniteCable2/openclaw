import { prepareUserChannelIdentityAuthority } from "../state/user-channel-identity-operations.js";

export async function readPersonalNodeOwner(deviceId: string) {
  let unlinked: (() => boolean) | undefined;
  const owner = await prepareUserChannelIdentityAuthority(
    { channelId: "gateway", accountId: "paired-device", senderId: deviceId },
    {
      onUnlinked: (current) => {
        unlinked = current;
      },
    },
  );
  return {
    profileId: owner?.linked.profileId,
    isCurrent: owner?.isCurrent ?? unlinked ?? (() => false),
  };
}

// A personal node is the target itself. A shared reader reaching other devices
// uses its own routing policy and does not inherit this ownership requirement.
export function profileForPersonalNode(devices: unknown, nodeId: string): string | undefined {
  if (!Array.isArray(devices)) {
    return undefined;
  }
  const matches = devices.filter((d) => d?.nodeId === nodeId);
  const profile: unknown = matches[0]?.profileId;
  return matches.length === 1 && typeof profile === "string" && profile.trim()
    ? profile
    : undefined;
}
