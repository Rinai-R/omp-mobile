const pad = (value: number) => String(value).padStart(2, "0");

/** The phone's local clock. Recheck all fields to reject invalid dates and DST gaps. */
export function localMinute(at: number): string {
  const date = new Date(at);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function parseLocalMinute(text: string): number | undefined {
  const match = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d)$/.exec(text.trim());
  if (!match) return undefined;
  const at = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5])).getTime();
  return localMinute(at) === match[0] ? at : undefined;
}

/** Include the offset at that instant, even when it differs from today's. */
export function scheduleTime(at: number): string {
  const date = new Date(at);
  const offset = -date.getTimezoneOffset();
  const minutes = Math.abs(offset);
  return `${localMinute(at)}:${pad(date.getSeconds())} UTC${offset < 0 ? "-" : "+"}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}
