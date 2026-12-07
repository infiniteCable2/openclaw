import type { Command } from "commander";
import * as cli from "./cli-shared.js";
import { resolveEnabledMatrixRtcAccount } from "./matrix/node-carrier-admission.js";

export function registerMatrixNodeWakeProbeCommand(root: Command): void {
  root
    .command("node-wake-probe")
    .description("Send one wake signal to an admitted Matrix Node test pairing")
    .requiredOption("--node-id <id>", "Pinned OpenClaw Node ID")
    .option("--account <id>", "Matrix account ID")
    .option("--json", "Output as JSON")
    .action(async (options: cli.MatrixCliOptions & { nodeId: string }) => {
      await cli.runMatrixCliAccountCommand(options, {
        run: async ({ accountId, cfg }) => {
          const account = resolveEnabledMatrixRtcAccount(cfg, accountId);
          const nodeId = options.nodeId.trim();
          const seenRooms = new Set<string>();
          const matches = [];
          for (const admission of account?.rtc?.admissions ?? []) {
            if (seenRooms.has(admission.roomId)) {
              continue;
            }
            seenRooms.add(admission.roomId);
            for (const device of admission.nodeDevices ?? []) {
              if (device.nodeId === nodeId && device.allowCrossChannelAccess === true) {
                matches.push({ admission, deviceId: device.deviceId });
              }
            }
          }
          const [target] = matches;
          if (!/^[a-f0-9]{64}$/u.test(nodeId) || matches.length !== 1 || !target) {
            throw new Error("Expected one configured cross-channel Matrix Node pairing");
          }
          const { admission, deviceId } = target;
          const { withStartedActionClient } = await import("./matrix/actions/client.js");
          return await withStartedActionClient({ accountId, cfg }, async (client, signal) => {
            signal?.throwIfAborted();
            if (!client.createNodeCarrier().isEncryptedDirectRoom(admission.roomId, admission.userId)) {
              throw new Error("The paired Matrix direct room is unavailable or unencrypted");
            }
            const eventId = await client.sendEvent(admission.roomId, "m.room.message", {
              msgtype: "io.openclaw.node.wake",
              body: deviceId,
            });
            return { eventId };
          });
        },
        onText: ({ eventId }) => {
          console.log(`Matrix accepted wake event ${cli.formatMatrixCliText(eventId)}`);
        },
        errorPrefix: "Matrix Node wake probe failed",
      });
    });
}
