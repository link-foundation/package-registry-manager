/* global document,location,performance,innerWidth,innerHeight */
(() => {
  if (
    location.origin !== "https://pypi.org" ||
    !location.pathname.startsWith("/account/two-factor/")
  ) {
    return null;
  }
  const visible = (e) => e.getClientRects().length && !e.disabled;
  const form = [...document.forms].find(
    (f) =>
      [
        ...f.querySelectorAll(
          'input[autocomplete="one-time-code"],input[name="totp_value"],input[name="code"]',
        ),
      ].some(visible) &&
      [...f.querySelectorAll('button,input[type="submit"]')].some(
        (b) => visible(b) && /verify/i.test(b.textContent || b.value),
      ),
  );
  return form
    ? {
        visible: document.visibilityState === "visible",
        focused: document.hasFocus(),
        painted: performance.getEntriesByType("paint").length > 0,
        viewport: innerWidth > 0 && innerHeight > 0,
        rejected: !!form.querySelector(
          ".form-errors,.form-group__error,[aria-invalid=true]",
        ),
      }
    : null;
})();
