import type { Result } from "better-result";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { TypesenseCluster } from "@server/typesense/cluster";
import type { TypesenseRequestError } from "@server/typesense/errors";
import type { Operation } from "@server/typesense/operations";
import type { ImportResponse, SearchResponse } from "typesense/lib/Typesense/Documents";

// only compiled, never run
const requests = (cluster: TypesenseCluster, name: string, docs: Array<{ id: string }>) => [
  cluster.request("collections.documents.import", (c) => c.collections(name).documents().import(docs)),
  cluster.request("collections.documents.import", (c) => c.collections(name).documents().import("{}")),
  cluster.request("collections.retrieve", (c) => c.collections(name).retrieve()),
  cluster.request("collections.documents.retrieve", (c) => c.collections(name).documents("1").retrieve()),
  cluster.request("debug.retrieve", (c) => c.debug.retrieve()),
  // @ts-expect-error the name says export and f imports
  cluster.request("collections.documents.export", (c) => c.collections(name).documents().import(docs)),
  // @ts-expect-error both answer a collection schema
  cluster.request("collections.create", (c) => c.collections(name).retrieve()),
  // @ts-expect-error a document is an object like any other answer
  cluster.request("collections.documents.retrieve", (c) => c.collections(name).retrieve()),
  // @ts-expect-error same answer type, another resource
  cluster.request("collections.documents.delete", (c) => c.aliases("a").delete()),
  // @ts-expect-error a misspelling
  cluster.request("collections.documents.mport", (c) => c.collections(name).documents().import(docs)),
];

type Product = { id: string; title: string };

// only compiled, never run
const typed = (cluster: TypesenseCluster, products: Array<Product>) => ({
  search: cluster.request("collections.documents.search", (c) =>
    c.collections<Product>("p").documents().search({ q: "*", query_by: "title" }),
  ),
  retrieve: cluster.request("collections.documents.retrieve", (c) =>
    c.collections<Product>("p").documents("1").retrieve(),
  ),
  imported: cluster.request("collections.documents.import", (c) =>
    c.collections<Product>("p").documents().import(products),
  ),
  mislabelled: cluster.request("collections.documents.export", (c) =>
    // @ts-expect-error the document type does not hide the label
    c.collections<Product>("p").documents("1").retrieve(),
  ),
});

type Answered = { [K in keyof ReturnType<typeof typed>]: Awaited<ReturnType<typeof typed>[K]> };

describe("typesense operations", () => {
  it("are compiled with each request", () => {
    expect(requests).toBeTypeOf("function");
    expect(typed).toBeTypeOf("function");
  });

  it("keep the document type of a collection", () => {
    expectTypeOf<Answered["search"]>().toEqualTypeOf<Result<SearchResponse<Product>, TypesenseRequestError>>();
    expectTypeOf<Answered["retrieve"]>().toEqualTypeOf<Result<Product, TypesenseRequestError>>();
    expectTypeOf<Answered["imported"]>().toEqualTypeOf<Result<ImportResponse<Product>[], TypesenseRequestError>>();
  });

  it("name each async method of the client by the accessors that reach it", () => {
    expectTypeOf<
      | "collections.create"
      | "collections.retrieve"
      | "collections.documents.import"
      | "collections.documents.exportStream"
      | "collections.documents.retrieve"
      | "aliases.upsert"
      | "keys.create"
      | "debug.retrieve"
      | "multiSearch.perform"
      | "analytics.rules.upsert"
    >().toExtend<Operation>();
  });

  it("leave out misspellings, accessors, members that are not async and the client internals", () => {
    expectTypeOf<"documents.import">().not.toExtend<Operation>();
    expectTypeOf<"collections.documents">().not.toExtend<Operation>();
    expectTypeOf<"collections.retrieve.then">().not.toExtend<Operation>();
    expectTypeOf<"keys.generateScopedSearchKey">().not.toExtend<Operation>();
    expectTypeOf<"configuration.validate">().not.toExtend<Operation>();
    expectTypeOf<"apiCall.get">().not.toExtend<Operation>();
  });
});
