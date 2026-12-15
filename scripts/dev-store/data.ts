import { HANDLE_PREFIX, MARKER } from "./helper";

// mulberry32 seeded by the product index, a rerun rebuilds the same product
const rng = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const at = <T>(items: ReadonlyArray<T>, index: number): T => {
  const item = items[index % items.length];
  if (item === undefined) {
    throw new Error("picked from an empty list");
  }
  return item;
};

const pick = <T>(random: () => number, items: ReadonlyArray<T>): T => at(items, Math.floor(random() * items.length));

// keeps the original order, which keeps sizes ascending
const pickSome = <T>(random: () => number, items: ReadonlyArray<T>, count: number): Array<T> => {
  const chosen = new Set(items.toSorted(() => random() - 0.5).slice(0, count));
  return items.filter((item) => chosen.has(item));
};

export const VENDORS = [
  "Northwind Outfitters",
  "Alder & Pine",
  "Kestrel Supply",
  "Lumen Goods",
  "Harbor Thread",
  "Quarry Works",
  "Saltmarsh Co",
];

export const PRODUCT_TYPES = ["Jacket", "Shirt", "Trousers", "Sneaker", "Sweater", "Dress", "Backpack", "Hat"];

export const TAGS = [
  "summer",
  "winter",
  "sale",
  "new-arrival",
  "organic",
  "bestseller",
  "limited",
  "outdoor",
  "casual",
  "formal",
];

const ADJECTIVES = [
  "Classic",
  "Everyday",
  "Trail",
  "Coastal",
  "Urban",
  "Heritage",
  "Lightweight",
  "Rugged",
  "Soft",
  "Tailored",
];
const MATERIALS = ["Cotton", "Linen", "Wool", "Canvas", "Denim", "Merino", "Nylon", "Leather"];
const COLORS = ["Black", "White", "Navy", "Olive", "Sand", "Rust", "Grey", "Forest", "Sky", "Burgundy"];
const SIZES = ["XS", "S", "M", "L", "XL", "XXL"];
const SHOE_SIZES = ["38", "39", "40", "41", "42", "43", "44", "45"];
const FITS = ["Regular", "Slim"];
const CAPACITIES = ["18L", "24L", "30L"];

interface OptionPlan {
  readonly name: string;
  readonly values: ReadonlyArray<string>;
}

// 2 or 3 options with 20 to 24 combinations
const optionPlan = (random: () => number, productType: string): ReadonlyArray<OptionPlan> => {
  const colors = (count: number) => ({ name: "Color", values: pickSome(random, COLORS, count) });
  switch (productType) {
    case "Sneaker":
      return [colors(3), { name: "Size", values: pickSome(random, SHOE_SIZES, 7) }];
    case "Backpack":
      return [colors(4), { name: "Capacity", values: CAPACITIES }, { name: "Material", values: ["Canvas", "Nylon"] }];
    case "Hat":
      return [colors(6), { name: "Size", values: ["S/M", "L/XL"] }, { name: "Material", values: ["Wool", "Cotton"] }];
    case "Trousers":
      return [colors(3), { name: "Size", values: SIZES.slice(0, 4) }, { name: "Fit", values: FITS }];
    default:
      return random() < 0.5
        ? [colors(5), { name: "Size", values: SIZES.slice(1, 5) }]
        : [
            colors(3),
            { name: "Size", values: SIZES.slice(1, 5) },
            { name: "Material", values: pickSome(random, MATERIALS, 2) },
          ];
  }
};

type OptionValue = { readonly optionName: string; readonly name: string };

const combinations = (options: ReadonlyArray<OptionPlan>): Array<Array<OptionValue>> =>
  options.reduce<Array<Array<OptionValue>>>(
    (acc, option) => acc.flatMap((combo) => option.values.map((name) => [...combo, { optionName: option.name, name }])),
    [[]],
  );

// every fifth product carries these, the definitions let search & discovery filter on them
export const METAFIELD_NAMESPACE = "ts_populate";

