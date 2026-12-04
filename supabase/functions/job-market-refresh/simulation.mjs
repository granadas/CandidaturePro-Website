const SCENARIOS = Object.freeze({
  standard: { startingCredits: 0, requests: 18 },
  "near-limit": { startingCredits: 95, requests: 18 },
  "at-limit": { startingCredits: 100, requests: 18 },
  concurrent: { startingCredits: 99, requests: 8 }
});

/**
 * Simulate the shared 100-credit reservation budget entirely in memory.
 * This is a deterministic dry-run model; it does not call Supabase or a provider.
 */
export async function simulateRefreshBudget(scenario = "standard") {
  const preset = SCENARIOS[scenario];
  if (!preset) throw new RangeError("Scénario de simulation inconnu.");

  let used = preset.startingCredits;
  let queue = Promise.resolve();
  const reserve = () => {
    const attempt = queue.then(() => {
      if (used + 1 > 100) return false;
      used += 1;
      return true;
    });
    queue = attempt.then(() => undefined);
    return attempt;
  };

  const accepted = await Promise.all(
    Array.from({ length: preset.requests }, () => reserve())
  );
  const grantedReservations = accepted.filter(Boolean).length;

  return {
    scenario,
    startingCredits: preset.startingCredits,
    requests: preset.requests,
    grantedReservations,
    blockedReservations: preset.requests - grantedReservations,
    monthCreditsAfter: used,
    remainingCredits: Math.max(0, 100 - used)
  };
}
