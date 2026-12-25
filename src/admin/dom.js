// Small DOM helpers shared by the dashboard's scripts.

export const $ = (selector, root = document) => root.querySelector(selector);

const SVG_NS = "http://www.w3.org/2000/svg";

function build(el, props, children) {
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? "" : String(value));
  }
  el.append(...children.filter((c) => c != null && c !== false));
  return el;
}

/**
 * Build an element: h("button", { class: "small", onclick }, "Use"). Props are
 * attributes (true = present; null or false = left out) or on* listeners.
 * Falsy children are skipped.
 */
export const h = (tag, props = {}, ...children) => build(document.createElement(tag), props, children);

/** The same for SVG elements. */
export const svg = (tag, props = {}, ...children) => build(document.createElementNS(SVG_NS, tag), props, children);
