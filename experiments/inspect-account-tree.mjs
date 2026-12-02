// Exercise account file discovery for one public repo without scanning its peers.
// Usage: node experiments/inspect-account-tree.mjs OWNER/REPO [--partial]
import { githubServices } from "../js/src/github.mjs";
import { scanRepositories } from "../js/src/organization-scan.mjs";

const [slug, flag] = process.argv.slice(2);
if (!/^[\w.-]+\/[\w.-]+$/.test(slug ?? "") || (flag && flag !== "--partial"))
  throw new Error("Usage: inspect-account-tree.mjs OWNER/REPO [--partial]");

const progress = (line) => console.error(line);
const github = githubServices({ scanProgress: progress });
const metadata = await github.rest.request(`/repos/${slug}`);
const read = github.scanRequest;
const requests = { trees: 0, blobs: 0 };
github.repos = { list: async () => [metadata] };
github.scanRequest = async (endpoint) => {
  if (endpoint.includes("/git/trees/")) {
    requests.trees++;
    if (flag === "--partial") return { tree: [], truncated: true };
  } else {
    requests.blobs++;
  }
  return read(endpoint);
};
const report = await scanRepositories({
  org: slug.split("/")[0],
  github,
  offline: true,
  scanProgress: progress,
});
const repo = report.repositories[0];
console.log(
  JSON.stringify(
    {
      repository: repo.repository,
      commit: repo.commit,
      status: repo.status,
      requests,
      packages: repo.inspection?.packages.map(({ name, manifest }) => ({
        name,
        manifest,
      })),
      error: repo.error,
    },
    null,
    2,
  ),
);
