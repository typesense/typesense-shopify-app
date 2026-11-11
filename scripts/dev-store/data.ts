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

export const metafieldDefinitions = () =>
  [
    { key: "care", name: "Care", type: "single_line_text_field" },
    { key: "weight_grams", name: "Weight in grams", type: "number_integer" },
    { key: "featured", name: "Featured", type: "boolean" },
  ].map((definition) => ({ ...definition, namespace: METAFIELD_NAMESPACE, ownerType: "PRODUCT" }));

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

// euro prices ending in .50, which rounding a converted price would not give
export const fixedPrices = (variantGids: ReadonlyArray<string>) =>
  variantGids.map((variantId, i) => ({
    variantId,
    price: { amount: `${19 + i * 10}.50`, currencyCode: MARKET.currency },
  }));

// a left to right and a right to left language, each at its /<locale> subfolder
export const LANGUAGES = ["fr", "ar"] as const;
