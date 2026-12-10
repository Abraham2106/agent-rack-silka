// Fictional fixture: report line formatting. The entry formatting is
// duplicated in both exported functions.
export function formatUserEntry(user) {
  return `${user.id}: ${user.name} (${user.status})`;
}

export function formatGuestEntry(guest) {
  return `${guest.id}: ${guest.name} (${guest.status})`;
}
