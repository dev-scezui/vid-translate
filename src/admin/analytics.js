// The Analytics view: draws GET /api/admin/analytics. Text from the database is
// only ever added as text nodes, never as HTML.
import { $, h, svg } from "./dom.js";

const number = new Intl.NumberFormat();
// Days are UTC on the server, so they're written in UTC too.
const shortDay = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
const longDay = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }); // in the admin's own time zone
const date = (day) => new Date(`${day}T00:00:00Z`);

const DEVICES = { desktop: "Desktop", mobile: "Phone", tablet: "Tablet" };

const VISITORS = { key: "visitors", name: "Visitors", color: "var(--series-1)" };
const VIEWS = { key: "views", name: "Page views", color: "var(--series-2)" };

let charts = []; // redrawn when their width changes
const resized = new ResizeObserver((entries) => {
  for (const { target } of entries) charts.find((c) => c.box === target)?.draw();
});

/** Fill the view with one answer from the server. */
export function renderAnalytics(root, data) {
  resized.disconnect();
  charts = [];
  const { daily } = data;

  $("[data-tracked]", root).textContent = data.trackedSince
    ? `Visits have been counted since ${new Date(data.trackedSince).toLocaleDateString()}.`
    : "No visits recorded yet.";
  $("[data-tiles]", root).replaceChildren(...tiles(data));
  $("[data-charts]", root).replaceChildren(
    chart({ title: "Visits per day", daily, series: [VISITORS, VIEWS], type: "line", wide: true }),
    chart({ title: "Finished translations per day", daily, series: [{ key: "translations", name: "Translations", color: "var(--series-1)" }], type: "column" }),
    chart({ title: "Sign-ups per day", daily, series: [{ key: "signups", name: "Sign-ups", color: "var(--series-1)" }], type: "column" }),
  );
  $("[data-daily] tbody", root).replaceChildren(
    ...daily.toReversed().map((d) =>
      h("tr", {}, h("th", { scope: "row" }, longDay.format(date(d.day))), ...["visitors", "views", "signups", "translations"].map((key) => h("td", { class: "num" }, number.format(d[key])))),
    ),
  );
  $("[data-lists]", root).replaceChildren(
    ranking("Where visits come from", "Site", "Visitors", data.sources, { name: (row) => row.name ?? "Direct or unknown", empty: "No visits in this period." }),
    ranking("Pages", "Page", "Views", data.pages, { empty: "No visits in this period." }),
    ranking("Devices", "Device", "Visitors", data.devices, { name: (row) => DEVICES[row.name] ?? row.name, empty: "No visits in this period." }),
    ranking("Languages translated into", "Language", "Translations", data.languages, { empty: "No finished translations in this period." }),
    ranking("Video sites", "Site", "Translations", data.platforms, { empty: "No finished translations in this period." }),
    ranking("All accounts by plan", "Plan", "Users", data.plans, {
      name: (row) => (row.subscribed ? `${row.name} (${number.format(row.subscribed)} subscribed)` : row.name),
      empty: "No plans.",
    }),
    visitorList(data.visitors),
    ranking("Why translations failed", "Error", "Times", data.errors, { empty: "Nothing failed in this period.", wide: true }),
  );
}

// ---- Totals ---------------------------------------------------------------------

function tiles({ current, previous, days, previousFrom, trackedSince }) {
  // Visits are only comparable if they were already being counted back then.
  const visitsComparable = Boolean(trackedSince) && Date.parse(trackedSince) <= Date.parse(previousFrom);
  const tile = (label, key, { note, comparable = true } = {}) =>
    h(
      "div",
      { class: "tile" },
      h("dt", {}, label),
      h("dd", { class: "value" }, number.format(current[key])),
      comparable && previous[key] > 0 && h("dd", { class: "delta" }, delta(current[key], previous[key], days)),
      note && h("dd", { class: "note" }, note),
    );
  const unfinished = [current.failed && `${number.format(current.failed)} failed`, current.cancelled && `${number.format(current.cancelled)} cancelled`];
  return [
    tile("Visitors", "visitors", { comparable: visitsComparable }),
    tile("Page views", "views", { comparable: visitsComparable }),
    tile("Sign-ups", "signups"),
    tile("Active users", "activeUsers", { note: "Started a translation" }),
    tile("Translations", "translations", { note: unfinished.filter(Boolean).join(", ") }),
    tile("Minutes of video", "minutes"),
  ];
}

function delta(now, before, days) {
  const percent = Math.round(((now - before) / before) * 100);
  const [direction, text] = percent > 0 ? ["up", `▲ ${number.format(percent)}%`] : percent < 0 ? ["down", `▼ ${number.format(-percent)}%`] : ["same", "No change"];
  return h("span", {}, h("span", { "data-direction": direction }, text), ` vs previous ${days} days`);
}

