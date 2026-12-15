import {
  OPTION_FILTER_PREFIX,
  SEARCHABLE_FILTER,
  STANDARD_FILTERS,
  optionKey,
  searchableFilter,
  type SoldOut,
  type StorefrontProduct,
} from "@typesense-shopify/storefront-config";
import type { InstantSearchOptions, UiState, Widget } from "instantsearch.js";
import type { RefinementListItem } from "instantsearch.js/es/connectors/refinement-list/connectRefinementList";
import InstantSearch from "instantsearch.js/es/lib/InstantSearch";
import { history } from "instantsearch.js/es/lib/routers";
import { isSpecialClick } from "instantsearch.js/es/lib/utils/isSpecialClick";
import {
  clearRefinements,
  configure,
  hits,
  pagination,
  panel,
  rangeSlider,
  refinementList,
  searchBox,
  sortBy,
  stats,
} from "instantsearch.js/es/widgets";
import { Component, type ComponentChildren } from "preact";
import { backgroundOf, el } from "../dom";
import { formatMoney, sizedImage, textOf, withTerms } from "../format";
import { HOOK_REGISTERED, type ProductTemplate, productTemplate } from "../hooks";
import type { Page } from "../page";
import type { PriceSource } from "../prices";
import { productImage, productPrice, productUrl, struckPrice } from "../product";
import { collectionFilter, collectionSort } from "./collection";
import {
  liquidFilters,
  ownFilters,
  relevanceIndexName,
  sortIndexName,
  withQueryFilters,
  type Filter,
  type FilterValue,
} from "./filters";
import { hidesHtml, type EmptyValues, type PluralForms, type ResultsPage } from "./page";
import type { FacetParentOf, Held } from "./adapter";
import {
  createURL,
  parseURL,
  routeToState,
  stateToRoute,
  escapeValue,
  unescapeValue,
  type Route,
  type RouteParams,
} from "./routing";
import { keepInView } from "./sticky";

interface HookCardProps {
  readonly card: ComponentChildren;
  readonly report: (error: unknown) => void;
}

// a throw while instantsearch's preact draws a hook's markup stops at its card, which then draws the app's
class HookCard extends Component<HookCardProps, { readonly failed: boolean }> {
  override state = { failed: false };

  override componentDidCatch(error: unknown): void {
    this.props.report(error);
    this.setState({ failed: true });
  }

  override render(): ComponentChildren {
    return this.state.failed ? this.props.card : this.props.children;
  }
}

// option lists the results page shows at most
export const OPTION_LISTS = 10;

// option names read from the index to check search & discovery's option filters against
const INDEXED_OPTIONS = 250;

// shopify empties a collection's filters past this many products, checked on the dev store on 2026-11-13
const SHOPIFY_FILTER_LIMIT = 5000;

// css pixels of a card's image at its widest, requested at twice the size for dense screens
const IMAGE_WIDTH = 300;

// where dawn and horizon switch to their wide layouts
const WIDE = "(min-width: 750px)";

const DRAWER_TITLE_ID = "typesense-shopify-filters-title";

// numbers and plural forms follow the language the text is written in. shopify prints its own numbers, prices
// included, with the digits 0 to 9 in every language
const counting = (language: string) => {
  const numbers = new Intl.NumberFormat(language, { numberingSystem: "latn" });
  const rules = new Intl.PluralRules(language);
  const format = (n: number): string => numbers.format(n);
  const plural = (n: number, forms: PluralForms): string =>
    forms[rules.select(n)].replaceAll("[count]", () => format(n));
  return { format, plural };
};

interface Sort {
  // the sort_by value in the url
  readonly key: string;
  readonly label: string;
  readonly indexName: string;
}

// the search page starts in relevance and a collection page in the collection's own order. null when that order is
// not one the index can sort by
const sortsFor = (
  results: ResultsPage,
  products: string,
  soldOut: SoldOut,
): { readonly initial: string; readonly sorts: ReadonlyArray<Sort> } | null => {
  const { collection, strings } = results;
  if (collection === null) {
    return {
      initial: relevanceIndexName(products, soldOut),
      sorts: results.sort_orders.map((order) => ({
        key: order.key,
        label: strings.sort_orders[order.key] ?? order.key,
        indexName: sortIndexName(products, `${order.field}:${order.direction}`),
      })),
    };
  }
  const manualId = collection.default_sort_by === "manual" ? collection.id : null;
  const initial = collectionSort(collection.default_sort_by, manualId);
  if (initial === null) {
    return null;
  }
  return {
    initial: sortIndexName(products, initial),
    sorts: collection.sort_options.flatMap(({ value, name }) => {
      const sorted = collectionSort(value, manualId);
      return sorted === null ? [] : [{ key: value, label: name, indexName: sortIndexName(products, sorted) }];
    }),
  };
};

