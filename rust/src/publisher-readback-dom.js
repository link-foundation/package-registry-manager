/* global document,location,DOMParser */
async (config, pending) => {
  const path = pending
    ? "/manage/account/publishing/"
    : `/manage/project/${encodeURIComponent(
        config.project,
      )}/settings/publishing/`;
  const expected = `https://pypi.org${path}`;
  const unknown = { confirmed: false, error: "" };
  if (
    !config.project ||
    location.origin + location.pathname !== expected ||
    (config.provider && config.provider.toLowerCase() !== "github")
  ) {
    return unknown;
  }
  const errors = [
    ...document.querySelectorAll(
      ".form-errors,.form-group__error,.error-message,.notification-bar--danger",
    ),
  ];
  if (errors.length) {
    return {
      ...unknown,
      error: errors
        .map((n) => n.textContent.trim())
        .filter(Boolean)
        .join("; "),
    };
  }
  if (document.documentElement.hasAttribute("data-prm-submitting")) {
    return unknown;
  }
  const response = await fetch(expected, {
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
  });
  if (!response.ok || response.url !== expected) {
    return unknown;
  }
  const doc = new DOMParser().parseFromString(
    await response.text(),
    "text/html",
  );
  const matches = [
    ...doc.querySelectorAll(".table--publisher-list tbody tr"),
  ].filter((row) => {
    const cells = [...row.querySelectorAll("td")];
    if (pending && cells.shift()?.textContent.trim() !== config.project) {
      return false;
    }
    if (cells.shift()?.textContent.trim() !== "GitHub") {
      return false;
    }
    const details = row.querySelector("small");
    if (!details) {
      return false;
    }
    const links = [
      ...details.querySelectorAll('a[href^="https://github.com/"]'),
    ];
    if (links.length !== 1) {
      return false;
    }
    const repo = `/${config.organization}/${config.repository}`;
    const url = new URL(links[0].href);
    if (
      url.origin !== "https://github.com" ||
      !(url.pathname === repo || url.pathname.startsWith(`${repo}/blob/`))
    ) {
      return false;
    }
    const field = (label) => {
      const headings = [...details.querySelectorAll("b")].filter(
        (b) => b.textContent.trim() === label,
      );
      if (headings.length !== 1) {
        return undefined;
      }
      let text = "";
      for (
        let n = headings[0].nextSibling;
        n && n.nodeName !== "BR";
        n = n.nextSibling
      ) {
        text += n.textContent;
      }
      return text.trim();
    };
    const environment = field("Environment name:");
    return (
      field("Workflow:") === config.workflow &&
      (environment === "(Any)" ? "" : environment) ===
        (config.environment ?? "")
    );
  });
  return { confirmed: matches.length === 1, error: "" };
};
