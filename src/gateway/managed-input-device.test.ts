import { expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveManagedInputDevice } from "./managed-input-device.js";

const source = { deviceId: "original-endpoint", profileId: "example-profile", agentId: "agent" };
const device = { id: "example-speaker", name: "Example speaker", kind: "speaker" };
const binding = { id: device.id, nodeId: source.deviceId, profileId: source.profileId };

function config(bindings = [binding]): OpenClawConfig {
  return {
    plugins: {
      entries: {
        "device-management": {
          config: { devices: [{ ...device, provider: "example", grants: { agent: ["read"] } }] },
        },
        example: { config: { devices: bindings } },
      },
    },
  };
}

it("uses the identity binding rather than the relay name or device type", () => {
  const other = { ...device, id: "second-speaker" };
  const current = config([binding, { ...binding, id: other.id, nodeId: "second-endpoint" }]);
  const assignment = { provider: "example", grants: { agent: ["read"] } };
  current.plugins!.entries!["device-management"].config = {
    devices: [
      { ...device, ...assignment },
      { ...other, ...assignment },
    ],
  };
  expect(resolveManagedInputDevice(current, source)).toEqual(device);
  expect(resolveManagedInputDevice(current, { ...source, deviceId: "second-endpoint" })).toEqual(
    other,
  );
  expect(resolveManagedInputDevice(current, { ...source, deviceId: "other" })).toBeUndefined();
});

it("omits the label if private profile, assignment or binding is ambiguous", () => {
  expect(resolveManagedInputDevice(config(), { ...source, profileId: "other" })).toBeUndefined();
  expect(resolveManagedInputDevice(config(), { ...source, agentId: "other" })).toBeUndefined();
  expect(resolveManagedInputDevice(config([binding, binding]), source)).toBeUndefined();
  expect(
    resolveManagedInputDevice(config([binding, { ...binding, nodeId: "other" }]), source),
  ).toBeUndefined();
  expect(
    resolveManagedInputDevice(
      config([binding, { ...binding, id: "different-speaker", profileId: "other" }]),
      source,
    ),
  ).toBeUndefined();
});

it("omits the label if its provider is denied", () => {
  const current = config();
  expect(
    resolveManagedInputDevice(
      { ...current, plugins: { ...current.plugins, deny: ["example"] } },
      source,
    ),
  ).toBeUndefined();
});

it("uses the same inventory label for an additional provider", () => {
  const current = config();
  current.plugins!.entries!["device-management"].config = {
    devices: [
      {
        ...device,
        provider: "other",
        additionalProviders: ["example"],
        grants: { agent: ["read"] },
      },
    ],
  };
  expect(resolveManagedInputDevice(current, source)).toEqual(device);
});
