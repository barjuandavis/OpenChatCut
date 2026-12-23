export const THUMB_RENDER_VERSION = 1;

export function thumbKey(updatedAt: number): number {
  return updatedAt + THUMB_RENDER_VERSION;
}
