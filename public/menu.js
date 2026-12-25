// A ⋮ button that opens a small menu of actions. The browser opens, places and dismisses
// it (popover, anchor positioning) and moves between items with the arrow keys
// (focusgroup); the script fills in what a browser doesn't do yet.
import { el } from "/session.js";

const arrowKeys = "focusGroup" in HTMLElement.prototype; // not yet in Firefox and Safari
const placesMenus = CSS.supports("position-area", "block-end");
let count = 0;

/**
 * label names the button for screen readers. Each item is { label, run } for an action
 * or { label, href } for a page, which opens in a new tab; danger marks a destructive one.
 */
export function createMenu(label, items) {
  const id = `menu-${++count}`;
  const trigger = el("button", { type: "button", id: `${id}-button`, className: "small menu-button", textContent: "⋮", ariaLabel: label, title: "More actions" });
  const list = el("div", {}, ...items.map(createItem));
  const menu = el("div", { id, className: "menu" }, list);
  const entries = [...list.children];
  const isOpen = () => menu.matches(":popover-open");

  trigger.setAttribute("aria-haspopup", "menu");
  trigger.setAttribute("aria-expanded", "false");
  menu.setAttribute("popover", "auto");
  // On an element of its own: on the popover itself, Chrome ignores the arrow keys.
  list.setAttribute("focusgroup", "menu nomemory");
  list.setAttribute("aria-labelledby", trigger.id);
  if (!arrowKeys) {
    list.setAttribute("role", "menu");
    for (const entry of entries) { entry.setAttribute("role", "menuitem"); entry.tabIndex = -1; }
  }
  if ("commandForElement" in HTMLButtonElement.prototype) {
    trigger.setAttribute("commandfor", id);
    trigger.setAttribute("command", "toggle-popover");
  } else trigger.setAttribute("popovertarget", id);

  function createItem({ label, href, run, danger }) {
    const props = { className: danger ? "danger" : "", textContent: label, onclick: () => { close(); run?.(); } };
    return href ? el("a", { ...props, href, target: "_blank" }) : el("button", { ...props, type: "button" });
  }
  function close() {
    if (!isOpen()) return;
    trigger.focus();
    menu.hidePopover();
  }

  // Opened with the keyboard, focus goes into the menu; opened with a pointer, it stays on the button.
  let enter = false;
  trigger.addEventListener("click", (e) => { enter = e.detail === 0; });
  menu.addEventListener("toggle", (e) => {
    const open = e.newState === "open";
    trigger.setAttribute("aria-expanded", String(open));
    if (!open) return;
    if (!placesMenus) place(menu, trigger);
    (enter ? entries[0] : trigger).focus();
  });
  trigger.addEventListener("keydown", (e) => {
    if (e.key === "Tab") close();
    if (e.key !== "ArrowDown") return;
    e.preventDefault();
    if (isOpen()) entries[0].focus();
    else trigger.click();
  });
  list.addEventListener("keydown", (e) => {
    if (e.key === "Tab") { close(); return; } // Tab then goes on from the button
    if (e.key === "Escape") { e.preventDefault(); close(); return; }
    const at = entries.indexOf(document.activeElement);
    let next;
    if (e.key === "Home") next = 0;
    else if (e.key === "End") next = entries.length - 1;
    else if (!arrowKeys && e.key === "ArrowDown") next = (at + 1) % entries.length;
    else if (!arrowKeys && e.key === "ArrowUp") next = (at - 1 + entries.length) % entries.length;
    else return;
    e.preventDefault();
    entries[next].focus();
  });
  // The item under the pointer and the focused one are always the same.
  list.addEventListener("pointermove", (e) => {
    const entry = e.target.closest("a, button");
    if (entry && entry !== document.activeElement) entry.focus({ preventScroll: true });
  });

  return el("div", { className: "menu-holder" }, trigger, menu);
}

/** For browsers without anchor positioning: under the button, or above it if there's no room. */
function place(menu, trigger) {
  const button = trigger.getBoundingClientRect();
  const below = button.bottom + menu.offsetHeight + 8 <= innerHeight;
  menu.style.left = `${Math.max(8, button.right - menu.offsetWidth)}px`;
  menu.style.top = `${below ? button.bottom : Math.max(8, button.top - menu.offsetHeight - 8)}px`;
}
