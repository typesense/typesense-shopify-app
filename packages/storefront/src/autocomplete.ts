import type { StorefrontCollection, StorefrontProduct } from "@typesense-shopify/storefront-config";
import { formatMoney, highlightParts, sizedImage, withTerms } from "./format";
import type { Page } from "./page";
import type { Hit, Results, SearchOutcome } from "./search";

export const DEBOUNCE_MS = 200;

// css pixels of a product image, requested at twice the size for dense screens
const IMAGE_SIZE = 60;

export type Search = (q: string, signal: AbortSignal) => Promise<SearchOutcome>;

export interface AutocompleteContext {
  readonly page: Page;
  // the money format as text
  readonly moneyFormat: string;
  readonly search: Search;
}

const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attributes: Readonly<Record<string, string>>,
  ...children: ReadonlyArray<Node | string>
): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    node.setAttribute(name, value);
  }
  node.append(...children);
  return node;
};

const highlightedTitle = (title: string): HTMLElement =>
  el(
    "span",
    { class: "ts-autocomplete__title" },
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

// the background the theme shows around the input, whatever form its colors are written in
const backgroundOf = (element: Element | null): string => {
  for (let node = element; node !== null; node = node.parentElement) {
    const color = getComputedStyle(node).backgroundColor;
    if (color !== "" && color !== "transparent" && color !== "rgba(0, 0, 0, 0)") {
      return color;
    }
  }
  return "";
};

// a container that clips, such as a search modal, keeps the list inside it and the list scrolls
const roomBelow = (listbox: HTMLElement): string => {
  for (let node = listbox.parentElement; node !== null && node !== document.body; node = node.parentElement) {
    if (getComputedStyle(node).overflowY !== "visible") {
      const room = node.getBoundingClientRect().bottom - listbox.getBoundingClientRect().top;
      return `min(70vh, ${Math.max(room, 0)}px)`;
    }
  }
  return "";
};

// hidden the ways themes hide a panel between openings
const shown = (element: Element): boolean => {
  if (getComputedStyle(element).visibility === "hidden") {
    return false;
  }
  for (let node: Element | null = element; node !== null; node = node.parentElement) {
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

// the theme never sees typing in an input the autocomplete owns, which keeps its own suggestions from running whatever
// its code. keys reach it unless the open list handles them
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
  { page, moneyFormat, search }: AutocompleteContext,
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
  if (getComputedStyle(host).position === "static") {
    host.style.position = "relative";
  }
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

  const close = (): void => {
    activate(-1);
    listbox.hidden = true;
    themePanel?.classList.remove("ts-autocomplete-replaced");
    input.setAttribute("aria-expanded", "false");
  };

  // in the theme's own suggestions panel when it is on the page, which keeps the theme's layout. otherwise under the
  // input, inside a container that clips it
  const place = (): void => {
    const panelParent = themePanel?.parentElement;
    if (themePanel !== null && panelParent !== null && panelParent !== undefined && shown(panelParent)) {
      if (listbox.nextElementSibling !== themePanel) {
        themePanel.before(listbox);
      }
      listbox.classList.add("ts-autocomplete--inline");
      themePanel.classList.add("ts-autocomplete-replaced");
      listbox.style.maxHeight = "";
    } else {
      if (listbox.parentElement !== host) {
        host.append(listbox);
      }
      listbox.classList.remove("ts-autocomplete--inline");
      listbox.style.maxHeight = roomBelow(listbox);
    }
    // the see all row stays in view over the rows it covers
    const background = backgroundOf(listbox.parentElement);
    listbox.style.backgroundColor = background;
    listbox.style.color = background === "" ? "CanvasText" : "";
  };

  const cancel = (): void => {
    clearTimeout(timer);
    request?.abort();
    request = undefined;
  };

  const collectionUrl = (collection: StorefrontCollection): string =>
    `${rootUrl}collections/${encodeURIComponent(collection.handle)}`;

  // a hit stands for its product when grouped, otherwise for its variant
  const productUrl = (product: StorefrontProduct): string =>
    `${rootUrl}products/${encodeURIComponent(product.handle)}${config.show_products ? "" : `?variant=${product.id}`}`;

  const productOption = ({ document: product, title }: Hit<StorefrontProduct>): ReadonlyArray<Node> => {
    const grouped = config.show_products;
    const image = grouped ? (product.product_image ?? product.image) : (product.image ?? product.product_image);
    const price =
      grouped && product.variants_min_price !== product.variants_max_price
        ? `${formatMoney(product.variants_min_price, moneyFormat)} – ${formatMoney(product.variants_max_price, moneyFormat)}`
        : formatMoney(product.price, moneyFormat);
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
        el("span", { class: "ts-autocomplete__vendor" }, product.vendor),
      ),
      el("span", { class: "ts-autocomplete__price" }, price),
    ];
  };

  const render = (q: string, { products, collections }: Results): void => {
    const created: Array<HTMLAnchorElement> = [];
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
    const group = (key: string, label: string, items: ReadonlyArray<HTMLElement>): ReadonlyArray<HTMLElement> =>
      items.length === 0
        ? []
        : [
            el(
              "div",
              { class: "ts-autocomplete__group", role: "group", "aria-labelledby": `${id}-${key}` },
              el("div", { id: `${id}-${key}`, class: "ts-autocomplete__heading", role: "presentation" }, label),
              ...items,
            ),
          ];
    const content =
      products.length === 0 && collections.length === 0
        ? [
            el(
              "div",
              { class: "ts-autocomplete__empty", role: "option", "aria-disabled": "true" },
              withTerms(strings.no_results, q),
            ),
          ]
        : [
            ...group(
              "collections",
              strings.collections,
              collections.map((hit) =>
                option(collectionUrl(hit.document), "ts-autocomplete__option", highlightedTitle(hit.title)),
              ),
            ),
            ...group(
              "products",
              strings.products,
              products.map((hit) => option(productUrl(hit.document), "ts-autocomplete__option", ...productOption(hit))),
            ),
            option(
              searchUrl(input, rootUrl),
              "ts-autocomplete__option ts-autocomplete__all",
              withTerms(strings.see_all, q),
            ),
          ];
    activate(-1);
    options = created;
    listbox.replaceChildren(...content);
    listbox.hidden = false;
    place();
    input.setAttribute("aria-expanded", "true");
  };

  const run = (q: string): void => {
    const controller = new AbortController();
    request = controller;
    void search(q, controller.signal).then((outcome) => {
      if (request !== controller) {
        return;
      }
      request = undefined;
      if (outcome.ok) {
        render(q, outcome.results);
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
    if (listbox.hidden) {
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
      return false;
    }
    const handled = closing;
    closing = false;
    return handled;
  };

  owners.set(input, { input: onInput, keydown: onKeydown, keyup: onKeyup });
  listen();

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
