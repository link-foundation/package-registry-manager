/* global location,performance,document */
export default function providerOutcome(entry, read) {
  if (location.origin === new URL(entry).origin) {
    return read();
  }
  if (
    ![
      "https://login.microsoftonline.com",
      "https://login.microsoft.com",
      "https://login.live.com",
      "https://github.com",
      "https://accounts.google.com",
      "https://identity.sonatype.com",
    ].includes(location.origin)
  ) {
    return {};
  }
  const status = performance.getEntriesByType("navigation")[0]?.responseStatus;
  const text = document.body?.innerText ?? "";
  if (status === 429 || /too many requests|try again later/i.test(text)) {
    return { throttled: true };
  }
  if (/request denied|sign.in cancel(?:led|ed)/i.test(text)) {
    return { cancelled: true };
  }
  if (
    status === 400 &&
    document.readyState === "complete" &&
    !document.querySelector("form,[role=alert]") &&
    /different device or (?:authentication|sign.in) method/i.test(text)
  ) {
    return { rejected: true };
  }
  return {};
}