// a metaobject type of the merchant's own. search & discovery shows its colour field as the value's swatch
export const FABRIC_TYPE = "ts_populate_fabric";

export interface PlannedDefinition {
  readonly namespace: string;
  readonly key: string;
  readonly name: string;
  readonly type: string;
  readonly ownerType: "PRODUCT" | "PRODUCTVARIANT";
  // the type a reference's validation names, by its definition's id once that exists
  readonly metaobjectType?: string;
}

export const metafieldDefinitions = (): Array<PlannedDefinition> =>
  [
    { key: "care", name: "Care", type: "single_line_text_field", ownerType: "PRODUCT" as const },
    { key: "weight_grams", name: "Weight in grams", type: "number_integer", ownerType: "PRODUCT" as const },
    { key: "featured", name: "Featured", type: "boolean", ownerType: "PRODUCT" as const },
    {
      key: "fabric",
      name: "Fabric",
      type: "list.metaobject_reference",
      ownerType: "PRODUCT" as const,
      metaobjectType: FABRIC_TYPE,
    },
    { key: "finish", name: "Finish", type: "single_line_text_field", ownerType: "PRODUCTVARIANT" as const },
  ].map((definition) => ({ ...definition, namespace: METAFIELD_NAMESPACE }));

export const fabricDefinition = () => ({
  type: FABRIC_TYPE,
  name: "Fabric (test)",
  displayNameKey: "name",
  access: { storefront: "PUBLIC_READ" },
  fieldDefinitions: [
    { key: "name", name: "Name", type: "single_line_text_field" },
    { key: "swatch", name: "Swatch", type: "color" },
  ],
});

// the products that carry care and weight get a fabric too, and their first variant a finish
export const fabricFields = (index: number): boolean => index % 5 === 0;

export const FINISHES = ["Matte", "Gloss"] as const;

export interface PlannedProduct {
  readonly handle: string;
  readonly publish: boolean;
  readonly variantCount: number;
  readonly input: Record<string, unknown>;
}

export const productHandle = (index: number) => `${HANDLE_PREFIX}product-${String(index).padStart(4, "0")}`;

export const productIndex = (handle: string): number | null => {
  const digits = handle.startsWith(`${HANDLE_PREFIX}product-`) ? handle.slice(`${HANDLE_PREFIX}product-`.length) : "";
  return /^\d+$/.test(digits) ? Number(digits) : null;
};

// some drafts and some hidden from the online store, which stay out of search
export const planProduct = (index: number): PlannedProduct => {
  const random = rng(index + 1);
  const productType = at(PRODUCT_TYPES, index);
  const vendor = pick(random, VENDORS);
  const material = pick(random, MATERIALS);
  const title = `${pick(random, ADJECTIVES)} ${material} ${productType} ${index}`;
  const handle = productHandle(index);
  const options = optionPlan(random, productType);
  const basePrice = 10 + Math.round(random() * 290);
  const discounted = random() < 0.25;
  const draft = index % 11 === 5;
  const hidden = !draft && index % 9 === 4;

  const variants = combinations(options).map((optionValues, i) => {
    const price = basePrice + (i % 4) * 5;
    return {
      optionValues,
      price: price.toFixed(2),
      ...(discounted ? { compareAtPrice: (price * (1.2 + random() * 0.3)).toFixed(2) } : {}),
      inventoryPolicy: random() < 0.15 ? "DENY" : "CONTINUE",
      inventoryItem: { sku: `TSP-${index}-${i + 1}`, tracked: false },
    };
  });

  const metafields =
    index % 5 === 0
      ? [
          {
            namespace: METAFIELD_NAMESPACE,
            key: "care",
            type: "single_line_text_field",
            value: `${material}, wash cold`,
          },
          {
            namespace: METAFIELD_NAMESPACE,
            key: "weight_grams",
            type: "number_integer",
            value: String(150 + Math.round(random() * 1200)),
          },
          { namespace: METAFIELD_NAMESPACE, key: "featured", type: "boolean", value: String(random() < 0.5) },
        ]
      : [];

  return {
    handle,
    publish: !draft && !hidden,
    variantCount: variants.length,
    input: {
      title,
      handle,
      vendor,
      productType,
      status: draft ? "DRAFT" : "ACTIVE",
      tags: [MARKER, ...pickSome(random, TAGS, 1 + Math.floor(random() * 3))],
      descriptionHtml: `<p>A ${material.toLowerCase()} ${productType.toLowerCase()} from ${vendor}, made for test searches.</p>`,
      productOptions: options.map((o) => ({ name: o.name, values: o.values.map((name) => ({ name })) })),
      variants,
      ...(metafields.length > 0 ? { metafields } : {}),
    },
  };
};

