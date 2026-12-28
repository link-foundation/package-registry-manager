/* global location, document, __PRM_DOMAINS__ */
(async () => {
  if (
    location.protocol !== "https:" ||
    location.port ||
    !__PRM_DOMAINS__.some(
      (d) =>
        location.hostname === d ||
        (!d.startsWith("login.") && location.hostname.endsWith(`.${d}`)),
    )
  ) {
    return { state: "unsupported" };
  }
  const api = globalThis.PublicKeyCredential;
  const autofill = Boolean(
    document.querySelector(
      'input[autocomplete="username"],input[type=email],input[type=password],input[name=loginfmt]',
    ),
  );
  try {
    const conditional =
      (await api?.isConditionalMediationAvailable?.()) ?? false;
    return {
      state:
        autofill &&
        !document.querySelector("[data-test-id=accountTile], [role=option]")
          ? "native-account-selection"
          : api
            ? "user-action-required"
            : "unsupported",
      conditional,
      autofill,
    };
  } catch {
    return { state: "permission-required" };
  }
})();
