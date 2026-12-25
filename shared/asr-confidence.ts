/** Spreadable `confidence` field: present only for a real probability in [0, 1]. */
export function asrConfidence(value: unknown): { confidence?: number } {
  return typeof value === 'number' && value >= 0 && value <= 1
    ? { confidence: Math.round(value * 1000) / 1000 }
    : {};
}
