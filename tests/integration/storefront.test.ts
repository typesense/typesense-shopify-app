import type { StorefrontConfig } from "@typesense-shopify/storefront-config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import type { Node } from "@server/domain/connection";
import { defaultIndexSettings } from "@server/domain/indexSettings";
import { silentLogger } from "@server/lib/log";
import { Redacted } from "@server/lib/redacted";
import { type FakeResponse, fakeShopifyAdmin, shopDetailsResponse } from "@server/shopify/fakeAdmin";
import { createShopDetails } from "@server/shopify/shopDetails";
import { stateIds } from "@server/state/documents";
import { createStateStore } from "@server/state/stateStore";
import { createConfigPublisher, type StorefrontNodes } from "@server/storefront/configPublisher";
import { createCluster, type TypesenseCluster } from "@server/typesense/cluster";
import { createSearchKeys } from "@server/typesense/keys";
import { fixedNamespace } from "@server/typesense/namespace";
import { startTypesense, type TypesenseHandle } from "../support/containers";

let ts: TypesenseHandle;
let cluster: TypesenseCluster;

beforeAll(async () => {
  ts = await startTypesense();
  cluster = createCluster({ nodes: ts.nodes, nearestNode: null, apiKey: new Redacted(ts.apiKey) });
});

afterAll(async () => {
  await ts?.stop();
});

const Metafields = z.object({
  metafields: z.array(
    z.object({ ownerId: z.string(), namespace: z.string(), key: z.string(), type: z.string(), value: z.string() }),
  ),
});

const accepted = { metafieldsSet: { userErrors: [] } };

// one shop per test, the cluster is shared
const publisherFor = (
  shopifyShopId: string,
  {
    setConfig = accepted,
    collections = true,
    storefront,
  }: { readonly setConfig?: FakeResponse; readonly collections?: boolean; readonly storefront?: StorefrontNodes } = {},
) => {
  const ns = `s${shopifyShopId}`;
  const namespace = fixedNamespace(ns);
  const admin = fakeShopifyAdmin({ ...shopDetailsResponse(shopifyShopId), typesenseStorefrontConfigSet: setConfig });
  const shopDetails = createShopDetails({ admin });
  const store = createStateStore({ cluster, namespace, now: Date.now, log: silentLogger });
  const keys = createSearchKeys({ cluster, store, namespace, shopDetails, log: silentLogger });
  const publisher = createConfigPublisher({
    admin,
    cluster,
    keys,
    namespace,
    shopDetails,
    settings: { ...defaultIndexSettings, collections },
    storefront: storefront ?? { nodes: ts.nodes, nearestNode: undefined },
    log: silentLogger,
  });
  const published = () =>
    admin.calls
      .filter((call) => call.operation === "typesenseStorefrontConfigSet")
      .map((call) => Metafields.parse(call.variables).metafields);
  const config = (index: number): StorefrontConfig => {
    const metafield = published()[index]?.[0];
    expect(metafield).toBeDefined();
    return JSON.parse(metafield?.value ?? "null");
  };
  return { ns, publisher, store, published, config };
};

const seedProducts = async (ns: string) => {
  const physical = `${ns}_products__1`;
  await cluster.client
    .collections()
    .create({ name: physical, enable_nested_fields: true, fields: [{ name: ".*", type: "auto" }] });
  await cluster.client.aliases().upsert(`${ns}_products`, { collection_name: physical });
  await cluster.client
    .collections(physical)
    .documents()
    .create({
      id: "1",
      title: "Slim jean",
      price: 20,
      recently_ordered_count: 12,
      inventory_quantity: 3,
      variants_inventory_count: 9,
      locations_inventory: { "7": 3 },
    });
};

const searchAs = (key: string, collection: string, params: Record<string, string> = {}) =>
  createCluster({ nodes: ts.nodes, nearestNode: null, apiKey: new Redacted(key) }).request(
    "collections.documents.search",
    (c) =>
      c
        .collections(collection)
        .documents()
        .search({ q: "jean", query_by: "title", ...params }),
  );

describe("storefront config", () => {
  it("publishes a scoped key that searches the store's aliases without sales and stock figures", async () => {
    const shop = publisherFor("990201");
    await seedProducts(shop.ns);
    expect((await shop.publisher.publish()).isOk()).toBe(true);
    expect(shop.published()[0]?.map(({ value: _value, ...rest }) => rest)).toEqual([
      { ownerId: "gid://shopify/AppInstallation/1", namespace: "storefront", key: "config", type: "json" },
    ]);
    const config = shop.config(0);
    expect(config).toEqual({
      version: 1,
      connection: { nodes: ts.nodes, search_api_key: config.connection.search_api_key },
      collections: { products: `${shop.ns}_products`, collections: `${shop.ns}_collections` },
      index: { products: true, collections: true },
    });

    const key = config.connection.search_api_key;
    const found = (await searchAs(key, `${shop.ns}_products`)).unwrap();
    expect(found.hits?.map((hit) => hit.document)).toEqual([{ id: "1", title: "Slim jean", price: 20 }]);
    // the key's exclusions replace the request's
    const asked = await searchAs(key, `${shop.ns}_products`, {
      include_fields: "title,recently_ordered_count,inventory_quantity",
      exclude_fields: "",
    });
    expect(asked.unwrap().hits?.map((hit) => hit.document)).toEqual([{ title: "Slim jean" }]);
    const meta = await searchAs(key, `${shop.ns}_meta`);
    expect(meta.isErr() && meta.error.status).toBe(401);
  });

  it("publishes the same key until the parent key is minted again", async () => {
    const shop = publisherFor("990202");
    expect((await shop.publisher.publish()).isOk()).toBe(true);
    expect((await shop.publisher.publish()).isOk()).toBe(true);
    const [first, second] = [shop.config(0), shop.config(1)];
    expect(second.connection.search_api_key).toBe(first.connection.search_api_key);

    const removed = await shop.store.remove(stateIds.key);
    expect(removed.isOk()).toBe(true);
    expect((await shop.publisher.publish()).isOk()).toBe(true);
    expect(shop.config(2).connection.search_api_key).not.toBe(first.connection.search_api_key);
  });

  it("publishes the storefront's nodes and whether collections are searched", async () => {
    const nodes: ReadonlyArray<Node> = [{ host: "search.example.com", port: 443, protocol: "https", path: "/ts" }];
    const nearestNode: Node = { host: "near.example.com", port: 443, protocol: "https" };
    const shop = publisherFor("990203", { collections: false, storefront: { nodes, nearestNode } });
    expect((await shop.publisher.publish()).isOk()).toBe(true);
    const { connection, index } = shop.config(0);
    expect(connection.nodes).toEqual(nodes);
    expect(connection.nearest_node).toEqual(nearestNode);
    expect(index).toEqual({ products: true, collections: false });
  });

  it("reports the user errors when shopify refuses the config", async () => {
    const shop = publisherFor("990204", {
      setConfig: {
        metafieldsSet: { userErrors: [{ field: ["metafields", "0", "value"], message: "Value is too big" }] },
      },
    });
    const published = await shop.publisher.publish();
    expect(published.isErr() && published.error._tag).toBe("StorefrontConfigRejected");
    expect(published.isErr() && published.error.message).toBe("Value is too big");
  });
});
