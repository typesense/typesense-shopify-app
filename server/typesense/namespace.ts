import { Result } from "better-result";
import type { Namespace } from "../domain/connection";
import type { ShopifyAdminError } from "../shopify/admin";
import type { ShopDetails } from "../shopify/shopDetails";
import { defaultNamespace } from "./naming";

export interface ShopNamespace {
  get(): Promise<Result<string, ShopifyAdminError>>;
}

export const namespaceFor = (configured: Namespace | undefined, shopifyShopId: string): string =>
  configured ?? defaultNamespace(shopifyShopId);

// the configured namespace, or s<shopifyShopId> read from the admin api
export const createShopNamespace = ({
  configured,
  shopDetails,
}: {
  readonly configured: Namespace | undefined;
  readonly shopDetails: ShopDetails;
}): ShopNamespace => ({
  get: () =>
    configured !== undefined
      ? Promise.resolve(Result.ok(configured))
      : shopDetails.get().then(Result.map((shop) => namespaceFor(configured, shop.shopifyShopId))),
});

export const fixedNamespace = (ns: string): ShopNamespace => ({ get: () => Promise.resolve(Result.ok(ns)) });
