import { Result } from "better-result";
import { z } from "zod";
import { decode } from "../lib/decode";
import type { DecodeFailed } from "../lib/errors";
import type { Logger } from "../lib/log";
import { Redacted } from "../lib/redacted";
import type { ShopifyAdminError } from "../shopify/admin";
import type { ShopDetails } from "../shopify/shopDetails";
import { stateIds } from "../state/documents";
import type { StateStore, StateStoreError } from "../state/stateStore";
import { absentOnNotFound, ignoreNotFound, type TypesenseCluster } from "./cluster";
import type { TypesenseRequestError } from "./errors";
import type { ShopNamespace } from "./namespace";
import { SEARCH_KEY_ACTIONS, searchKeyCollectionsPattern, searchKeyDescription } from "./naming";

// typesense lists a key by the first 4 characters of its value, PREFIX_LEN in auth_manager.h
export const KEY_PREFIX_LENGTH = 4;

const ApiKey = z.object({
  id: z.number(),
  description: z.string().optional(),
  value_prefix: z.string().optional(),
  actions: z.array(z.string()),
  collections: z.array(z.string()),
});
export type ApiKey = z.infer<typeof ApiKey>;

const ApiKeys = z.object({ keys: z.array(ApiKey) });

const CreatedKey = z.object({ id: z.number(), value: z.string().min(1) });

export const listKeys = (
  cluster: TypesenseCluster,
): Promise<Result<ReadonlyArray<ApiKey>, TypesenseRequestError | DecodeFailed>> =>
  cluster
    .request("keys.retrieve", (c) => c.keys().retrieve())
    .then(Result.andThen((listed) => decode(ApiKeys, listed, "typesense keys")))
    .then(Result.map((listed) => listed.keys));

export const deleteKey = (cluster: TypesenseCluster, id: number): Promise<Result<void, TypesenseRequestError>> =>
  cluster.request("keys.delete", (c) => c.keys(id).delete()).then(ignoreNotFound);

export interface MintedKey {
  readonly id: number;
  readonly value: Redacted;
}

export type SearchKeysError = TypesenseRequestError | StateStoreError | ShopifyAdminError | DecodeFailed;

export interface SearchKeys {
  // the parent of the scoped storefront keys. typesense shows a key's value only in the answer that creates it
  parent(): Promise<Result<MintedKey, SearchKeysError>>;
}

export interface SearchKeysDeps {
  readonly cluster: TypesenseCluster;
  readonly store: StateStore;
  readonly namespace: ShopNamespace;
  readonly shopDetails: ShopDetails;
  readonly log: Logger;
}

export const createSearchKeys = ({ cluster, store, namespace, shopDetails, log }: SearchKeysDeps): SearchKeys => {
  // the stored key while the cluster still has it under its id, with the description the cluster has for it
  const stored = async (): Promise<Result<{ key: MintedKey; description?: string } | null, SearchKeysError>> => {
    const state = await store.get("key", stateIds.key);
    if (state.isErr() || state.value === null) {
      return state.map(() => null);
    }
    const { id, value } = state.value;
    return cluster
      .request("keys.retrieve", (c) => c.keys(id).retrieve())
      .then(absentOnNotFound)
      .then(Result.andThen((found) => (found === null ? Result.ok(null) : decode(ApiKey, found, "typesense key"))))
      .then(
        Result.map((found) =>
          found === null || found.value_prefix !== value.slice(0, KEY_PREFIX_LENGTH)
            ? null
            : { key: { id, value: new Redacted(value) }, description: found.description },
        ),
      );
  };

  // the client resends a create whose answer was lost, and a failed mint or sweep can leave a key behind
  const sweep = async (description: string, keep: number): Promise<void> => {
    const listed = await listKeys(cluster);
    if (listed.isErr()) {
      log.warn("search keys not swept", { error: listed.error.message });
      return;
    }
    for (const key of listed.value) {
      if (key.description === description && key.id !== keep) {
        const deleted = await deleteKey(cluster, key.id);
        if (deleted.isErr()) {
          log.warn("search key not deleted", { id: key.id, error: deleted.error.message });
        }
      }
    }
  };

  const mint = async (description: string): Promise<Result<MintedKey, SearchKeysError>> => {
    const ns = await namespace.get();
    if (ns.isErr()) {
      return ns;
    }
    const created = await cluster
      .request("keys.create", (c) =>
        c.keys().create({
          description,
          actions: [...SEARCH_KEY_ACTIONS],
          collections: [searchKeyCollectionsPattern(ns.value)],
        }),
      )
      .then(Result.andThen((key) => decode(CreatedKey, key, "typesense key")));
    if (created.isErr()) {
      return created;
    }
    const { id, value } = created.value;
    // before the write, a failed write leaves only this key for the next mint to sweep
    await sweep(description, id);
    const put = await store.put("key", stateIds.key, { id, value });
    if (put.isErr()) {
      return put;
    }
    log.info("parent search key minted", { id });
    return Result.ok({ id, value: new Redacted(value) });
  };

  // every call sweeps, a reused key included. only a mint reads the admin api
  const resolve = async (): Promise<Result<MintedKey, SearchKeysError>> => {
    const existing = await stored();
    if (existing.isErr()) {
      return existing;
    }
    if (existing.value !== null) {
      const { key, description } = existing.value;
      if (description !== undefined) {
        await sweep(description, key.id);
      }
      return Result.ok(key);
    }
    const shop = await shopDetails.get();
    if (shop.isErr()) {
      return shop;
    }
    return mint(searchKeyDescription(shop.value.shopifyShopId));
  };

  let inFlight: Promise<Result<MintedKey, SearchKeysError>> | null = null;

  // concurrent callers share one check, and the next call checks again
  const parent = (): Promise<Result<MintedKey, SearchKeysError>> => {
    if (inFlight === null) {
      const current = resolve();
      const clear = () => {
        inFlight = null;
      };
      void current.then(clear, clear);
      inFlight = current;
    }
    return inFlight;
  };

  return { parent };
};
