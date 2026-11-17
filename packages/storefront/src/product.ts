import type { StorefrontProduct } from "@typesense-shopify/storefront-config";
import { formatMoney } from "./format";
import type { Prices } from "./prices";

// a grouped hit stands for its product, otherwise for its variant
export const productUrl = (product: StorefrontProduct, rootUrl: string, grouped: boolean): string =>
  `${rootUrl}products/${encodeURIComponent(product.handle)}${grouped ? "" : `?variant=${product.id}`}`;

export const productImage = (product: StorefrontProduct, grouped: boolean): string | undefined =>
  grouped ? (product.product_image ?? product.image) : (product.image ?? product.product_image);

// empty where the price is not known
export const productPrice = (prices: Prices | null | undefined, grouped: boolean, moneyFormat: string): string =>
  prices === null || prices === undefined
    ? ""
    : grouped && prices.min !== prices.max
      ? `${formatMoney(prices.min, moneyFormat)} – ${formatMoney(prices.max, moneyFormat)}`
      : formatMoney(prices.price, moneyFormat);
