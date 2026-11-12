import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData, useRevalidator } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { z } from "zod";
import { decode } from "@server/lib/decode";
import type { BuildStatus } from "@server/state/documents";
import type { ProductLookup, SyncOverview } from "@server/sync/status";
import { ReconcileMode, SYNC_RESOURCES, SyncResource } from "@server/tasks/contracts";
import type { ClusterSnapshot } from "@server/typesense/clusterStatus";
import { nodeLabel } from "@server/typesense/configCheck";
import { failureMessage } from "../lib/errors.server";
import { app } from "../services.server";
import { authenticate } from "../shopify.server";

type ClusterState = "healthy" | "not_ready" | "error" | "not_probed";

const clusterOf = ({ health, lastProbeAt, lastError }: ClusterSnapshot) => {
  const state: ClusterState =
    lastError !== null ? "error" : health === null ? "not_probed" : health.healthy ? "healthy" : "not_ready";
  // a failed probe keeps the health of the last one that answered
  return { state, version: lastError === null ? (health?.serverVersion ?? null) : null, lastProbeAt, lastError };
};

type OverviewView =
  | { readonly ok: true; readonly value: SyncOverview }
  | { readonly ok: false; readonly error: string };

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);
  // a reload is the retry. the snapshot holds what the probe found, and the task logs a failure
  const [, problems, overview] = await Promise.all([
    app.tasks.run("connection.probe", {}, { retry: false }),
    app.configCheck.problems(),
    app.status.overview(),
  ]);
  return {
    nodes: app.config.nodes.map(nodeLabel),
    contentIntervalMinutes: app.config.reconcile.contentIntervalMinutes,
    cluster: clusterOf(app.clusterStatus.snapshot()),
    problems,
    overview: overview.match<OverviewView>({
      ok: (value) => ({ ok: true, value }),
      err: (error) => ({ ok: false, error: failureMessage(error) }),
    }),
  };
};

const Target = z.union([SyncResource, z.literal("all")]);
type Target = z.infer<typeof Target>;

const StatusForm = z.discriminatedUnion("intent", [
  z.object({ intent: z.literal("reindex"), resource: Target }),
  z.object({ intent: z.literal("cancel"), resource: Target }),
  z.object({ intent: z.literal("reconcile"), resource: Target, mode: ReconcileMode }),
  z.object({ intent: z.literal("lookup"), query: z.string().trim() }),
]);
type StatusForm = z.infer<typeof StatusForm>;

type ActionData =
  | { readonly kind: "notice"; readonly ok: boolean; readonly text: string }
  | { readonly kind: "lookup"; readonly lookup: ProductLookup };

const done = (text: string): ActionData => ({ kind: "notice", ok: true, text });
const failed = (text: string): ActionData => ({ kind: "notice", ok: false, text });

const resourcesOf = (target: Target) => (target === "all" ? SYNC_RESOURCES : [target]);

const OUTCOME_TEXT = { started: "started", running: "already running", disabled: "turned off" } as const;

const RESOURCE_LABEL: { readonly [R in SyncResource]: string } = {
  products: "Products",
  collections: "Collections",
  articles: "Blog posts",
  pages: "Pages",
};

const named = (resource: SyncResource) => RESOURCE_LABEL[resource].toLowerCase();

// a stored build can name a resource this release does not know
const buildLabel = (resource: string): string => {
  const known = SyncResource.safeParse(resource);
  return known.success ? RESOURCE_LABEL[known.data] : resource;
};

