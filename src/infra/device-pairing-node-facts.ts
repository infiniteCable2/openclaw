import type { NodePairingGeneration } from "./device-pairing-identity.js";
import {
  DevicePairingAuthorityRefusedError,
  executeDevicePairingMutation,
} from "./device-pairing-worker.js";

/** Update remote skill bins while the probe still owns the durable node generation. */
export async function updatePairedNodeBins(
  nodeId: string,
  bins: string[],
  expectedPairingGeneration: NodePairingGeneration,
  baseDir?: string,
  isProbeCurrent?: () => boolean,
): Promise<boolean> {
  return await executeDevicePairingMutation(
    { type: "node.updateBins", input: { nodeId, bins, expectedPairingGeneration } },
    {
      baseDir,
      onAuthorityRefused: () => false,
      assertCurrent: () => {
        if (isProbeCurrent?.() === false) {
          throw new DevicePairingAuthorityRefusedError("node bin check ownership changed");
        }
      },
    },
  );
}

/** Persist runner-host consent only while its connection still owns the durable generation. */
export async function updatePairedNodeSessionHost(params: {
  nodeId: string;
  sessionHost: boolean;
  expectedPairingGeneration: NodePairingGeneration;
  isConnectionCurrent: () => boolean;
  baseDir?: string;
}): Promise<boolean> {
  const { baseDir, isConnectionCurrent, ...input } = params;
  return await executeDevicePairingMutation(
    { type: "node.updateSessionHost", input },
    {
      baseDir,
      onAuthorityRefused: () => false,
      assertCurrent: () => {
        if (!isConnectionCurrent()) {
          throw new DevicePairingAuthorityRefusedError("node session connection changed");
        }
      },
    },
  );
}

export async function updatePairedNodeWakeHint(params: {
  nodeId: string;
  hint: import("./device-pairing.types.js").PairedNodeWakeHint | undefined;
  expectedPairingGeneration: NodePairingGeneration;
  isConnectionCurrent: () => boolean;
  baseDir?: string;
}): Promise<boolean> {
  const { baseDir, isConnectionCurrent, ...input } = params;
  if (
    input.hint &&
    (input.hint.generation !== input.expectedPairingGeneration.key ||
      !/^[0-9a-f]{64}$/.test(input.hint.routeDigest) ||
      input.hint.tools.length > 128 ||
      Buffer.byteLength(JSON.stringify(input.hint)) > 16384)
  )
    throw new Error("Invalid Node wake discovery hint");
  return executeDevicePairingMutation(
    { type: "node.updateWakeHint", input },
    {
      baseDir,
      onAuthorityRefused: () => false,
      assertCurrent: () => {
        if (!isConnectionCurrent())
          throw new DevicePairingAuthorityRefusedError("Node wake connection changed");
      },
    },
  );
}
