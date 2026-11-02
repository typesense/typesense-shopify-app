export const el = <K extends keyof HTMLElementTagNameMap>(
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

// the background the theme shows around an element, whatever form its colors are written in. a gradient or an image
// paints over the color under it and has no one color, so none comes back for it
export const backgroundOf = (element: Element | null): string => {
  for (let node = element; node !== null; node = node.parentElement) {
    const { backgroundColor, backgroundImage } = getComputedStyle(node);
    if (backgroundImage !== "" && backgroundImage !== "none") {
      return "";
    }
    if (backgroundColor !== "" && backgroundColor !== "transparent" && backgroundColor !== "rgba(0, 0, 0, 0)") {
      return backgroundColor;
    }
  }
  return "";
};