interface IndexRequest {
  readonly indexName: string;
  readonly params?: object;
}

// typesense lets a matching curation rule's sort replace the request's, and shopify boosts under relevance alone. a
// search that sends curation tags skips every rule without one of them, the app's boosts included, and a merchant's
// rule tagged <namespace>_sorted still applies. the products alias is <namespace>_products
export const withSortTag = (
  client: InstantSearchOptions["searchClient"],
  products: string,
  relevance: string,
): InstantSearchOptions["searchClient"] => {
  const tag = `${products.slice(0, products.lastIndexOf("_"))}_sorted`;
  return Object.assign({}, client, {
    search: (requests: ReadonlyArray<IndexRequest>) =>
      Reflect.apply(client.search, client, [
        requests.map((request) =>
          request.indexName === relevance
            ? request
            : { ...request, params: { ...request.params, ruleContexts: [tag] } },
        ),
      ]),
  });
};

// a theme that draws the collection's description in the section the block hides would lose it, as impulse does
const hiddenDescription = (html: string): HTMLElement | null => {
  if (!hidesHtml(document, html)) {
    return null;
  }
  const description = el("div", { class: "ts-results__description" });
  description.innerHTML = html;
  return description;
};

// values typesense is asked for, past search & discovery's 100. an answer below this holds every value the products
// have, and only then is a value it lacks empty
const FACET_VALUES = 250;

// whether a list shows past its limit, and how many values it has once a collection's empty ones join
interface ListState {
  open: boolean;
  total: number;
}

// the merchant's values first in their order and under their labels, then those only typesense finds by count. a
// value no product has is placed as search & discovery's setting asks, null where it does not apply. the list is cut
// here and not by instantsearch, as an empty value counts toward the limit as on dawn
const merchantOrder = (
  values: ReadonlyArray<FilterValue>,
  empties: EmptyValues | null,
  limit: number,
  state: ListState,
  // the values the shopper picked. instantsearch drops a picked value of an and list that no product has
  refined: () => ReadonlySet<string>,
  // the label of a value liquid does not list
  nameOf: (value: string) => string,
) => {
  const positions = new Map(values.map(({ value }, i) => [value, i]));
  const labels = new Map(values.map(({ value, label }) => [value, label]));
  const position = (value: string) => positions.get(value) ?? values.length;
  // each found item with its value as typesense has it. instantsearch escapes a value that starts with a hyphen in the
  // item's value and keeps it whole in its label
  const merged = (
    found: ReadonlyArray<{ readonly name: string; readonly item: RefinementListItem }>,
  ): ReadonlyArray<RefinementListItem> => {
    const picked = refined();
    const byName = new Map(found.map(({ name, item }) => [name, item]));
    // the item's value is what refine takes, escaped as instantsearch holds it
    const missing = ({ value, label }: FilterValue): RefinementListItem => ({
      value: escapeValue(value),
      label,
      highlighted: label,
      count: 0,
      isRefined: picked.has(value),
    });
    // a picked value liquid does not list, as a group's member, under its index value
    const extra = [...picked]
      .filter((value) => !byName.has(value) && !positions.has(value))
      .map((value) => missing({ value, label: nameOf(value) }));
    const complete = found.length < FACET_VALUES;
    if (empties === null || empties === "hide" || !complete) {
      return [
        ...found.map(({ item }) => item),
        ...values.filter((v) => picked.has(v.value) && !byName.has(v.value)).map(missing),
        ...extra,
      ];
    }
    const merchant = values.map((value) => byName.get(value.value) ?? missing(value));
    const unlisted = [...found.filter(({ name }) => !positions.has(name)).map(({ item }) => item), ...extra];
    if (empties === "show") {
      return [...merchant, ...unlisted];
    }
    return [
      ...merchant.filter((item) => item.count > 0 || item.isRefined),
      ...unlisted,
      ...merchant.filter((item) => item.count === 0 && !item.isRefined),
    ];
  };
  return {
    sortBy: (a: { name: string; count: number }, b: { name: string; count: number }) =>
      position(a.name) - position(b.name) || b.count - a.count || a.name.localeCompare(b.name),
    transformItems: (items: Array<RefinementListItem>) => {
      const all = merged(
        items.map((item) => {
          const label = labels.get(item.label) ?? nameOf(item.label);
          return { name: item.label, item: { ...item, label, highlighted: label } };
        }),
      );
      state.total = all.length;
      return state.open ? [...all] : all.slice(0, limit);
    },
  };
};

