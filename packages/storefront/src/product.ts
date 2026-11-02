import type { StorefrontProduct } from "@typesense-shopify/storefront-config";
import { formatMoney } from "./format";

// a grouped hit stands for its product, otherwise for its variant
export const productUrl = (product: StorefrontProduct, rootUrl: string, grouped: boolean): string =>
  `${rootUrl}products/${encodeURIComponent(product.handle)}${grouped ? "" : `?variant=${product.id}`}`;

export const productImage = (product: StorefrontProduct, grouped: boolean): string | undefined =>
  grouped ? (product.product_image ?? product.image) : (product.image ?? product.product_image);

export const productPrice = (product: StorefrontProduct, grouped: boolean, moneyFormat: string): string =>
  grouped && product.variants_min_price !== product.variants_max_price
    ? `${formatMoney(product.variants_min_price, moneyFormat)} – ${formatMoney(product.variants_max_price, moneyFormat)}`
    : formatMoney(product.price, moneyFormat);
