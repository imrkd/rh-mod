import { randomUUID } from 'node:crypto';
import { displayedBytes } from './wire.mjs';
import { UnknownOutcome } from './turn-lifecycle.mjs';

export function recordOversized(events, bytes, kind, reason =
  `The agent’s ${kind} was too large to read (${displayedBytes(bytes)}).`) {
  events.record?.('oversized-output', randomUUID(), reason);
  return reason;
}

export function lostResult(events, reason, partial) {
  if (partial?.trim()) events.record?.('partial-answer', 'last', partial);
  return new UnknownOutcome(reason);
}
