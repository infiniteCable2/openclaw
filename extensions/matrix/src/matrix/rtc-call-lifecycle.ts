import type { MatrixRTCSession } from "matrix-js-sdk/lib/matrixrtc/MatrixRTCSession.js";
import type {
  MeetingAgentRealtimePreparation,
  MeetingRealtimeAudioEngineHandle,
  MeetingRealtimeAudioTransport,
} from "openclaw/plugin-sdk/meeting-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";

const CLEANUP_WAIT_TIMEOUT_MS = 5_000;

export type MatrixRtcStopOptions = { waitForCleanup?: boolean };

type MatrixRtcNodeInvokeSource = {
  agentId: string;
  userId: string;
  deviceId: string;
  sessionKey: string;
};

export type ActiveCall = {
  abort: AbortController;
  nodeInvokeScope?: MatrixRtcNodeInvokeSource & { assertCurrent(): void };
  engine?: MeetingRealtimeAudioEngineHandle;
  preparation?: MeetingAgentRealtimePreparation;
  greetingPreparation?: MeetingAgentRealtimePreparation;
  transport?: MeetingRealtimeAudioTransport;
  session: MatrixRTCSession;
  joined: boolean;
  localMember?: { userId: string; deviceId: string; memberId?: string; observed: boolean };
  stopping: boolean;
  callerDeparted?: boolean;
  callerAttempt?: string;
  startup?: Promise<void>;
  connectionPreparation?: { cancel(): void; close(): Promise<void> };
  stopPromise?: Promise<boolean>;
  leavePromise?: Promise<boolean>;
  cleanupError?: unknown;
  disposeListeners: () => void;
};

export function bindMatrixRtcNodeConnection(calls: ReadonlyMap<string, ActiveCall>) {
  return (source: Omit<MatrixRtcNodeInvokeSource, "sessionKey"> & { roomId: string }) => {
    const call = calls.get(source.roomId);
    const scope = call?.nodeInvokeScope;
    if (
      !call?.joined ||
      call.stopping ||
      call.abort.signal.aborted ||
      !scope ||
      scope.agentId !== source.agentId ||
      scope.userId !== source.userId ||
      scope.deviceId !== source.deviceId
    ) {
      return undefined;
    }
    return {
      signal: call.abort.signal,
      assertInvokeSession(sessionKey: string) {
        call.abort.signal.throwIfAborted();
        if (sessionKey !== scope.sessionKey) {
          throw new Error("Matrix Node requires the current Assistant Voice session");
        }
        scope.assertCurrent();
      },
    };
  };
}

export async function waitForCallCleanup(
  cleanup: Promise<unknown>,
  calls: ReadonlyMap<string, ActiveCall>,
  options?: MatrixRtcStopOptions,
): Promise<void> {
  if (options?.waitForCleanup) {
    await cleanup;
  } else {
    await raceWithTimeout(
      cleanup,
      CLEANUP_WAIT_TIMEOUT_MS,
      () => {
        throw new Error("MatrixRTC cleanup is still pending; retry controller.stop()");
      },
      { ref: false },
    );
  }
  if (calls.size > 0) {
    throw new AggregateError(
      [...calls.values()].map((call) => call.cleanupError),
      "MatrixRTC call cleanup failed; retry controller.stop()",
    );
  }
}

async function leaveMembership(call: ActiveCall) {
  if (!call.joined) {
    return;
  }
  call.leavePromise ??= call.session.leave();
  if (!(await call.leavePromise)) {
    throw new Error("MatrixRTC membership leave was not confirmed");
  }
  call.joined = false;
}

export async function stopCall(call: ActiveCall): Promise<void> {
  call.abort.abort();
  call.connectionPreparation?.cancel();
  const membership = Promise.resolve()
    .then(() => leaveMembership(call))
    .then(
      () => [],
      (error: unknown) => [error],
    );
  // Startup owns every handle until it settles, even after cancellation. Only
  // then can cleanup dispose a late transport or the engine that adopted it.
  await call.startup;
  call.disposeListeners();
  const errors: unknown[] = [];
  const preparationClosed = Promise.resolve()
    .then(() => call.connectionPreparation?.close())
    .then(
      () => {
        call.connectionPreparation = undefined;
      },
      (error: unknown) => {
        errors.push(error);
      },
    );
  try {
    if (call.engine) {
      await call.engine.stop();
      call.engine = undefined;
    } else if (call.transport) {
      try {
        await call.transport.stop();
      } finally {
        await call.transport.dispose();
      }
      call.transport = undefined;
    }
  } catch (error) {
    errors.push(error);
  }
  await preparationClosed;
  errors.push(...(await membership));
  // Readiness holds cannot unload a provider while accepted output is still
  // draining or its transport teardown remains unconfirmed.
  try {
    if (!call.engine && !call.transport) {
      await call.greetingPreparation?.release();
      call.greetingPreparation = undefined;
      await call.preparation?.release();
      call.preparation = undefined;
    }
  } catch (error) {
    errors.push(error);
  }
  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, "MatrixRTC call cleanup failed");
  }
}