const answer = async (form: StatusForm): Promise<ActionData> => {
  switch (form.intent) {
    case "reindex": {
      const outcomes = app.actions.reindex(resourcesOf(form.resource));
      return done(`Reindex: ${outcomes.map((o) => `${named(o.resource)} ${OUTCOME_TEXT[o.outcome]}`).join(", ")}.`);
    }
    case "cancel": {
      // an error is a record write that failed after the builds were signalled. each build records its own cancel
      const cancelled = await app.actions.cancel(form.resource === "all" ? undefined : form.resource);
      return done(
        cancelled.isOk() && cancelled.value === 0
          ? "No build was running."
          : "Cancelling. The build stops within a few seconds.",
      );
    }
    case "reconcile": {
      const started = app.actions.reconcileNow(resourcesOf(form.resource), form.mode);
      return done(started.length === 0 ? "Nothing to reconcile." : `Reconciling ${started.map(named).join(", ")}.`);
    }
    case "lookup": {
      if (form.query === "") {
        return failed("Enter a product handle or id.");
      }
      const lookup = await app.status.lookupProduct(form.query);
      return lookup.isOk() ? { kind: "lookup", lookup: lookup.value } : failed(failureMessage(lookup.error));
    }
    default: {
      const unhandled: never = form;
      return unhandled;
    }
  }
};

export const action = async ({ request }: ActionFunctionArgs): Promise<ActionData> => {
  await authenticate.admin(request);
  const form = decode(StatusForm, Object.fromEntries(await request.formData()), "status form");
  return form.isOk() ? answer(form.value) : failed("That action is not available.");
};

type Tone = "info" | "success" | "warning" | "critical" | "neutral";

const MODE_LABEL: { readonly [M in ReconcileMode]: string } = { updated_at: "Changes", id_diff: "Full" };

const CLUSTER_BADGE: { readonly [S in ClusterState]: { readonly label: string; readonly tone: Tone } } = {
  healthy: { label: "Healthy", tone: "success" },
  not_ready: { label: "Not ready", tone: "warning" },
  error: { label: "Error", tone: "critical" },
  not_probed: { label: "Not probed", tone: "neutral" },
};

const BUILD_TONE: { readonly [S in BuildStatus]: Tone } = {
  PENDING: "info",
  RUNNING: "info",
  SWAPPING: "info",
  DONE: "success",
  CANCELLED: "warning",
  FAILED: "critical",
};

// the same text on the server and in the browser, and the schedules run in utc
const TIME = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", dateStyle: "medium", timeStyle: "short" });

const formatTime = (iso: string): string => `${TIME.format(new Date(iso))} UTC`;

const every = (minutes: number): string =>
  minutes === 1 ? "every minute" : minutes === 60 ? "every hour" : `every ${minutes} minutes`;

const tips = (contentIntervalMinutes: number) =>
  ({
    reindex: "Builds a new index from a full Shopify export, then switches search to it.",
    updated_at: `Refetches what changed in Shopify since the last run, to catch missed edits. Runs daily at 03:30 UTC for products and collections, and ${every(contentIntervalMinutes)} for blog posts and pages.`,
    id_diff: `Adds items missing from search and removes ones deleted in Shopify. Runs Sundays at 04:00 UTC for products and collections, and ${every(contentIntervalMinutes)} for blog posts and pages.`,
    cancel: "Stops the build before it switches search to the new index.",
  }) as const;

