/* global document, Event, HTMLInputElement */
// A timeout after dispatch is ambiguous. Only the caller's read-only reconciliation
// may run after this function, even when the driver loses its acknowledgement.
export default async function generateCentral(name, account) {
  if (
    globalThis.location?.origin !== "https://central.sonatype.com" ||
    globalThis.location.pathname !== "/usertoken" ||
    !account
  ) {
    return false;
  }
  const read = async (url) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await fetch(url, {
          credentials: "same-origin",
          redirect: "error",
          cache: "no-store",
          signal: AbortSignal.timeout(5000),
        });
        if (response.ok) {
          return await response.json();
        }
      } catch {
        /* retry GET only */
      }
    }
  };
  if ((await read("/api/auth/me"))?.sub !== account) {
    return false;
  }
  const tokens = (await read("/api/v2/usertokens/list?page_size=100"))?.tokens;
  if (!Array.isArray(tokens) || tokens.some((t) => t.display_name === name)) {
    return false;
  }
  const find = async (fn) => {
    for (let i = 0; i < 30; i++) {
      const value = fn();
      if (value) {
        return value;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const button = (root, pattern) =>
    [...root.querySelectorAll("button")].find(
      (b) =>
        pattern.test(b.innerText.trim()) &&
        !b.disabled &&
        b.getClientRects().length,
    );
  const dialog = () => document.querySelector('[role="dialog"],dialog[open]');
  if (!dialog()) {
    const open = await find(() => button(document, /^Generate User Token$/i));
    if (!open) {
      return false;
    }
    open.click();
  }
  const form = await find(dialog);
  const input = form?.querySelector(
    'input[name="displayName"],input[name="display_name"],input[type="text"]',
  );
  if (!input) {
    return false;
  }
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(
    input,
    name,
  );
  input.dispatchEvent(new Event("input", { bubbles: true }));
  const radio = [...form.querySelectorAll('input[type="radio"]')].find((r) =>
    [...r.labels].some((l) => /^(?:6|six) months?$/i.test(l.innerText.trim())),
  );
  if (!radio) {
    return false;
  }
  if (!radio.checked) {
    [...radio.labels].find((l) => l.getClientRects().length)?.click();
  }
  const create = await find(
    () =>
      radio.checked && input.value === name && button(form, /^Create Token$/i),
  );
  if (
    !create ||
    globalThis.location.origin !== "https://central.sonatype.com"
  ) {
    return false;
  }
  create.click();
  return true;
}
