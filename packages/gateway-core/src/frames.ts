/**
 * Building and reading already-serialized frames.
 *
 * No dependencies on purpose: it's the hottest part of the gateway and the only one
 * worth being able to test without starting anything.
 *
 * The envelope (`op`, `t`, `s`, `d`) is the same in both gateways: the people's one sends our
 * events (`GatewayEvent`) and the bots' one (docs/12, 12.3) sends Discord's names, so the
 * event is any string. It goes into the frame as is: only event names we wrote ourselves,
 * never text from a client.
 */

/**
 * Serializes the payload **once per event**, not once per recipient (docs/03,
 * rule 1). The envelope, which is a short string, is then built for each session,
 * because the `s` is different in each one.
 */
export function serializePayload(data: unknown): string {
  return JSON.stringify(data ?? null);
}

export function dispatchFrame(event: string, payload: string, seq: number): string {
  return `{"op":0,"t":"${event}","s":${String(seq)},"d":${payload}}`;
}

/**
 * Pulls the `s` out of a frame without parsing the whole JSON: it's already serialized and
 * only a number is needed, so parsing all of it would be throwing work away.
 */
export function seqOf(frame: string): number | null {
  const marker = '"s":';
  const start = frame.indexOf(marker);
  if (start === -1) return null;

  const from = start + marker.length;
  let end = from;
  while (end < frame.length && frame.charCodeAt(end) >= 48 && frame.charCodeAt(end) <= 57) end++;
  if (end === from) return null;

  return Number.parseInt(frame.slice(from, end), 10);
}