export default function StatusPage() {
  const { nodes, contentIntervalMinutes, cluster, problems, overview } = useLoaderData<typeof loader>();
  const tip = tips(contentIntervalMinutes);
  const fetcher = useFetcher<typeof action>();
  const lookupFetcher = useFetcher<typeof action>();
  const { revalidate } = useRevalidator();
  const busy = fetcher.state !== "idle";
  // an index not built yet is built by the startup steps, which can start after this load
  const building =
    overview.ok &&
    overview.value.resources.some(
      (r) =>
        r.active !== null ||
        r.reconciles.some((rc) => rc.runningSince !== null) ||
        (r.enabled && r.collection === null),
    );
  // a refresh that cannot read the overview, such as a node lagging under an import, keeps following
  const [following, setFollowing] = useState(building);
  if (overview.ok && following !== building) {
    setFollowing(building);
  }

  // follow a running build or reconcile without a reload
  useEffect(() => {
    const timer = following ? setInterval(() => void revalidate(), 5000) : undefined;
    return () => clearInterval(timer);
  }, [following, revalidate]);

  const submit = (fields: Record<string, string>) => void fetcher.submit(fields, { method: "post" });
  const notice = fetcher.data?.kind === "notice" ? fetcher.data : null;
  const badge = CLUSTER_BADGE[cluster.state];

  return (
    <s-page heading="Status">
      {notice ? <s-banner tone={notice.ok ? "success" : "critical"}>{notice.text}</s-banner> : null}
      {problems.length > 0 ? (
        <s-banner tone="warning" heading="Configuration problems">
          <s-unordered-list>
            {problems.map((p) => (
              <s-list-item key={p}>{p}</s-list-item>
            ))}
          </s-unordered-list>
        </s-banner>
      ) : null}

      <s-section heading="Cluster">
        <s-stack direction="block" gap="base">
          <s-grid gridTemplateColumns="auto 1fr" columnGap="large-200" rowGap="small-200" alignItems="center">
            <s-text color="subdued">Status</s-text>
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-badge tone={badge.tone}>{badge.label}</s-badge>
              {cluster.version ? <s-text color="subdued">Typesense {cluster.version}</s-text> : null}
            </s-stack>
            <s-text color="subdued">{nodes.length > 1 ? "Nodes" : "Node"}</s-text>
            <s-text>{nodes.join(", ")}</s-text>
            <s-text color="subdued">Last probe</s-text>
            <s-text>{cluster.lastProbeAt ? formatTime(cluster.lastProbeAt) : "Never"}</s-text>
          </s-grid>
          {cluster.lastError ? <s-banner tone="critical">{cluster.lastError}</s-banner> : null}
        </s-stack>
      </s-section>

      <s-section heading="Indexing">
        {overview.ok ? (
          <s-stack direction="block" gap="base">
            <s-stack direction="inline" gap="small-200">
              <s-tooltip id="reindex-all-tip">{tip.reindex}</s-tooltip>
              <s-button
                interestFor="reindex-all-tip"
                disabled={busy}
                onClick={() => submit({ intent: "reindex", resource: "all" })}
              >
                Reindex all
              </s-button>
              <s-tooltip id="reconcile-tip">{tip.updated_at}</s-tooltip>
              <s-button
                interestFor="reconcile-tip"
                disabled={busy}
                onClick={() => submit({ intent: "reconcile", resource: "all", mode: "updated_at" })}
              >
                Reconcile now
              </s-button>
              <s-tooltip id="full-reconcile-tip">{tip.id_diff}</s-tooltip>
              <s-button
                interestFor="full-reconcile-tip"
                disabled={busy}
                onClick={() => submit({ intent: "reconcile", resource: "all", mode: "id_diff" })}
              >
                Full reconcile
              </s-button>
            </s-stack>
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="primary">Resource</s-table-header>
                <s-table-header>Documents</s-table-header>
                <s-table-header>Build</s-table-header>
                <s-table-header>Last reconcile</s-table-header>
                <s-table-header>Actions</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {overview.value.resources.map((r) => (
                  <s-table-row key={r.resource}>
                    <s-table-cell>
                      <s-stack direction="block" gap="small-400">
                        <s-text>{RESOURCE_LABEL[r.resource]}</s-text>
                        {r.enabled ? null : <s-badge tone="neutral">Off</s-badge>}
                        {r.waiting > 0 ? <s-text color="subdued">{r.waiting} waiting to sync</s-text> : null}
                      </s-stack>
                    </s-table-cell>
                    <s-table-cell>{r.collection === null ? "Not built" : String(r.collection.documents)}</s-table-cell>
                    <s-table-cell>
                      {r.active ? (
                        <s-stack direction="block" gap="small-400">
                          <s-badge tone="info">{r.active.status.toLowerCase()}</s-badge>
                          {r.phase ? <s-text>{r.phase}</s-text> : null}
                          <s-text>{r.active.docsWritten} documents written</s-text>
                        </s-stack>
                      ) : r.lastFinished ? (
                        <s-stack direction="block" gap="small-400">
                          <s-badge tone={BUILD_TONE[r.lastFinished.status]}>
                            {r.lastFinished.status.toLowerCase()}
                          </s-badge>
                          {r.lastFinished.finishedAt ? (
                            <s-text color="subdued">{formatTime(r.lastFinished.finishedAt)}</s-text>
                          ) : null}
                        </s-stack>
                      ) : (
                        "None yet"
                      )}
                    </s-table-cell>
                    <s-table-cell>
                      <s-stack direction="block" gap="small-400">
                        {r.reconciles.map((rc) =>
                          rc.runningSince ? (
                            <s-badge key={rc.mode} tone="info">
                              {MODE_LABEL[rc.mode]}: running since {formatTime(rc.runningSince)}
                            </s-badge>
                          ) : (
                            <s-text key={rc.mode} color="subdued">
                              {MODE_LABEL[rc.mode]}: {rc.lastFinishedAt ? formatTime(rc.lastFinishedAt) : "never"}
                            </s-text>
                          ),
                        )}
                      </s-stack>
                    </s-table-cell>
                    <s-table-cell>
                      {r.active ? (
                        <>
                          <s-tooltip id={`cancel-${r.resource}-tip`}>{tip.cancel}</s-tooltip>
                          <s-button
                            variant="tertiary"
                            interestFor={`cancel-${r.resource}-tip`}
                            disabled={busy}
                            onClick={() => submit({ intent: "cancel", resource: r.resource })}
                          >
                            Cancel
                          </s-button>
                        </>
                      ) : (
                        <>
                          <s-tooltip id={`reindex-${r.resource}-tip`}>{tip.reindex}</s-tooltip>
                          <s-button
                            variant="tertiary"
                            interestFor={`reindex-${r.resource}-tip`}
                            disabled={busy || !r.enabled}
                            onClick={() => submit({ intent: "reindex", resource: r.resource })}
                          >
                            Reindex
                          </s-button>
                        </>
                      )}
                    </s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          </s-stack>
        ) : (
          <s-banner tone="critical">{overview.error}</s-banner>
        )}
      </s-section>

      <s-section heading="Product lookup">
        <lookupFetcher.Form method="post">
          <input type="hidden" name="intent" value="lookup" />
          <s-stack direction="inline" gap="base" alignItems="end">
            <s-text-field name="query" label="Product handle or id" placeholder="red-shirt" />
            <s-button type="submit" disabled={lookupFetcher.state !== "idle"}>
              Look up
            </s-button>
          </s-stack>
        </lookupFetcher.Form>
        {lookupFetcher.data?.kind === "notice" ? <s-banner tone="critical">{lookupFetcher.data.text}</s-banner> : null}
        {lookupFetcher.data?.kind === "lookup" ? <LookupResult lookup={lookupFetcher.data.lookup} /> : null}
      </s-section>

      {/* both come from the overview, the indexing section says why it could not be read */}
      {overview.ok ? (
        <>
          <s-section heading="Recent builds">
            {overview.value.builds.length === 0 ? (
              <s-paragraph>No builds have run yet.</s-paragraph>
            ) : (
              <s-table>
                <s-table-header-row>
                  <s-table-header listSlot="primary">Resource</s-table-header>
                  <s-table-header>Status</s-table-header>
                  <s-table-header>Reason</s-table-header>
                  <s-table-header>Documents</s-table-header>
                  <s-table-header>Started</s-table-header>
                  <s-table-header>Finished</s-table-header>
                  <s-table-header>Error</s-table-header>
                </s-table-header-row>
                <s-table-body>
                  {overview.value.builds.map((b) => (
                    <s-table-row key={`${b.resource}:${b.id}`}>
                      <s-table-cell>{buildLabel(b.resource)}</s-table-cell>
                      <s-table-cell>
                        <s-badge tone={BUILD_TONE[b.status]}>{b.status.toLowerCase()}</s-badge>
                      </s-table-cell>
                      <s-table-cell>{b.reason.replace(/_/g, " ")}</s-table-cell>
                      <s-table-cell>
                        {b.docsWritten} written, {b.docsFailed} failed
                      </s-table-cell>
                      <s-table-cell>{b.startedAt ? formatTime(b.startedAt) : ""}</s-table-cell>
                      <s-table-cell>{b.finishedAt ? formatTime(b.finishedAt) : ""}</s-table-cell>
                      <s-table-cell>
                        {b.error ? (
                          <s-stack direction="block" gap="small-400">
                            {b.error.split("\n").map((line, i) => (
                              <s-text key={i}>{line}</s-text>
                            ))}
                          </s-stack>
                        ) : null}
                      </s-table-cell>
                    </s-table-row>
                  ))}
                </s-table-body>
              </s-table>
            )}
          </s-section>

          <s-section heading="Webhooks">
            {overview.value.webhooks.length === 0 ? (
              <s-paragraph>No webhooks received yet.</s-paragraph>
            ) : (
              <s-table>
                <s-table-header-row>
                  <s-table-header listSlot="primary">Topic</s-table-header>
                  <s-table-header>Last received</s-table-header>
                </s-table-header-row>
                <s-table-body>
                  {overview.value.webhooks.map((w) => (
                    <s-table-row key={w.topic}>
                      <s-table-cell>{w.topic.toLowerCase()}</s-table-cell>
                      <s-table-cell>{formatTime(w.lastReceivedAt)}</s-table-cell>
                    </s-table-row>
                  ))}
                </s-table-body>
              </s-table>
            )}
          </s-section>
        </>
      ) : null}
    </s-page>
  );
}

function LookupResult({ lookup }: { readonly lookup: ProductLookup }) {
  if (lookup.productId === null) {
    return <s-paragraph>No product matches {lookup.query}.</s-paragraph>;
  }
  return (
    <s-stack direction="block" gap="base">
      <s-paragraph>
        {lookup.title ?? `Product ${lookup.productId}`} <s-text color="subdued">({lookup.productId})</s-text>
      </s-paragraph>
      {!lookup.inShopify ? (
        <s-banner tone="warning">Shopify does not return this product. It may have been deleted.</s-banner>
      ) : lookup.problems.length > 0 ? (
        <s-banner tone="info" heading="Not indexed">
          <s-unordered-list>
            {lookup.problems.map((p) => (
              <s-list-item key={p}>{p}</s-list-item>
            ))}
          </s-unordered-list>
        </s-banner>
      ) : lookup.hiddenFromSearch ? (
        <s-banner tone="info" heading="Hidden from search">
          Its seo.hidden metafield is 1. Search and the autocomplete leave it out, as Shopify's search does.
        </s-banner>
      ) : null}
      {lookup.documents.length === 0 ? (
        <s-paragraph>No documents in the index.</s-paragraph>
      ) : (
        <s-table>
          <s-table-header-row>
            <s-table-header listSlot="primary">Document</s-table-header>
            <s-table-header>Variant</s-table-header>
            <s-table-header>SKU</s-table-header>
            <s-table-header>Price</s-table-header>
            <s-table-header>Available</s-table-header>
            <s-table-header>Updated</s-table-header>
          </s-table-header-row>
          <s-table-body>
            {lookup.documents.map((d) => (
              <s-table-row key={d.id}>
                <s-table-cell>{d.id}</s-table-cell>
                <s-table-cell>{d.variant_title ?? "Default"}</s-table-cell>
                <s-table-cell>{d.sku ?? ""}</s-table-cell>
                <s-table-cell>{String(d.price)}</s-table-cell>
                <s-table-cell>{d.inventory_available ? "Yes" : "No"}</s-table-cell>
                <s-table-cell>{formatTime(new Date(d.updated_at * 1000).toISOString())}</s-table-cell>
              </s-table-row>
            ))}
          </s-table-body>
        </s-table>
      )}
    </s-stack>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