export interface PlannedCollection {
  readonly handle: string;
  readonly title: string;
  readonly publish: boolean;
  readonly rule?: { readonly column: "TAG" | "TYPE" | "VENDOR"; readonly condition: string };
}

const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-");

// every fourth one stays unpublished
export const smartCollections = (): Array<PlannedCollection> =>
  [
    ...PRODUCT_TYPES.slice(0, 4).map((type) => ({ column: "TYPE" as const, condition: type })),
    ...VENDORS.slice(0, 3).map((vendor) => ({ column: "VENDOR" as const, condition: vendor })),
    ...["sale", "bestseller", "outdoor"].map((tag) => ({ column: "TAG" as const, condition: tag })),
  ].map((rule, i) => ({
    handle: `${HANDLE_PREFIX}smart-${rule.column.toLowerCase()}-${slug(rule.condition)}`,
    title: `${rule.condition} (${rule.column.toLowerCase()})`,
    publish: i % 4 !== 3,
    rule,
  }));

export const manualCollections = (): Array<PlannedCollection> =>
  [
    "Staff picks",
    "Gift ideas",
    "Weekend edit",
    "Travel kit",
    "Rainy days",
    "Studio",
    "Back to school",
    "Last chance",
    "Lookbook",
    "Archive",
  ].map((title, i) => ({ handle: `${HANDLE_PREFIX}manual-${slug(title)}`, title, publish: i % 4 !== 3 }));

export const BLOG = { handle: `${HANDLE_PREFIX}journal`, title: "Journal" } as const;

export interface PlannedContent {
  readonly handle: string;
  readonly title: string;
  readonly body: string;
  readonly isPublished: boolean;
  // with isPublished false, a date ahead schedules it. shopify refuses both together
  readonly publishDate?: string;
  readonly tags?: ReadonlyArray<string>;
}

// a draft and a scheduled post, which search leaves out until the online store shows them
export const articles = (): Array<PlannedContent> =>
  [
    "Winter layering",
    "Choosing a backpack",
    "Sneaker care",
    "Packing for a weekend",
    "Rain gear that lasts",
    "Dressing for the studio",
    "Gift guide",
    "How we test our jackets",
    "Draft notes",
    "Spring preview",
  ].map((title, i) => ({
    handle: `${HANDLE_PREFIX}article-${slug(title)}`,
    title,
    body: `<p>${title}: a test post about ${at(PRODUCT_TYPES, i).toLowerCase()}s from ${at(VENDORS, i)}.</p>`,
    isPublished: title !== "Draft notes" && title !== "Spring preview",
    ...(title === "Spring preview" ? { publishDate: "2099-03-01T09:00:00Z" } : {}),
    tags: [MARKER, at(["guides", "news", "care"], i)],
  }));

export const pages = (): Array<PlannedContent> =>
  ["Shipping", "Returns", "Size guide", "Care instructions", "About us", "Old campaign"].map((title) => ({
    handle: `${HANDLE_PREFIX}page-${slug(title)}`,
    title,
    body: `<h2>${title}</h2><p>A test page about ${title.toLowerCase()}.</p>`,
    isPublished: title !== "Old campaign",
  }));

