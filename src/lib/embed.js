/**
 * Which videos can play on our own pages, in their site's embedded player.
 * How the subtitles keep time with each one is in public/player.js.
 * No Node imports: the browser loads this same file from /lib/embed.js.
 */

/** The link as a URL, or null if it isn't a web address. */
function webUrl(link) {
  const url = URL.canParse(link ?? "") ? new URL(link) : null;
  return /^https?:$/.test(url?.protocol ?? "") ? url : null;
}

const host = (url) => url.hostname.replace(/^(www|m|music)\./, "");

function youtubeId(url) {
  if (host(url) === "youtu.be") return url.pathname.slice(1);
  if (!["youtube.com", "youtube-nocookie.com"].includes(host(url))) return null;
  return url.pathname === "/watch" ? url.searchParams.get("v") : /^\/(?:shorts|live|embed)\/([^/]+)/.exec(url.pathname)?.[1];
}

/** Only links to a video itself: Facebook's video player doesn't take links to posts. */
function facebookVideo({ pathname, searchParams }) {
  const video = (id, page) => ({ site: "facebook", id, page: `https://www.facebook.com/${page}` });
  const [, reel] = /^\/reel\/(\d+)/.exec(pathname) ?? [];
  if (reel) return video(reel, `reel/${reel}`);
  const [, owner, id] = /^\/([^/]+)\/videos\/(?:[^/]+\/)?(\d+)\/?$/.exec(pathname) ?? [];
  if (id) return video(id, `${owner}/videos/${id}/`);
  const [v] = /^\d+$/.exec(searchParams.get("v") ?? "") ?? [];
  return v && /^\/(watch(\/live)?\/?|video\.php)$/.test(pathname) ? video(v, `watch/?v=${v}`) : null;
}

/**
 * @param {string|null|undefined} link A video's page.
 * @returns {{site: "youtube"|"tiktok"|"vimeo"|"facebook"|"instagram"|"threads"|"x", id: string, hash?: string, portrait?: boolean, page: string}|null}
 *   `page` is the link without anything but the video in it. `hash` opens an unlisted Vimeo video.
 */
export function embedOf(link) {
  const url = webUrl(link);
  if (!url) return null;

  const youtube = youtubeId(url);
  if (/^[\w-]{11}$/.test(youtube ?? "")) {
    const portrait = url.pathname.startsWith("/shorts/");
    return { site: "youtube", id: youtube, portrait, page: `https://www.youtube.com/${portrait ? "shorts/" : "watch?v="}${youtube}` };
  }
  if (host(url) === "tiktok.com") {
    const [, user, id] = /^\/(@[\w.-]*)\/video\/(\d+)/.exec(url.pathname) ?? [];
    if (id) return { site: "tiktok", id, portrait: true, page: `https://www.tiktok.com/${user}/video/${id}` };
  }
  if (["vimeo.com", "player.vimeo.com"].includes(host(url))) {
    const [, id, inPath] = /^\/(?:video\/|channels\/[^/]+\/|groups\/[^/]+\/videos\/)?(\d+)(?:\/([0-9a-f]+))?\/?$/.exec(url.pathname) ?? [];
    const hash = inPath ?? /^[0-9a-f]+$/.exec(url.searchParams.get("h") ?? "")?.[0];
    if (id) return { site: "vimeo", id, ...(hash && { hash }), portrait: false, page: `https://vimeo.com/${id}${hash ? `/${hash}` : ""}` };
  }
  if (/^([\w-]+\.)?facebook\.com$/.test(url.hostname)) return facebookVideo(url);
  if (host(url) === "instagram.com") {
    const [, kind, id] = /^\/(?:[\w.]+\/)?(p|reels?|tv)\/([\w-]+)\/?$/.exec(url.pathname) ?? [];
    if (id) return { site: "instagram", id, page: `https://www.instagram.com/${kind.startsWith("reel") ? "reel" : "p"}/${id}/` };
  }
  if (["threads.com", "threads.net"].includes(host(url))) {
    const [, user, id] = /^\/(@[\w.]+\/post|t)\/([\w-]+)\/?$/.exec(url.pathname) ?? [];
    if (id) return { site: "threads", id, page: `https://www.threads.com/${user}/${id}` };
  }
  if (["x.com", "twitter.com", "mobile.twitter.com"].includes(host(url))) {
    const [, user, id] = /^\/(?:i\/web|(\w+))\/status\/(\d+)/.exec(url.pathname) ?? [];
    if (id) return { site: "x", id, page: `https://x.com/${user ?? "i"}/status/${id}` };
  }
  return null;
}

// Sites add these to links people copy. Some say who copied it, so they don't belong on a public page.
const TRACKING = /^(utm_.*|igsh|igshid|fbclid|mibextid|si|_t|_r|share_id|xmt)$/;

/** The video's page as shown to others, or null if it isn't a web link. */
export function publicLink(link) {
  const embed = embedOf(link);
  if (embed) return embed.page;
  const url = webUrl(link);
  if (!url) return null;
  for (const name of [...url.searchParams.keys()]) if (TRACKING.test(name)) url.searchParams.delete(name);
  return url.href;
}
