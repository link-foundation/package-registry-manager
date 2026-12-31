/* global document */
/** Official Portal UI endpoints, evaluated only in the dedicated signed-in page. */
export default async function centralPage(expected, action = "read") {
  if (globalThis.location && ["read", "tokens"].includes(action)) {
    const { href, origin } = globalThis.location;
    if (origin === "https://identity.sonatype.com") {
      return { status: "auth-required" };
    }
    if (
      origin !== "https://central.sonatype.com" ||
      document.readyState === "loading"
    ) {
      return { status: "transition" };
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (href !== globalThis.location.href) {
      return { status: "transition" };
    }
  }
  if (
    typeof globalThis.location !== "undefined" &&
    globalThis.location.origin !== "https://central.sonatype.com"
  ) {
    return { status: "auth-required" };
  }
  const request = async (path, method = "GET", body) => {
    try {
      const response = await fetch(path, {
        method,
        credentials: "same-origin",
        redirect: "error",
        cache: "no-store",
        headers: {
          accept: "application/json",
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(10000),
      });
      return {
        status: response.status,
        body: response.ok ? await response.json().catch(() => null) : null,
      };
    } catch (error) {
      return {
        status: error.name === "TimeoutError" ? "timeout" : "transport",
      };
    }
  };
  const user = await request("/api/auth/me");
  if (user.status === "timeout" && ["read", "tokens"].includes(action)) {
    return { status: "transition" };
  }
  const account = user.body?.sub;
  if (!account) {
    return {
      status: [401, 403].includes(user.status)
        ? "auth-required"
        : "transport-unknown",
      reason: `Central account HTTP ${user.status}`,
    };
  }
  if (expected.account && account !== expected.account) {
    return { status: "wrong-account", account };
  }
  if (action === "tokens") {
    const tokens = await request("/api/v2/usertokens/list?page_size=100");
    const entries = tokens.body?.tokens;
    const matches = Array.isArray(entries)
      ? entries.filter((token) =>
          expected.token_id
            ? token.id === expected.token_id
            : token.name_code === expected.username,
        )
      : [];
    if (matches.length !== 1) {
      return {
        status: "unknown",
        account,
        reason: `Central token lifetime unreadable (HTTP ${tokens.status})`,
      };
    }
    const token = matches[0];
    const expiry = token.expiration_timestamp;
    return {
      status: "read",
      account,
      token_id: token.id,
      token_name: token.display_name,
      expires_at:
        typeof expiry === "string" &&
        /^\d{4}-\d\d-\d\dT/.test(expiry) &&
        Number.isFinite(Date.parse(expiry))
          ? new Date(expiry).toISOString()
          : null,
      revoked: token.revoked === true,
    };
  }
  const base = "/api/internal/publisher/namespace";
  if (action === "register" || action === "verify") {
    const result = await request(
      action === "register"
        ? base
        : `${base}/verify?namespace=${encodeURIComponent(expected.namespace)}`,
      "POST",
      action === "register"
        ? { namespace: expected.namespace, state: "UNVERIFIED" }
        : undefined,
    );
    if (![200, 201, 202, 204].includes(result.status)) {
      return {
        status: "unverified",
        account,
        reason: `Central ${action} HTTP ${result.status}`,
      };
    }
  }
  const result = await request(base);
  if (result.status === "timeout" && action === "read") {
    return { status: "transition" };
  }
  const entries = Array.isArray(result.body)
    ? result.body
    : result.body?.namespaces;
  if (Array.isArray(entries)) {
    // Central permits subsections of a registered groupId. Only the
    // signed-in account's most specific registration can prove ownership.
    const group = expected.namespace;
    if (
      !/^[\w-]+(?:\.[\w-]+)*$/.test(group) ||
      entries.some((e) => !e?.name || typeof e.name !== "string") ||
      result.body?.nextPageToken ||
      result.body?.totalCount > entries.length
    ) {
      return { status: "unknown", account };
    }
    const resolveGroup = (group) => {
      const names = entries
        .map((e) => e.name)
        .filter(
          (name) =>
            name === group ||
            (group.startsWith(`${name}.`) &&
              !["io", "io.github"].includes(name)),
        );
      const owner = names.sort((a, b) => b.length - a.length)[0];
      const inherited = owner && owner !== group;
      if (!owner && /^io\.github\.[^.]+\./.test(group)) {
        return { status: "unknown", account, group_id: group };
      }
      const matches = entries.filter((entry) => entry.name === owner);
      if (matches.length > 1) {
        return { status: "ambiguous", account };
      }
      const entry = matches[0];
      if (
        entry &&
        expected.organization &&
        entry?.owningOrgName !== expected.organization
      ) {
        return {
          status: "wrong-organization",
          account,
          namespace: owner,
        };
      }
      if (entry?.userSuspended) {
        return {
          status: "unverified",
          suspended: true,
          account,
          namespace: owner,
        };
      }
      if (
        entry &&
        entry.state !== "VERIFIED" &&
        (inherited || !["UNVERIFIED", "VERIFYING"].includes(entry.state))
      ) {
        return { status: "unknown", account };
      }
      return {
        status: !entry
          ? "missing"
          : entry.state === "VERIFIED" && !entry.userSuspended
            ? "verified"
            : "unverified",
        account,
        namespace: owner ?? group,
        group_id: group,
        state: entry?.state,
        verification_key: entry?.verificationKey,
        organization: entry?.owningOrgName,
        namespace_id: entry?.id,
        source: "authenticated-portal",
      };
    };
    const state = resolveGroup(group);
    if (state.status === "verified" && Array.isArray(expected.groups)) {
      state.verified_access = [...new Set(expected.groups)]
        .filter(
          (id) => typeof id === "string" && /^[\w-]+(?:\.[\w-]+)*$/.test(id),
        )
        .map(resolveGroup)
        .filter((entry) => entry.status === "verified")
        .map(({ group_id, namespace, organization, namespace_id }) => ({
          group_id,
          namespace,
          organization,
          namespace_id,
        }));
      state.verified_groups = state.verified_access.map(
        (entry) => entry.group_id,
      );
    }
    return state;
  }
  // Fallback to the actual signed-in UI. Require a unique exact namespace card.
  const cards = [
    ...document.querySelectorAll('[data-test="namespace-item"]'),
  ].filter((card) =>
    [...card.querySelectorAll('[data-test="namespace-name"]')].some(
      (node) => node.textContent.trim() === expected.namespace,
    ),
  );
  if (
    !expected.organization &&
    cards.length === 1 &&
    /\bVerified\b/.test(cards[0].textContent) &&
    !/Unverified|Verification Pending|Your access suspended/.test(
      cards[0].textContent,
    )
  ) {
    return {
      status: "verified",
      account,
      namespace: expected.namespace,
      source: "authenticated-portal-ui",
    };
  }
  return {
    status: "transport-unknown",
    account,
    reason: `Central namespaces HTTP ${result.status}; authenticated read-back unavailable`,
  };
}