// units each ranked product sells, in product order, so best-selling differs from both creation orders and the titles
export const RANKED_SALES: ReadonlyArray<number> = [3, 7, 1, 5, 0, 8, 2, 4];

// the first products planProduct publishes, which the orders buy and the ranked collections hold
export const rankedProductHandles = (): Array<string> => {
  const handles: Array<string> = [];
  for (let index = 1; handles.length < RANKED_SALES.length; index++) {
    if (planProduct(index).publish) {
      handles.push(productHandle(index));
    }
  }
  return handles;
};

export interface PlannedOrder {
  // tells an order already created apart from a missing one
  readonly tag: string;
  readonly handles: ReadonlyArray<string>;
}

// order n buys one of every ranked product that sells more than n - 1, so units and order counts rank alike
export const plannedOrders = (): Array<PlannedOrder> => {
  const handles = rankedProductHandles();
  return Array.from({ length: Math.max(...RANKED_SALES) }, (_, n) => ({
    tag: `${HANDLE_PREFIX}order-${n + 1}`,
    handles: handles.filter((_handle, i) => (RANKED_SALES[i] ?? 0) > n),
  }));
};

export interface RankedCollection {
  readonly handle: string;
  readonly title: string;
  readonly sortOrder: "BEST_SELLING" | "MOST_RELEVANT";
}

// both orders shopify computes from sales, which collection pages have to follow
export const rankedCollections = (): Array<RankedCollection> => [
  { handle: `${HANDLE_PREFIX}ranked-best-selling`, title: "Best sellers", sortOrder: "BEST_SELLING" },
  { handle: `${HANDLE_PREFIX}ranked-most-relevant`, title: "Most relevant", sortOrder: "MOST_RELEVANT" },
];

// a collection sorted manually to check collection sorts against shopify's. its products join it in another order
// than they are created in, one gains its newest variant last, and three share a price and three a title
export const SORTS_COLLECTION = { handle: `${HANDLE_PREFIX}sorts`, title: "Sorts" } as const;

export interface SortsProduct {
  readonly handle: string;
  readonly title: string;
  readonly prices: ReadonlyArray<string>;
}

const sortsHandle = (key: string) => `${HANDLE_PREFIX}sort-${key}`;

const sortsProduct = (key: string, title: string, prices: ReadonlyArray<string>): SortsProduct => ({
  handle: sortsHandle(key),
  title,
  prices,
});

// in the order they are created
export const SORTS_PRODUCTS: ReadonlyArray<SortsProduct> = [
  sortsProduct("a", "Sorts Alpha", ["50.00"]),
  sortsProduct("b", "Sorts Bravo", ["10.00", "100.00"]),
  sortsProduct("c", "Sorts Charlie", ["30.00"]),
  sortsProduct("d", "Sorts Delta", ["30.00"]),
  sortsProduct("e", "Sorts Delta", ["70.00"]),
  sortsProduct("f", "Sorts Delta", ["30.00"]),
];

export const SORTS_JOIN_ORDER: ReadonlyArray<string> = ["e", "d", "a", "c", "b", "f"].map(sortsHandle);

// added to the first product after all are created
export const SORTS_LATE_VARIANT = { handle: sortsHandle("a"), size: "L", price: "50.00" } as const;

export const sortsProductInput = (product: SortsProduct): Record<string, unknown> => ({
  title: product.title,
  handle: product.handle,
  status: "ACTIVE",
  tags: [MARKER],
  productOptions: [{ name: "Size", values: product.prices.map((_, i) => ({ name: at(SIZES, i) })) }],
  variants: product.prices.map((price, i) => ({
    optionValues: [{ optionName: "Size", name: at(SIZES, i) }],
    price,
    inventoryPolicy: "CONTINUE",
    inventoryItem: { tracked: false },
  })),
});

