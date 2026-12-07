import type { Command } from "commander";
import * as cli from "./cli-shared.js";

export function registerMatrixNodeWakeProbeCommand(root: Command): void {
  root
    .command("node-wake-probe")
    .description("Send one wake signal to an admitted Matrix Node test pairing")
    .requiredOption("--node-id <id>", "Pinned OpenClaw Node ID")
    .option("--account <id>", "Matrix account ID")
    .option("--json", "Output as JSON")
    .action(async (options: cli.MatrixCliOptions & { nodeId: string }) => {
      await cli.runMatrixCliAccountCommand(options, {
        gateway: {
          method: "matrix.nodeWakeProbe.owner",
          params: () => ({ accountId: options.account, nodeId: options.nodeId }),
        },
        run: async ({ accountId, cfg }) => {
          const { sendMatrixNodeWakeProbe } = await import("./matrix/node-wake-probe.js");
          return await sendMatrixNodeWakeProbe(cfg, accountId, options.nodeId);
        },
        onText: ({ eventId }) => {
          console.log(`Matrix accepted wake event ${cli.formatMatrixCliText(eventId)}`);
        },
        errorPrefix: "Matrix Node wake probe failed",
      });
    });
}
