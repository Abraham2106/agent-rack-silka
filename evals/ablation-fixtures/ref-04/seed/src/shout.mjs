// Fictional fixture: text casing helpers. Trimming and empty handling
// are duplicated in both exported functions.
export function shout(text) {
  const trimmed = text.trim();
  return trimmed ? `${trimmed.toUpperCase()}!` : '';
}

export function whisper(text) {
  const trimmed = text.trim();
  return trimmed ? `${trimmed.toLowerCase()}.` : '';
}