export const COLOR_PATTERN = "shopify--color-pattern";

export interface PlannedSwatch {
  readonly handle: string;
  readonly fields: ReadonlyArray<{ readonly key: string; readonly value: string }>;
}

const taxonomyValue = (id: number) => `gid://shopify/TaxonomyValue/${id}`;
const SOLID = 2874;

// color-pattern entries with a swatch. sage files under the taxonomy's green, so a label and its base colour differ
export const swatches = (): Array<PlannedSwatch> =>
  [
    { label: "Red", color: "#b03a2e", base: 13 },
    { label: "Navy", color: "#1f2a44", base: 15 },
    { label: "Sage", color: "#9caf88", base: 9 },
    { label: "Sand", color: "#d8c3a5", base: 6 },
  ].map(({ label, color, base }) => ({
    handle: `${HANDLE_PREFIX}color-${slug(label)}`,
    fields: [
      { key: "label", value: label },
      { key: "color", value: color },
      { key: "color_taxonomy_reference", value: JSON.stringify([taxonomyValue(base)]) },
      { key: "pattern_taxonomy_reference", value: taxonomyValue(SOLID) },
    ],
  }));

// fabric entries with a swatch, which products reference through ts_populate.fabric
export const fabrics = (): Array<PlannedSwatch> =>
  [
    { label: "Linen", color: "#c8b99a" },
    { label: "Wool", color: "#5a4a3a" },
    { label: "Canvas", color: "#b5a27a" },
  ].map(({ label, color }) => ({
    handle: `${HANDLE_PREFIX}fabric-${slug(label)}`,
    fields: [
      { key: "name", value: label },
      { key: "swatch", value: color },
    ],
  }));

export const LINKED_PRODUCT_HANDLE = `${HANDLE_PREFIX}linked-color-tee`;
const T_SHIRTS = "gid://shopify/TaxonomyCategory/aa-1-13-8";

// a t-shirt whose color option is linked to its category's shopify.color-pattern metafield, one variant per swatch and size
export const linkedColorProduct = (swatchGids: ReadonlyArray<string>): Record<string, unknown> => {
  const sizes = ["S", "M", "L"];
  return {
    title: "Linked Colour Tee",
    handle: LINKED_PRODUCT_HANDLE,
    vendor: at(VENDORS, 0),
    productType: "T-Shirt",
    status: "ACTIVE",
    category: T_SHIRTS,
    tags: [MARKER],
    descriptionHtml: "<p>A t-shirt whose colours come from the store's colour entries.</p>",
    productOptions: [
      { name: "Color", linkedMetafield: { namespace: "shopify", key: "color-pattern", values: swatchGids } },
      { name: "Size", values: sizes.map((name) => ({ name })) },
    ],
    variants: swatchGids.flatMap((gid, c) =>
      sizes.map((size, s) => ({
        optionValues: [
          { optionName: "Color", linkedMetafieldValue: gid },
          { optionName: "Size", name: size },
        ],
        price: "24.00",
        inventoryPolicy: "CONTINUE",
        inventoryItem: { sku: `TSP-LINKED-${c + 1}-${s + 1}`, tracked: false },
      })),
    ),
  };
};

// search & discovery filters a category metafield per variant. with a linked option a variant has its own value's
// colour, red only on S and navy only on M, and navy is sold out
export const PARTIAL_PRODUCT_HANDLE = `${HANDLE_PREFIX}partial-color-tee`;

