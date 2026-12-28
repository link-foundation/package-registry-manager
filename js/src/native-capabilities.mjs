import { readFileSync } from "node:fs";
const probe = readFileSync(
  new URL("./native-capabilities-dom.js", import.meta.url),
  "utf8",
);
import { installedBrowsers } from "./browser-catalogue.mjs";

// Neither an installed browser nor a WebAuthn API implies a stored credential.
export async function nativeCapabilities(session, domains) {
  const page = session.automation;
  const current = typeof page?.url === "function" ? page.url() : "";
  const origin = URL.canParse(current) ? new URL(current).origin : "";
  const key = JSON.stringify([origin, domains]);
  const results = (session.nativeCapabilityResults ??= new Map());
  if (results.has(key)) {
    return results.get(key);
  }
  const channel = session.options.browserOptions?.channel;
  const installed =
    session.options.importDiscovery?.sources ?? installedBrowsers();
  const result = {
    installed,
    providers: [],
    provider_availability: "unknown",
    configured: channel ?? null,
    credentials: "unknown",
    authentication: "unverified",
    state: "user-action-required",
  };
  if (page?.evaluate) {
    const evidence = await page
      .evaluate(probe.replaceAll("__PRM_DOMAINS__", JSON.stringify(domains)))
      .catch(() => null);
    if (
      evidence &&
      [
        "permission-required",
        "available",
        "native-account-selection",
        "unsupported",
        "user-action-required",
      ].includes(evidence.state)
    ) {
      result.state = evidence.state;
      result.conditional = Boolean(evidence.conditional);
      result.autofill = Boolean(evidence.autofill);
    }
  }
  if (result.state === "native-account-selection") {
    if (
      session.options.nativeProvider &&
      domains.some((d) => origin === `https://${d}`)
    ) {
      result.credentials = await resumeNativeAccount(
        session.options.nativeProvider,
        origin,
        session.plan.registry,
        session.options.signal,
      );
    }
    if (result.credentials !== "selected") {
      (session.options.log ?? console.error)(
        "Choose the intended account in this browser tab or sign in manually. Waiting for sign-in.",
      );
    }
  }
  results.set(key, result);
  (session.signInEvidence ??= []).push(result);
  if (session.options.verbose) {
    (session.options.log ?? console.error)(
      JSON.stringify({ native_sign_in: result }),
    );
  }
  return result;
}

// Optional native integrations supply opaque, origin-scoped handles. Browser
// Autofill does not expose its popup to the page, so never enumerate DOM inputs
// as saved identities or use arrow keys to guess a selection.
export async function resumeNativeAccount(provider, origin, registry, signal) {
  const { selectAccount } = await import("./account-choice.mjs");
  signal?.throwIfAborted();
  const response = await provider.accounts(origin, { signal });
  const candidates = (response?.accounts ?? [])
    .filter(
      (c) => c.eligible === true && c.reference && c.method !== "cross-device",
    )
    .map((c) => ({
      credential: c.reference,
      provider: origin,
      browser: c.browser,
      method: c.method,
      login: c.maskedLabel,
    }));
  if (!candidates.length) {
    return response?.complete === true ? "absent" : "unknown";
  }
  signal?.throwIfAborted();
  const selected = selectAccount(candidates, registry, "native");
  signal?.throwIfAborted();
  if (!(await provider.resume(origin, selected.credential, { signal }))) {
    throw new Error("Selected native account is stale. Choose again.");
  }
  return "selected";
}
