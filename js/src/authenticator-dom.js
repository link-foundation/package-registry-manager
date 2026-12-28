/* global document,location,performance,innerWidth,innerHeight,getComputedStyle */
(() => {
  if (
    location.origin !== "https://pypi.org" ||
    !location.pathname.startsWith("/account/two-factor/")
  ) {
    return null;
  }
  const visible = (e) =>
    !e.disabled &&
    [...e.getClientRects()].some((rect) => rect.width && rect.height) &&
    getComputedStyle(e).visibility === "visible" &&
    (e.checkVisibility?.({ opacityProperty: true }) ?? true);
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
        rejected: [
          ...form.querySelectorAll(
            ".form-errors,.form-group__error,[aria-invalid=true]",
          ),
        ].some(
          (e) =>
            visible(e) &&
            (e.getAttribute("aria-invalid") === "true" ||
              !!e.textContent.trim()),
        ),
      }
    : null;
})();
