// the rows of the window that the theme's pinned header and footer leave free
export interface FreeRows {
  readonly top: number;
  readonly bottom: number;
}

export interface Column {
  // where the column's top was before the page moved, and how far the page moved up since
  readonly previous: number;
  readonly scrolled: number;
  readonly height: number;
  readonly free: FreeRows;
}

// a column taller than the free rows moves with the page until its end comes into view going down, or its top going up,
// and holds there. every filter stays a short scroll away and the column never scrolls inside itself
export const followTop = ({ previous, scrolled, height, free }: Column): number =>
  Math.min(free.top, Math.max(Math.min(free.top, free.bottom - height), previous - scrolled));

// a header or footer is never this much of the window. a theme that locks scrolling may pin its whole page
const PINNED_SHARE = 0.5;

// a theme slides its header in and out for a while after the page stops scrolling
const SETTLE_MS = 400;

const pinnedAt = (root: Element, x: number, y: number): DOMRect | null => {
  const hit = document.elementsFromPoint(x, y).find((element) => !root.contains(element));
  for (let node = hit ?? null; node !== null; node = node.parentElement) {
    const { position } = getComputedStyle(node);
    if (position === "fixed" || position === "sticky") {
      const rect = node.getBoundingClientRect();
      return rect.height <= window.innerHeight * PINNED_SHARE ? rect : null;
    }
  }
  return null;
};

// pinned elements stacked against each other, an announcement bar over a header, count together. browsers round the
// point they test to whole pixels, so each probe is the first whole row past the edge found so far
export const freeRows = (root: Element, x: number): FreeRows => {
  let top = 0;
  for (let rect = pinnedAt(root, x, 1); rect !== null && rect.bottom > top;) {
    top = rect.bottom;
    rect = pinnedAt(root, x, Math.floor(top) + 1);
  }
  let bottom = window.innerHeight;
  for (let rect = pinnedAt(root, x, Math.ceil(bottom) - 1); rect !== null && rect.top < bottom;) {
    bottom = rect.top;
    rect = pinnedAt(root, x, Math.ceil(bottom) - 1);
  }
  return { top, bottom };
};

export interface Sticky {
  readonly root: HTMLElement;
  // in the page's flow, so it moves exactly as far as the page scrolls
  readonly body: HTMLElement;
  readonly column: HTMLElement;
  readonly wide: Pick<MediaQueryList, "matches" | "addEventListener" | "removeEventListener">;
  // nothing behind a modal can be measured
  readonly paused: () => boolean;
}

// writes the free top row to --ts-results-top, and on a wide screen keeps the filter column in view. scroll events are
// caught on the document, since a theme may scroll an element of its own instead of the window
export const keepInView = ({ root, body, column, wide, paused }: Sticky) => {
  let top = Number.NaN;
  let bodyTop = Number.NaN;
  let free: FreeRows = { top: 0, bottom: window.innerHeight };
  let until = 0;
  let frame = 0;
  let revealing: { readonly element: HTMLElement; readonly until: number } | null = null;

  const update = (now: number) => {
    const gap = Number.parseFloat(getComputedStyle(root).fontSize);
    const rect = body.getBoundingClientRect();
    const height = column.offsetHeight;
    const covered = free.top;
    free = freeRows(root, (Math.max(rect.left, 0) + Math.min(rect.right, window.innerWidth)) / 2);
    root.style.setProperty("--ts-results-top", `${free.top}px`);
    // only while the header grows, so a shopper scrolling on is never pulled back
    if (revealing !== null && now < revealing.until && free.top > covered) {
      if (revealing.element.getBoundingClientRect().top < free.top) {
        revealing.element.scrollIntoView();
      }
    }
    if (wide.matches) {
      const room = { top: free.top + gap, bottom: free.bottom - gap };
      top = followTop({
        previous: Number.isNaN(top) ? room.top : top,
        scrolled: Number.isNaN(bodyTop) ? 0 : bodyTop - rect.top,
        height,
        free: room,
      });
      column.style.top = `${top}px`;
    } else {
      // the column comes back with its top in view
      top = Number.NaN;
    }
    bodyTop = rect.top;
  };

  const tick = () => {
    const now = performance.now();
    frame = 0;
    if (!paused()) {
      update(now);
    }
    if (now < until) {
      frame = requestAnimationFrame(tick);
    }
  };

  const wake = () => {
    until = performance.now() + SETTLE_MS;
    if (frame === 0) {
      frame = requestAnimationFrame(tick);
    }
  };

  const observer = new ResizeObserver(wake);
  observer.observe(body);
  observer.observe(column);
  document.addEventListener("scroll", wake, { capture: true, passive: true });
  window.addEventListener("resize", wake);
  wide.addEventListener("change", wake);
  wake();

  return {
    wake,
    // the first row free of the theme's header, as last measured
    top: () => free.top,
    // scrolls an element's top under the theme's header. a header that slides back in as the page moves up, as dawn's
    // does, would cover it, so it is brought down again while the header settles
    reveal: (element: HTMLElement) => {
      element.scrollIntoView();
      revealing = { element, until: performance.now() + SETTLE_MS };
      wake();
    },
    dispose: () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      document.removeEventListener("scroll", wake, { capture: true });
      window.removeEventListener("resize", wake);
      wide.removeEventListener("change", wake);
    },
  };
};
