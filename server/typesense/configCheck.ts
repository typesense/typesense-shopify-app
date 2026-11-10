import type { Node } from "../domain/connection";
import { createCluster, type ClusterConfig, type TypesenseCluster } from "./cluster";
import { probeConfig } from "./clusterStatus";
import { KEY_PREFIX_LENGTH, listKeys } from "./keys";
import type { ShopNamespace } from "./namespace";
import { type Alias, missingAdminAccess } from "./naming";

export interface ConfigCheck {
  // what a developer has to fix in the config file, the env or the cluster
  problems(): Promise<ReadonlyArray<string>>;
}

export interface ConfigCheckDeps {
  readonly cluster: TypesenseCluster;
  readonly config: ClusterConfig;
  readonly namespace: ShopNamespace;
  // the aliases the settings turn on, the key needs no others
  readonly indexed: ReadonlyArray<Alias>;
}

export const nodeLabel = (node: Node): string => `${node.protocol}://${node.host}:${node.port}${node.path ?? ""}`;

export const createConfigCheck = ({ cluster, config, namespace, indexed }: ConfigCheckDeps): ConfigCheck => {
  const nodes = [...config.nodes, ...(config.nearestNode === null ? [] : [config.nearestNode])];
  const probes = nodes.map((node) => ({
    node,
    cluster: createCluster(probeConfig({ ...config, nodes: [node], nearestNode: null })),
  }));

  const nodeHealth = async (): Promise<ReadonlyArray<string>> => {
    const answers = await Promise.all(
      probes.map(async (probe) => {
        const health = await probe.cluster.request("health.retrieve", (c) => c.health.retrieve());
        if (health.isOk()) {
          return [];
        }
        const { status, message } = health.error;
        return [
          status === null
            ? `Node ${nodeLabel(probe.node)} is unreachable: ${message}`
            : `Node ${nodeLabel(probe.node)} is not ready: ${message}`,
        ];
      }),
    );
    return answers.flat();
  };

  // the bootstrap key is not listed and can do everything
  const adminKey = async (): Promise<ReadonlyArray<string>> => {
    const ns = await namespace.get();
    if (ns.isErr()) {
      return [];
    }
    const listed = await listKeys(cluster);
    if (listed.isErr()) {
      const status = listed.error._tag === "TypesenseRequestError" ? listed.error.status : null;
      return status === 401 || status === 403
        ? ["The admin key cannot list API keys (keys:list), its permissions could not be checked"]
        : [];
    }
    const prefix = config.apiKey.value().slice(0, KEY_PREFIX_LENGTH);
    const [match, ...others] = listed.value.filter((key) => key.value_prefix === prefix);
    if (match === undefined || others.length > 0) {
      return [];
    }
    const missing = missingAdminAccess(match, ns.value, indexed);
    return missing.length === 0 ? [] : [`The admin key is missing ${missing.join(", ")}`];
  };

  const problems = async (): Promise<ReadonlyArray<string>> => {
    const [nodeProblems, keyProblems] = await Promise.all([nodeHealth(), adminKey()]);
    return [...nodeProblems, ...keyProblems];
  };

  return { problems };
};
