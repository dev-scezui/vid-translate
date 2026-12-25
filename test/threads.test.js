import assert from "node:assert/strict";
import { test } from "node:test";
import { readThreadsPage, threadsPostCode } from "../src/services/threads.js";

const post = (code, extra = {}) => ({ code, user: { username: `user-${code}` }, caption: { text: `Caption ${code}` }, video_versions: null, ...extra });
const video = (name) => ({
  video_versions: [{ type: 101, url: `https://cdn.example/${name}.mp4` }],
  video_dash_manifest: '<MPD mediaPresentationDuration="PT1M27.5S">',
  image_versions2: { candidates: [{ url: `https://cdn.example/${name}.jpg` }, { url: `https://cdn.example/${name}-small.jpg` }] },
});
const page = (...data) => data.map((d) => `<script type="application/json" data-sjs>${JSON.stringify({ require: [d] })}</script>`).join("\n");

test("recognises links to Threads posts only", () => {
  assert.equal(threadsPostCode("https://www.threads.com/@some.one/post/DhW-7V0IwzV?xmt=AQG0"), "DhW-7V0IwzV");
  assert.equal(threadsPostCode("https://threads.net/t/DhW-7V0IwzV/"), "DhW-7V0IwzV");
  assert.equal(threadsPostCode("https://www.threads.com/@some.one"), null);
  assert.equal(threadsPostCode("https://threads.com.example.org/t/DhW-7V0IwzV"), null);
});

test("reads a post's own video, not the ones from related posts", () => {
  const html = page({ related: [post("B", video("b"))] }, { media: post("A", video("a")), more: post("C", video("c")) });
  assert.deepEqual(readThreadsPage(html, "A"), {
    id: "A",
    title: "Caption A",
    uploader: "user-A",
    platform: "Threads",
    durationSec: 87.5,
    webpageUrl: "https://www.threads.com/t/A",
    description: "Caption A",
    thumbnail: "https://cdn.example/a.jpg",
    mediaUrl: "https://cdn.example/a.mp4",
  });
});

test("takes the video from a carousel", () => {
  const html = page({ media: post("A", { carousel_media: [{ video_versions: null }, video("second")] }) });
  const info = readThreadsPage(html, "A");
  assert.equal(info.mediaUrl, "https://cdn.example/second.mp4");
  assert.equal(info.thumbnail, "https://cdn.example/second.jpg");
  assert.equal(info.uploader, "user-A");
});

for (const kind of ["quoted_attachment_post", "quoted_post", "reposted_post"]) {
  test(`takes the video from a ${kind}`, () => {
    const html = page({ media: post("A", { text_post_app_info: { share_info: { [kind]: post("B", video("b")) } } }) });
    const info = readThreadsPage(html, "A");
    assert.equal(info.mediaUrl, "https://cdn.example/b.mp4");
    assert.equal(info.title, "Caption A");
    assert.equal(info.uploader, "user-B");
    assert.equal(info.description, "Caption A\n\nCaption B");
  });
}

test("says when a post has no video, or can't be opened", () => {
  const reply = { edges: [post("R", video("reply"))] };
  const html = page({ media: post("A", { text_post_app_info: { direct_replies: reply } }) });
  assert.throws(() => readThreadsPage(html, "A"), { message: "This Threads post has no video.", expected: true });
  assert.throws(() => readThreadsPage(html, "Z"), { publicMessage: /private or deleted/ });
});
