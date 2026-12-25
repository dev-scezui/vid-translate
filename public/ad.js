// The Google AdSense unit, on the home page (index.html) and on shared pages (watch.js).
import { el } from "/session.js";

/**
 * Put an ad in `container`, which must be visible already: AdSense measures it.
 * @param ads { client, slot }, or { preview: true } for a placeholder (config.ads on the server)
 */
export function loadAd(container, ads) {
  if (ads.preview) {
    container.append(el("div", { className: "ad-preview", textContent: "Ad preview: on the live site, a Google ad appears here, on the Free plan and on links shared from it. Real ads vary from about 90 to 280 px tall." }));
    return;
  }
  const unit = el("ins", { className: "adsbygoogle" });
  Object.assign(unit.dataset, { adClient: ads.client, adSlot: ads.slot, adFormat: "auto", fullWidthResponsive: "true" });
  // Local copies get test ads, which earn nothing and don't count as invalid clicks.
  if (["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)) unit.dataset.adtest = "on";
  container.append(unit);
  const script = el("script", { async: true, crossOrigin: "anonymous", src: "https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=" + encodeURIComponent(ads.client) });
  script.onerror = () => container.remove(); // blocked, e.g. by an ad blocker
  document.head.append(script);
  (window.adsbygoogle = window.adsbygoogle || []).push({}); // runs once the script loads
}
