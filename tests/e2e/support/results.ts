import { writeFileSync } from "node:fs";

const RESULTS_PATH = new URL("../.results.json", import.meta.url);

const timings: Record<string, number> = {};

export const recordTiming = (name: string, ms: number) => {
  timings[name] = ms;
  console.info(`[e2e] ${name}: ${ms} ms`);
};

export const writeResults = (context: Record<string, unknown>) => {
  if (Object.keys(timings).length === 0) {
    return;
  }
  writeFileSync(RESULTS_PATH, `${JSON.stringify({ ranAt: new Date().toISOString(), ...context, timings }, null, 2)}\n`);
};
