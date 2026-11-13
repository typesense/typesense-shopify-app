import { SEARCHABLE_FILTER, type StorefrontProduct } from "@typesense-shopify/storefront-config";
import type { InstantSearchOptions, UiState, Widget } from "instantsearch.js";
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
import { backgroundOf, el } from "../dom";
import { formatMoney, sizedImage, textOf, withTerms } from "../format";
import type { Page } from "../page";
import { productImage, productPrice, productUrl } from "../product";
import { collectionFilter, collectionSort } from "./collection";
import { filtersFor, sortIndexName, type Filter } from "./filters";
import { hidesHtml, type ResultsPage } from "./page";
import { createURL, parseURL, routeToState, stateToRoute, type Route, type RouteParams } from "./routing";
import { keepInView } from "./sticky";

// option lists the results page shows at most
export const OPTION_LISTS = 10;

// css pixels of a card's image at its widest, requested at twice the size for dense screens
const IMAGE_WIDTH = 300;

// where dawn and horizon switch to their wide layouts
const WIDE = "(min-width: 750px)";

const DRAWER_TITLE_ID = "typesense-shopify-filters-title";

const formatCount = (n: number): string => n.toLocaleString(document.documentElement.lang || undefined);

const plural = (n: number, one: string, other: string): string =>
  n === 1 ? one : other.replace("[count]", () => formatCount(n));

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
): { readonly initial: string; readonly sorts: ReadonlyArray<Sort> } | null => {
  const { collection, strings } = results;
  if (collection === null) {
    return {
      initial: products,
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

// a theme that draws the collection's description in the section the block hides would lose it, as impulse does
const hiddenDescription = (html: string): HTMLElement | null => {
  if (!hidesHtml(document, html)) {
    return null;
  }
  const description = el("div", { class: "ts-results__description" });
  description.innerHTML = html;
  return description;
};

export interface ResultsContext {
  readonly root: HTMLElement;
  readonly page: Page;
  readonly results: ResultsPage;
  readonly searchClient: InstantSearchOptions["searchClient"];
  readonly optionNames: (limit: number, filterBy: string | null) => Promise<ReadonlyArray<string>>;
  // shows the theme's own results
  readonly fail: () => void;
  // the first results are on screen in place of the theme's
  readonly replaced: () => void;
}

export const startResults = async ({
  root,
  page,
  results,
  searchClient,
  optionNames,
  fail,
  replaced,
}: ResultsContext): Promise<{ readonly dispose: () => void } | null> => {
  const { config } = page;
  const { strings, collection } = results;
  const ordered = sortsFor(results, config.collections.products);
  if (ordered === null) {
    fail();
    return null;
  }
  const { initial: indexName, sorts } = ordered;
  // the products the page shows, every product on the collection of all products
  const scope =
    collection === null ? SEARCHABLE_FILTER : collection.id === null ? null : collectionFilter(collection.id);
  const grouped = config.show_products;
  const rootUrl = page.root_url.endsWith("/") ? page.root_url : `${page.root_url}/`;
  const moneyFormat = textOf(page.money_format);

  let names: ReadonlyArray<string> = [];
  if (results.facets.some((facet) => facet.source === "option")) {
    try {
      names = await optionNames(OPTION_LISTS, scope);
    } catch (error) {
      console.error(error);
      fail();
      return null;
    }
  }
  const filters = filtersFor(results.facets, names, strings.facets);
  const params: RouteParams = {
    indexName,
    // shopify's collection pages search nothing
    query: collection === null,
    lists: filters.filter((filter) => filter.type === "disjunctive"),
    ranges: filters.filter((filter) => filter.type === "slider"),
    sorts,
  };

  const box = collection === null ? el("div", { class: "ts-results__search" }) : null;
  const description = collection === null ? null : hiddenDescription(collection.description);
  const clearBox = el("div", { class: "ts-results__clear" });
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
    { type: "button", class: "ts-results__toggle", "aria-haspopup": "dialog" },
    strings.filters,
  );
  const sortBox = el("div", {});
  const toolbar = el(
    "div",
    { class: "ts-results__toolbar" },
    toggle,
    el("label", { class: "ts-results__sort" }, el("span", {}, strings.sort_by), sortBox),
  );
  const statsBox = el("div", { class: "ts-results__stats" });
  const errorBox = el("p", { class: "ts-results__error", role: "alert" });
  const hitsBox = el("div", { class: "ts-results__hits" });
  const paginationBox = el("div", { class: "ts-results__pagination" });
  const main = el("div", { class: "ts-results__main" }, toolbar, statsBox, errorBox, hitsBox, paginationBox);
  const body = el("div", { class: "ts-results__body" }, aside, main);
  const drawerBody = el("div", { class: "ts-results__drawer-body" });
  const show = el("button", { type: "button", class: "ts-results__show" });
  const close = el(
    "button",
    { type: "button", class: "ts-results__close", "aria-label": strings.close },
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
        el("span", { class: "ts-results__drawer-title-text" }, strings.filters),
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

  const filterWidget = (filter: Filter, container: HTMLElement): Widget => {
    if (filter.type === "slider") {
      const format = (value: number | undefined): string =>
        value === undefined ? "" : filter.attribute === "price" ? formatMoney(value, moneyFormat) : String(value);
      // the range shows under the slider. tooltips over its ends would leave the filters' column
      return panel<typeof rangeSlider>({
        templates: {
          header: (_, { html }) => html`${filter.title}`,
          footer: ({ range, start: [from, to] }, { html }) =>
            html`${format(Number.isFinite(from) ? from : range.min)} – ${format(Number.isFinite(to) ? to : range.max)}`,
        },
        hidden: ({ canRefine }) => !canRefine,
      })(rangeSlider)({ container, attribute: filter.attribute, pips: false, tooltips: false });
    }
    return panel<typeof refinementList>({
      templates: { header: (_, { html }) => html`${filter.title}` },
      hidden: ({ canRefine }) => !canRefine,
    })(refinementList)({
      container,
      attribute: filter.attribute,
      limit: config.instant_search.default_facet_limit,
      showMore: true,
      templates: {
        showMoreText: ({ isShowingMore }, { html }) => html`${isShowingMore ? strings.show_less : strings.show_more}`,
      },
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

  const search = new InstantSearch<UiState, Route>({
    indexName,
    searchClient,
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
        text: ({ nbHits }, { html }) => html`${plural(nbHits, strings.count_one, strings.count_other)}`,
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
          return html`<a class="ts-results__card" href=${productUrl(hit, rootUrl, product)}>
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
            <span class="ts-results__title">${components.Highlight({ attribute: "title", hit })}</span>
            <span class="ts-results__vendor">${hit.vendor}</span>
            <span class="ts-results__price">${productPrice(hit, product, moneyFormat)}</span>
          </a>`;
        },
        empty: ({ query }, { html }) => {
          const message = collection === null ? withTerms(strings.no_results, query) : strings.collection_empty;
          return html`<p class="ts-results__empty">${message}</p>`;
        },
      },
    }),
    pagination({ container: paginationBox, padding: 2, scrollTo: false }),
  ]);

  // the theme's results come back when the first search fails. a later failure keeps the last results, dimmed under
  // a notice, until a search answers again
  let shown = false;
  let failed = false;
  search.on("render", () => {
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
    toggle.textContent = refined === 0 ? strings.filters : `${strings.filters} (${formatCount(refined)})`;
    const nbHits = search.mainIndex.getResults()?.nbHits ?? 0;
    show.textContent = plural(nbHits, strings.show_results_one, strings.show_results_other);

    // after a change of results the page stays where it is, unless no result is left in view. jumping would lose the
    // shopper's place and move the next filter from under the pointer, a blank screen beside the filters is worse
    // (nn/g, user intent affects filter design). the first results leave the scroll the browser restored
    const visible = wide.matches ? sticky.top() : toolbar.getBoundingClientRect().bottom;
    if (shownBefore && search.status === "idle" && hitsBox.getBoundingClientRect().bottom < visible) {
      sticky.reveal(main);
    }
  });
  const dispose = () => {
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
