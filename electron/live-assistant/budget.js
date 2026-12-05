// These are local ceilings. Only a main-owned, unexpired account grant can authorize spend.
const CEILINGS = Object.freeze({
  sttRequests: 12, sttAudioMs: 120000, sttBilledMs: 180000,
  llmRequests: 20, llmTokens: 12000, ttsRequests: 12, ttsCharacters: 1800,
});
const DEFAULT_RETRY_MS = 60000;

function createBudget({ getAccountGrant, now }) {
  const used = Object.fromEntries(Object.keys(CEILINGS).map(key => [key, 0]));
  let retryAt = 0;

  function check(cost = {}) {
    const time = now();
    if (time < retryAt) return 'RATE_LIMITED';
    if (!Object.keys(cost).length) return null;
    const grant = getAccountGrant();
    if (!Number.isSafeInteger(grant?.expiresAt) || grant.expiresAt <= time) return 'CAPACITY_UNVERIFIED';
    for (const [key, charge] of Object.entries(cost)) {
      const limit = grant.limits?.[key];
      if (!Number.isSafeInteger(limit) || limit < 0) return 'CAPACITY_UNVERIFIED';
      if (!Number.isSafeInteger(charge) || charge < 1 || used[key] + charge > Math.min(limit, CEILINGS[key])) return 'BUDGET_EXHAUSTED';
    }
    return null;
  }

  return {
    check,
    reserve(cost) {
      const denied = check(cost);
      if (denied) return denied;
      for (const [key, charge] of Object.entries(cost)) used[key] += charge;
      return null;
    },
    rateLimit(retryAfterMs) {
      const time = now();
      const delay = Number.isSafeInteger(retryAfterMs) && retryAfterMs >= 0 ? retryAfterMs : DEFAULT_RETRY_MS;
      retryAt = Math.max(retryAt, time + Math.max(1000, Math.min(delay, Number.MAX_SAFE_INTEGER - time)));
    },
    retryAt: () => now() < retryAt ? retryAt : null,
    sttUsage: () => ({ requests: used.sttRequests, audioSeconds: used.sttAudioMs / 1000, billedSeconds: used.sttBilledMs / 1000 }),
  };
}

module.exports = { createBudget };
