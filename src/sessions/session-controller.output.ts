import { startReplyInput } from "./reply-operation-state.js";
/** Output facts stay with one operation through steering and backend replacement. */
export function createReplyOperationOutput(isCurrent: () => boolean) {
  let speechOutputOwner: object | undefined;
  let speechOutputOwnerBound = false;
  let acceptedSteeredInboundAudio = false;
  let sourceReply = startReplyInput();
  const sourceReplyListeners = new Set<() => void>();
  return {
    get speechOutputOwner() {
      return speechOutputOwner;
    },
    bindSpeechOutputOwner: (nextOwner: object | undefined) => {
      if (!isCurrent() || (speechOutputOwnerBound && speechOutputOwner !== nextOwner)) {
        throw new Error("Reply operation speech output owner is unavailable or changed");
      }
      speechOutputOwner = nextOwner;
      speechOutputOwnerBound = true;
    },
    get acceptedSteeredInboundAudio() {
      return acceptedSteeredInboundAudio;
    },
    get sourceReplyProgress() {
      return sourceReply.progress;
    },
    get sourceReplyDelivered() {
      return sourceReply.delivered;
    },
    markSteeredInputAccepted: ({ inboundAudio }: { inboundAudio: boolean }) => {
      acceptedSteeredInboundAudio ||= inboundAudio;
      sourceReply = startReplyInput(sourceReply);
    },
    markSourceReplyDelivered: () => {
      if (!sourceReply.delivered) {
        sourceReply.delivered = true;
        sourceReplyListeners.forEach((listener) => listener());
      }
    },
    onSourceReplyDelivered: (listener: () => void) => {
      sourceReplyListeners.add(listener);
      return () => sourceReplyListeners.delete(listener);
    },
  };
}
