/** Physical pixels of the visible destination in the current media session. */
export type TalkOutputViewport =
  | { type: "viewport-v1"; generation: number; available: false }
  | {
      type: "viewport-v1";
      generation: number;
      available: true;
      presentation: "dot" | "full";
      width: number;
      height: number;
    };

function integer(value: unknown, maximum: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= maximum;
}

export function readTalkOutputViewport(value: unknown): TalkOutputViewport | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  const { type, generation, available, presentation, width, height } = obj;
  if (type !== "viewport-v1" || !integer(generation, 0xffff_ffff)) {
    return undefined;
  }
  if (available === false && Object.keys(obj).length === 3) {
    return { type, generation, available };
  }
  if (
    available === true &&
    Object.keys(obj).length === 6 &&
    (presentation === "dot" || presentation === "full") &&
    integer(width, 16384) &&
    integer(height, 16384)
  ) {
    return { type, generation, available, presentation, width, height };
  }
  return undefined;
}
