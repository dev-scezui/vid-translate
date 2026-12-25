/*
 * Threads posts, which yt-dlp doesn't support. The post's public page carries
 * its data as JSON, including a direct link to the video file.
 */

const TIMEOUT_MS = 30_000;
const HOST = /^(?:www\.)?threads\.(?:com|net)$/;
const POST_PATH = /^\/(?:@[^/]+\/post|t)\/([\w-]+)/;

/** The post's code if this is a link to a Threads post, otherwise null. */
export function threadsPostCode(link) {
  const { hostname, pathname } = new URL(link);
  return HOST.test(hostname) ? POST_PATH.exec(pathname)?.[1] ?? null : null;
}

/** Every copy of the post in the page's data. Other posts (replies, related posts) are in there too. */
function findPosts(html, code) {
  const found = [];
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.code === code && "video_versions" in node) found.push(node);
    Object.values(node).forEach(visit);
  };
  for (const [, json] of html.matchAll(/<script type="application\/json"[^>]*>(.*?)<\/script>/gs)) {
    if (json.includes(`"${code}"`)) visit(JSON.parse(json));
  }
  return found;
}

/**
 * The first video a post shows: its own, or one from a post it attaches, quotes
 * or reposts. `owner` is the post the video comes from.
 */
function findVideo(post) {
  if (!post) return null;
  const { linked_inline_media: linked, share_info: share } = post.text_post_app_info ?? {};
  const media = [post, ...(post.carousel_media ?? []), linked].find((m) => m?.video_versions?.length);
  if (media) return { media, owner: post };
  return findVideo(share?.quoted_attachment_post) ?? findVideo(share?.quoted_post) ?? findVideo(share?.reposted_post);
}

/** "PT1M27.6S" in the video's stream manifest -> 87.6, or null. */
function manifestDuration(manifest) {
  const match = /mediaPresentationDuration="PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?"/.exec(manifest ?? "");
  if (!match) return null;
  const [, h = 0, m = 0, s = 0] = match;
  return Number(h) * 3600 + Number(m) * 60 + Number(s) || null;
}

/** The post's video, in the shape getVideoInfo() returns. Exported for tests. */
export function readThreadsPage(html, code) {
  const posts = findPosts(html, code);
  if (!posts.length) {
    throw Object.assign(new Error(`Threads: post ${code} is not in the page`), {
      publicMessage: "Couldn't open this Threads post. It may be private or deleted.",
    });
  }
  const post = posts.find(findVideo);
  if (!post) throw Object.assign(new Error("This Threads post has no video."), { expected: true });

  const { media, owner } = findVideo(post);
  const captions = [...new Set([post, owner].map((p) => p.caption?.text?.trim()).filter(Boolean))];
  const uploader = owner.user?.username ?? null;
  return {
    id: code,
    title: captions[0]?.replace(/\s+/g, " ").slice(0, 100) ?? (uploader ? `Threads video by ${uploader}` : "Threads video"),
    uploader,
    platform: "Threads",
    durationSec: manifestDuration(media.video_dash_manifest),
    webpageUrl: `https://www.threads.com/t/${code}`,
    description: captions.join("\n\n") || null,
    thumbnail: media.image_versions2?.candidates?.[0]?.url ?? null,
    mediaUrl: media.video_versions[0].url,
  };
}

export async function getThreadsVideo(code, signal) {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const res = await fetch(`https://www.threads.com/t/${code}`, {
    // Without this header, or with a browser's User-Agent, the page comes without the post's data.
    headers: { Accept: "text/html" },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) throw new Error(`Threads answered ${res.status}`);
  return readThreadsPage(await res.text(), code);
}
