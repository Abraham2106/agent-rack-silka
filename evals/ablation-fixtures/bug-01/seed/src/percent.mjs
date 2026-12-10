// Fictional fixture: percent clamping helper.
export function clampPercent(value) {
  if (value < 0) return 0;
  if (value > 100) return 0;
  return value;
}
