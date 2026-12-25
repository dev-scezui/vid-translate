// A video in its own site's player, with our subtitles below it. Below, not on top:
// YouTube doesn't allow anything over its player.
import { formatClock } from "/lib/subtitles.js";
import { button, el } from "/session.js";

const scripts = new Map();
/** Load a site's player script once. */
function loadScript(src) {
  if (!scripts.has(src)) {
    scripts.set(src, new Promise((resolve, reject) => {
      const script = el("script", { src, async: true, onload: resolve, onerror: () => { scripts.delete(src); reject(new Error("blocked")); } });
      document.head.append(script);
    }));
  }
  return scripts.get(src);
}

/*
 * For each site, the player's address (src), and either
 *  - connect(frame, { onTime, onError }), which reports the playback time in seconds and
 *    resolves to a function that plays from a time, or
 *  - postHeight(data), when the site only embeds a whole post and never says how far its
 *    video is. The user then starts the subtitles, which run on our own timer. It reads
 *    the post's height from a message the site sends, or gives undefined.
 */
const SITES = {
  youtube: {
    name: "YouTube",
    src: ({ id }) => `https://www.youtube-nocookie.com/embed/${id}?${new URLSearchParams({ enablejsapi: 1, origin: location.origin, playsinline: 1, rel: 0, fs: document.fullscreenEnabled ? 0 : 1 })}`,
    async connect(frame, { onTime, onError }) {
      await loadScript("https://www.youtube.com/iframe_api");
      await new Promise((resolve) => window.YT.ready(resolve));
      return new Promise((resolve) => {
        const player = new window.YT.Player(frame, {
          events: {
            onReady() {
              // This player doesn't announce its time, so it has to be asked.
              const timer = setInterval(() => (frame.isConnected ? onTime(player.getCurrentTime()) : clearInterval(timer)), 200);
              resolve((sec) => { player.seekTo(sec, true); player.playVideo(); });
            },
            onError,
          },
        });
      });
    },
  },
  vimeo: {
    name: "Vimeo",
    src: ({ id, hash }) => `https://player.vimeo.com/video/${id}?${new URLSearchParams({ dnt: 1, ...(hash && { h: hash }) })}`,
    async connect(frame, { onTime, onError }) {
      await loadScript("https://player.vimeo.com/api/player.js");
      const player = new window.Vimeo.Player(frame);
      player.ready().catch(onError);
      player.on("timeupdate", ({ seconds }) => onTime(seconds));
      player.on("seeked", ({ seconds }) => onTime(seconds));
      return (sec) => player.setCurrentTime(sec).then(() => player.play()).catch(() => {});
    },
  },
  tiktok: {
    name: "TikTok",
    src: ({ id }) => `https://www.tiktok.com/player/v1/${id}?${new URLSearchParams({ rel: 0, fullscreen_button: document.fullscreenEnabled ? 0 : 1 })}`,
    async connect(frame, { onTime, onError }) {
      const origin = "https://www.tiktok.com";
      const listener = ({ source, origin: from, data }) => {
        if (!frame.isConnected) return removeEventListener("message", listener);
        if (source !== frame.contentWindow || from !== origin) return;
        if (data?.type === "onCurrentTime" && Number.isFinite(data.value?.currentTime)) onTime(data.value.currentTime);
        // Not being allowed to start by itself isn't a problem: the user presses play.
        else if (data?.type === "onPlayerError" && data.value?.errorType !== "AUTOPLAY_ERROR") onError();
      };
      addEventListener("message", listener);
      const send = (type, value) => frame.contentWindow.postMessage({ "x-tiktok-player": true, type, value }, origin);
      return (sec) => { send("seekTo", sec); send("play"); };
    },
  },
  facebook: {
    name: "Facebook",
    // Facebook's script puts its own frame in this element.
    mount: ({ page }) => {
      const holder = el("div", { className: "fb-video", id: `fb-video-${++facebookCount}` });
      Object.assign(holder.dataset, { href: page, width: "auto", showText: "false", allowfullscreen: String(!document.fullscreenEnabled) });
      return holder;
    },
    async connect(holder, { onTime, onError }) {
      await loadScript("https://connect.facebook.net/en_US/sdk.js");
      const { FB } = window;
      if (!facebookStarted) FB.init({ version: "v24.0", xfbml: false });
      facebookStarted = true;
      return new Promise((resolve) => {
        const onReady = ({ type, id, instance: player }) => {
          if (type !== "video" || id !== holder.id) return;
          FB.Event.unsubscribe("xfbml.ready", onReady);
          fitToFrame(holder);
          player.subscribe("error", onError);
          const timer = setInterval(() => (holder.isConnected ? onTime(player.getCurrentPosition()) : clearInterval(timer)), 200);
          resolve((sec) => { player.seek(sec); player.play(); });
        };
        FB.Event.subscribe("xfbml.ready", onReady);
        FB.XFBML.parse(holder.parentElement);
      });
    },
  },
  instagram: {
    name: "Instagram",
    origin: "https://www.instagram.com",
    src: ({ id }) => `https://www.instagram.com/p/${id}/embed/`,
    postHeight: (data) => (data?.type === "MEASURE" ? data.details?.height : undefined),
    note: "If it only says “Watch on Instagram”, play it there and start the subtitles here.",
  },
  threads: {
    name: "Threads",
    origin: "https://www.threads.com",
    src: ({ id }) => `https://www.threads.com/t/${id}/embed`,
    postHeight: (data) => data, // it sends just the number
  },
  x: {
    name: "X",
    origin: "https://platform.twitter.com",
    src: ({ id }) => `https://platform.twitter.com/embed/Tweet.html?${new URLSearchParams({ id, dnt: "true" })}`,
    postHeight: (data) => data?.["twttr.embed"]?.params?.[0]?.height,
  },
};

