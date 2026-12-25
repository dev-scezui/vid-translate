// The transcript of a result: which text to show, its lines, and following a video
// that plays along. Used by the app's result cards and by shared pages (/w/<id>).
import { formatClock, groupDialog, toCues } from "/lib/subtitles.js";
import { el } from "/session.js";

let count = 0;
export function createTranscript(result) {
  const name = "track-" + ++count; // radio buttons with the same name would switch each other off across cards
  const picker = el("fieldset", { className: "segmented" }, el("legend", { className: "visually-hidden", textContent: "Which text to show" }));
  for (const [value, label] of [["translation", `Translation (${result.targetLanguage})`], ["original", `Original${result.sourceLanguage ? " (" + result.sourceLanguage + ")" : ""}`], ["bilingual", "Both"]]) {
    picker.append(el("label", {}, el("input", { type: "radio", name, value, checked: value === "translation" }), label));
  }
  const track = () => picker.querySelector(":checked").value;
  const list = el("ul", { className: "lines", tabIndex: 0, ariaLabel: "Transcript" });

  let rows = [], cues = null, current = null;
  let seek = null; // set while a video plays along: jumps to a time in it
  const draw = () => {
    const shown = track();
    const textOf = (s) => (shown === "original" ? s.text : s.translation);
    cues = current = null;
    // Two people talking at once (or in quick exchange) share a row, each line dashed.
    rows = groupDialog(result.segments, textOf).map(({ start, items }) => {
      const body = el("div");
      for (const s of items) {
        body.append(el("div", { dir: "auto", textContent: (items.length > 1 ? "- " : "") + textOf(s) }));
        if (shown === "bilingual" && s.text !== s.translation) body.append(el("div", { className: "orig", dir: "auto", textContent: s.text }));
      }
      const clock = formatClock(start);
      const time = el("time", { textContent: clock, dateTime: start + "s" });
      const stamp = seek ? el("button", { type: "button", className: "seek", ariaLabel: `Play from ${clock}`, onclick: () => seek(start) }, time) : time;
      return { start, li: el("li", {}, stamp, body) };
    });
    list.replaceChildren(...rows.map((r) => r.li));
  };
  picker.addEventListener("change", draw);
  draw();

  return {
    picker, list, track,
    endSec: Math.max(0, ...result.segments.map((s) => s.end)),
    /** Turn the timestamps into buttons that call `fn` with a time in seconds, or back into text if it's null. */
    onSeek(fn) { seek = fn; draw(); },
    /** Mark the line being said at `sec`, and keep it in view unless the pointer is over the list. */
    follow(sec) {
      const row = rows.findLast((r) => r.start <= sec) ?? null;
      if (row === current) return;
      current?.li.removeAttribute("aria-current");
      current = row;
      if (!row) return;
      row.li.setAttribute("aria-current", "true");
      if (matchMedia("(hover: hover)").matches && list.matches(":hover")) return;
      // Scrolls the list only; scrollIntoView would move the page too, away from the video.
      list.scrollTo({ top: row.li.offsetTop - list.clientHeight / 3, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    },
    /** The subtitle on screen at `sec`, or "". */
    subtitleAt(sec) {
      cues ??= toCues(result.segments, track());
      return cues.filter((c) => c.start <= sec && sec < c.end).map((c) => c.text).join("\n");
    },
  };
}
