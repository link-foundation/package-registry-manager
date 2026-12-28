/* global location, document, __PRM_DOMAINS__ */
(async () => {
  if (
    location.protocol !== "https:" ||
    !__PRM_DOMAINS__.some(
      (d) => location.hostname === d || location.hostname.endsWith(`.${d}`),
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
        conditional || autofill
          ? "available"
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
