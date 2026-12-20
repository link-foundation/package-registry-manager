import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { collectAdvisories } from "../scripts/npm-advisories.mjs";

test("the gh-manager browser can use SQLite without an install script", () => {
  const manager = createRequire(
    import.meta.resolve("@link-foundation/gh-manager"),
  );
  const browser = createRequire(manager.resolve("browser-commander"));
  const Database = browser("better-sqlite3");
  const db = new Database(":memory:");
  try {
    assert.deepEqual(db.prepare("SELECT 1 AS ok").get(), { ok: 1 });
  } finally {
    db.close();
  }
});

test("npm audit resolves indirect advisories and rejects incomplete reports", () => {
  const indirect = { via: ["direct"] };
  const advisory = { severity: "critical", source: 123 };
  assert.deepEqual(
    [...collectAdvisories({ indirect, direct: { via: [advisory] } }).keys()],
    ["123"],
  );
  for (const direct of [null, { via: [] }, { via: [{}] }, indirect]) {
    assert.throws(
      () => collectAdvisories({ indirect, direct }),
      /npm advisory/,
    );
  }
});