// in another language shopify's url can hold a translated value, which would empty the page. the index is asked which
// of the url's values it holds, and the rest leave the url before the search reads it. false when the index cannot
// answer
const dropUnheld = async (
  filters: ReadonlyArray<Filter>,
  heldValues: ResultsContext["heldValues"],
  scope: string | null,
): Promise<boolean> => {
  const url = new URL(window.location.href);
  const asked = filters.flatMap((filter) => {
    const { codec } = filter;
    if (filter.translatable !== true || codec === undefined) {
      return [];
    }
    const values = url.searchParams.getAll(filter.param).flatMap((value) => {
      const indexed = codec.toIndex(value);
      return indexed === null ? [] : [indexed];
    });
    return values.length === 0 ? [] : [{ filter, codec, values }];
  });
  if (asked.length === 0) {
    return true;
  }
  const answer = await heldValues(new Map(asked.map(({ filter, values }) => [filter.attribute, values])), scope);
  if (!answer.ok) {
    console.error(answer.error);
    return false;
  }
  for (const { filter, codec } of asked) {
    const known = answer.held.get(filter.attribute);
    const kept = url.searchParams.getAll(filter.param).filter((value) => {
      const indexed = codec.toIndex(value);
      return indexed !== null && known?.has(indexed) === true;
    });
    url.searchParams.delete(filter.param);
    for (const value of kept) {
      url.searchParams.append(filter.param, value);
    }
  }
  window.history.replaceState(window.history.state, "", url.href);
  return true;
};

export interface ResultsContext {
  readonly root: HTMLElement;
  readonly page: Page;
  readonly prices: PriceSource;
  readonly results: ResultsPage;
  readonly searchClient: InstantSearchOptions["searchClient"];
  readonly optionNames: (limit: number, filterBy: string | null) => Promise<ReadonlyArray<string>>;
  // which of the wanted values the products filterBy matches hold, by attribute
  readonly heldValues: (wanted: ReadonlyMap<string, ReadonlyArray<string>>, filterBy: string | null) => Promise<Held>;
  // what typesense's answers gave as a value's parent, which names a metaobject, taxonomy value or category
  readonly facetParent: FacetParentOf;
  // names the list fields whose values keep their colons, as a metaobject's id or a structured tag holds them
  readonly keepColons: (fields: ReadonlyArray<string>) => void;
  // shows the theme's own results
  readonly fail: () => void;
  // the first results are on screen in place of the theme's
  readonly replaced: () => void;
}

