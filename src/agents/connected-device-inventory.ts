import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { listChannelPlugins } from "../channels/plugins/index.js";
import type { listConnectedNodePluginTools } from "../gateway/node-plugin-tool-snapshot.js";
import { captureMatrixNodeCarrierRunScope } from "../gateway/server/matrix-node-carrier-authority.js";
import { pairedDeviceInventoryId } from "../infra/paired-device-inventory-id.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getInProcessGatewayRequestContext } from "../plugins/runtime/gateway-request-scope.js";
import type { createPluginToolAllowlist } from "../plugins/tool-grant-allowlist.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import {
  bindAgentToolAvailability,
  getAgentToolAvailabilityBinding,
} from "./agent-tool-availability.js";
import { copyAgentToolMetadata } from "./agent-tool-metadata.js";
import { matchesAnyGlobPattern } from "./glob-pattern.js";
import { jsonResult, type AnyAgentTool } from "./tools/common.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

const CONNECTED_DEVICE_INVENTORY = "connected_device_inventory";
const PAIRED_DEVICE_GUIDANCE =
  "Use the explicitly requested device, or the verified sourceDevice for a local alarm or timer without a target. " +
  "If neither identifies the target for a local alarm or timer, ask the user which device to use. " +
  "If that device cannot perform the action, report its availability without switching devices. " +
  "waitingActions are paired features awaiting a connection or catalog. Callable tools are listed in actions.";
const log = createSubsystemLogger("agent/device-inventory");
type PublishedTool = ReturnType<typeof listConnectedNodePluginTools>[number];
const deviceScopeKey = (entry: PublishedTool) =>
  `${entry.nodeId}\0${entry.descriptor.command ?? ""}`;
type DeviceActions = {
  name: string;
  model?: string;
  connected?: boolean;
  actions: { command: string; tool: string }[];
};
type DeviceActionAvailability =
  | "wakeable"
  | "available"
  | "offline"
  | "catalog_pending"
  | "no_actions_available";
type PairedDeviceActions = DeviceActions & {
  kind?: string;
  connected: boolean;
  actionAvailability: DeviceActionAvailability;
  waitingActions?: readonly string[];
  sourceDevice?: true;
};

