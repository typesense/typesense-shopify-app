import { Result } from "better-result";
import { Client } from "typesense";
import { CONNECTION_TIMEOUT_SECONDS, type Node } from "../domain/connection";
import type { Redacted } from "../lib/redacted";
import { TypesenseRequestError } from "./errors";
import type { Labelled, LabelledClient, Operation } from "./operations";

export interface ClusterConfig {
  readonly nodes: ReadonlyArray<Node>;
  readonly nearestNode: Node | null;
  readonly apiKey: Redacted;
  readonly connectionTimeoutSeconds?: number;
  readonly numRetries?: number;
}

export type Document = Record<string, unknown>;

export type Call<A> = Promise<Result<A, TypesenseRequestError>>;

export interface TypesenseCluster {
  // the client retries 5xx, a lagging cluster included, and network errors across the nodes
  readonly client: Client;
  // a client call whose rejection becomes an error value. f must return the promise of the named method
  request<O extends Operation, A>(
    operation: O,
    f: (client: LabelledClient) => Labelled<Promise<A>, NoInfer<O>>,
  ): Call<A>;
}

const statusOf = (cause: unknown): number | null =>
  typeof cause === "object" && cause !== null && "httpStatus" in cause && typeof cause.httpStatus === "number"
    ? cause.httpStatus
    : null;

const toRequestError =
  (operation: Operation) =>
  (cause: unknown): TypesenseRequestError =>
    new TypesenseRequestError({
      operation,
      status: statusOf(cause),
      message: cause instanceof Error ? cause.message : String(cause),
    });

// a 404 on a lookup means absent
export const absentOnNotFound = <A>(
  result: Result<A, TypesenseRequestError>,
): Result<A | null, TypesenseRequestError> => (result.isErr() && result.error.isNotFound ? Result.ok(null) : result);

// a 404 on a delete means already gone
export const ignoreNotFound = <A>(result: Result<A, TypesenseRequestError>): Result<void, TypesenseRequestError> =>
  result.isErr() && !result.error.isNotFound ? Result.err(result.error) : Result.ok(undefined);

const clientNode = (node: Node) => ({
  host: node.host,
  port: node.port,
  protocol: node.protocol,
  ...(node.path !== undefined ? { path: node.path } : {}),
});

export const createCluster = (config: ClusterConfig): TypesenseCluster => {
  const client = new Client({
    nodes: config.nodes.map(clientNode),
    ...(config.nearestNode !== null ? { nearestNode: clientNode(config.nearestNode) } : {}),
    apiKey: config.apiKey.value(),
    connectionTimeoutSeconds: config.connectionTimeoutSeconds ?? CONNECTION_TIMEOUT_SECONDS,
    numRetries: config.numRetries ?? 3,
    retryIntervalSeconds: 1,
    logLevel: "silent",
  });
  return {
    client,
    request: (operation, f) => Result.tryPromise({ try: () => f(client), catch: toRequestError(operation) }),
  };
};
