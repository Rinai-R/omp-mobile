import type { Probe } from "./probe";
import type { Machine, SessionSummary } from "./types";

export interface WaitingSession {
  machine: Machine;
  session: SessionSummary;
}

/** Only a selected account host has a tunnel. Presence on the relay doesn't verify its requests. */
export function otherWaitingSessions(machines: readonly Machine[], currentId: string, probes: ReadonlyMap<string, Probe>): WaitingSession[] {
  const entries: WaitingSession[] = [];
  for (const machine of machines) {
    if (machine.id === currentId || machine.relay?.account !== undefined) continue;
    const probe = probes.get(machine.id);
    if (probe?.state !== "online") continue;
    for (const session of probe.waiting) entries.push({ machine, session });
  }
  return entries.sort((a, b) => a.session.updatedAt - b.session.updatedAt);
}
