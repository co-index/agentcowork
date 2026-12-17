/** One JSON line on stderr for rare events worth keeping in the container log. */
export function logEvent(event: string, fields: Record<string, unknown>): void {
  console.warn(JSON.stringify({ time: new Date().toISOString(), event, ...fields }));
}
