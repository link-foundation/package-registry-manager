import { installedBrowsers } from "./browser-catalogue.mjs";

// Neither an installed browser nor a WebAuthn API implies a stored credential.
export async function nativeCapabilities(session, domains) {
  if (session.nativeCapabilities) {
    return session.nativeCapabilities;
  }
  const channel = session.options.browserOptions?.channel;
  const installed =
    session.options.importDiscovery?.sources ?? installedBrowsers();
  const providers = [
    ...new Set(
      installed.map((id) =>
        id === "safari" ? "Apple Passwords / iCloud Keychain" : id,
      ),
    ),
  ];
  const result = {
    installed,
    providers,
    configured: channel ?? null,
    credentials: "unknown",
    authentication: "unverified",
    state: "user-action-required",
  };
  const page = session.automation;
  if (page?.evaluate) {
    const evidence = await page
      .evaluate(
        `(async()=>{
    if(location.protocol!=="https:"||!${JSON.stringify(domains)}.some(d=>location.hostname===d||location.hostname.endsWith("."+d)))return {state:"unsupported"};
    const api=globalThis.PublicKeyCredential;
    const autofill=Boolean(document.querySelector('input[autocomplete="username"],input[type=email],input[type=password],input[name=loginfmt]'));
    try{
     const conditional=await api?.isConditionalMediationAvailable?.()??false;
     return {state:conditional||autofill?"available":api?"user-action-required":"unsupported",conditional,autofill};
    }catch{return {state:"permission-required"};}
   })()`,
      )
      .catch(() => null);
    if (
      evidence &&
      [
        "permission-required",
        "available",
        "unsupported",
        "user-action-required",
      ].includes(evidence.state)
    ) {
      result.state = evidence.state;
      result.conditional = Boolean(evidence.conditional);
      result.autofill = Boolean(evidence.autofill);
    }
  }
  session.nativeCapabilities = result;
  (session.signInEvidence ??= []).push(result);
  if (session.options.verbose) {
    (session.options.log ?? console.error)(
      JSON.stringify({ native_sign_in: result }),
    );
  }
  return result;
}