// ---- Top lists --------------------------------------------------------------------

let listCount = 0;
function ranking(title, nameHeading, countHeading, rows, { name = (row) => row.name ?? "Unknown", empty, wide }) {
  const id = `list-${++listCount}`;
  const max = Math.max(1, ...rows.map((row) => row.count));
  return h(
    "section",
    { class: wide ? "card panel wide" : "card panel", "aria-labelledby": id },
    h("h2", { id }, title),
    rows.length
      ? h(
          "table",
          { class: "ranking", "aria-labelledby": id },
          h("thead", {}, h("tr", {}, h("th", { scope: "col" }, nameHeading), h("th", { scope: "col", class: "num" }, countHeading))),
          h(
            "tbody",
            {},
            ...rows.map((row) =>
              h(
                "tr",
                {},
                h("th", { scope: "row" }, name(row), h("span", { class: "bar", style: `inline-size:${(row.count / max) * 100}%`, hidden: !row.count })),
                h("td", { class: "num" }, number.format(row.count)),
              ),
            ),
          ),
        )
      : h("p", { class: "empty" }, empty),
  );
}

/** The latest IP addresses, or null if the database can't list them yet. */
function visitorList(visitors) {
  const cell = (text, props = {}) => h("td", props, text);
  return h(
    "section",
    { class: "card panel wide", "aria-labelledby": "visitor-list" },
    h("h2", { id: "visitor-list" }, "Visitors by IP address"),
    visitors?.length
      ? h(
          "div",
          { class: "table-wrap", tabindex: "0", role: "region", "aria-labelledby": "visitor-list" },
          h(
            "table",
            { class: "days" },
            h("thead", {}, h("tr", {}, ...["IP address", "Last seen", "Device", "Came from"].map((name) => h("th", { scope: "col" }, name)), h("th", { scope: "col", class: "num" }, "Views"))),
            h(
              "tbody",
              {},
              ...visitors.map((v) =>
                h(
                  "tr",
                  {},
                  h("th", { scope: "row" }, v.ip),
                  cell(dateTime.format(new Date(v.lastSeen))),
                  cell(DEVICES[v.device] ?? v.device),
                  cell(v.source ?? "Direct or unknown"),
                  cell(number.format(v.views), { class: "num" }),
                ),
              ),
            ),
          ),
        )
      : h("p", { class: "empty" }, visitors ? "No IP addresses recorded in this period." : "Run the latest migration (supabase db push) to record IP addresses."),
    visitors?.length > 0 && h("p", { class: "hint" }, "The 100 latest at most, in your time zone. Addresses are erased after 30 days. People on the same network can share one."),
  );
}

// ---- Charts -----------------------------------------------------------------------

const HEIGHT = 220;
const PAD = { top: 12, right: 12, bottom: 26, left: 44 };

/** Round axis values from 0 to at least `max`, in whole numbers (these are all counts). */
function ticks(max) {
  const rough = Math.max(1, max / 4);
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = Math.ceil([1, 2, 5, 10].map((n) => n * power).find((n) => n >= rough));
  const values = [0];
  while (values.at(-1) < max || values.length < 3) values.push(values.at(-1) + step);
  return values;
}

/**
 * One value (or more) per day, as lines or columns. Pointing at the plot, or the
 * arrow keys once it has focus, shows a day's numbers. "Daily numbers" below has
 * the same numbers as a table.
 */
