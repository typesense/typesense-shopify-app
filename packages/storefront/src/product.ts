import type { StorefrontProduct } from "@typesense-shopify/storefront-config";
import { formatMoney } from "./format";
import type { Prices } from "./prices";

// a grouped hit stands for its product, otherwise for its variant
export const productUrl = (product: StorefrontProduct, rootUrl: string, grouped: boolean): string =>
  `${rootUrl}products/${encodeURIComponent(product.handle)}${grouped ? "" : `?variant=${product.id}`}`;

export const productImage = (product: StorefrontProduct, grouped: boolean): string | undefined =>
  grouped ? (product.product_image ?? product.image) : (product.image ?? product.product_image);

// a product's card strikes liquid's product.compare_at_price when it is above product.price, as dawn's does. the lowest
// of the variants' compare-at prices and the lowest of their prices can belong to different variants. a variant's card
// strikes its own
export const struckPrice = (prices: Prices, product: boolean): number | null => {
  const [price, compareAt] = product ? [prices.min, prices.compareAtMin] : [prices.price, prices.compareAt];
  return compareAt !== undefined && compareAt > price ? compareAt : null;
};

// empty where the price is not known
export const productPrice = (prices: Prices | null | undefined, grouped: boolean, moneyFormat: string): string =>
  prices === null || prices === undefined
    ? ""
    : grouped && prices.min !== prices.max
      ? `${formatMoney(prices.min, moneyFormat)} – ${formatMoney(prices.max, moneyFormat)}`
      : formatMoney(prices.price, moneyFormat);
