import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  capturePageLinks,
  diagnosticsDirectory,
} from "../src/page-diagnosis.mjs";

const NOW = new Date("2026-12-05T10:11:12.345Z");

function rawPage() {
  return { evaluate: async () => ({}), on: () => {} };
}

test("diagnostics live in a per-user directory unless configured", () => {
  assert.equal(
    diagnosticsDirectory({}, "/tmp"),
    path.join("/tmp", "package-registry-manager-diagnostics"),
  );
  assert.equal(
    diagnosticsDirectory({ PRM_DIAGNOSTICS_DIR: "/var/prm" }, "/tmp"),
    "/var/prm",
  );
  assert.equal(
    diagnosticsDirectory({ PRM_DIAGNOSTICS_DIR: "  " }, "/tmp"),
    path.join("/tmp", "package-registry-manager-diagnostics"),
  );
});

test("a page is captured as text-only Links Notation", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "prm-diagnosis-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = [];
  const messages = [];
  const file = await capturePageLinks(
    rawPage(),
    {
      directory,
      reason: "challenge",
      now: NOW,
      log: (message) => messages.push(message),
    },
    {
      trace: async (options) => {
        calls.push(options);
        return {
          links: options.links.output,
          stop: async () => ({ links: options.links.output }),
        };
      },
    },
  );
  const name = "2026-12-05T10-11-12-345Z-challenge.lino";
  assert.equal(file, path.join(directory, name));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].mode, "checkpoints");
  assert.equal(calls[0].initialCheckpoint, "challenge");
  assert.equal(calls[0].screenshots, false);
  assert.equal(calls[0].events, false);
  assert.equal(calls[0].network, false);
  assert.deepEqual(calls[0].dom, { mutations: false });
  assert.deepEqual(calls[0].links, {
    output: path.join(directory, name),
    include: ["trace", "checkpoints"],
    dom: "text",
  });
  assert.match(messages[0], /Links Notation view of the page/);
});

test("unsafe snapshot reasons fall back to a page name", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "prm-diagnosis-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let captured;
  await capturePageLinks(
    rawPage(),
    { directory, reason: "../escape", now: NOW, log: () => {} },
    {
      trace: async (options) => {
        captured = options;
        return { stop: async () => ({ links: options.links.output }) };
      },
    },
  );
  assert.match(path.basename(captured.links.output), /-page\.lino$/);
});

test("an automation without a raw page is not traced", async () => {
  let called = false;
  const file = await capturePageLinks(
    { evaluate: async () => ({}) },
    { log: () => {} },
    {
      trace: async () => {
        called = true;
      },
    },
  );
  assert.equal(file, undefined);
  assert.equal(called, false);
});

test("a failed snapshot is reported instead of thrown", async () => {
  const messages = [];
  const file = await capturePageLinks(
    rawPage(),
    { log: (message) => messages.push(message) },
    {
      trace: async () => {
        throw new Error("no trace support");
      },
    },
  );
  assert.equal(file, undefined);
  assert.match(messages[0], /Could not capture.*no trace support/);
});