export const startResults = async ({
  root,
  page,
  prices,
  results,
  searchClient,
  optionNames,
  heldValues,
  facetParent,
  keepColons,
  fail,
  replaced,
}: ResultsContext): Promise<{ readonly dispose: () => void } | null> => {
  const { config } = page;
  const { strings, collection } = results;
  const counts = counting(strings.language);
  // the app's own text is in its locale file's language, english for a store language with no file. the store's words
  // and shopify's keep the page's
  const own = { lang: strings.language };
  const ordered = sortsFor(results, config.collections.products, page.sold_out);
  if (ordered === null) {
    fail();
    return null;
  }
  const { initial: indexName, sorts } = ordered;
  // the products the page shows, every product on the collection of all products
  const scope =
    collection === null
      ? searchableFilter(page.sold_out)
      : collection.id === null
        ? null
        : collectionFilter(collection.id);
  // the products whose options and values the page's filters name. a url filter on what only sold-out products have
  // still filters when they are hidden, and finds nothing
  const filterScope = collection === null ? SEARCHABLE_FILTER : scope;
  const grouped = config.show_products;
  const rootUrl = page.root_url.endsWith("/") ? page.root_url : `${page.root_url}/`;
  const moneyFormat = textOf(page.money_format);

  const liquid = collection === null ? withQueryFilters(results.filters, results.search_filters) : results.filters;
  const fromLiquid =
    results.filter_source !== "app" &&
    (collection === null || liquid.length > 0 || collection.all_products_count <= SHOPIFY_FILTER_LIMIT);
  // liquid lists an option some unindexed product has, as gift cards, and a facet on a field the index lacks fails the
  // whole search. the published facets list the options of the page's products
  const options = fromLiquid
    ? liquid.some((filter) => filter.param_name.startsWith(OPTION_FILTER_PREFIX))
    : results.facets.some((facet) => facet.source === "option");
  let names: ReadonlyArray<string> = [];
  if (options) {
    try {
      names = fromLiquid ? await optionNames(INDEXED_OPTIONS, null) : await optionNames(OPTION_LISTS, filterScope);
    } catch (error) {
      console.error(error);
      fail();
      return null;
    }
  }
  const indexedOptions = new Set(names.map((name) => `options.${optionKey(name)}`));
  // an answer at its limit may have left out an option the index has
  const allOptions = names.length < INDEXED_OPTIONS;
  // shopify shows no price filter in another currency, and the index's prices are in the store's
  const filters = (
    fromLiquid
      ? liquidFilters(liquid, results.metafield_filters).filter(
          (filter) =>
            !allOptions || !filter.param.startsWith(OPTION_FILTER_PREFIX) || indexedOptions.has(filter.attribute),
        )
      : ownFilters(results, names)
  ).filter((filter) => !prices.local || filter.attribute !== STANDARD_FILTERS["filter.v.price"]);
  if (!results.primary_locale && !(await dropUnheld(filters, heldValues, filterScope))) {
    fail();
    return null;
  }
  const params: RouteParams = {
    indexName,
    // shopify's collection pages search nothing
    query: collection === null,
    lists: filters.filter((filter) => filter.type !== "slider"),
    ranges: filters.filter((filter) => filter.type === "slider"),
    sorts,
  };
  keepColons(params.lists.map((list) => list.attribute));

  const box = collection === null ? el("div", { class: "ts-results__search" }) : null;
  const description = collection === null ? null : hiddenDescription(collection.description);
  const clearBox = el("div", { class: "ts-results__clear", ...own });
  const filterBoxes = filters.map((filter) => [filter, el("div", { class: "ts-results__filter" })] as const);
  const filterList = el(
    "div",
    { class: "ts-results__filter-list" },
    clearBox,
    ...filterBoxes.map(([, container]) => container),
  );
  const aside = el("aside", { class: "ts-results__aside", "aria-label": strings.filters });
  const toggle = el(
    "button",
    { type: "button", class: "ts-results__toggle", "aria-haspopup": "dialog", dir: "auto", ...own },
    strings.filters,
  );
  // dawn's search page draws no filters when liquid lists none
  aside.hidden = filters.length === 0;
  toggle.hidden = filters.length === 0;
  const sortBox = el("div", {});
  const toolbar = el(
    "div",
    { class: "ts-results__toolbar" },
    toggle,
    // the search page's sorts are the app's own, and a collection page's carry shopify's names in the page's language
    el(
      "label",
      { class: "ts-results__sort", ...(collection === null ? own : {}) },
      el("span", collection === null ? {} : own, strings.sort_by),
      sortBox,
    ),
  );
  const statsBox = el("div", { class: "ts-results__stats", ...own });
  const errorBox = el("p", { class: "ts-results__error", role: "alert", dir: "auto", ...own });
  const hitsBox = el("div", { class: "ts-results__hits" });
  const paginationBox = el("div", { class: "ts-results__pagination" });
  const main = el("div", { class: "ts-results__main" }, toolbar, statsBox, errorBox, hitsBox, paginationBox);
  const body = el("div", { class: "ts-results__body" }, aside, main);
  const drawerBody = el("div", { class: "ts-results__drawer-body" });
  const show = el("button", { type: "button", class: "ts-results__show", dir: "auto", ...own });
  const close = el(
    "button",
    { type: "button", class: "ts-results__close", "aria-label": strings.close, ...own },
    el("span", { "aria-hidden": "true" }, "×"),
  );
  const drawer = el(
    "dialog",
    { class: "ts-results__drawer", "aria-labelledby": DRAWER_TITLE_ID },
    el(
      "div",
      { class: "ts-results__drawer-head" },
      el(
        "h2",
        { id: DRAWER_TITLE_ID, class: "ts-results__drawer-title" },
        el("span", { class: "ts-results__drawer-title-text", ...own }, strings.filters),
      ),
      close,
    ),
    drawerBody,
    el("div", { class: "ts-results__drawer-foot" }, show),
  );
  root.replaceChildren(...[box, description].filter((node) => node !== null), body, drawer);
  // the sticky buttons and the drawer cover the page in its colors. over a gradient or an image they take the browser's
  // own pair, as the autocomplete's list does, whatever form the theme writes its colors in. the app embed's text color
  // stays a reference, which the theme editor changes while the page runs
  const background = backgroundOf(root);
  const text = background === "" ? "CanvasText" : getComputedStyle(root).color;
  root.style.setProperty("--ts-results-background", background || "Canvas");
  root.style.setProperty("--ts-results-text", `var(--ts-text, ${text})`);

  // the filters stay beside the results, and on a narrow screen open in a drawer from a button that stays in view
  const wide = window.matchMedia(WIDE);
  const place = () => {
    if (wide.matches) {
      drawer.close();
      aside.append(filterList);
    } else {
      drawerBody.append(filterList);
    }
  };
  place();
  wide.addEventListener("change", place);
  const sticky = keepInView({ root, body, column: aside, wide, paused: () => drawer.open });
  toggle.addEventListener("click", () => drawer.showModal());
  close.addEventListener("click", () => drawer.close());
  show.addEventListener("click", () => drawer.close());
  drawer.addEventListener("close", () => {
    sticky.wake();
    // back to the button that opened it, which safari never focuses on a click
    if (!wide.matches) {
      toggle.focus();
    }
  });
  // a new page starts from the top, as instantsearch's own scrollTo, but under the theme's header. a click that opens
  // the page elsewhere leaves this one where it is, as instantsearch does
  paginationBox.addEventListener("click", (event) => {
    const link = event.target instanceof Element ? event.target.closest("a") : null;
    if (!isSpecialClick(event) && link !== null && link.closest(".ais-Pagination-item--selected") === null) {
      sticky.reveal(root);
    }
  });

  // the search page shows only the query's values. in another language a translated value matches nothing in the
  // index and would read as empty
  const emptiesOf = (filter: Filter): EmptyValues | null =>
    collection === null || (!results.primary_locale && filter.translatable === true) ? null : results.empty_values;

  // the app's own labels of a true or false filter's values
  const ownLabels = (filter: Filter): ReadonlyMap<string, string> =>
    filter.booleans !== true
      ? new Map()
      : filter.attribute === STANDARD_FILTERS["filter.v.availability"]
        ? new Map([
            ["true", strings.in_stock],
            ["false", strings.out_of_stock],
          ])
        : new Map([
            ["true", strings.yes],
            ["false", strings.no],
          ]);

  // the label of a value liquid does not list
  const nameOf = (filter: Filter): ((value: string) => string) => {
    const fixed = ownLabels(filter);
    return (value) => fixed.get(value) ?? facetParent(filter.attribute, value)?.name ?? value;
  };

  const picked = (attribute: string): ReadonlySet<string> =>
    new Set((search.getUiState()[indexName]?.refinementList?.[attribute] ?? []).map(unescapeValue));

  const filterWidget = (filter: Filter, container: HTMLElement): Widget => {
    if (filter.type === "slider") {
      const format = (value: number | undefined): string =>
        value === undefined ? "" : filter.attribute === "price" ? formatMoney(value, moneyFormat) : String(value);
      // the range shows under the slider. tooltips over its ends would leave the filters' column. the slider runs left
      // to right on a right to left page too, and its range reads the same way with each end in its own direction
      return panel<typeof rangeSlider>({
        templates: {
          header: (_, { html }) =>
            html`<span dir="auto" ...${filter.ownTitle === true ? own : {}}>${filter.title}</span>`,
          footer: ({ range, start: [from, to] }, { html }) => {
            const low = format(Number.isFinite(from) ? from : range.min);
            const high = format(Number.isFinite(to) ? to : range.max);
            return html`<span dir="ltr"><bdi>${low}</bdi> – <bdi>${high}</bdi></span>`;
          },
        },
        hidden: ({ canRefine }) => !canRefine,
      })(rangeSlider)({ container, attribute: filter.attribute, pips: false, tooltips: false });
    }
    const limit = config.instant_search.default_facet_limit;
    const state: ListState = { open: false, total: 0 };
    const named = nameOf(filter);
    // values that show the app's own label, which liquid does not list under shopify's
    const ownValues = new Set(
      [...ownLabels(filter).keys()].filter((value) => !(filter.values ?? []).some((listed) => listed.value === value)),
    );
    const swatches = new Map((filter.values ?? []).map(({ value, swatch }) => [value, swatch]));
    // liquid's swatch for a value it lists, its image in place of its color as dawn draws it, and the index's color for
    // the rest. in a list liquid gives, a value with neither gets dawn's dashed empty swatch
    const swatchLook = (value: string): { readonly style: Readonly<Record<string, string>> } | "empty" | null => {
      const swatch = swatches.has(value)
        ? swatches.get(value)
        : { color: facetParent(filter.attribute, value)?.color ?? null, image: null };
      return typeof swatch?.image === "string"
        ? { style: { backgroundImage: `url(${JSON.stringify(swatch.image)})` } }
        : typeof swatch?.color === "string"
          ? { style: { backgroundColor: swatch.color } }
          : filter.values === null
            ? null
            : "empty";
    };
    const merchant = filter.values !== null;
    return panel<typeof refinementList>({
      templates: {
        header: (_, { html }) =>
          html`<span dir="auto" ...${filter.ownTitle === true ? own : {}}>${filter.title}</span>`,
        ...(merchant
          ? {
              footer: (_, { html }) =>
                state.total > limit
                  ? html`<button
                      type="button"
                      class="ais-RefinementList-showMore"
                      ...${own}
                      aria-expanded=${state.open}
                      onClick=${() => {
                        state.open = !state.open;
                        // only the list changes, and the search's own state and any failure stay
                        search.scheduleRender(false);
                      }}
                    >
                      ${state.open ? strings.show_less : strings.show_more}
                    </button>`
                  : "",
            }
          : {}),
      },
      hidden: ({ canRefine }) => !canRefine,
    })(refinementList)({
      container,
      attribute: filter.attribute,
      operator: filter.type === "conjunctive" ? "and" : "or",
      templates: {
        showMoreText: ({ isShowingMore }, { html }) =>
          html`<span ...${own}>${isShowingMore ? strings.show_less : strings.show_more}</span>`,
        // a value no product has stays in view and cannot be picked, as dawn shows it
        item: ({ cssClasses, value, highlighted, count, isRefined }, { html }) => {
          const look = filter.swatches === true ? swatchLook(unescapeValue(value)) : null;
          return html`<label class=${cssClasses.label}>
            <input
              type="checkbox"
              class=${cssClasses.checkbox}
              value=${value}
              checked=${isRefined}
              disabled=${count === 0 && !isRefined}
            />${
              look === null
                ? ""
                : look === "empty"
                  ? html`<span class="ts-results__swatch ts-results__swatch--empty" aria-hidden="true"></span>`
                  : html`<span class="ts-results__swatch" style=${look.style} aria-hidden="true"></span>`
            }<span class=${cssClasses.labelText} dir="auto" ...${ownValues.has(unescapeValue(value)) ? own : {}}
              >${highlighted}</span
            ><span class=${cssClasses.count}>${counts.format(count)}</span>
          </label>`;
        },
      },
      ...(filter.values === null
        ? {
            limit,
            showMore: true,
            transformItems: (items) =>
              items.map((item) => {
                const label = named(item.label);
                return { ...item, label, highlighted: label };
              }),
          }
        : {
            limit: FACET_VALUES,
            ...merchantOrder(filter.values, emptiesOf(filter), limit, state, () => picked(filter.attribute), named),
          }),
    });
  };

  // a grouped hit is the variant that matched, and it stands for its product until a filter picks variants
  const variantAttributes = filters.filter((filter) => filter.variant).map((filter) => filter.attribute);
  const standsForProduct = (): boolean => {
    const state = search.getUiState()[indexName];
    return (
      grouped &&
      !variantAttributes.some(
        (attribute) => (state?.refinementList?.[attribute] ?? []).length > 0 || state?.range?.[attribute] !== undefined,
      )
    );
  };

  // every render draws the cards again, and a hook's throw logs once for each product. a product's card shows another
  // of its variants after a search or a variant filter
  const thrown = new WeakMap<ProductTemplate, Set<string>>();

  // a card's price, and the compare-at price it strikes. the storefront api's prices fill the line again in place, as a
  // render would replace the card
  const fillPrice = (line: HTMLElement, hit: StorefrontProduct): void => {
    const known = prices.of(hit) ?? null;
    const product = standsForProduct();
    const struck = known === null ? null : struckPrice(known, product);
    // a range could end above the struck price, and dawn's card writes from and the lowest price there
    const from = known !== null && struck !== null && product && known.min !== known.max;
    line.replaceChildren(
      from
        ? el(
            "span",
            { dir: "auto", ...own },
            ...strings.from_price
              .split("[price]")
              .flatMap((words, index) =>
                index === 0 ? [words] : [el("bdi", {}, formatMoney(known.min, moneyFormat)), words],
              ),
          )
        : el("bdi", {}, productPrice(known, product, moneyFormat)),
      ...(struck === null
        ? []
        : [
            el("span", { class: "ts-results__label", ...own }, strings.regular_price),
            el("s", {}, el("bdi", {}, formatMoney(struck, moneyFormat))),
          ]),
    );
  };

  const search = new InstantSearch<UiState, Route>({
    indexName,
    searchClient:
      collection === null ? withSortTag(searchClient, config.collections.products, indexName) : searchClient,
    routing: {
      router: history<Route>({
        parseURL: ({ location }) => parseURL(params, location),
        createURL: ({ routeState, location }) => createURL(params, routeState, location),
        cleanUrlOnDispose: false,
      }),
      stateMapping: {
        stateToRoute: (uiState) => stateToRoute(params, uiState),
        routeToState: (route) => routeToState(params, route),
      },
    },
  });

  search.addWidgets([
    // the adapter joins filters to the refinements, its own filter_by would give way to them
    configure({
      hitsPerPage: config.instant_search.hits_per_page.products,
      ...(scope === null ? {} : { filters: scope }),
    }),
    ...(box === null ? [] : [searchBox({ container: box, placeholder: strings.placeholder })]),
    stats({
      container: statsBox,
      templates: {
        text: ({ nbHits }, { html }) => html`<span dir="auto">${counts.plural(nbHits, strings.count)}</span>`,
      },
    }),
    sortBy({
      container: sortBox,
      items: [
        ...(collection === null ? [{ label: strings.relevance, value: indexName }] : []),
        ...sorts.map((sort) => ({ label: sort.label, value: sort.indexName })),
      ],
    }),
    clearRefinements({
      container: clearBox,
      templates: { resetLabel: (_, { html }) => html`${strings.clear}` },
    }),
    ...filterBoxes.map(([filter, container]) => filterWidget(filter, container)),
    hits<StorefrontProduct>({
      container: hitsBox,
      templates: {
        item: (hit, { html, components }) => {
          const product = standsForProduct();
          const image = productImage(hit, product);
          const card = html`<a class="ts-results__card" href=${productUrl(hit, rootUrl, product)}>
            ${
              image === undefined
                ? html`<span class="ts-results__image"></span>`
                : html`<img
                    class="ts-results__image"
                    src=${sizedImage(image, IMAGE_WIDTH * 2)}
                    alt=""
                    loading="lazy"
                  />`
            }
            <span class="ts-results__title" dir="auto">${components.Highlight({ attribute: "title", hit })}</span>
            <span class="ts-results__meta">
              ${hit.product_type === "" ? "" : html`<span dir="auto">${hit.product_type}</span>`}${
                hit.product_type === "" || hit.vendor === "" ? "" : html`<span aria-hidden="true"> · </span>`
              }<span class="ts-results__vendor" dir="auto">${hit.vendor}</span>
            </span>
            <span
              class="ts-results__price"
              data-variant=${hit.id}
              ref=${(line: HTMLElement | null) => line !== null && fillPrice(line, hit)}
            ></span>
            ${hit.product_available ? "" : html`<span class="ts-results__sold-out">${strings.sold_out}</span>`}
          </a>`;
          const hook = productTemplate();
          if (hook === undefined) {
            return card;
          }
          const report = (error: unknown) => {
            const handles = thrown.get(hook) ?? new Set<string>();
            if (!handles.has(hit.handle)) {
              console.error(error);
            }
            thrown.set(hook, handles.add(hit.handle));
          };
          try {
            const markup = hook(card, hit, html, components, () => undefined);
            if (typeof markup === "string") {
              return markup;
            }
            return html`<${HookCard} card=${card} report=${report}>${markup}</${HookCard}>`;
          } catch (error) {
            report(error);
            return card;
          }
        },
        empty: ({ query }, { html }) => {
          // the shopper's words, in the page's language rather than the locale file's
          const message =
            collection === null
              ? withTerms(strings.no_results, () => html`<bdi lang=${document.documentElement.lang}>${query}</bdi>`)
              : strings.collection_empty;
          return html`<p class="ts-results__empty" dir="auto" ...${own}>${message}</p>`;
        },
      },
    }),
    pagination({ container: paginationBox, padding: 2, scrollTo: false }),
  ]);

  // the theme's results come back when the first search fails. a later failure keeps the last results, dimmed under
  // a notice, until a search answers again
  let shown = false;
  let failed = false;
  // a render without new results, as show more's, leaves the page where it is
  let lastResults: unknown = null;
  // a hook registered after the first render draws the cards again
  const redraw = () => search.scheduleRender(false);
  document.addEventListener(HOOK_REGISTERED, redraw);
  const pricing = new AbortController();
  search.on("render", () => {
    const hitsShown = search.mainIndex.getResults()?.hits ?? [];
    void prices.load(hitsShown, pricing.signal).then((loaded) => {
      if (!loaded.ok) {
        if (!pricing.signal.aborted) {
          console.error(loaded.error);
        }
        return;
      }
      if (!loaded.learnt) {
        return;
      }
      // a render would replace every card, and the one a keyboard has reached would lose its focus
      const byId = new Map(hitsShown.map((hit) => [hit.id, hit]));
      for (const line of hitsBox.querySelectorAll<HTMLElement>(".ts-results__price[data-variant]")) {
        const hit = byId.get(line.dataset["variant"]);
        if (hit !== undefined) {
          fillPrice(line, hit);
        }
      }
    });

    const shownBefore = shown;
    shown ||= search.status === "idle";
    if (shown && !shownBefore && !results.design_mode) {
      replaced();
    }
    // a search that starts renders as loading, and the notice stays until one answers
    failed = search.status === "error" || (failed && search.status !== "idle");
    errorBox.textContent = failed ? strings.error : "";
    hitsBox.classList.toggle("ts-results__hits--stale", failed);

    const state = search.getUiState()[indexName];
    const refined =
      Object.values(state?.refinementList ?? {}).reduce((sum, values) => sum + values.length, 0) +
      Object.values(state?.range ?? {}).filter((range) => range !== undefined).length;
    toggle.textContent =
      refined === 0 ? strings.filters : strings.filters_count.replaceAll("[count]", () => counts.format(refined));
    const nbHits = search.mainIndex.getResults()?.nbHits ?? 0;
    show.textContent = counts.plural(nbHits, strings.show_results);

    // after a change of results the page stays where it is, unless no result is left in view. jumping would lose the
    // shopper's place and move the next filter from under the pointer, a blank screen beside the filters is worse
    // (nn/g, user intent affects filter design). the first results leave the scroll the browser restored
    const current = search.mainIndex.getResults();
    const changed = current !== lastResults;
    lastResults = current;
    const visible = wide.matches ? sticky.top() : toolbar.getBoundingClientRect().bottom;
    if (changed && shownBefore && search.status === "idle" && hitsBox.getBoundingClientRect().bottom < visible) {
      sticky.reveal(main);
    }
  });
  const dispose = () => {
    document.removeEventListener(HOOK_REGISTERED, redraw);
    pricing.abort();
    search.dispose();
    sticky.dispose();
    wide.removeEventListener("change", place);
  };
  search.on("error", (error: unknown) => {
    console.error(error);
    if (!shown) {
      dispose();
      fail();
    }
  });
  search.start();
  return { dispose };
};
