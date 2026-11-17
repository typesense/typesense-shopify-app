import type { StorefrontArticle, StorefrontCollection, StorefrontPage } from "@typesense-shopify/storefront-config";
import type { ArticleInput, CollectionInput, PageInput } from "../../shopify/normalize";
import { stripHtml, truncate } from "./html";
import { namedTagFields, parseTags, type NamedTagFieldsOrNone } from "./namedTags";
import { HIDDEN_MARKER, epochSeconds, hasIgnoredTag, isSeoHidden, type ShopContext } from "./products";
import type { ArticleSettings } from "./settings";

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

interface ArticleDocumentFields extends StorefrontArticle {
  readonly id: string;
  readonly title: string;
  readonly handle: string;
  readonly body_html: string;
  readonly body_html_safe: string;
  readonly image?: string;
  readonly tags: ReadonlyArray<string>;
  readonly author?: { readonly name: string };
  readonly blog: {
    readonly id: string;
    readonly title: string;
    readonly handle: string;
    readonly commentable: boolean;
    readonly created_at: number;
    readonly updated_at?: number;
  };
  readonly template_suffix?: string;
  readonly created_at: number;
  readonly updated_at: number;
  readonly published_at?: number;
}

export type ArticleDocument = ArticleDocumentFields & NamedTagFieldsOrNone;

export interface PageDocument extends StorefrontPage {
  readonly id: string;
  readonly title: string;
  readonly handle: string;
  readonly body_html: string;
  readonly body_html_safe: string;
  readonly template_suffix?: string;
  readonly created_at: number;
  readonly updated_at: number;
  readonly published_at?: number;
}

export const buildCollectionDocument = (
  input: CollectionInput,
  _ctx: ShopContext,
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

export const buildArticleDocument = (
  input: ArticleInput,
  settings: ArticleSettings,
  _ctx: ShopContext,
): ArticleDocument | null => {
  // shopify keeps a scheduled article unpublished until its date
  if (
    !input.isPublished ||
    isSeoHidden(input.seoHidden) ||
    input.title.includes(HIDDEN_MARKER) ||
    input.blog.title.includes(HIDDEN_MARKER) ||
    hasIgnoredTag(input.tags, settings.ignoreTags)
  ) {
    return null;
  }
  const tags = settings.namedTags ? parseTags(input.tags) : { plain: input.tags, named: [] };
  const named: NamedTagFieldsOrNone = settings.namedTags ? namedTagFields(tags.named, []) : {};
  return {
    id: input.id,
    title: input.title,
    handle: input.handle,
    body_html: truncate(input.bodyHtml),
    body_html_safe: stripHtml(input.bodyHtml),
    ...(input.image !== null ? { image: input.image.url } : {}),
    tags: [...tags.plain],
    ...named,
    ...(input.author !== null ? { author: { name: input.author.name } } : {}),
    blog: {
      id: input.blog.id,
      title: input.blog.title,
      handle: input.blog.handle,
      commentable: input.blog.commentable,
      created_at: epochSeconds(input.blog.createdAt),
      ...(input.blog.updatedAt !== null ? { updated_at: epochSeconds(input.blog.updatedAt) } : {}),
    },
    ...(input.templateSuffix !== null ? { template_suffix: input.templateSuffix } : {}),
    created_at: epochSeconds(input.createdAt),
    // the stale check needs a time, and shopify can leave updatedAt null
    updated_at: epochSeconds(input.updatedAt ?? input.createdAt),
    ...(input.publishedAt !== null ? { published_at: epochSeconds(input.publishedAt) } : {}),
  };
};

export const buildPageDocument = (
  input: PageInput,
  _ctx: ShopContext,
): PageDocument | null => {
  if (!input.isPublished || isSeoHidden(input.seoHidden) || input.title.includes(HIDDEN_MARKER)) {
    return null;
  }
  return {
    id: input.id,
    title: input.title,
    handle: input.handle,
    body_html: truncate(input.bodyHtml),
    body_html_safe: stripHtml(input.bodyHtml),
    ...(input.templateSuffix !== null ? { template_suffix: input.templateSuffix } : {}),
    created_at: epochSeconds(input.createdAt),
    updated_at: epochSeconds(input.updatedAt),
    ...(input.publishedAt !== null ? { published_at: epochSeconds(input.publishedAt) } : {}),
  };
};
