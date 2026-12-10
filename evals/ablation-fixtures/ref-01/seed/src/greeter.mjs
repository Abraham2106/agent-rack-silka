// Fictional fixture: greeting helper. Behaviour is already correct;
// this task adds tests for it.
export function greet(name) {
  const trimmed = String(name ?? '').trim();
  return trimmed ? `Hello, ${trimmed}!` : 'Hello!';
}