function chart({ title, daily, series, type, wide }) {
  const max = Math.max(...daily.flatMap((d) => series.map((s) => d[s.key])));
  const axis = ticks(max);
  const top = axis.at(-1);
  const summary = series.map((s) => `${s.name}: ${number.format(daily.reduce((sum, d) => sum + d[s.key], 0))} in total`).join(", ");
  const tip = h("div", { class: "tip", hidden: true });
  const plot = h("div", {
    class: "plot", tabindex: "0", role: "group",
    "aria-label": `${title}. ${summary}. The table under Daily numbers has every day.`,
  });
  let selected = null;
  let geometry = null;

  function draw() {
    const width = plot.clientWidth;
    if (!width) return;
    const inner = width - PAD.left - PAD.right;
    const bottom = HEIGHT - PAD.bottom;
    const slot = inner / daily.length;
    const x = (i) => PAD.left + slot * (i + 0.5);
    const y = (value) => bottom - (value / top) * (bottom - PAD.top);
    geometry = { slot, x, y, width };

    const root = svg("svg", { width, height: HEIGHT, "aria-hidden": "true" });
    for (const value of axis) {
      root.append(
        svg("line", { class: value ? "grid" : "baseline", x1: PAD.left, x2: width - PAD.right, y1: y(value), y2: y(value) }),
        svg("text", { x: PAD.left - 8, y: y(value) + 4, "text-anchor": "end" }, number.format(value)),
      );
    }
    // As many day labels as fit, counted back from today.
    const every = Math.ceil(daily.length / Math.max(1, Math.floor(inner / 64)));
    for (let i = daily.length - 1; i >= 0; i -= every) {
      const anchor = x(i) + 24 > width ? "end" : "middle";
      root.append(svg("text", { x: anchor === "end" ? width : x(i), y: HEIGHT - 6, "text-anchor": anchor }, shortDay.format(date(daily[i].day))));
    }
    const marker = svg("g");
    if (type === "line") {
      root.append(marker);
      for (const s of series.toReversed()) {
        root.append(svg("polyline", { class: "line", style: `stroke:${s.color}`, points: daily.map((d, i) => `${x(i)},${y(d[s.key])}`).join(" ") }));
      }
    } else {
      const [s] = series;
      const w = Math.max(1, Math.min(24, slot - 2));
      daily.forEach((d, i) => {
        if (!d[s.key]) return;
        const r = Math.min(4, w / 2, bottom - y(d[s.key]));
        const left = x(i) - w / 2;
        root.append(svg("path", {
          class: "column", "data-index": i, style: `fill:${s.color}`,
          d: `M${left},${bottom}V${y(d[s.key]) + r}q0,${-r} ${r},${-r}h${w - 2 * r}q${r},0 ${r},${r}V${bottom}z`,
        }));
      });
    }
    const dots = svg("g");
    root.append(dots);
    geometry.marker = marker;
    geometry.dots = dots;
    plot.replaceChildren(root, tip);
    select(selected);
  }

  function select(index) {
    selected = index;
    tip.hidden = index == null;
    const { x, y, width, marker, dots } = geometry;
    marker.replaceChildren();
    dots.replaceChildren();
    for (const column of plot.querySelectorAll(".column")) column.toggleAttribute("data-dim", index != null && Number(column.dataset.index) !== index);
    if (index == null) return;
    const day = daily[index];
    if (type === "line") {
      marker.append(svg("line", { class: "crosshair", x1: x(index), x2: x(index), y1: PAD.top, y2: HEIGHT - PAD.bottom }));
      for (const s of series.toReversed()) dots.append(svg("circle", { class: "dot", style: `fill:${s.color}`, cx: x(index), cy: y(day[s.key]), r: 5 }));
    }
    tip.replaceChildren(
      h("div", { class: "tip-day" }, longDay.format(date(day.day))),
      ...series.map((s) => h("div", {}, h("span", { class: "key", style: `background:${s.color}` }), h("strong", {}, number.format(day[s.key])), ` ${s.name.toLowerCase()}`)),
    );
    // Beside the day, on whichever side has room.
    const right = x(index) + 12 + tip.offsetWidth <= width;
    tip.style.insetInlineStart = `${Math.max(0, right ? x(index) + 12 : x(index) - 12 - tip.offsetWidth)}px`;
  }

  const clamp = (i) => Math.min(daily.length - 1, Math.max(0, i));
  const point = (event) => geometry && select(clamp(Math.floor((event.clientX - plot.getBoundingClientRect().left - PAD.left) / geometry.slot)));
  plot.addEventListener("pointermove", point);
  plot.addEventListener("pointerdown", point);
  plot.addEventListener("pointerleave", () => geometry && select(null));
  plot.addEventListener("blur", () => geometry && select(null));
  plot.addEventListener("focus", () => geometry && plot.matches(":focus-visible") && select(selected ?? daily.length - 1));
  plot.addEventListener("keydown", (event) => {
    const to = {
      ArrowLeft: () => clamp((selected ?? daily.length) - 1), ArrowRight: () => clamp((selected ?? -1) + 1),
      Home: () => 0, End: () => daily.length - 1, Escape: () => null,
    }[event.key];
    if (!to || !geometry) return;
    event.preventDefault();
    select(to());
  });

  charts.push({ box: plot, draw });
  resized.observe(plot); // draws it once it's on the page
  return h(
    "section",
    { class: wide ? "card panel wide" : "card panel" },
    h("h2", {}, title),
    series.length > 1 && h("p", { class: "legend" }, ...series.map((s) => h("span", {}, h("span", { class: "key", style: `background:${s.color}` }), s.name))),
    plot,
  );
}
