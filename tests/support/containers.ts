import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import type { Nodes } from "@server/domain/connection";

export const TYPESENSE_API_KEY = "xyz";

const dockerHost = process.env.DOCKER_HOST ?? "";
if (dockerHost.includes(".colima") && process.env.TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE === undefined) {
  process.env.TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE = "/var/run/docker.sock";
}

export interface TypesenseHandle {
  readonly container: StartedTestContainer;
  readonly nodes: Nodes;
  readonly apiKey: string;
  stop(): Promise<void>;
}

// analytics is off unless a test asks for it, and then the flush waits for the test's own POST /analytics/flush
export const startTypesense = async ({
  analytics = false,
}: { readonly analytics?: boolean } = {}): Promise<TypesenseHandle> => {
  const image = process.env.TYPESENSE_TEST_IMAGE ?? "typesense/typesense:30.2";
  const analyticsFlags = analytics
    ? ["--enable-search-analytics=true", "--analytics-dir=/tmp/ts/analytics", "--analytics-flush-interval=3600"]
    : [];
  const container = await new GenericContainer(image)
    .withExposedPorts(8108)
    .withCommand(["--data-dir", "/tmp/ts", "--api-key", TYPESENSE_API_KEY, "--enable-cors", ...analyticsFlags])
    .withTmpFs({ "/tmp/ts": "rw" })
    .withWaitStrategy(Wait.forHttp("/health", 8108).forStatusCode(200))
    .start();
  const nodes: Nodes = [{ host: container.getHost(), port: container.getMappedPort(8108), protocol: "http" }];
  return {
    container,
    nodes,
    apiKey: TYPESENSE_API_KEY,
    stop: async () => {
      await container.stop();
    },
  };
};
