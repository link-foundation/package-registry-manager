// Read-only example. Compare the fixture's provider with the real main job
// without reading credentials, submitting forms or rerunning workflows.
import { fileURLToPath } from "node:url";
import { githubServices } from "../../js/src/github.mjs";
import { auditRun, inventory } from "../../js/src/conan-integrations.mjs";

const fixture = fileURLToPath(
  new URL("../../tests/fixtures/conan-consumer", import.meta.url),
);
const integrations = await inventory(fixture);
const audit = integrations.find((item) => item.kind === "conan-audit");
const evidence = await auditRun(githubServices(), "linksplatform/Memory", audit);
console.log(JSON.stringify(evidence, null, 2));