export const partialColorProduct = (red: string, navy: string): Record<string, unknown> => ({
  title: "Partial Colour Tee",
  handle: PARTIAL_PRODUCT_HANDLE,
  vendor: at(VENDORS, 0),
  productType: "T-Shirt",
  status: "ACTIVE",
  category: T_SHIRTS,
  tags: [MARKER],
  descriptionHtml: "<p>A t-shirt with only two of its colour and size pairs.</p>",
  productOptions: [
    { name: "Color", linkedMetafield: { namespace: "shopify", key: "color-pattern", values: [red, navy] } },
    { name: "Size", values: [{ name: "S" }, { name: "M" }] },
  ],
  variants: [
    {
      optionValues: [
        { optionName: "Color", linkedMetafieldValue: red },
        { optionName: "Size", name: "S" },
      ],
      price: "20.00",
      inventoryPolicy: "CONTINUE",
      inventoryItem: { sku: "TSP-PARTIAL-1", tracked: false },
    },
    {
      optionValues: [
        { optionName: "Color", linkedMetafieldValue: navy },
        { optionName: "Size", name: "M" },
      ],
      price: "20.00",
      inventoryPolicy: "DENY",
      inventoryItem: { sku: "TSP-PARTIAL-2", tracked: true },
    },
  ],
});

// without a linked option every variant has the product's whole list, and the sold out M is navy and red too
export const UNLINKED_PRODUCT_HANDLE = `${HANDLE_PREFIX}unlinked-color-tee`;

export const unlinkedColorProduct = (red: string, navy: string): Record<string, unknown> => ({
  title: "Unlinked Colour Tee",
  handle: UNLINKED_PRODUCT_HANDLE,
  vendor: at(VENDORS, 0),
  productType: "T-Shirt",
  status: "ACTIVE",
  category: T_SHIRTS,
  tags: [MARKER],
  descriptionHtml: "<p>A t-shirt whose colours are set on the product, not on an option.</p>",
  metafields: [
    {
      namespace: "shopify",
      key: "color-pattern",
      type: "list.metaobject_reference",
      value: JSON.stringify([red, navy]),
    },
  ],
  productOptions: [{ name: "Size", values: [{ name: "S" }, { name: "M" }] }],
  variants: [
    {
      optionValues: [{ optionName: "Size", name: "S" }],
      price: "20.00",
      inventoryPolicy: "CONTINUE",
      inventoryItem: { sku: "TSP-UNLINKED-1", tracked: false },
    },
    {
      optionValues: [{ optionName: "Size", name: "M" }],
      price: "20.00",
      inventoryPolicy: "DENY",
      inventoryItem: { sku: "TSP-UNLINKED-2", tracked: true },
    },
  ],
});

// a market in its own currency with rounding on: the ranked products get fixed prices, the rest are converted
export const MARKET = {
  handle: `${HANDLE_PREFIX}germany`,
  name: "Germany (test)",
  country: "DE",
  currency: "EUR",
} as const;

export const marketInput = () => ({
  name: MARKET.name,
  handle: MARKET.handle,
  status: "ACTIVE",
  conditions: { regionsCondition: { regions: [{ countryCode: MARKET.country }] } },
  currencySettings: { baseCurrency: MARKET.currency, localCurrencies: false, roundingEnabled: true },
});

// the first ranked variants also carry a euro compare-at price ten euros above their price, so the market shows sale cards
export const GERMANY_SALE_COUNT = 3;

// euro prices ending in .50, which rounding a converted price would not give
export const fixedPrices = (variantGids: ReadonlyArray<string>) =>
  variantGids.map((variantId, i) => {
    const price = 19 + i * 10;
    return {
      variantId,
      price: { amount: `${price}.50`, currencyCode: MARKET.currency },
      ...(i < GERMANY_SALE_COUNT
        ? { compareAtPrice: { amount: `${price + 10}.50`, currencyCode: MARKET.currency } }
        : {}),
    };
  });

// a hat that cannot be sold, named after the query, and one in stock that only mentions it. typesense ranks the sold-out
// one first unless the search lists sold-out products last
export const SOLD_OUT_QUERY = "quillon";
export const SOLD_OUT_HANDLE = `${HANDLE_PREFIX}quillon-hat`;
export const IN_STOCK_HANDLE = `${HANDLE_PREFIX}felt-hat`;

