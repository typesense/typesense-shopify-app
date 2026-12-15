import { createServer, type Server } from "node:http";

export interface JsonlServer {
  readonly url: (name: string) => string;
  readonly set: (name: string, body: string) => void;
  // sends the body, then drops the connection
  readonly setBroken: (name: string, body: string) => void;
  close(): Promise<void>;
}

export const startJsonlServer = async (): Promise<JsonlServer> => {
  const files = new Map<string, string>();
  const broken = new Set<string>();
  const server: Server = createServer((req, res) => {
    const name = (req.url ?? "/").slice(1);
    const body = files.get(name);
    if (body === undefined) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/jsonl" });
    // chunked writes exercise line splitting across chunk boundaries
    for (let i = 0; i < body.length; i += 64 * 1024) {
      res.write(body.slice(i, i + 64 * 1024));
    }
    if (broken.has(name)) {
      // after the written chunks have gone out
      setTimeout(() => res.socket?.destroy(), 50);
      return;
    }
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the jsonl server has no port");
  }
  const { port } = address;
  return {
    url: (name) => `http://127.0.0.1:${port}/${name}`,
    set: (name, body) => {
      broken.delete(name);
      files.set(name, body);
    },
    setBroken: (name, body) => {
      broken.add(name);
      files.set(name, body);
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

export interface SyntheticOptions {
  readonly products: number;
  readonly variantsPerProduct: number;
  readonly firstId?: number;
  readonly collections?: ReadonlyArray<{ readonly id: string; readonly handle: string }>;
  readonly padding?: number;
}

const iso = "2026-09-01T08:00:00Z";

export const productLine = (id: number, padding = 0) => ({
  id: `gid://shopify/Product/${id}`,
  handle: `product-${id}`,
  title: `Product ${id}`,
  descriptionHtml: `<p>Description for product ${id}${"x".repeat(padding)}</p>`,
  productType: "Boards",
  vendor: id % 2 === 0 ? "Even Co" : "Odd Co",
  tags: ["synthetic"],
  status: "ACTIVE",
  isGiftCard: false,
  publishedAt: iso,
  templateSuffix: null,
  createdAt: iso,
  updatedAt: iso,
  onlineStorePublished: true,
  seoHidden: null,
  searchBoosts: null,
  options: [{ name: "Size", position: 1, values: ["S", "M", "L"], linkedMetafield: null }],
  category: {
    id: "gid://shopify/TaxonomyCategory/sg-4-17",
    name: "Winter Sports",
    fullName: "Sporting Goods > Winter Sports",
  },
  featuredMedia: null,
});

export const variantLine = (productId: number, index: number) => ({
  id: `gid://shopify/ProductVariant/${productId * 100 + index}`,
  title: `Size ${index}`,
  sku: `SKU-${productId}-${index}`,
  barcode: null,
  price: `${10 + index}.00`,
  compareAtPrice: null,
  position: index,
  taxable: true,
  availableForSale: true,
  createdAt: iso,
  updatedAt: iso,
  inventoryQuantity: 5,
  inventoryPolicy: "DENY",
  selectedOptions: [{ name: "Size", value: `Size ${index}`, optionValue: { linkedMetafieldValue: null } }],
  inventoryItem: {
    id: `gid://shopify/InventoryItem/${productId * 100 + index}`,
    tracked: true,
    requiresShipping: true,
    measurement: { weight: { value: 1, unit: "KILOGRAMS" } },
  },
  __parentId: `gid://shopify/Product/${productId}`,
});

// children land on either side of their parent and variant media before its variant, as ungrouped output allows
export const syntheticProductsJsonl = (options: SyntheticOptions): string => {
  const first = options.firstId ?? 1;
  const out: Array<string> = [];
  for (let n = 0; n < options.products; n++) {
    const id = first + n;
    const parent = JSON.stringify(productLine(id, options.padding));
    const children: Array<string> = [];
    for (let v = 1; v <= options.variantsPerProduct; v++) {
      const variant = variantLine(id, v);
      if (v === 1) {
        children.push(
          JSON.stringify({
            id: `gid://shopify/MediaImage/${id * 100 + v}`,
            image: { url: `https://cdn.example.com/${id}-${v}.jpg`, altText: null },
            __parentId: variant.id,
          }),
        );
      }
      children.push(JSON.stringify(variant));
    }
    for (const c of options.collections ?? []) {
      children.push(JSON.stringify({ ...c, __parentId: `gid://shopify/Product/${id}` }));
    }
    const lines = id % 2 === 0 ? [...children, parent] : [parent, ...children];
    out.push(lines.join("\n") + "\n");
  }
  return out.join("");
};

export const articleLine = (id: string, patch: Readonly<Record<string, unknown>> = {}) => ({
  id: `gid://shopify/Article/${id}`,
  title: `Article ${id}`,
  handle: `article-${id}`,
  body: `<p>Article ${id}</p>`,
  tags: ["news"],
  templateSuffix: null,
  createdAt: iso,
  updatedAt: iso,
  publishedAt: iso,
  isPublished: true,
  seoHidden: null,
  image: null,
  author: { name: "Ada" },
  blog: {
    id: "gid://shopify/Blog/71",
    title: "Journal",
    handle: "journal",
    commentPolicy: "MODERATED",
    createdAt: iso,
    updatedAt: null,
  },
  ...patch,
});

export const pageLine = (id: string, patch: Readonly<Record<string, unknown>> = {}) => ({
  id: `gid://shopify/Page/${id}`,
  title: `Page ${id}`,
  handle: `page-${id}`,
  body: `<p>Page ${id}</p>`,
  templateSuffix: null,
  createdAt: iso,
  updatedAt: iso,
  publishedAt: null,
  isPublished: true,
  seoHidden: null,
  ...patch,
});

export const collectionLine = (id: string, handle: string, sortOrder: string, productsCount: number) => ({
  id: `gid://shopify/Collection/${id}`,
  handle,
  title: `Collection ${handle}`,
  descriptionHtml: `<p>${handle}</p>`,
  templateSuffix: null,
  updatedAt: iso,
  sortOrder,
  image: null,
  productsCount: { count: productsCount },
  onlineStorePublished: true,
});