let facebookCount = 0, facebookStarted = false;

/** Facebook picks the frame's size from the video's shape. Keep the shape, but fit it on the screen. */
function fitToFrame(holder) {
  const ratio = holder.offsetWidth / parseFloat(holder.querySelector("iframe").style.height);
  if (!(ratio > 0)) return;
  holder.parentElement.style.setProperty("--ratio", ratio);
  holder.parentElement.classList.add("fitted");
}

/** Keep a post's frame as tall as the post, which changes as it loads. */
function followPostHeight(frame, { origin, postHeight }) {
  const listener = ({ source, origin: from, data }) => {
    if (!frame.isConnected) return removeEventListener("message", listener);
    if (source !== frame.contentWindow || from !== origin) return;
    if (typeof data === "string") try { data = JSON.parse(data); } catch { return; }
    const height = Number(postHeight(data));
    if (height > 100) frame.parentElement.style.height = `${height}px`;
  };
  addEventListener("message", listener);
}

/**
 * The clock for videos whose site doesn't say how far they are, with buttons to line
 * it up. `run(sec)` starts it from a time.
 */
function createTimer({ onTime, onStop, endSec }) {
  let sec = 0, startedAt = null; // startedAt: when it would have been at 0, while it runs
  let ticking;
  const now = () => (startedAt === null ? sec : (performance.now() - startedAt) / 1000);
  const show = () => { clock.textContent = formatClock(now()); };
  function run(from) {
    clearInterval(ticking);
    startedAt = performance.now() - from * 1000;
    ticking = setInterval(tick, 100);
    toggle.textContent = "Pause subtitles";
    tick();
  }
  function pause() {
    sec = now(); startedAt = null;
    clearInterval(ticking);
    toggle.textContent = "Continue subtitles";
    show();
  }
  function reset() {
    pause();
    sec = 0;
    toggle.textContent = "Start subtitles";
    show(); onStop();
  }
  function tick() {
    if (!element.isConnected) return clearInterval(ticking);
    if (now() > endSec + 2) return reset();
    show(); onTime(now());
  }
  function shift(by) {
    const to = Math.max(0, now() + by);
    if (startedAt !== null) return run(to);
    sec = to;
    show(); onTime(to);
  }
  const toggle = button("Start subtitles", () => (startedAt === null ? run(sec) : pause()), "primary");
  const clock = el("span", { className: "clock", textContent: formatClock(0) });
  const element = el("div", { className: "timer" },
    toggle,
    button("Start over", reset, "small"),
    el("div", { className: "nudge" },
      el("button", { type: "button", textContent: "−0.5s", ariaLabel: "−0.5s: subtitles are ahead of the video", onclick: () => shift(-0.5) }),
      clock,
      el("button", { type: "button", textContent: "+0.5s", ariaLabel: "+0.5s: subtitles are behind the video", onclick: () => shift(0.5) })));
  return { element, run };
}

