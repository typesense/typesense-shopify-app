import { Result } from "better-result";
import { z } from "zod";
import { Gid, gidToId } from "../domain/ids";
import type { ShopifyAdmin, ShopifyAdminError } from "./admin";

const ShopDetailsQuery = `#graphql
  query typesenseShopDetails {
    shop { id name currencyCode }
    shopLocales(published: true) { locale primary }
    currentAppInstallation { id }
  }`;

const ShopDetailsResult = z.object({
  shop: z.object({ id: Gid, name: z.string(), currencyCode: z.string() }),
  shopLocales: z.array(z.object({ locale: z.string(), primary: z.boolean() })),
  currentAppInstallation: z.object({ id: z.string() }),
});

export interface ShopDetailsValue {
  readonly shopifyShopId: string;
  readonly name: string;
  readonly currencyCode: string;
  readonly primaryLocale: string;
  readonly appInstallationGid: string;
}

export interface ShopDetails {
  get(): Promise<Result<ShopDetailsValue, ShopifyAdminError>>;
  refresh(): Promise<Result<ShopDetailsValue, ShopifyAdminError>>;
}

export const createShopDetails = ({ admin }: { readonly admin: ShopifyAdmin }): ShopDetails => {
  let cached: ShopDetailsValue | null = null;
  // the newest load: reads wait for it, and each refresh queues behind it with its own request
  let latest: Promise<Result<ShopDetailsValue, ShopifyAdminError>> | null = null;

  const load = () =>
    admin.graphql(ShopDetailsQuery, { schema: ShopDetailsResult }).then(
      Result.map((result: z.output<typeof ShopDetailsResult>): ShopDetailsValue => {
        const details: ShopDetailsValue = {
          shopifyShopId: gidToId(result.shop.id),
          name: result.shop.name,
          currencyCode: result.shop.currencyCode,
          primaryLocale: result.shopLocales.find((l) => l.primary)?.locale ?? "en",
          appInstallationGid: result.currentAppInstallation.id,
        };
        cached = details;
        return details;
      }),
    );

  const refresh = (): Promise<Result<ShopDetailsValue, ShopifyAdminError>> => {
    const next = (latest ?? Promise.resolve(null)).then(load);
    latest = next;
    // once it settles, reads go back to the cache, and a read with nothing cached starts a new load
    const clear = () => {
      if (latest === next) {
        latest = null;
      }
    };
    void next.then(clear, clear);
    return next;
  };

  return {
    get: () => latest ?? (cached !== null ? Promise.resolve(Result.ok(cached)) : refresh()),
    refresh,
  };
};