/** Assemble discovery from the same approved tools and native conversation as dispatch. */
export function prepareConnectedDeviceInventory(
  sessionKey: string | undefined,
  assertCallerCurrent: (() => void) | undefined,
) {
  const caller = getGatewayToolCallerIdentity();
  const operationalRunInstance = caller?.operationalRunInstance;
  const identity =
    caller && operationalRunInstance
      ? { agentId: caller.agentId, sessionKey: caller.sessionKey, operationalRunInstance }
      : undefined;
  const deviceScopes = new Map<string, (() => boolean) | undefined>();
  const actions: { entry: PublishedTool; command: string; tool: string }[] = [];
  let configuredNames: Map<string, string | undefined> | undefined;

  const isCallerCurrent = () => {
    const active = getGatewayToolCallerIdentity();
    if (
      !operationalRunInstance ||
      !assertCallerCurrent ||
      active?.operationalRunInstance !== operationalRunInstance ||
      active.personalToolParticipants !== caller?.personalToolParticipants
    ) {
      return false;
    }
    assertCallerCurrent();
    return true;
  };

  const collectActions = (isCallable: (name: string) => boolean) => {
    const devices = new Map<string, DeviceActions>();
    for (const { entry, command, tool } of actions) {
      if (!isCallable(tool) || !deviceScopes.get(deviceScopeKey(entry))?.()) {
        continue;
      }
      const device: DeviceActions = devices.get(entry.nodeId) ?? {
        name: entry.displayName?.trim() || "Paired device",
        model: entry.modelIdentifier,
        connected: !entry.wakeTarget,
        actions: [],
      };
      device.actions.push({ command, tool });
      devices.set(entry.nodeId, device);
    }
    return devices;
  };

  const readPersonalInventoryScope = () => {
    const profileId = isCallerCurrent()
      ? caller?.personalToolParticipants?.readPrivateRequesterProfile()
      : undefined;
    const gateway = profileId && getInProcessGatewayRequestContext(caller?.gatewayContextResolver);
    return caller && profileId && gateway
      ? { agentId: caller.agentId, profileId, gateway }
      : undefined;
  };

  const hasAssignedDevices = () => {
    const scope = readPersonalInventoryScope();
    if (!scope) {
      return false;
    }
    const config = scope.gateway.getRuntimeConfig();
    return listChannelPlugins().some((plugin) =>
      Boolean(
        plugin.config.listPersonalNodeBindings?.(config, scope.agentId).length ||
        plugin.config.listPersonalInputDevices?.(config, scope.agentId).length,
      ),
    );
  };

  const projectDevices = async (
    isCallable: (name: string) => boolean,
    requested: string | undefined,
    includeLiveWithoutProfile: boolean,
    signal?: AbortSignal,
  ) => {
    const scope = readPersonalInventoryScope();
    const [nodes, inputDevices] = scope
      ? await import("../gateway/personal-node-inventory.js")
          .then(({ readPersonalInputDevices, readPersonalNodeInventory }) =>
            Promise.all([readPersonalNodeInventory(scope), readPersonalInputDevices(scope)]),
          )
          .catch((error: unknown) => {
            log.debug(
              `Paired device lookup failed: ${error instanceof Error ? error.name : "unknown"}`,
            );
            return [[], []] as const;
          })
      : ([[], []] as const);
    signal?.throwIfAborted();
    if (
      !isCallerCurrent() ||
      (scope
        ? caller?.personalToolParticipants?.isPrivateRequesterProfile(scope.profileId) !== true
        : !includeLiveWithoutProfile)
    ) {
      return [];
    }
    const paired = new Map<string, PairedDeviceActions>(
      [...collectActions(isCallable)].map(([nodeId, info]) => [
        nodeId,
        {
          ...info,
          connected: info.connected !== false,
          actionAvailability: info.connected === false ? "wakeable" : "available",
        },
      ]),
    );
    for (const node of nodes) {
      if (!node.isCurrent()) {
        continue;
      }
      const device: PairedDeviceActions = paired.get(node.nodeId) ?? {
        name: node.name?.trim() || "Paired device",
        model: node.model,
        connected: node.connected,
        actionAvailability: !node.connected
          ? "offline"
          : node.catalogPublished
            ? "no_actions_available"
            : "catalog_pending",
        actions: [],
      };
      if (node.inventory) {
        device.name = node.inventory.name;
        device.kind = node.inventory.kind;
      }
      if (
        device.actionAvailability !== "available" &&
        device.actionAvailability !== "wakeable" &&
        node.waitingActions?.length
      ) {
        device.waitingActions = node.waitingActions;
      }
      // Cross-channel permission can authorize a target without making it the source.
      if (
        caller?.personalToolParticipants?.isPrivateSourceDevice(node.nodeId) === true ||
        (node.matrixCarrier &&
          caller?.personalToolParticipants?.hasUnchangedPrivateInputSource() === true &&
          captureMatrixNodeCarrierRunScope({
            binding: node.matrixCarrier,
            identity,
            sessionKey,
            nodeId: node.nodeId,
          })?.())
      ) {
        device.sourceDevice = true;
      }
      paired.set(node.nodeId, device);
    }
    const pairedDevices = [...paired].flatMap(([nodeId, info]) => {
      const id = pairedDeviceInventoryId(nodeId);
      return requested === undefined || requested === id
        ? [{ id, ...info, kind: info.kind ?? "paired_device" }]
        : [];
    });
    return [
      ...pairedDevices,
      ...inputDevices
        .filter((device) => requested === undefined || device.id === requested)
        .map((device) =>
          Object.assign({}, device, {
            actions: [],
            actionAvailability: "no_actions_available" as const,
          }),
        ),
    ];
  };

  return {
    admits(entry: PublishedTool) {
      if (entry.wakeTarget) {
        const target = entry.wakeTarget;
        const guard = () => {
          const scope = readPersonalInventoryScope();
          if (
            !scope ||
            scope.agentId !== target.route.agentId ||
            scope.profileId !== target.route.profileId
          ) {
            return false;
          }
          const record = scope.gateway.nodeRegistry.getWakeTarget(entry.nodeId, target.generation);
          return record?.target === target && record.tools.includes(entry);
        };
        deviceScopes.set(deviceScopeKey(entry), guard);
        return guard();
      }
      const binding = entry.matrixCarrier;
      if (!binding) {
        return true;
      }
      if (!assertCallerCurrent) {
        return false;
      }
      const key = deviceScopeKey(entry);
      if (!deviceScopes.has(key)) {
        deviceScopes.set(
          key,
          captureMatrixNodeCarrierRunScope({
            binding,
            nodeId: entry.nodeId,
            command: entry.descriptor.command,
            identity,
            sessionKey,
            isPrivateRequesterProfile: (profileId) =>
              isCallerCurrent() &&
              caller?.personalToolParticipants?.isPrivateRequesterProfile(profileId) === true,
          }),
        );
      }
      return deviceScopes.get(key)?.() === true;
    },
    record(entry: PublishedTool, command: string, tool: string) {
      if (entry.matrixCarrier || entry.wakeTarget) {
        actions.push({ entry, command, tool });
      }
    },
    describeTarget(entry: PublishedTool): string {
      const reportedName = entry.displayName?.trim();
      const accountId = entry.matrixCarrier?.accountId ?? entry.matrixAccountId;
      if (!accountId) {
        if (entry.wakeTarget) {
          return `paired device: ${pairedDeviceInventoryId(entry.nodeId)}`;
        }
        return `node: ${reportedName || entry.nodeId}`;
      }
      if (!configuredNames) {
        configuredNames = new Map();
        const scope = readPersonalInventoryScope();
        const matrix = listChannelPlugins().find(({ id }) => id === "matrix");
        const assignments = scope
          ? matrix?.config.listPersonalNodeBindings?.(
              scope.gateway.getRuntimeConfig(),
              scope.agentId,
            )
          : undefined;
        for (const assignment of assignments ?? []) {
          const key = `${assignment.accountId}\0${assignment.nodeId}`;
          // The same ID must not choose a label arbitrarily across admissions.
          configuredNames.set(
            key,
            configuredNames.has(key) ? undefined : assignment.inventory?.name,
          );
        }
      }
      const name = configuredNames.get(`${accountId}\0${entry.nodeId}`) || reportedName;
      const reference = `paired device: ${pairedDeviceInventoryId(entry.nodeId)}`;
      return name ? `${name}; ${reference}` : reference;
    },
    extendManagedTool(tool: AnyAgentTool): AnyAgentTool {
      if (
        tool.name !== "device_inventory" ||
        getPluginToolMeta(tool)?.pluginId !== "device-management" ||
        !caller ||
        !operationalRunInstance
      ) {
        return tool;
      }
      const originalBinding = getAgentToolAvailabilityBinding(tool);
      let isCallable: (name: string) => boolean = () => false;
      const managed = copyAgentToolMetadata(tool, {
        ...tool,
        description:
          "List managed and paired devices with their permitted tools. " +
          "For paired devices, actionAvailability distinguishes offline, a catalog still loading, and no actions available to this turn. " +
          PAIRED_DEVICE_GUIDANCE,
        async execute(toolCallId, args, signal, onUpdate) {
          signal?.throwIfAborted();
          const result = await tool.execute(toolCallId, args, signal, onUpdate);
          if (
            !isRecord(result.details) ||
            result.details.ok !== true ||
            !Array.isArray(result.details.devices)
          ) {
            return result;
          }
          const requested = isRecord(args) ? args.device : undefined;
          if (requested !== undefined && typeof requested !== "string") {
            return result;
          }
          const managedIds = new Set(
            result.details.devices.flatMap((entry: unknown) =>
              isRecord(entry) && typeof entry.id === "string" ? [entry.id] : [],
            ),
          );
          const devices = (await projectDevices(isCallable, requested, false, signal)).filter(
            (entry) => !managedIds.has(entry.id),
          );
          return devices.length
            ? {
                ...result,
                ...jsonResult({
                  ...result.details,
                  devices: [...result.details.devices, ...devices],
                }),
              }
            : result;
        },
      });
      return bindAgentToolAvailability(managed, {
        ...originalBinding,
        prepare(prepared, callableTools, offeredTools) {
          originalBinding?.prepare(prepared, callableTools, offeredTools);
          isCallable = (name) => callableTools.has(name);
        },
      });
    },
    createTool(params: {
      existingNames: ReadonlySet<string>;
      allowlist: ReturnType<typeof createPluginToolAllowlist>;
      denylist: Parameters<typeof matchesAnyGlobPattern>[1];
    }): AnyAgentTool | undefined {
      const { existingNames, allowlist, denylist } = params;
      if (
        !assertCallerCurrent ||
        existingNames.has(CONNECTED_DEVICE_INVENTORY) ||
        (!allowlist.includesDefaults && !allowlist.allowsToolName(CONNECTED_DEVICE_INVENTORY)) ||
        matchesAnyGlobPattern(CONNECTED_DEVICE_INVENTORY, denylist) ||
        matchesAnyGlobPattern("group:plugins", denylist) ||
        (!actions.length && (existingNames.has("device_inventory") || !hasAssignedDevices()))
      ) {
        return undefined;
      }
      let isCallable: (name: string) => boolean = () => false;
      return bindAgentToolAvailability(
        {
          name: CONNECTED_DEVICE_INVENTORY,
          publicActivity: {
            actions: { de: "Gekoppelte Geräte auflisten", en: "List paired devices" },
          },
          label: "Connected Device Inventory",
          description:
            "List assigned paired or input-only devices, their action availability and callable tools. " +
            PAIRED_DEVICE_GUIDANCE,
          parameters: {
            type: "object",
            properties: {
              device: {
                type: "string",
                pattern: "^(?:paired-[a-f0-9]{24}|input-[a-z0-9][a-z0-9_-]{0,57})$",
              },
            },
            additionalProperties: false,
          },
          async execute(_toolCallId, args, signal) {
            if (!isCallerCurrent()) {
              throw new Error("Connected device inventory requires the current conversation turn.");
            }
            const requested = isRecord(args) ? args.device : undefined;
            if (requested !== undefined && typeof requested !== "string") {
              throw new Error("Device must be an ID from this inventory.");
            }
            return jsonResult({
              devices: await projectDevices(isCallable, requested, true, signal),
            });
          },
        },
        {
          prepare(_tool, callableTools) {
            isCallable = (name) => callableTools.has(name);
          },
        },
      );
    },
  };
}
