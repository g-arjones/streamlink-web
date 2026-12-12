import type { StreamView } from "../api/types";

const MAX_CHANNEL = 9999;

export function orderedFavorites(streams: readonly StreamView[]) {
  return streams
    .filter((stream) => stream.is_favorite)
    .sort((a, b) => (a.channel_number ?? 0) - (b.channel_number ?? 0));
}

// Mirror the server's allocation rules for the form preview. The server decides
// the final assignment, including when another client saves while this form is open.
export function previewChannel(
  favorites: readonly StreamView[],
  editingId: string | undefined,
  value: string,
) {
  const occupied = new Set<number>();
  let highest = 0;
  for (const stream of favorites) {
    if (stream.id !== editingId && stream.channel_number != null) {
      occupied.add(stream.channel_number);
      highest = Math.max(highest, stream.channel_number);
    }
  }
  let suggested = highest + 1;
  if (suggested > MAX_CHANNEL) {
    suggested = 1;
    while (occupied.has(suggested)) suggested++;
  }
  const automatic = !editingId && value === "";
  const number = automatic ? suggested : Number(value);
  let error = "";
  if (automatic && suggested > MAX_CHANNEL) error = "All channel numbers are in use.";
  else if (!automatic && !/^[1-9][0-9]{0,3}$/.test(value)) {
    error = "Enter a whole number from 1 to 9999 without leading zeros.";
  }
  let end = number;
  while (occupied.has(end)) end++;
  if (!error && end > MAX_CHANNEL) {
    error = "Cannot shift channels past 9999. Choose another number.";
  }
  return { suggested, error, shifted: end - number };
}
