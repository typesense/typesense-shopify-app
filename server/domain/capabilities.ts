import { z } from "zod";

export const AnalyticsState = z.enum(["enabled", "disabled", "unknown"]);
export type AnalyticsState = z.infer<typeof AnalyticsState>;

export const Capabilities = z.object({
  serverVersion: z.string(),
  healthy: z.boolean(),
  analytics: AnalyticsState,
  analyticsFlushIntervalSeconds: z.number().nullable(),
  curationSets: z.boolean(),
  synonymSets: z.boolean(),
  stopwords: z.boolean(),
  presets: z.boolean(),
  vectorSearch: z.boolean(),
  builtinEmbeddingModels: z.boolean(),
  nlSearch: z.boolean(),
  conversationalSearch: z.boolean(),
  unionSearch: z.boolean(),
  readLagOk: z.boolean(),
  writeLagOk: z.boolean(),
  probedAt: z.string(),
});
export type Capabilities = z.infer<typeof Capabilities>;

export type ReleaseChannel = "release" | "rc" | "nightly";

export interface ServerVersion {
  readonly major: number;
  readonly minor: number;
  readonly channel: ReleaseChannel;
  readonly raw: string;
}

// a nightly build reports no number and is newer than every release, an rc counts as the release it leads to
export const parseServerVersion = (raw: string): ServerVersion => {
  const value = raw.trim().toLowerCase();
  if (value.startsWith("nightly")) {
    return { major: 0, minor: 0, channel: "nightly", raw };
  }
  const match = /^v?([0-9]+)(?:\.([0-9]+))?/.exec(value);
  if (match === null) {
    return { major: 0, minor: 0, channel: "release", raw };
  }
  const channel = /[.-]rc[0-9]*$/.test(value) ? "rc" : "release";
  return { major: Number(match[1]), minor: Number(match[2] ?? 0), channel, raw };
};

export const versionAtLeast = (version: ServerVersion, major: number, minor = 0): boolean =>
  version.channel === "nightly" || version.major > major || (version.major === major && version.minor >= minor);
