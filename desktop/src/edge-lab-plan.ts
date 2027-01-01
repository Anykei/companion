import { interestAllowed, interestClass } from './walk-plan.ts';
import type { InterestSnapshot } from './walk-plan.ts';

export function chooseLabEdge(snapshot: InterestSnapshot, target: { available: boolean; aligned: boolean },
  time: number, deadline: number, random: () => number) {
  if (!target.available || !target.aligned || !Number.isFinite(time) || !Number.isFinite(deadline)
      || time < deadline || time - deadline > 1000
      || !interestAllowed(snapshot) || !snapshot.idle_activities || snapshot.recent[0] === 'edge') return false;
  return interestClass(snapshot.walk_weights, snapshot.tone === 'calm', true, false, random)?.kind === 'activity';
}