/**
 * @param {object} embed From embedOf().
 * @param {ReturnType<import("./transcript.js").createTranscript>} transcript Follows the video.
 * @returns {{element: HTMLElement, start: () => Promise<void>}} Call start() once the element is on the page.
 */
export function createWatch(embed, transcript, title) {
  const site = SITES[embed.site];
  if (site.postHeight) return createPostWatch(site, embed, transcript, title);
  const fullscreen = document.fullscreenEnabled;
  const frame = site.mount?.(embed) ?? el("iframe", {
    title: `${title ?? "Video"} (${site.name} player)`,
    // Full screen is offered by our own button instead, which takes the subtitles along.
    allow: "autoplay; encrypted-media; picture-in-picture" + (fullscreen ? "" : "; fullscreen"),
    referrerPolicy: "strict-origin-when-cross-origin", // YouTube refuses to play without it
    src: site.src(embed),
  });
  const subtitle = el("p", { className: "subtitle", dir: "auto", textContent: "Press play. Subtitles appear here." });
  const problem = el("p", { className: "warn", role: "status" });
  const element = el("div", { className: "watch" }, el("div", { className: "screen" + (embed.portrait ? " portrait" : "") }, frame), subtitle, problem);
  if (fullscreen) {
    const toggle = button("Full screen", async () => {
      if (document.fullscreenElement) return document.exitFullscreen();
      await element.requestFullscreen().catch(() => (toggle.textContent = "Full screen was blocked. Try again"));
    }, "small");
    element.addEventListener("fullscreenchange", () => (toggle.textContent = document.fullscreenElement === element ? "Exit full screen" : "Full screen"));
    element.append(toggle);
  }

  let started = false;
  const onTime = (sec) => {
    started ||= sec > 0;
    if (!started) return;
    const text = transcript.subtitleAt(sec);
    if (subtitle.textContent !== text) subtitle.textContent = text;
    transcript.follow(sec);
  };
  const onError = () => problem.replaceChildren(
    "This video can't be played here. Its owner may not allow it, or it was removed. ",
    el("a", { href: embed.page, target: "_blank", rel: "noopener", textContent: `Try it on ${site.name}` }));
  return {
    element,
    async start() {
      try {
        const seek = await site.connect(frame, { onTime, onError });
        if (element.isConnected) transcript.onSeek(seek); // it may have been closed meanwhile
      } catch {
        subtitle.textContent = "";
        problem.textContent = `The subtitles can't follow the video, because ${site.name}'s player script didn't load. An ad blocker may be stopping it. You can still read them below.`;
      }
    },
  };
}

/** A whole post in its site's frame, with subtitles that run on our timer. */
function createPostWatch(site, embed, transcript, title) {
  const frame = el("iframe", {
    title: `${title ?? "Video"} (${site.name} post)`,
    allow: "autoplay; encrypted-media; picture-in-picture; fullscreen",
    referrerPolicy: "strict-origin-when-cross-origin",
    src: site.src(embed),
  });
  frame.setAttribute("scrolling", "no"); // the frame grows to fit, and a scrollbar would make the post narrower and taller
  const intro = "Play the video, then press Start subtitles.";
  const subtitle = el("p", { className: "subtitle", dir: "auto", textContent: intro });
  const timer = createTimer({
    endSec: transcript.endSec,
    onTime(sec) {
      const text = transcript.subtitleAt(sec);
      if (subtitle.textContent !== text) subtitle.textContent = text;
      transcript.follow(sec);
    },
    onStop() { subtitle.textContent = intro; transcript.follow(-1); },
  });
  const hint = `${site.name} doesn't tell us how far the video is, so the subtitles run on their own. If they're behind, press +0.5s; if they're ahead, press −0.5s. Or press the time of the line you hear. ${site.note ?? ""}`;
  return {
    element: el("div", { className: "watch" },
      el("div", { className: "screen post" }, frame),
      // Stays in view while the post, which can be taller than the screen, is scrolled.
      el("div", { className: "dock" }, subtitle, timer.element),
      el("p", { className: "hint", textContent: hint })),
    async start() {
      followPostHeight(frame, site);
      transcript.onSeek(timer.run);
    },
  };
}
