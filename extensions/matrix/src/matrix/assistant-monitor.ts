import { cloneRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import type { CoreConfig } from "../types.js";
import {
  publishMatrixAssistantCapabilityHints,
  registerMatrixAssistantCapability,
  resolveMatrixAssistantCapabilityRoute,
} from "./assistant-capability.js";
import { registerProgress } from "./progress.js";
import type { registerMatrixRtcController } from "./rtc-controller.js";

type Params = Pick<
  Parameters<typeof registerMatrixRtcController>[0],
  "client" | "accountId" | "runtime" | "runtimeEnv" | "preparePrivateAudience" | "logger"
> & { abortSignal: AbortSignal };
export function registerMatrixAssistantMonitor(params: Params) {
  const client = params.client.createNodeCarrier();
  const currentConfig = () => params.runtime.config.current() as CoreConfig;
  const capability = {
    client,
    accountId: params.accountId,
    currentConfig,
    signal: params.abortSignal,
  };
  const pendingHints = new Set<string>();
  const onHintFailure = () =>
    params.logger.warn("matrix: failed to publish Assistant room routing hint");
  const publishHints = (roomId?: string) => {
    void publishMatrixAssistantCapabilityHints({
      ...capability,
      pending: pendingHints,
      roomId,
      onFailure: onHintFailure,
    }).catch(onHintFailure);
  };
  let progress: ReturnType<typeof registerProgress> | undefined;
  let disposeAssistantCapability: (() => void) | undefined;
  let disposeAssistantRoomAvailable: (() => void) | undefined;
  try {
    const access: Parameters<typeof registerProgress>[1] = {
      ...capability,
      preparePrivateAudience: params.preparePrivateAudience,
      async resolveRoute(roomId, senderId, agentId, audience, expectedSessionKey, threadId) {
        if (!params.client.dms.isDm(roomId)) {
          return undefined;
        }
        return resolveMatrixAssistantCapabilityRoute({
          runtime: params.runtime,
          runtimeEnv: params.runtimeEnv,
          cfg: cloneRuntimeConfigSnapshot(params.runtime.config.current()),
          accountId: params.accountId,
          roomId,
          senderId,
          agentId,
          audience,
          expectedSessionKey,
          threadId,
        });
      },
    };
    progress = registerProgress(params.client, access);
    disposeAssistantCapability = registerMatrixAssistantCapability({
      ...access,
      client,
      progress: true,
    });
    disposeAssistantRoomAvailable = params.client.matrixRtc.onRoomAvailable(publishHints);
  } catch (error) {
    stop();
    throw error;
  }
  function stop() {
    progress?.dispose();
    disposeAssistantRoomAvailable?.();
    disposeAssistantCapability?.();
    disposeAssistantRoomAvailable = disposeAssistantCapability = undefined;
  }
  return {
    stop,
    startExisting: () => publishHints(),
    invalidate(roomId?: string) {
      progress?.invalidate(roomId);
      publishHints(roomId);
    },
  };
}
