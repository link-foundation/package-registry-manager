const nugetGate =
  /vars\.NUGET_USER\s*==\s*['"]{2}\s*&&\s*secrets\.NUGET_API_KEY\s*\|\|\s*steps\.[\w-]+\.outputs\.NUGET_API_KEY\b/i;
const npmPublish =
  /\b(?:(?:npm|pnpm|bun|yarn)\s+(?:publish\b|run\s+\S+)|(?:node|bun|yarn|pnpm)\s+[^\n]*(?:publish|release))/;
const gatedCargoFallback =
  /(?:outputs\.token\s*\|\|\s*\(*|LEGACY_CARGO_TOKEN:\s*\$\{\{\s*)\s*vars\.\w+\s*==\s*['"]false['"]\s*&&\s*\(*\s*secrets\.CARGO_(?:REGISTRY_)?TOKEN\b/;

/** Describe release authentication, independently from the last registry publication. */
export function publishingPolicy(contents, registry, grantOverride, native) {
  const text = contents.join("\n");
  const auth =
    registry === "crates-io"
      ? /crates-io-auth-action@/
      : registry === "nuget"
        ? /NuGet\/login@/i
        : null;
  if (
    auth &&
    grantOverride !== false &&
    (registry === "nuget"
      ? /secrets\.NUGET_|outputs\.NUGET_API_KEY.*secrets\./i
      : /secrets\.CARGO_/
    ).test(text) &&
    !(
      registry === "nuget" &&
      /inputs\.nuget-user/.test(text) &&
      !/vars\.NUGET_USER/.test(text)
    ) &&
    /outputs\.(?:token|NUGET_API_KEY)/.test(text)
  ) {
    const steps = text.split(/(?=^[ \t]*- )/m);
    if (
      steps.some(
        (step, i) =>
          auth.test(step) &&
          !/\bif:\s*(?:\$\{\{\s*)?false\b/.test(step) &&
          (!/continue-on-error:\s*true\s*$/m.test(step) ||
            steps
              .slice(i + 1)
              .some(
                (next) =>
                  /outputs\.(?:token|NUGET_API_KEY)/.test(next) &&
                  /if:.*\.outcome\s*==\s*['"]success/.test(next),
              )),
      )
    ) {
      return /vars\./.test(text)
        ? "variable-gated-oidc-or-token"
        : "oidc-authentication-blocking";
    }
  }
  if (registry === "nuget") {
    const oidc =
      (grantOverride ??
        /id-token:\s*write|permissions:\s*write-all/.test(text)) &&
      /NuGet\/login@/.test(text);
    if (oidc && nugetGate.test(text)) {
      return "variable-gated-oidc-with-token-fallback";
    }
    if (
      oidc &&
      /(?:inputs\.nuget-user|vars\.NUGET_USER)\s*!=\s*['"]{2}/i.test(text) &&
      /outputs\.NUGET_API_KEY\s*\|\|\s*(?:\((?:inputs\.nuget-user|vars\.NUGET_USER)\s*==\s*['"]{2}\s*&&\s*)?(?:inputs|secrets)\.[\w-]+/i.test(
        text,
      ) &&
      !/continue-on-error:\s*true/.test(text)
    ) {
      return "oidc-or-static-key";
    }
    const fallback = /PRM_NUGET_FALLBACK:\s*\$\{\{\s*secrets\.[\w]+/.test(text);
    return oidc &&
      ((fallback && /continue-on-error:\s*true/.test(text)) ||
        /outputs\.NUGET_API_KEY\s*\|\|\s*(?:inputs|secrets)\./i.test(text))
      ? "oidc-with-token-fallback"
      : oidc
        ? "oidc-only"
        : /secrets\.[\w]+/.test(text)
          ? "token-only"
          : "authentication-unverified";
  }
  const token =
    /secrets\.(?:CARGO_(?:REGISTRY_)?TOKEN|NPM_(?:AUTH_)?TOKEN|NODE_AUTH_TOKEN|PYPI_(?:API_)?TOKEN)/.test(
      text,
    );
  const grant =
    grantOverride ?? /id-token:\s*write|permissions:\s*write-all/.test(text);
  const oidc =
    grant &&
    (registry === "crates-io"
      ? text
          .split(/(?=^[ \t]*- )/m)
          .some(
            (step) =>
              /crates-io-auth-action@/.test(step) &&
              !/\bif:\s*(?:\$\{\{\s*)?false\b/.test(step) &&
              !/\bif:[\s\S]*\bvars\.\w+\s*==\s*['"]true['"]/.test(step),
          )
      : registry === "pypi"
        ? /pypa\/gh-action-pypi-publish@/.test(text)
        : native !== undefined || npmPublish.test(text));
  const fallback =
    registry === "crates-io"
      ? gatedCargoFallback.test(text) ||
        (/outputs\.token\s*\|\|\s*secrets\./.test(text) &&
          (/continue-on-error:\s*true/.test(text) ||
            /vars\.\w+\s*!=\s*['"]true['"]/.test(text)))
      : /outcome == 'failure'/.test(text) &&
        /continue-on-error:\s*true/.test(text);
  const facts = authenticationFacts(text, registry);
  if (facts.passwordAlwaysToken) {
    // `vars.FLAG == 'true' && '' || secrets.TOKEN` always yields the token:
    // '' is falsy in GitHub expressions, so the flag never selects OIDC.
    return token ? "token-only" : "authentication-unverified";
  }
  if (
    registry === "pypi" &&
    oidc &&
    /password:\s*["']?\$\{\{\s*secrets\.\w+\s*\}\}/.test(text)
  ) {
    return "token-if-nonempty-otherwise-oidc";
  }
  if (grant && token && facts.gate && facts.shellFallback) {
    return "variable-gated-oidc-with-token-fallback";
  }
  if (oidc && ((token && fallback) || (native ?? facts.npmNative))) {
    return "oidc-with-token-fallback";
  }
  return oidc
    ? "oidc-only"
    : token
      ? "token-only"
      : "authentication-unverified";
}

/**
 * Actual credential-selection semantics of a publishing job, kept apart from
 * publisher registration and historical trusted uploads.
 */
export function authenticationFacts(contents, registry) {
  const text = Array.isArray(contents) ? contents.join("\n") : contents;
  const facts = {
    gate: null,
    shellFallback: false,
    passwordAlwaysToken: false,
    npmNative: false,
  };
  const steps = text.split(/(?=^[ \t]*- )/m);
  const auth = steps.find((step) =>
    registry === "crates-io"
      ? /crates-io-auth-action@/.test(step)
      : registry === "nuget"
        ? /NuGet\/login@/.test(step)
        : false,
  );
  const gate = auth
    ? /\bif:[\s\S]*\bvars\.(\w+)\s*==\s*['"]true['"]/.exec(auth)?.[1]
    : null;
  if (registry === "nuget" && auth && nugetGate.test(text)) {
    facts.gate = { variable: "NUGET_USER", value: "nonempty" };
  } else if (gate) {
    facts.gate = { variable: gate, value: "true" };
    if (/\|\|\s*(?:env|inputs)\.\w+\s*==\s*['"]{2}/.test(auth)) {
      facts.gate.alternative = "empty legacy credential";
    }
  }
  facts.shellFallback =
    /outputs\.token\s*\|\|\s*\(*\s*secrets\./.test(text) ||
    /\$\{\w*OIDC\w*:-\$\w+\}/.test(text);
  if (registry === "pypi") {
    const password = /^\s*password\s*:\s*(.+)$/m.exec(text)?.[1] ?? "";
    const flag =
      /vars\.(\w+)\s*==\s*['"]true['"]\s*&&\s*''\s*\|\|\s*secrets\.\w+/.exec(
        password,
      );
    if (flag) {
      facts.passwordAlwaysToken = true;
      facts.gate = { variable: flag[1], value: "true", ineffective: true };
    }
  }
  if (registry === "npm") {
    // npm 11.5.1+ tries the OIDC exchange itself and falls back to the
    // configured token, so a job with both needs no separate fallback step.
    facts.npmNative = steps.some(
      (step) =>
        npmPublish.test(step) &&
        /NODE_AUTH_TOKEN\s*:\s*\$\{\{\s*secrets\./.test(step),
    );
  }
  return facts;
}
