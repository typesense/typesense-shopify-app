import type {
  StorefrontArticle,
  StorefrontCollection,
  StorefrontPage,
  StorefrontProduct,
} from "@typesense-shopify/storefront-config";
import { backgroundOf, el, parentOf } from "./dom";
import { highlightParts, sizedImage, withTerms } from "./format";
import type { Page } from "./page";
import type { PriceSource } from "./prices";
import { productImage, productPrice, productUrl } from "./product";
import type { Hit, Results, SearchOutcome } from "./search";

export const DEBOUNCE_MS = 200;

// css pixels of a product image, requested at twice the size for dense screens
const IMAGE_SIZE = 60;

// a theme's drawer animates in and out well within this. an input hidden for longer is put away, and its list closes
const HIDDEN_MS = 1000;

export type Search = (q: string, signal: AbortSignal) => Promise<SearchOutcome>;

type PricedProduct = readonly [StorefrontProduct, HTMLElement];

export interface AutocompleteContext {
  readonly page: Page;
  // the money format as text
  readonly moneyFormat: string;
  readonly search: Search;
  readonly prices: PriceSource;
}

const highlightedTitle = (title: string): HTMLElement =>
  el(
    "span",
    { class: "ts-autocomplete__title", dir: "auto" },
    ...highlightParts(title).map((part) => (part.marked ? el("mark", {}, part.text) : part.text)),
  );

// what submitting the theme's form would request
const searchUrl = (input: HTMLInputElement, rootUrl: string): string => {
  const form = input.form;
  if (form === null) {
    return `${rootUrl}search?${new URLSearchParams({ q: input.value })}`;
  }
  const params = new URLSearchParams();
  for (const [name, value] of new FormData(form)) {
    if (typeof value === "string") {
      params.append(name, value);
    }
  }
  return `${form.action}?${params}`;
};

// hidden the ways themes hide a panel between openings
const shown = (element: Element): boolean => {
  if (getComputedStyle(element).visibility === "hidden") {
    return false;
  }
  for (let node: Element | null = element; node !== null; node = parentOf(node)) {
    const style = getComputedStyle(node);
    if (style.display === "none" || style.opacity === "0") {
      return false;
    }
  }
  return true;
};

// where the theme shows its own suggestions, the listbox the input names in aria-controls as the combobox pattern asks
const themePanelOf = (input: HTMLInputElement): HTMLElement | null =>
  (input.getAttribute("aria-controls") ?? "")
    .split(/\s+/)
    .map((id) => (id === "" ? null : document.getElementById(id)))
    .find((element) => element?.getAttribute("role") === "listbox") ?? null;

interface Owner {
  readonly input: () => void;
  // whether the key was handled
  readonly keydown: (event: KeyboardEvent) => boolean;
  readonly keyup: (event: KeyboardEvent) => boolean;
}

const owners = new WeakMap<EventTarget, Owner>();

const capture = (type: string, handle: (event: Event, owner: Owner) => boolean): void =>
  window.addEventListener(
    type,
    (event) => {
      const owner = event.target === null ? undefined : owners.get(event.target);
      if (owner !== undefined && handle(event, owner)) {
        event.stopPropagation();
      }
    },
    { capture: true },
  );

let listening = false;

// the theme never sees typing or a released key in an input the autocomplete owns, which keeps its own suggestions
// from running whether they search on input or on keyup as debut's do. a pressed key reaches it unless the open list
// handles it. the release of an escape the list leaves to the theme reaches it too
const listen = (): void => {
  if (listening) {
    return;
  }
  listening = true;
  capture("input", (_, owner) => {
    owner.input();
    return true;
  });
  capture("focus", () => true);
  capture("keydown", (event, owner) => event instanceof KeyboardEvent && owner.keydown(event));
  capture("keyup", (event, owner) => event instanceof KeyboardEvent && owner.keyup(event));
};

let instances = 0;

