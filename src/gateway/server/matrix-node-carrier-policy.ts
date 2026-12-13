import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import type { ConnectParams } from "../../../packages/gateway-protocol/src/index.js";
import {
  MATRIX_NODE_SCREENSHOT_COMMAND,
  NODE_LOCAL_NETWORK_DISCOVER_COMMAND,
  NODE_LOCAL_NETWORK_LINK_EVENT,
  NODE_LOCAL_NETWORK_PROBE_COMMAND,
  NODE_NETWORK_DEVICE_HISTORY_COMMAND,
  NODE_NETWORK_DEVICE_STOP_COMMAND,
  NODE_NETWORK_DEVICE_READ_COMMAND,
  NODE_NETWORK_DEVICE_READ_V2_COMMAND,
} from "../../infra/node-commands.js";

export const MATRIX_NODE_CARRIER_MAX_BYTES = 12 * 1024;
export const MATRIX_NODE_CATALOG_MAX_BYTES = 16 * 1024;

/** One per link. Only a successful reply to a pending catalog gets the extra space. */
export function createMatrixCatalogBudget(expectedNodeId?: string) {
  const pending = new Set<string>();
  return {
    acceptInput(raw: string): boolean {
      const bytes = Buffer.byteLength(raw);
      if (bytes > MATRIX_NODE_CATALOG_MAX_BYTES) {
        return false;
      }
      const ordinary = bytes <= MATRIX_NODE_CARRIER_MAX_BYTES;
      let frame;
      try {
        frame = asOptionalObjectRecord(JSON.parse(raw));
      } catch {
        return ordinary; // The native handler rejects invalid JSON.
      }
      const id = frame?.id;
      if (typeof id !== "string" || !id || Buffer.byteLength(id) > 128) {
        return ordinary;
      }
      if (pending.has(id)) {
        return false;
      }
      if (frame?.method !== "node.pluginTools.update" || !isMatrixNodeCarrierRequest(frame)) {
        return ordinary;
      }
      if (pending.size >= 32) {
        return false;
      }
      pending.add(id);
      return true;
    },
    outputLimit(message: Record<string, unknown> | undefined): number {
      if (
        message?.type !== "res" ||
        typeof message.id !== "string" ||
        !pending.delete(message.id)
      ) {
        return MATRIX_NODE_CARRIER_MAX_BYTES;
      }
      const payload = message.ok === true ? asOptionalObjectRecord(message.payload) : undefined;
      return typeof payload?.nodeId === "string" &&
        (!expectedNodeId || payload.nodeId === expectedNodeId) &&
        Array.isArray(payload.tools)
        ? MATRIX_NODE_CATALOG_MAX_BYTES
        : MATRIX_NODE_CARRIER_MAX_BYTES;
    },
  };
}

export const MATRIX_NODE_CARRIER_METHODS = [
  "node.invoke.result",
  "node.pluginTools.update",
  "node.event",
] as const;
const SHARED_READ_COMMANDS: ReadonlySet<unknown> = new Set([
  "device.sensors.read",
  "device.status",
  "location.get",
  NODE_NETWORK_DEVICE_READ_COMMAND,
  NODE_NETWORK_DEVICE_READ_V2_COMMAND,
  NODE_NETWORK_DEVICE_HISTORY_COMMAND,
]);
const ANDROID_TOOLBOX_COMMANDS: ReadonlySet<unknown> = new Set([
  ...SHARED_READ_COMMANDS,
  "android.notifications.read",
  MATRIX_NODE_SCREENSHOT_COMMAND,
  "calendar.event.draft",
  "calendar.events.list",
  "clock.alarm.dismiss",
  "clock.alarm.next",
  "clock.alarm.set",
  "clock.alarm.show",
  "clock.alarm.snooze",
  "clock.timer.current",
  "clock.timer.dismiss",
  "clock.timer.set",
  "clock.timer.show",
  "maps.search",
  "maps.directions",
  "maps.navigate",
  "maps.navigation_status",
  "maps.show",
  "maps.street_view",
  "maps.shortlist",
  "media.item.open",
  "media.playback.next",
  "media.playback.pause",
  "media.playback.play",
  "media.playback.previous",
  "media.playback.status",
  "messages.email.draft",
  "messages.sms.draft",
  NODE_LOCAL_NETWORK_DISCOVER_COMMAND,
  NODE_LOCAL_NETWORK_PROBE_COMMAND,
  NODE_NETWORK_DEVICE_STOP_COMMAND,
  "phone.dial",
]);

