// A shared page (/w/<id>): the video with its subtitles. The server puts the data in the page.
import { loadAd } from "/ad.js";
import { embedOf } from "/lib/embed.js";
import { createWatch } from "/player.js";
import { el } from "/session.js";
import { createTranscript } from "/transcript.js";

const share = JSON.parse(document.getElementById("share").textContent);
const main = document.querySelector("main");

if (!share) {
  main.append(
    el("h1", { className: "page-title", textContent: "This link doesn't work" }),
    el("p", { textContent: "It has expired, or it's no longer shared." }));
} else {
  const embed = embedOf(share.link);
  const transcript = createTranscript(share);
  const facts = el("p", { className: "watch-facts" }, [share.uploader, `${share.targetLanguage} subtitles, translated by machine`].filter(Boolean).join(" · "));
  if (share.link) facts.append(" · ", el("a", { href: share.link, rel: "noopener", textContent: `Original${share.platform ? " on " + share.platform : ""}` }));
  const card = el("section", { className: "card result" }, el("div", { className: "toolbar" }, transcript.picker), transcript.list);
  main.append(el("h1", { className: "watch-title", dir: "auto", textContent: share.title ?? "Untitled video" }), facts, card);
  if (embed) {
    const player = createWatch(embed, transcript, share.title);
    card.prepend(player.element);
    player.start();
  } else {
    card.prepend(el("p", { className: "note", textContent: "This site's videos can't be played here. Open the original, and follow along below." }));
  }
  if (share.ads) {
    // Below the transcript, away from the player and its buttons, so nobody clicks it by mistake.
    const ad = el("aside", { className: "ad block", ariaLabel: "Advertisement" }, el("p", { className: "ad-label", textContent: "Advertisements" }));
    main.append(ad);
    loadAd(ad, share.ads);
  }
}
