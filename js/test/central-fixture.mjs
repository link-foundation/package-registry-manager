import { parse } from "yaml";
const slug = "acme/lib",
  sha = "a".repeat(40),
  tip = "b".repeat(40);
const pair = ["CENTRAL_USERNAME", "CENTRAL_TOKEN"];
const secrets = Object.fromEntries(
  pair.map((n) => [n, `\${{ secrets.${n} }}`]),
);
const packages = ["java", "kotlin"].map((lang) => ({
  registry: "maven-central",
  name: `io.github.acme${lang === "java" ? "" : ".kotlin"}:lib`,
  version: "0.36.0",
  manifest: lang === "java" ? "java/pom.xml" : "kotlin/build.gradle.kts",
  workflow: "js.yml",
  workflow_jobs: ["release"],
  workflow_callees: [
    `release.yml -> publish-${lang}.yml -> publishToMavenCentral`,
  ],
}));
export function centralFixture({
  published,
  changed = [],
  different = false,
  rotated = false,
} = {}) {
  const run = {
    event: "push",
    id: 7,
    path: ".github/workflows/js.yml",
    head_sha: sha,
    head_branch: "main",
    status: "completed",
    conclusion: "failure",
    run_attempt: 3,
  };
  const jobs = Array.from({ length: 100 }, (_, id) => ({
    id,
    name: "go",
    conclusion: "failure",
  }));
  const files = {
    "java/pom.xml":
      "<project><groupId>io.github.acme</groupId><artifactId>lib</artifactId><version>0.36.0</version></project>",
    "kotlin/build.gradle.kts":
      'version = "0.36.0"\ncoordinates("io.github.acme.kotlin", "lib", version.toString())',
    ".github/workflows/js.yml": {
      jobs: { release: { uses: "./.github/workflows/release.yml", secrets } },
    },
    ".github/workflows/release.yml": { jobs: {} },
  };
  for (const [i, lang] of ["java", "kotlin"].entries()) {
    const file = `.github/workflows/publish-${lang}.yml`;
    files[".github/workflows/release.yml"].jobs[lang] = {
      uses: `./${file}`,
      secrets: different && i ? {} : secrets,
    };
    files[file] = {
      defaults: { run: { "working-directory": lang } },
      jobs: {
        publishToMavenCentral: {
          steps: [
            { name: "Publish to Maven Central", env: secrets, run: "publish" },
          ],
        },
      },
    };
    jobs.push({
      id: 101 + i,
      name: `release / ${lang} / publishToMavenCentral`,
      started_at: "2026-12-28T00:58:00Z",
      conclusion: "failure",
      steps: [{ name: "Publish to Maven Central", conclusion: "failure" }],
    });
  }
  const reads = [];
  const github = {
    rest: {
      request: async (path) => {
        reads.push(path);
        if (path === "/repos/acme/lib") {
          return { default_branch: "main" };
        }
        if (path.includes("/attempts/3/jobs?")) {
          return {
            total_count: 102,
            jobs: path.includes("page=2")
              ? jobs.slice(100)
              : jobs.slice(0, 100),
          };
        }
        if (path.includes("/compare/")) {
          return {
            status: "ahead",
            files: changed.map((filename) => ({ filename })),
          };
        }
        if (path.includes("/contents/")) {
          const data = files[path.split("/contents/")[1].split("?")[0]];
          return {
            content: Buffer.from(
              typeof data === "string" ? data : JSON.stringify(data),
            ).toString("base64"),
          };
        }
        if (path.endsWith("/commits/main")) {
          return { sha: tip };
        }
        throw Error(path);
      },
    },
    runs: {
      jobs: async () => [],
      list: async () => [{ ...run, id: 9, event: "workflow_dispatch" }, run],
      get: async () => run,
      jobLog: async (_, id) =>
        id === 101
          ? "Unable to upload bundle for deployment: Deployment"
          : id === 102
            ? "Upload failed / Invalid token: NEVER_PRINT"
            : "Invalid token",
    },
    secrets: () => ({
      getMetadata: async () => ({
        updated_at: rotated ? "2026-12-29" : "2026-12-20",
      }),
    }),
  };
  return {
    github,
    slug,
    branch: "main",
    tip,
    packages,
    parse,
    reads,
    fetch: async (url) => ({
      status: published && url.includes(published) ? 200 : 404,
    }),
  };
}