// The built-in mobile_ui tool owns snapshot and confirmation checks.
const NATIVE_ANDROID_UI_COMMANDS: ReadonlySet<unknown> = new Set([
  "mobile.ui.observe",
  "mobile.ui.act",
]);

export function isMatrixNodeCarrierNativeUiCommand(value: unknown): boolean {
  return NATIVE_ANDROID_UI_COMMANDS.has(value);
}

export function isMatrixNodeCarrierSharedReadCommand(value: unknown): boolean {
  return SHARED_READ_COMMANDS.has(value);
}

export function isMatrixNodeCarrierCommand(value: unknown): boolean {
  return ANDROID_TOOLBOX_COMMANDS.has(value) || NATIVE_ANDROID_UI_COMMANDS.has(value);
}

export function isMatrixNodeCarrierConnect(
  params: ConnectParams,
  expectedNodeId: string | undefined,
): boolean {
  const auth = params.auth;
  return (
    params.role === "node" &&
    params.client.mode === "node" &&
    params.client.id === "node-host" &&
    params.scopes?.length === 0 &&
    Boolean(params.device) &&
    (expectedNodeId === undefined || params.device?.id === expectedNodeId) &&
    (!params.caps?.length ||
      (expectedNodeId !== undefined &&
        Boolean(auth?.deviceToken?.trim()) &&
        params.caps.length === 1 &&
        params.caps[0] === "matrix.nodeWake.v1")) &&
    (!params.permissions || Object.keys(params.permissions).length === 0) &&
    (params.commands ?? []).length <=
      ANDROID_TOOLBOX_COMMANDS.size + NATIVE_ANDROID_UI_COMMANDS.size &&
    (params.commands ?? []).every(isMatrixNodeCarrierCommand) &&
    Boolean(
      auth &&
      Object.keys(auth).length === 1 &&
      (auth.bootstrapToken?.trim() || (expectedNodeId !== undefined && auth.deviceToken?.trim())),
    )
  );
}

export function isMatrixNodeCarrierRequest(value: unknown): boolean {
  const frame = asOptionalObjectRecord(value);
  if (frame?.type !== "req") {
    return false;
  }
  if (frame.method === "node.invoke.result") {
    return true;
  }
  if (frame.method === "node.event") {
    const params = asOptionalObjectRecord(frame.params);
    if (params?.event === "matrix.nodeWake.state") {
      return (
        !Object.hasOwn(params, "payload") &&
        typeof params.payloadJSON === "string" &&
        params.payloadJSON.length <= 1024
      );
    }
    return (
      params?.event === NODE_LOCAL_NETWORK_LINK_EVENT &&
      !Object.hasOwn(params, "payloadJSON") &&
      asOptionalObjectRecord(params.payload) !== undefined
    );
  }
  if (frame.method !== "node.pluginTools.update") {
    return false;
  }
  const tools = asOptionalObjectRecord(frame.params)?.tools;
  if (!Array.isArray(tools) || tools.length > ANDROID_TOOLBOX_COMMANDS.size) {
    return false;
  }
  const commands = new Set();
  return tools.every((entry) => {
    const tool = asOptionalObjectRecord(entry);
    if (
      !tool ||
      tool.mcp !== undefined ||
      !ANDROID_TOOLBOX_COMMANDS.has(tool.command) ||
      commands.has(tool.command)
    ) {
      return false;
    }
    commands.add(tool.command);
    return true;
  });
}
