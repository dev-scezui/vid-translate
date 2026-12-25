// Search for long lists: a <select> that can be typed into, and a filter for checkboxes.
import { el } from "/session.js";

const placesLists = CSS.supports("position-area", "block-end"); // not yet in Firefox
let count = 0;

/** Lowercase and without accents, so "sao" finds "São". */
const plain = (text) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
/** Whether a word of the name starts with the search: "chi" and "simp" find "Chinese (Simplified)". */
function matches(name, search) {
  const words = plain(name), typed = plain(search);
  return words.startsWith(typed) || words.includes(" " + typed) || words.includes("(" + typed);
}

/**
 * Put a searchable box in place of a <select> that's already on the page or in a
 * parent, with its <label>. The hidden select still holds the value and fires "change".
 */
export function makeSearchable(select, label) {
  const id = `picker-${++count}`;
  const input = el("input", { type: "text", id, className: "picker-input", autocomplete: "off", spellcheck: false });
  const list = el("ul", { id: `${id}-list` });
  const none = el("p", { className: "picker-none", textContent: "No matches", hidden: true });
  const popup = el("div", { className: "picker-list" }, list, none);
  const items = [...select.options].map((option, i) => {
    const item = el("li", { id: `${id}-${i}`, textContent: option.text, onclick: () => choose(item) });
    item.setAttribute("role", "option");
    return item;
  });
  list.append(...items);
  for (const [name, value] of Object.entries({ role: "combobox", "aria-autocomplete": "list", "aria-expanded": "false", "aria-controls": list.id, autocapitalize: "none", autocorrect: "off" })) input.setAttribute(name, value);
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", label.textContent);
  none.setAttribute("role", "status");
  if ("popover" in popup) popup.setAttribute("popover", "manual"); // above everything, never clipped by a card
  else popup.hidden = true;
  input.style.setProperty("anchor-name", `--${id}`);
  popup.style.setProperty("position-anchor", `--${id}`);

  let open = false, typed = false, active = null;
  const shown = () => items.filter((item) => !item.hidden);
  const showValue = () => { input.value = select.selectedOptions[0]?.text ?? ""; };

  function setActive(item) {
    active?.classList.remove("active");
    active = item ?? null;
    if (!active) { input.removeAttribute("aria-activedescendant"); return; }
    active.classList.add("active");
    input.setAttribute("aria-activedescendant", active.id);
    // Scrolls the list only, where scrollIntoView could move the page too.
    const top = active.offsetTop, bottom = top + active.offsetHeight;
    if (top < popup.scrollTop) popup.scrollTop = top;
    else if (bottom > popup.scrollTop + popup.clientHeight) popup.scrollTop = bottom - popup.clientHeight;
  }
  function filter(search) {
    for (const item of items) item.hidden = !matches(item.textContent, search);
    none.hidden = shown().length > 0;
  }
  function show() {
    if (open) return;
    open = true;
    typed = false;
    filter("");
    items.forEach((item, i) => item.setAttribute("aria-selected", String(i === select.selectedIndex)));
    popup.style.minWidth = `${input.offsetWidth}px`;
    if (popup.showPopover) popup.showPopover();
    else popup.hidden = false;
    if (!placesLists) { place(); addEventListener("scroll", place, true); addEventListener("resize", place); }
    input.setAttribute("aria-expanded", "true");
    setActive(items[select.selectedIndex]);
  }
  function close() {
    showValue(); // half-typed text never stays
    if (!open) return;
    open = false;
    if (popup.hidePopover) popup.hidePopover();
    else popup.hidden = true;
    removeEventListener("scroll", place, true);
    removeEventListener("resize", place);
    input.setAttribute("aria-expanded", "false");
    setActive(null);
  }
  function choose(item) {
    const index = items.indexOf(item), changed = index !== select.selectedIndex;
    select.selectedIndex = index;
    close();
    if (changed) select.dispatchEvent(new Event("change", { bubbles: true }));
  }
  /** For browsers without anchor positioning: under the box, or above it if there's no room. */
  function place() {
    const box = input.getBoundingClientRect(), height = popup.offsetHeight;
    const above = box.bottom + height + 8 > innerHeight && box.top > height + 8;
    popup.style.left = `${Math.max(8, Math.min(box.left, innerWidth - popup.offsetWidth - 8))}px`;
    popup.style.top = `${above ? box.top - height - 4 : box.bottom + 4}px`;
  }

  input.addEventListener("click", () => { if (!open) { show(); input.select(); } });
  input.addEventListener("input", () => {
    show();
    typed = true;
    filter(input.value);
    setActive(shown()[0]);
    if (!placesLists) place();
  });
  input.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) { show(); input.select(); return; }
      const all = shown(), step = e.key === "ArrowDown" ? 1 : -1;
      if (all.length) setActive(all[(all.indexOf(active) + step + all.length) % all.length]);
    } else if (!open) return;
    else if (e.key === "Enter") { e.preventDefault(); if (active) choose(active); } // doesn't send the form
    else if (e.key === "Escape") { e.preventDefault(); close(); input.select(); }
    else if (e.key === "Tab" && typed && input.value.trim() && active) choose(active);
  });
  input.addEventListener("blur", close);
  popup.addEventListener("mousedown", (e) => e.preventDefault()); // keeps focus, and so the list, while clicking in it

  showValue();
  label.htmlFor = id;
  select.hidden = true;
  select.after(el("div", { className: "picker" }, input, popup));
}

/** A search box that hides the checkbox labels that don't match. Enter ticks the only one left. */
export function createFilter(name, labels) {
  const none = el("p", { className: "picker-none", textContent: "No matches", hidden: true });
  none.setAttribute("role", "status");
  const input = el("input", { type: "search", placeholder: name, ariaLabel: name, autocomplete: "off", spellcheck: false });
  function filter() {
    for (const label of labels) label.hidden = !matches(label.textContent, input.value);
    none.hidden = labels.some((label) => !label.hidden);
  }
  input.addEventListener("input", filter);
  input.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing) return;
    e.preventDefault(); // doesn't send the form
    const left = labels.filter((label) => !label.hidden);
    if (left.length === 1) left[0].click();
  });
  return { element: el("div", { className: "filter" }, input, none), clear() { input.value = ""; filter(); } };
}
