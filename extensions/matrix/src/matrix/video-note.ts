export const MATRIX_VIDEO_NOTE = "io.github.infinitecable2.video_note";

export function isMatrixVideoNote(type: unknown, marker: unknown): boolean {
  return (
    type === "m.video" && marker !== null && typeof marker === "object" && !Array.isArray(marker)
  );
}