const hat = (handle: string, title: string, descriptionHtml: string, sellable: boolean) => ({
  title,
  handle,
  vendor: at(VENDORS, 0),
  productType: "Hat",
  status: "ACTIVE",
  tags: [MARKER],
  descriptionHtml,
  productOptions: [{ name: "Title", values: [{ name: "Default Title" }] }],
  variants: [
    {
      optionValues: [{ optionName: "Title", name: "Default Title" }],
      price: "30.00",
      inventoryPolicy: sellable ? "CONTINUE" : "DENY",
      inventoryItem: { sku: handle.toUpperCase(), tracked: !sellable },
    },
  ],
});

export const soldOutProducts = (): ReadonlyArray<{
  readonly handle: string;
  readonly input: Record<string, unknown>;
}> => [
  { handle: SOLD_OUT_HANDLE, input: hat(SOLD_OUT_HANDLE, "Quillon Hat", "<p>A hat that has sold out.</p>", false) },
  {
    handle: IN_STOCK_HANDLE,
    input: hat(IN_STOCK_HANDLE, "Felt Hat", "<p>Cut like a quillon hat, and in stock.</p>", true),
  },
];

// two products for the sale checks: one variant on sale, and one whose compare-at price is under its price
export const SINGLE_SALE_HANDLE = `${HANDLE_PREFIX}single-sale-tee`;
export const BELOW_COMPARE_HANDLE = `${HANDLE_PREFIX}below-compare-tee`;

const tee = (handle: string, title: string, price: string, compareAtPrice: string) => ({
  title,
  handle,
  vendor: at(VENDORS, 0),
  productType: "T-Shirt",
  status: "ACTIVE",
  tags: [MARKER],
  descriptionHtml: `<p>${title}, for the sale checks.</p>`,
  productOptions: [{ name: "Title", values: [{ name: "Default Title" }] }],
  variants: [
    {
      optionValues: [{ optionName: "Title", name: "Default Title" }],
      price,
      compareAtPrice,
      inventoryPolicy: "CONTINUE",
      inventoryItem: { sku: handle.toUpperCase(), tracked: false },
    },
  ],
});

export const saleProducts = (): ReadonlyArray<{
  readonly handle: string;
  readonly input: Record<string, unknown>;
}> => [
  { handle: SINGLE_SALE_HANDLE, input: tee(SINGLE_SALE_HANDLE, "Single Sale Tee", "34.00", "45.00") },
  { handle: BELOW_COMPARE_HANDLE, input: tee(BELOW_COMPARE_HANDLE, "Below Compare Tee", "40.00", "30.00") },
];

// a left to right and a right to left language, each at its /<locale> subfolder
export const LANGUAGES = ["fr", "ar"] as const;

export const TRANSLATED_PRODUCT_HANDLE = `${HANDLE_PREFIX}translated-tee`;

// french names for its color option and one of the option's values. ochre keeps its english name
export const TRANSLATED_NAMES = {
  locale: "fr",
  option: { name: "Color", translation: "Couleur" },
  value: { name: "Teal", translation: "Sarcelle" },
} as const;

export const translatedProduct = (): Record<string, unknown> => {
  const colors = [TRANSLATED_NAMES.value.name, "Ochre"];
  return {
    title: "Translated Tee",
    handle: TRANSLATED_PRODUCT_HANDLE,
    vendor: at(VENDORS, 0),
    productType: "T-Shirt",
    status: "ACTIVE",
    tags: [MARKER],
    descriptionHtml: "<p>A t-shirt whose colour option has a French name.</p>",
    productOptions: [{ name: TRANSLATED_NAMES.option.name, values: colors.map((name) => ({ name })) }],
    variants: colors.map((name, i) => ({
      optionValues: [{ optionName: TRANSLATED_NAMES.option.name, name }],
      price: "22.00",
      inventoryPolicy: "CONTINUE",
      inventoryItem: { sku: `TSP-TRANSLATED-${i + 1}`, tracked: false },
    })),
  };
};
