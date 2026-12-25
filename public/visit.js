// Counts this page view (see src/analytics.js). Sets no cookie and stores nothing in the browser.
{
  const report = () => {
    const params = new URLSearchParams(location.search);
    let referrer = "";
    try { referrer = new URL(document.referrer).hostname; } catch {} // empty when there is none
    const body = {
      path: location.pathname.replace(/\.html$/, "").replace(/^\/index$/, "/"),
      source: params.get("utm_source") ?? undefined,
      referrer,
      // From another page here, or back from Google sign-in (code, error) or Stripe (checkout).
      internal: referrer === location.hostname || ["code", "error", "checkout"].some((name) => params.has(name)),
    };
    fetch("/api/visit", {
      method: "POST", keepalive: true, priority: "low",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }).catch(() => {});
  };
  // A page the browser loads ahead of time counts only once it's shown.
  if (document.prerendering) document.addEventListener("prerenderingchange", report, { once: true });
  else report();
}
