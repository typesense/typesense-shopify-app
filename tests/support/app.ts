import type { ToolConfig } from "@server/config/toolConfig";
import type { Nodes } from "@server/domain/connection";
import { createLogger, type Logger } from "@server/lib/log";
import { Redacted } from "@server/lib/redacted";

// short windows, so a test waits a fraction of a second for a refetch
export const testConfig = (
  shop: string,
  typesense: { readonly nodes: Nodes; readonly apiKey: string },
  overrides: Partial<ToolConfig> = {},
): ToolConfig => ({
  path: "test",
  shop,
  nodes: typesense.nodes,
  nearestNode: undefined,
  connectionTimeoutSeconds: undefined,
  storefront: { nodes: typesense.nodes, nearestNode: undefined },
  import: { documentsPerRequest: 1000, timeoutSeconds: 60, retrySeconds: 0 },
  bulk: { pollSeconds: 1 },
  refetch: { idsPerRequest: 50, quietSeconds: 0.05, maxWaitSeconds: 1 },
  reconcile: { contentIntervalMinutes: 15 },
  namespace: undefined,
  seeds: { indexing: {} },
  cleanupOnUninstall: true,
  logLevel: "debug",
  appUrl: "https://app.example.com",
  shopifyApiKey: "test-key",
  shopifyApiSecret: new Redacted("test-secret"),
  typesenseAdminApiKey: new Redacted(typesense.apiKey),
  ...overrides,
});

export interface LogEntry {
  readonly level: string;
  readonly msg: string;
  readonly [field: string]: unknown;
}

export const capturedLogger = (): { readonly log: Logger; readonly entries: ReadonlyArray<LogEntry> } => {
  const entries: Array<LogEntry> = [];
  const log = createLogger({
    level: "debug",
    now: Date.now,
    write: (line) => {
      const entry: LogEntry = JSON.parse(line);
      entries.push(entry);
    },
  });
  return { log, entries };
};
