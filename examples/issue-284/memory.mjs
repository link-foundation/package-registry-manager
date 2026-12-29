// Optional, read-only reproduction against the two releases in issue 278.
// Run with Node.js and an authenticated gh CLI, outside the offline tests.
import { providerOperation } from "../../js/src/provider-driver.mjs";
import { githubServices } from "../../js/src/github.mjs";
const packages = [
  [
    "deploy-cpp.yml",
    "Platform.Memory.TemplateLibrary",
    "0.10.1",
    "cpp/Platform.Memory/Platform.Memory.TemplateLibrary.nuspec",
  ],
  [
    "csharp.yml",
    "Platform.Memory",
    "0.19.1",
    "csharp/Platform.Memory/Platform.Memory.csproj",
  ],
].map(([workflow, name, version, manifest]) => ({
  registry: "nuget",
  workflow,
  name,
  version,
  manifest,
}));
const github = githubServices();
const result = await providerOperation(
  {
    operation: "status",
    slug: "linksplatform/Memory",
    report: {
      packages,
      releases: packages.map(({ workflow }) => ({ workflow })),
    },
    health: true,
    verify: true,
  },
  github,
);
console.log(JSON.stringify(result, null, 2));
if (
  !result.packages.every(
    (p) => p.release_evidence?.artifact?.public_download === "verified",
  )
)
  process.exitCode = 1;
