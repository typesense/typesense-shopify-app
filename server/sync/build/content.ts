import type { StorefrontCollection } from "@typesense-shopify/storefront-config";
import type { IndexSettings } from "../../domain/indexSettings";
import type { CollectionInput } from "../../shopify/normalize";
import { stripHtml, truncate } from "./html";
import { HIDDEN_MARKER, epochSeconds, type BuildContext } from "./products";

export interface CollectionDocument extends StorefrontCollection {
  readonly id: string;
  readonly title: string;
  readonly handle: string;
  readonly body_html: string;
  readonly body_html_safe: string;
  readonly image?: string;
  readonly products_count: number;
  readonly sort_order: string;
  readonly template_suffix?: string;
  readonly updated_at: number;
}

export const buildCollectionDocument = (
  input: CollectionInput,
  _settings: IndexSettings,
  _ctx: BuildContext,
): CollectionDocument | null => {
  if (!input.onlineStorePublished || input.productsCount === 0 || input.title.includes(HIDDEN_MARKER)) {
    return null;
  }
  return {
    id: input.id,
    title: input.title,
    handle: input.handle,
    body_html: truncate(input.descriptionHtml),
    body_html_safe: stripHtml(input.descriptionHtml),
    ...(input.image !== null ? { image: input.image.url } : {}),
    products_count: input.productsCount,
    sort_order: input.sortOrder,
    ...(input.templateSuffix !== null ? { template_suffix: input.templateSuffix } : {}),
    updated_at: epochSeconds(input.updatedAt),
  };
};
