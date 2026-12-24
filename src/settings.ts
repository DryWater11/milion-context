export const defaults = {
  port: 17980,
  upstreamProxy: undefined as string | undefined,
  sessionExpiryDays: 30,
  modelContextLimit: 256_000,
  maxContextPercent: 85,
  emergencyPercent: 97,
  nudgeGrowthTokens: 60_000,
  largeResults: false,
  images: false,
};

export type Settings = typeof defaults;