export const attachAutocomplete = (
  input: HTMLInputElement,
  { page, moneyFormat, search, prices }: AutocompleteContext,
): void => {
  const host = input.parentElement;
  if (host === null) {
    return;
  }
  const themePanel = themePanelOf(input);
  const { config, strings } = page;
  const rootUrl = page.root_url.endsWith("/") ? page.root_url : `${page.root_url}/`;
  const id = `ts-autocomplete-${++instances}`;
  const listbox = el("div", { id, class: "ts-autocomplete", role: "listbox", "aria-label": strings.label });
  listbox.hidden = true;
  host.append(listbox);

  input.setAttribute("role", "combobox");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-controls", id);
  input.setAttribute("aria-expanded", "false");
  input.removeAttribute("aria-owns");
  input.removeAttribute("aria-activedescendant");
  input.setAttribute("autocomplete", "off");

  let timer: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | undefined;
  let options: ReadonlyArray<HTMLAnchorElement> = [];
  let active = -1;
  // older safari has no popovers, which horizon ships a polyfill for. there the list stays fixed under the input,
  // which a container's overflow does not clip unless the container transforms
  const topLayer = typeof listbox.showPopover === "function";
  let popped = false;
  let frame = 0;
  let hiddenSince = Number.NaN;

  const activate = (index: number): void => {
    options[active]?.setAttribute("aria-selected", "false");
    active = index;
    const option = options[active];
    if (option === undefined) {
      input.removeAttribute("aria-activedescendant");
      return;
    }
    option.setAttribute("aria-selected", "true");
    input.setAttribute("aria-activedescendant", option.id);
    option.scrollIntoView({ block: "nearest" });
  };

  const unpop = (): void => {
    cancelAnimationFrame(frame);
    frame = 0;
    hiddenSince = Number.NaN;
    if (popped && listbox.hasAttribute("popover")) {
      listbox.hidePopover();
    }
    popped = false;
  };

  // nothing the theme does to the input's containers hides the top layer. the list hides while the input does, as when
  // a drawer fades
  const position = (): void => {
    const visible = shown(input);
    if (!visible) {
      activate(-1);
    }
    listbox.style.visibility = visible ? "" : "hidden";
    const { bottom, left, width } = host.getBoundingClientRect();
    listbox.style.top = `${bottom}px`;
    listbox.style.left = `${left}px`;
    listbox.style.width = `${width}px`;
    listbox.style.maxHeight = `min(70vh, ${Math.max(window.innerHeight - bottom, 0)}px)`;
    // outside the top layer a container that transforms holds the fixed list, which lands off by where it sits
    if (!topLayer) {
      const placed = listbox.getBoundingClientRect();
      listbox.style.top = `${2 * bottom - placed.top}px`;
      listbox.style.left = `${2 * left - placed.left}px`;
    }
  };

  const close = (): void => {
    activate(-1);
    unpop();
    listbox.hidden = true;
    themePanel?.classList.remove("ts-autocomplete-replaced");
    input.setAttribute("aria-expanded", "false");
  };

  // in the theme's own suggestions panel when it is on the page, which keeps the theme's layout. otherwise in the top
  // layer under the input, where no container of the theme clips it, such as a drawer in a shadow root. it stays in
  // the input's container, and a modal dialog around it leaves it usable
  const place = (): void => {
    const panelParent = themePanel?.parentElement;
    if (themePanel !== null && panelParent !== null && panelParent !== undefined && shown(panelParent)) {
      unpop();
      listbox.removeAttribute("popover");
      if (listbox.nextElementSibling !== themePanel) {
        themePanel.before(listbox);
      }
      listbox.classList.add("ts-autocomplete--inline");
      themePanel.classList.add("ts-autocomplete-replaced");
      for (const property of ["top", "left", "width", "maxHeight", "visibility"] as const) {
        listbox.style[property] = "";
      }
    } else {
      themePanel?.classList.remove("ts-autocomplete-replaced");
      if (listbox.parentElement !== host) {
        unpop();
        host.append(listbox);
      }
      listbox.classList.remove("ts-autocomplete--inline");
      if (topLayer) {
        listbox.setAttribute("popover", "manual");
      }
      if (!popped) {
        if (topLayer) {
          listbox.showPopover();
        }
        popped = true;
      }
      position();
      if (frame === 0) {
        frame = requestAnimationFrame(follow);
      }
    }
    // the see all row stays in view over the rows it covers
    const background = backgroundOf(listbox.parentElement);
    listbox.style.backgroundColor = background;
    listbox.style.color = background === "" ? "var(--ts-text, CanvasText)" : "";
  };

  const cancel = (): void => {
    clearTimeout(timer);
    request?.abort();
    request = undefined;
  };

  // while open the list follows the input whatever moves it, the page scrolling, a container in a shadow root whose
  // scroll events never leave it, or the theme's drawer sliding in. it closes once the theme takes the input out of
  // the page
  const follow = (time: number): void => {
    frame = 0;
    position();
    hiddenSince = listbox.style.visibility === "hidden" ? (Number.isNaN(hiddenSince) ? time : hiddenSince) : Number.NaN;
    if (!input.isConnected || time - hiddenSince > HIDDEN_MS) {
      cancel();
      close();
      return;
    }
    frame = requestAnimationFrame(follow);
  };

  const collectionUrl = (collection: StorefrontCollection): string =>
    `${rootUrl}collections/${encodeURIComponent(collection.handle)}`;

  const pageUrl = ({ handle }: StorefrontPage): string => `${rootUrl}pages/${encodeURIComponent(handle)}`;

  const articleUrl = ({ handle, blog }: StorefrontArticle): string =>
    `${rootUrl}blogs/${encodeURIComponent(blog.handle)}/${encodeURIComponent(handle)}`;

  const priceOf = (product: StorefrontProduct): string =>
    productPrice(prices.of(product), config.show_products, moneyFormat);

  const productOption = (
    { document: product, title }: Hit<StorefrontProduct>,
    priced: Array<PricedProduct>,
  ): ReadonlyArray<Node> => {
    const image = productImage(product, config.show_products);
    const price = el("bdi", {}, priceOf(product));
    priced.push([product, price]);
    return [
      image === undefined
        ? el("span", { class: "ts-autocomplete__image" })
        : el("img", {
            class: "ts-autocomplete__image",
            src: sizedImage(image, IMAGE_SIZE * 2),
            alt: "",
            width: String(IMAGE_SIZE),
            height: String(IMAGE_SIZE),
          }),
      el(
        "span",
        { class: "ts-autocomplete__text" },
        highlightedTitle(title),
        el("span", { class: "ts-autocomplete__vendor", dir: "auto" }, product.vendor),
      ),
      el("span", { class: "ts-autocomplete__price" }, price),
    ];
  };

  const group = (key: string, label: string, items: ReadonlyArray<HTMLElement>): ReadonlyArray<HTMLElement> =>
    items.length === 0
      ? []
      : [
          el(
            "div",
            { class: "ts-autocomplete__group", role: "group", "aria-labelledby": `${id}-${key}` },
            el(
              "div",
              { id: `${id}-${key}`, class: "ts-autocomplete__heading", role: "presentation", lang: strings.language },
              label,
            ),
            ...items,
          ),
        ];

  // gives each product's price element, which fills in once the price is known
  const render = (q: string, { products, collections, pages, articles }: Results): ReadonlyArray<PricedProduct> => {
    const created: Array<HTMLAnchorElement> = [];
    const priced: Array<PricedProduct> = [];
    const option = (href: string, className: string, ...children: ReadonlyArray<Node | string>): HTMLAnchorElement => {
      const node = el(
        "a",
        {
          id: `${id}-${created.length}`,
          class: className,
          role: "option",
          "aria-selected": "false",
          href,
        },
        ...children,
      );
      created.push(node);
      return node;
    };
    // the shopper's words, in the page's language rather than the locale file's
    const terms = () => el("bdi", { lang: document.documentElement.lang }, q);
    const titled = <T>(hits: ReadonlyArray<Hit<T>>, url: (document: T) => string): ReadonlyArray<HTMLElement> =>
      hits.map((hit) => option(url(hit.document), "ts-autocomplete__option", highlightedTitle(hit.title)));
    const content =
      products.length === 0 && collections.length === 0 && pages.length === 0 && articles.length === 0
        ? [
            el(
              "div",
              {
                class: "ts-autocomplete__empty",
                role: "option",
                "aria-disabled": "true",
                dir: "auto",
                lang: strings.language,
              },
              ...withTerms(strings.no_results, terms),
            ),
          ]
        : [
            ...group("collections", strings.collections, titled(collections, collectionUrl)),
            ...group(
              "products",
              strings.products,
              products.map((hit) =>
                option(
                  productUrl(hit.document, rootUrl, config.show_products),
                  "ts-autocomplete__option",
                  ...productOption(hit, priced),
                ),
              ),
            ),
            ...group("pages", strings.pages, titled(pages, pageUrl)),
            ...group("articles", strings.articles, titled(articles, articleUrl)),
            option(
              searchUrl(input, rootUrl),
              "ts-autocomplete__option ts-autocomplete__all",
              el(
                "span",
                { class: "ts-autocomplete__all-text", dir: "auto", lang: strings.language },
                ...withTerms(strings.see_all, terms),
              ),
            ),
          ];
    activate(-1);
    options = created;
    listbox.replaceChildren(...content);
    listbox.hidden = false;
    place();
    input.setAttribute("aria-expanded", "true");
    return priced;
  };

  const run = (q: string): void => {
    const controller = new AbortController();
    request = controller;
    void search(q, controller.signal).then((outcome) => {
      if (request !== controller) {
        return;
      }
      request = undefined;
      // the theme rendered its search again while the request ran
      if (!input.isConnected) {
        close();
        return;
      }
      if (outcome.ok) {
        const priced = render(q, outcome.results);
        const listed = outcome.results.products.map((hit) => hit.document);
        // typing on leaves the request running, and the next list takes the prices it brings
        void prices.load(listed).then((loaded) => {
          if (!loaded.ok) {
            console.error(loaded.error);
          } else if (!loaded.learnt) {
            return;
          }
          // a failed request leaves its own prices blank, and those a shared request brought still show
          for (const [product, price] of priced) {
            price.textContent = priceOf(product);
          }
        });
        return;
      }
      close();
      console.error(outcome.error);
    });
  };

  const onInput = (): void => {
    cancel();
    // enter submits the new terms rather than a result of the old ones
    activate(-1);
    const q = input.value.trim();
    if (q === "" || q.length < config.autocomplete.min_chars) {
      close();
      return;
    }
    timer = setTimeout(() => run(q), DEBOUNCE_MS);
  };

  // escape empties the input and closes the list, the theme gets the next one, such as a modal's close
  let closing = false;

  const onKeydown = (event: KeyboardEvent): boolean => {
    // keys that pick an input method's candidate are the input method's. safari reports the enter that ends a
    // composition with isComposing false and keyCode 229
    if (event.isComposing || event.keyCode === 229) {
      return false;
    }
    if (event.key === "Escape") {
      // a held escape repeats, and the press that emptied the input stays ours until it is released
      if (event.repeat && closing) {
        event.preventDefault();
        return true;
      }
      const filled = input.value !== "";
      cancel();
      close();
      input.value = "";
      if (filled) {
        event.preventDefault();
      }
      closing = filled;
      return filled;
    }
    if (listbox.hidden || listbox.style.visibility === "hidden") {
      return false;
    }
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        activate(Math.min(active + 1, options.length - 1));
        return true;
      case "ArrowUp":
        event.preventDefault();
        activate(Math.max(active - 1, -1));
        return true;
      case "Enter": {
        const option = options[active];
        if (option === undefined) {
          return false;
        }
        event.preventDefault();
        option.click();
        return true;
      }
      default:
        return false;
    }
  };

  const onKeyup = (event: KeyboardEvent): boolean => {
    if (event.key !== "Escape") {
      return true;
    }
    const handled = closing;
    closing = false;
    return handled;
  };

  owners.set(input, { input: onInput, keydown: onKeydown, keyup: onKeyup });
  listen();

  // the browser closes a popover the theme takes out of the page or moves, and the list closes with it. a close of
  // ours has already cleared the flag, and the browser merges a close and a reopen into one event that ends open
  listbox.addEventListener("toggle", (event) => {
    if ("newState" in event && event.newState === "closed" && popped) {
      popped = false;
      close();
    }
  });

  input.addEventListener("blur", () => {
    cancel();
    close();
  });
  input.form?.addEventListener("reset", () => {
    cancel();
    close();
  });

  // the input keeps the focus while an option is clicked
  listbox.addEventListener("mousedown", (event) => event.preventDefault());
  listbox.addEventListener("mousemove", (event) => {
    const target = event.target instanceof Element ? event.target.closest('[role="option"]') : null;
    const index = options.findIndex((option) => option === target);
    if (index !== -1 && index !== active) {
      activate(index);
    }
  });
};
