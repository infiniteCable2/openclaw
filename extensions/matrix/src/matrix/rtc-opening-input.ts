import type { MeetingRealtimeAudioEngineHandle } from "openclaw/plugin-sdk/meeting-runtime";

const FRAME_SAMPLES = 480;
const MAX_SAMPLES = 800 * FRAME_SAMPLES;
const MAX_BATCH_SAMPLES = 8 * FRAME_SAMPLES;

export const MATRIX_RTC_OPENING_AUDIO = {
  prefix: {
    sampleRate: 48_000,
    frameSamples: FRAME_SAMPLES,
    maxSamples: MAX_SAMPLES,
    maxBatchSamples: MAX_BATCH_SAMPLES,
  },
  // The RTC bridge emits mono PCM16 at 24 kHz. Hold at most two seconds of live input.
  maxLiveBytes: 2 * 24_000 * 2,
} as const;

/** Synchronous input lease for one already admitted Talk session. */
export type MatrixRtcOpeningInput = NonNullable<MeetingRealtimeAudioEngineHandle["openingAudio"]>;

type Reply =
  | { type: "opening_ready" }
  | { type: "opening_ack"; end_sample: number }
  | { type: "opening_live_applied"; live_start_sample: number }
  | { type: "opening_discard_applied" };
type TerminalReply = Extract<Reply, { type: "opening_live_applied" | "opening_discard_applied" }>;

function isSamplePosition(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_SAMPLES &&
    value % FRAME_SAMPLES === 0
  );
}

/** The caller admits the encrypted device and call envelope before invoking receive(). */
export function createMatrixRtcOpeningInputReceiver(params: {
  getInput: () => MatrixRtcOpeningInput | undefined;
  send: (reply: Reply) => Promise<void>;
  onSendFailure: () => void;
  onSettled: () => void;
}) {
  let closed = false;
  let probed = false;
  let sending = false;
  let pending: Reply | undefined;
  let terminal: TerminalReply | undefined;

  const flush = async () => {
    if (closed || sending) {
      return;
    }
    sending = true;
    try {
      while (pending && !closed) {
        const reply = pending;
        pending = undefined;
        try {
          if (params.getInput()) {
            await params.send(reply);
          }
        } catch {
          if (!closed) {
            params.onSendFailure();
          }
        }
      }
    } finally {
      sending = false;
    }
  };

  const replyWith = (reply: Reply) => {
    pending = reply;
    void flush();
  };

  return {
    receive(content: Record<string, unknown>) {
      const type = content.type;
      if (
        closed ||
        (type !== "opening_probe" &&
          type !== "opening_append" &&
          type !== "opening_live" &&
          type !== "opening_discard")
      ) {
        return;
      }
      const input = params.getInput();
      if (!input) {
        return;
      }
      if (terminal) {
        if (
          (terminal.type === "opening_discard_applied" && type === "opening_discard") ||
          (terminal.type === "opening_live_applied" &&
            type === "opening_live" &&
            content.live_start_sample === terminal.live_start_sample)
        ) {
          replyWith(terminal);
        }
        return;
      }
      if (type === "opening_probe") {
        probed = true;
        // A probe retry must not replace a waiting cumulative audio acknowledgement.
        if (!pending) {
          replyWith({ type: "opening_ready" });
        }
        return;
      }
      if (!probed) {
        return;
      }
      if (type === "opening_discard") {
        if (input.discard()) {
          terminal = { type: "opening_discard_applied" };
          params.onSettled();
          replyWith(terminal);
        }
        return;
      }
      if (type === "opening_live") {
        const start = content.live_start_sample;
        if (isSamplePosition(start) && input.startLive(start)) {
          terminal = { type: "opening_live_applied", live_start_sample: start };
          params.onSettled();
          replyWith(terminal);
        }
        return;
      }
      const { start_sample: start, end_sample: end, pcm } = content;
      if (
        !isSamplePosition(start) ||
        !isSamplePosition(end) ||
        end <= start ||
        end - start > MAX_BATCH_SAMPLES ||
        typeof pcm !== "string" ||
        pcm.length !== Math.ceil(((end - start) * 2) / 3) * 4
      ) {
        return;
      }
      const decoded = Buffer.from(pcm, "base64");
      try {
        if (decoded.length !== (end - start) * 2 || decoded.toString("base64") !== pcm) {
          return;
        }
        const accepted = input.append(start, end, decoded);
        if (accepted !== undefined) {
          replyWith({ type: "opening_ack", end_sample: accepted });
        }
      } finally {
        decoded.fill(0);
      }
    },
    close() {
      closed = true;
      pending = undefined;
    },
  };
}
