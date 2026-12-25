import assert from "node:assert/strict";
import { test } from "node:test";
import { embedOf, publicLink } from "../src/lib/embed.js";

const ID = "jNQXAC9IVRw";
const found = (link) => { const e = embedOf(link); return e && [e.site, e.id, ...(e.hash ? [e.hash] : [])]; };

test("finds the video in links to sites whose player can be followed", () => {
  for (const link of [`https://www.youtube.com/watch?v=${ID}&t=5`, `https://youtu.be/${ID}?si=x`, `https://m.youtube.com/shorts/${ID}`, `https://www.youtube.com/live/${ID}`, `https://music.youtube.com/watch?v=${ID}`]) {
    assert.deepEqual(found(link), ["youtube", ID], link);
  }
  assert.deepEqual(found("https://www.tiktok.com/@some.user/video/6718335390845095173?_t=1"), ["tiktok", "6718335390845095173"]);
  assert.deepEqual(found("https://vimeo.com/76979871"), ["vimeo", "76979871"]);
  assert.deepEqual(found("https://vimeo.com/channels/staffpicks/76979871"), ["vimeo", "76979871"]);
  assert.deepEqual(found("https://vimeo.com/76979871/8272103f6e"), ["vimeo", "76979871", "8272103f6e"]);
  assert.deepEqual(found("https://player.vimeo.com/video/76979871?h=8272103f6e"), ["vimeo", "76979871", "8272103f6e"]);
});

test("finds the video on Facebook, Instagram, Threads and X, with a clean link to it", () => {
  const cases = {
    "https://www.facebook.com/cnn/videos/10155529876156509/?fref=nf": ["facebook", "10155529876156509", "https://www.facebook.com/cnn/videos/10155529876156509/"],
    "https://m.facebook.com/cnn/videos/some-title/10155529876156509": ["facebook", "10155529876156509", "https://www.facebook.com/cnn/videos/10155529876156509/"],
    "https://web.facebook.com/watch/?v=647537299265662&mibextid=x": ["facebook", "647537299265662", "https://www.facebook.com/watch/?v=647537299265662"],
    "https://www.facebook.com/reel/123?s=who": ["facebook", "123", "https://www.facebook.com/reel/123"],
    "https://www.instagram.com/reels/Cop84x6u7CP/?igsh=who": ["instagram", "Cop84x6u7CP", "https://www.instagram.com/reel/Cop84x6u7CP/"],
    "https://www.instagram.com/some.one/reel/CWqAgUZgCku/": ["instagram", "CWqAgUZgCku", "https://www.instagram.com/reel/CWqAgUZgCku/"],
    "https://instagram.com/p/aye83DjauH/": ["instagram", "aye83DjauH", "https://www.instagram.com/p/aye83DjauH/"],
    "https://www.threads.net/@some.one/post/DhW-7V0IwzV?xmt=who": ["threads", "DhW-7V0IwzV", "https://www.threads.com/@some.one/post/DhW-7V0IwzV"],
    "https://www.threads.com/t/DhW-7V0IwzV": ["threads", "DhW-7V0IwzV", "https://www.threads.com/t/DhW-7V0IwzV"],
    "https://twitter.com/SpaceX/status/2077785645645209727/video/1?s=20": ["x", "2077785645645209727", "https://x.com/SpaceX/status/2077785645645209727"],
    "https://x.com/i/web/status/910031516746514432": ["x", "910031516746514432", "https://x.com/i/status/910031516746514432"],
  };
  for (const [link, [site, id, page]] of Object.entries(cases)) assert.deepEqual(embedOf(link), { site, id, page }, link);
});

test("other links have no player", () => {
  for (const link of [null, undefined, "", "nonsense", "https://www.reddit.com/r/videos/comments/abc/x/", "https://www.facebook.com/cnn/posts/123", "https://www.facebook.com/cnn?v=123", "https://facebook.com.evil.example/reel/123", "https://www.instagram.com/porsche", "https://x.com/SpaceX", "https://www.tiktok.com/@a/photo/123", `https://youtube.com.evil.example/watch?v=${ID}`, "https://www.youtube.com/watch?v=short", `javascript:alert(1)//youtu.be/${ID}`, "https://www.youtube.com/@channel"]) {
    assert.equal(embedOf(link), null, String(link));
  }
});

test("a public link doesn't say who copied it", () => {
  assert.equal(publicLink(`https://youtu.be/${ID}?si=who`), `https://www.youtube.com/watch?v=${ID}`);
  assert.equal(publicLink("https://www.instagram.com/reel/abc/?igsh=who&utm_source=x"), "https://www.instagram.com/reel/abc/");
  assert.equal(publicLink("https://example.com/watch?id=7&fbclid=who"), "https://example.com/watch?id=7");
  assert.equal(publicLink("javascript:alert(1)"), null);
  assert.equal(publicLink(null), null);
});
