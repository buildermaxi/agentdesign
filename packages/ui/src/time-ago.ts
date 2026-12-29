/** "just now", "5 min ago", "4 h ago", "yesterday", "9 days ago", then the date. */
export function timeAgo(iso: string, now: number): string {
  const seconds = Math.max(0, (now - Date.parse(iso)) / 1000);
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h ago`;
  if (seconds < 30 * 86_400) {
    const days = Math.round((startOfDay(now) - startOfDay(Date.parse(iso))) / 86_400_000);
    return days <= 1 ? "yesterday" : `${days} days ago`;
  }
  return `on ${iso.slice(0, 10)}`;
}

/** `29 Dec, 14:32`, where the person is: when something that lasts began. */
export const timeAt = (time: number): string =>
  new Date(time).toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });

/** The midnight that began the day of `time`, in the local time zone. */
function startOfDay(time: number): number {
  return new Date(time).setHours(0, 0, 0, 0);
}
