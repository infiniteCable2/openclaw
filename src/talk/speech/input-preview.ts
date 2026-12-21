import type { SpeechSessionStartParams } from "./types.js";

// Only presentation owns speculative text. No harness turn, transcript or
// input reservation is created until the provider commits a final result.
export function createSpeechInputPreview(
  params: Pick<SpeechSessionStartParams, "wantsInputPreview" | "onInputPreview">,
  stopped: () => boolean,
  isEcho: (text: string) => boolean,
) {
  let current: string | undefined;
  let captureId: string | undefined;
  let visible: string | undefined;
  let rev = 0;
  const enabled = () => {
    try {
      return !stopped() && Boolean(params.onInputPreview) && params.wantsInputPreview?.() === true;
    } catch {
      return false;
    }
  };
  function publish(utteranceId: string, text?: string) {
    if (!enabled()) {
      return;
    }
    try {
      params.onInputPreview?.({
        utteranceId,
        ...(captureId ? { captureId } : {}),
        inputRev: ++rev,
        ...(text ? { text } : {}),
      });
    } catch {
      /* Optional display cannot abort input. */
    }
  }
  function clear(id?: string) {
    if (!id || id !== current) {
      return;
    }
    current = undefined;
    if (visible !== undefined) {
      publish(id);
    }
    visible = undefined;
  }
  return {
    enabled,
    begin(id: string, capture?: string) {
      if (id !== current) {
        clear(current);
        current = id;
        captureId = capture;
      }
    },
    clear,
    partial(raw: string, context?: { utteranceId: string }) {
      const id = context?.utteranceId;
      if (!id || id !== current || !enabled()) {
        return;
      }
      const text = raw
        .trim()
        .slice(0, 2048)
        .replace(/[\uD800-\uDBFF]$/u, "");
      if (text === visible) {
        return;
      }
      if (!text || isEcho(text)) {
        if (visible !== undefined) {
          publish(id);
        }
        visible = undefined;
        return;
      }
      visible = text;
      publish(id, text);
    },
    finish(id?: string) {
      if (!id || id !== current) {
        return {};
      }
      current = undefined;
      visible = undefined;
      return enabled()
        ? { utteranceId: id, ...(captureId ? { captureId } : {}), inputRev: ++rev }
        : {};
    },
  };
}
