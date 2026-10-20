import { Result } from "better-result";
import { z } from "zod";
import { decode } from "../lib/decode";
import type { DecodeFailed } from "../lib/errors";
import type { ClusterConfig, TypesenseCluster } from "./cluster";
import type { TypesenseRequestError } from "./errors";

export interface ClusterHealth {
  readonly serverVersion: string;
  // false while the node has not caught up with the leader
  readonly healthy: boolean;
  readonly probedAt: string;
}

export interface ClusterSnapshot {
  // the last probe that reached the cluster
  readonly health: ClusterHealth | null;
  readonly lastProbeAt: string | null;
  readonly lastError: string | null;
}

export type ProbeError = TypesenseRequestError | DecodeFailed;

export interface ClusterStatus {
  probe(): Promise<Result<ClusterHealth, ProbeError>>;
  snapshot(): ClusterSnapshot;
}

export interface ClusterStatusDeps {
  // built with probeConfig
  readonly cluster: TypesenseCluster;
  readonly now: () => number;
}

// a probe reports an unreachable cluster within seconds and is not retried
export const probeConfig = (config: ClusterConfig): ClusterConfig => ({
  ...config,
  connectionTimeoutSeconds: 2,
  numRetries: 0,
});

const Debug = z.object({ version: z.string() });

export const createClusterStatus = ({ cluster, now }: ClusterStatusDeps): ClusterStatus => {
  let snapshot: ClusterSnapshot = { health: null, lastProbeAt: null, lastError: null };
  let started = 0;
  let recorded = 0;

  // a probe that started before the last recorded one leaves the snapshot alone
  const record = (sequence: number, startedAt: number, result: Result<ClusterHealth, ProbeError>) => {
    if (sequence < recorded) {
      return;
    }
    recorded = sequence;
    const lastProbeAt = new Date(startedAt).toISOString();
    snapshot = result.isOk()
      ? { health: result.value, lastProbeAt, lastError: null }
      : { ...snapshot, lastProbeAt, lastError: result.error.message };
  };

  const probe = async (): Promise<Result<ClusterHealth, ProbeError>> => {
    started += 1;
    const sequence = started;
    const startedAt = now();
    // /health answers 200 when the node has caught up and 503 when it has not. any other failure fails the probe
    const health = await cluster.request("health.retrieve", (c) => c.health.retrieve());
    const result =
      health.isErr() && health.error.status !== 503
        ? Result.err(health.error)
        : await cluster
            .request("debug.retrieve", (c) => c.debug.retrieve())
            .then(Result.andThen((debug) => decode(Debug, debug, "typesense debug")))
            .then(
              Result.map((debug): ClusterHealth => ({
                serverVersion: debug.version,
                healthy: health.isOk(),
                probedAt: new Date(startedAt).toISOString(),
              })),
            );
    record(sequence, startedAt, result);
    return result;
  };

  return { probe, snapshot: () => snapshot };
};
