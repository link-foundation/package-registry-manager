import assert from "node:assert/strict";
import { test } from "node:test";

import {
  identityProviderDomains,
  importSignInCookies,
} from "../src/sign-in-import.mjs";

test("Docker Hub reuses the GitHub identity-provider session", async () => {
  const added = [];
  const reads = [];
  const result = await importSignInCookies(
    {
      addCookies: async (cookies) => added.push(...cookies),
    },
    "docker-hub",
    {
      source: { browser: "safari", profile: "Default" },
      readCookies: async ({ domainFilter }) => {
        reads.push(domainFilter);
        if (domainFilter === "github.com") {
          return [
            {
              domain: ".github.com",
              path: "/",
              name: "user_session",
              value: "secret-session",
              secure: true,
              httpOnly: true,
              sameSite: "lax",
              expires: 1_900_000_000,
            },
          ];
        }
        if (domainFilter === "docker.com") {
          return [
            {
              domain: ".docker.com",
              path: "/",
              name: "session",
              value: "docker-session",
              secure: true,
            },
          ];
        }
        return [];
      },
    },
  );
  assert.deepEqual(identityProviderDomains("docker-hub"), ["github.com"]);
  assert.deepEqual(reads, ["github.com", "docker.com", "docker.io"]);
  assert.equal(result.imported, 2);
  assert.deepEqual(added, [
    {
      name: "user_session",
      value: "secret-session",
      domain: ".github.com",
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "Lax",
      expires: 1_900_000_000,
    },
    {
      name: "session",
      value: "docker-session",
      domain: ".docker.com",
      path: "/",
      secure: true,
      httpOnly: false,
    },
  ]);
});

test("ignores cookies outside the requested domains and deduplicates them", async () => {
  const added = [];
  const result = await importSignInCookies(
    {
      addCookies: async (cookies) => added.push(...cookies),
    },
    "docker-hub",
    {
      source: { browser: "safari", profile: "Default" },
      readCookies: async () => [
        {
          domain: "github.com",
          path: "/",
          name: "user_session",
          value: "first",
        },
        {
          domain: "github.com",
          path: "/",
          name: "user_session",
          value: "second",
        },
        {
          domain: "evil.example",
          path: "/",
          name: "user_session",
          value: "unrelated",
        },
      ],
    },
  );
  assert.equal(identityProviderDomains("npm").length, 0);
  assert.equal(result.imported, 1);
  assert.equal(added[0].value, "first");
});

test("warns but continues when a source browser cannot be read", async () => {
  const warnings = [];
  const result = await importSignInCookies(
    {
      addCookies: async () => {
        throw new Error("should not be called");
      },
    },
    "docker-hub",
    {
      source: { browser: "safari", profile: "Default" },
      readCookies: async () => {
        throw new Error("Full Disk Access is required");
      },
      warn: (message) => warnings.push(message),
    },
  );
  assert.equal(result.imported, 0);
  assert.equal(warnings.length, 3);
  assert.match(warnings[0], /Full Disk Access is required/);
});

test("a domain import with no registry domains never requests full migration", async () => {
  const { migrationFor } = await import("../src/sign-in-import.mjs");
  assert.throws(
    () => migrationFor({ browser: "chrome" }, "domains", []),
    /without registry domains/,
  );
});
