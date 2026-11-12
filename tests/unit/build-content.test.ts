import { describe, expect, it } from "vitest";
import { defaultIndexSettings, type IndexSettings } from "@server/domain/indexSettings";
import { ArticleNode, normalizeArticle, normalizePage, PageNode } from "@server/shopify/normalize";
import { buildArticleDocument, buildPageDocument } from "@server/sync/build/content";
import type { BuildContext } from "@server/sync/build/products";

const ctx: BuildContext = { shopCurrency: "USD", primaryLocale: "en", now: Date.parse("2026-11-06T12:00:00Z") };

const seconds = (iso: string) => Date.parse(iso) / 1000;

const settings = (patch: Partial<IndexSettings> = {}): IndexSettings => ({ ...defaultIndexSettings, ...patch });

const articleNode = (patch: Partial<ArticleNode> = {}): ArticleNode =>
  ArticleNode.parse({
    id: "gid://shopify/Article/601",
    title: "Winter layering",
    handle: "winter-layering",
    body: "<p>Three <b>layers</b> &amp; a hat</p>",
    tags: ["guides", "season:winter"],
    templateSuffix: "",
    createdAt: "2026-10-01T09:00:00Z",
    updatedAt: "2026-10-02T09:00:00Z",
    publishedAt: "2026-10-01T10:00:00Z",
    isPublished: true,
    seoHidden: null,
    image: { url: "https://cdn.shopify.com/a.jpg", altText: null },
    author: { name: "Ada" },
    blog: {
      id: "gid://shopify/Blog/71",
      title: "Journal",
      handle: "journal",
      commentPolicy: "MODERATED",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: null,
    },
    ...patch,
  });

const pageNode = (patch: Partial<PageNode> = {}): PageNode =>
  PageNode.parse({
    id: "gid://shopify/Page/801",
    title: "Shipping",
    handle: "shipping",
    body: "<h2>Rates</h2><p>Free over $50</p>",
    templateSuffix: null,
    createdAt: "2026-09-01T00:00:00Z",
    updatedAt: "2026-10-05T00:00:00Z",
    publishedAt: null,
    isPublished: true,
    seoHidden: null,
    ...patch,
  });

const article = (patch: Partial<ArticleNode> = {}) => normalizeArticle(articleNode(patch));

const page = (patch: Partial<PageNode> = {}) => normalizePage(pageNode(patch));

describe("article documents", () => {
  it("builds the document with its blog, ids and epoch seconds", () => {
    expect(buildArticleDocument(article(), settings(), ctx)).toEqual({
      id: "601",
      title: "Winter layering",
      handle: "winter-layering",
      body_html: "<p>Three <b>layers</b> &amp; a hat</p>",
      body_html_safe: "Three layers & a hat",
      image: "https://cdn.shopify.com/a.jpg",
      tags: ["guides", "season:winter"],
      author: { name: "Ada" },
      blog: {
        id: "71",
        title: "Journal",
        handle: "journal",
        commentable: true,
        created_at: seconds("2026-01-01T00:00:00Z"),
      },
      created_at: seconds("2026-10-01T09:00:00Z"),
      updated_at: seconds("2026-10-02T09:00:00Z"),
      published_at: seconds("2026-10-01T10:00:00Z"),
    });
  });

  it("dates an article shopify left without updatedAt by its creation", () => {
    expect(buildArticleDocument(article({ updatedAt: null }), settings(), ctx)?.updated_at).toBe(
      seconds("2026-10-01T09:00:00Z"),
    );
  });

  it("marks a blog with closed comments as not commentable and keeps a blog's update time", () => {
    const blog = { ...articleNode().blog, commentPolicy: "CLOSED", updatedAt: "2026-02-01T00:00:00Z" };
    expect(buildArticleDocument(article({ blog }), settings(), ctx)?.blog).toMatchObject({
      commentable: false,
      updated_at: seconds("2026-02-01T00:00:00Z"),
    });
  });

  it("parses named tags only when they are on, each kind in its own field", () => {
    const tags = ["guides", "season:winter", "minutes:number:7", "featured:boolean:true"];
    const doc = buildArticleDocument(article({ tags }), settings({ namedTags: true }), ctx);
    expect(doc?.tags).toEqual(["guides"]);
    expect(doc?.named_tags).toEqual({ season: "winter" });
    expect(doc?.named_numbers).toEqual({ minutes: 7 });
    expect(doc?.named_booleans).toEqual({ featured: true });
    expect(doc?.named_tags_names).toEqual(["season", "minutes", "featured"]);
    const off = buildArticleDocument(article({ tags }), settings(), ctx);
    for (const field of ["named_tags", "named_numbers", "named_booleans", "named_tags_names"]) {
      expect(off).not.toHaveProperty(field);
    }
  });

  it("leaves out an article the online store does not show", () => {
    const hidden = [
      article({ isPublished: false }),
      article({ isPublished: false, publishedAt: "2026-11-07T00:00:00Z" }),
      article({ title: "Draft [hidden]" }),
      article({ blog: { ...articleNode().blog, title: "Staff [hidden]" } }),
      article({ tags: ["Typesense-Ignore"] }),
    ];
    for (const input of hidden) {
      expect(buildArticleDocument(input, settings(), ctx)).toBeNull();
    }
  });

  it("leaves out an article whose seo.hidden is 1", () => {
    expect(buildArticleDocument(article({ seoHidden: { value: "1" } }), settings(), ctx)).toBeNull();
    expect(buildArticleDocument(article({ seoHidden: { value: "0" } }), settings(), ctx)).not.toBeNull();
  });

  it("keeps a blank template suffix out of the document", () => {
    expect(buildArticleDocument(article(), settings(), ctx)).not.toHaveProperty("template_suffix");
    expect(buildArticleDocument(article({ templateSuffix: "long" }), settings(), ctx)?.template_suffix).toBe("long");
  });
});

describe("page documents", () => {
  it("builds the document without an author", () => {
    expect(buildPageDocument(page(), ctx)).toEqual({
      id: "801",
      title: "Shipping",
      handle: "shipping",
      body_html: "<h2>Rates</h2><p>Free over $50</p>",
      body_html_safe: "Rates Free over $50",
      created_at: seconds("2026-09-01T00:00:00Z"),
      updated_at: seconds("2026-10-05T00:00:00Z"),
    });
  });

  it("leaves out a page the online store does not show", () => {
    for (const input of [
      page({ isPublished: false }),
      page({ isPublished: false, publishedAt: "2026-11-07T00:00:00Z" }),
      page({ title: "Old [hidden]" }),
    ]) {
      expect(buildPageDocument(input, ctx)).toBeNull();
    }
  });

  it("leaves out a page whose seo.hidden is 1", () => {
    expect(buildPageDocument(page({ seoHidden: { value: "1" } }), ctx)).toBeNull();
    expect(buildPageDocument(page({ seoHidden: { value: "0" } }), ctx)).not.toBeNull();
  });
});
