import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { followTop, freeRows, keepInView } from "../../packages/storefront/src/instantsearch/sticky";

const free = { top: 100, bottom: 700 };

// an element of the theme's at rows top to bottom
const placed = (position: string, top: number, bottom: number, parent: HTMLElement = document.body) => {
  const node = document.createElement("div");
  node.style.position = position;
  vi.spyOn(node, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ y: top, height: bottom - top }));
  parent.append(node);
  return node;
};

// what each row shows, topmost first
const hits = (rows: ReadonlyArray<readonly [number, number, ReadonlyArray<Element>]>) => {
  document.elementsFromPoint = (_, y) => rows.find(([top, bottom]) => y >= top && y < bottom)?.[2].slice() ?? [];
};

beforeEach(() => {
  vi.stubGlobal("innerHeight", 800);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe("followTop", () => {
  it("holds a column that fits under the header", () => {
    expect(followTop({ previous: 100, scrolled: 300, height: 500, free })).toBe(100);
    expect(followTop({ previous: 100, scrolled: -300, height: 500, free })).toBe(100);
  });

  it("moves a taller column with the page going down until its end is in view", () => {
    expect(followTop({ previous: 100, scrolled: 200, height: 1000, free })).toBe(-100);
    expect(followTop({ previous: -100, scrolled: 500, height: 1000, free })).toBe(-300);
  });

  it("moves a taller column with the page going up until its top is in view", () => {
    expect(followTop({ previous: -300, scrolled: -150, height: 1000, free })).toBe(-150);
    expect(followTop({ previous: -150, scrolled: -500, height: 1000, free })).toBe(100);
  });
});

describe("freeRows", () => {
  it("counts the pinned elements stacked at the top and the bottom, and nothing of its own", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const toolbar = placed("sticky", 100, 140, root);
    const announcement = placed("sticky", 0, 40);
    const header = placed("static", 40, 100, placed("fixed", 40, 100));
    const content = placed("static", 0, 800);
    const banner = placed("fixed", 700, 740);
    const preview = placed("fixed", 740, 800);
    hits([
      [0, 40, [announcement, content]],
      [40, 100, [header, content]],
      [100, 140, [toolbar, content]],
      [140, 700, [content]],
      [700, 740, [banner, content]],
      [740, 800, [preview, content]],
    ]);
    expect(freeRows(root, 10)).toEqual({ top: 100, bottom: 700 });
  });

  it("takes no element taller than half the window for a header", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const page = placed("fixed", 0, 800);
    hits([[0, 800, [page]]]);
    expect(freeRows(root, 10)).toEqual({ top: 0, bottom: 800 });
  });
});

// a results page with a filter column a thousand pixels tall, and a call that scrolls it
const results = () => {
  const root = document.createElement("div");
  root.style.fontSize = "10px";
  const body = document.createElement("div");
  const column = document.createElement("aside");
  Object.defineProperty(column, "offsetHeight", { value: 1000 });
  root.append(body);
  body.append(column);
  document.body.append(root);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = () => undefined;
      disconnect = () => undefined;
    },
  );
  let page = 0;
  vi.spyOn(body, "getBoundingClientRect").mockImplementation(() => DOMRect.fromRect({ y: 200 - page }));
  const wide = { matches: true, addEventListener: () => undefined, removeEventListener: () => undefined };
  // horizon scrolls an element of its own, whose scroll events never reach the document
  const scroller = document.createElement("div");
  document.body.append(scroller);
  return {
    root,
    body,
    column,
    wide,
    scroll: (to: number) => {
      page = to;
      scroller.dispatchEvent(new Event("scroll"));
    },
  };
};

describe("keepInView", () => {
  it("moves the column with the page as it scrolls, under the theme's header", async () => {
    const { root, body, column, wide, scroll } = results();
    const header = placed("fixed", 0, 60);
    hits([[0, 60, [header]]]);
    const sticky = keepInView({ root, body, column, wide, paused: () => false });

    await vi.waitFor(() => expect(column.style.top).toBe("70px"));
    expect(root.style.getPropertyValue("--ts-results-top")).toBe("60px");
    scroll(150);
    await vi.waitFor(() => expect(column.style.top).toBe("-80px"));
    // its end held 10px above the window's
    scroll(1000);
    await vi.waitFor(() => expect(column.style.top).toBe("-210px"));
    sticky.dispose();
  });

  it("brings the column back with its top in view after a narrow screen", async () => {
    const { root, body, column, wide, scroll } = results();
    const sticky = keepInView({ root, body, column, wide, paused: () => false });
    await vi.waitFor(() => expect(column.style.top).toBe("10px"));
    scroll(1000);
    await vi.waitFor(() => expect(column.style.top).toBe("-210px"));
    wide.matches = false;
    scroll(1100);
    await new Promise((resolve) => setTimeout(resolve, 50));
    wide.matches = true;
    scroll(1100);
    await vi.waitFor(() => expect(column.style.top).toBe("10px"));
    sticky.dispose();
  });

  it("measures nothing while paused", async () => {
    const { root, body, column, wide, scroll } = results();
    let paused = false;
    const sticky = keepInView({ root, body, column, wide, paused: () => paused });
    await vi.waitFor(() => expect(column.style.top).toBe("10px"));
    paused = true;
    scroll(150);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(column.style.top).toBe("10px");
    sticky.dispose();
  });

  it("brings a revealed element down again while a header slides in over it", async () => {
    const { root, body, column, wide, scroll } = results();
    const target = document.createElement("div");
    const scrollIntoView = vi.fn<() => void>();
    target.scrollIntoView = scrollIntoView;
    let targetTop = 0;
    vi.spyOn(target, "getBoundingClientRect").mockImplementation(() => DOMRect.fromRect({ y: targetTop }));
    const sticky = keepInView({ root, body, column, wide, paused: () => false });
    await vi.waitFor(() => expect(root.style.getPropertyValue("--ts-results-top")).toBe("0px"));

    sticky.reveal(target);
    expect(scrollIntoView).toHaveBeenCalledOnce();
    // the theme's header slides in over the target's top
    const header = placed("fixed", 0, 60);
    hits([[0, 60, [header]]]);
    await vi.waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(2));
    expect(root.style.getPropertyValue("--ts-results-top")).toBe("60px");

    // a header that stays put pulls nothing back
    targetTop = -500;
    scroll(0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
    // nor one that grows clear of the target
    targetTop = 300;
    hits([[0, 100, [placed("fixed", 0, 100)]]]);
    scroll(0);
    await vi.waitFor(() => expect(root.style.getPropertyValue("--ts-results-top")).toBe("100px"));
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
    // nor one that slides in once the reveal is over
    await new Promise((resolve) => setTimeout(resolve, 500));
    targetTop = 0;
    hits([[0, 140, [placed("fixed", 0, 140)]]]);
    scroll(0);
    await vi.waitFor(() => expect(root.style.getPropertyValue("--ts-results-top")).toBe("140px"));
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
    sticky.dispose();
  });
});
