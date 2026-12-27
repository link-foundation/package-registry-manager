// Providers outside the general registry client. This same module is embedded
// in the Rust host. Only explicit destinations may authorize a new release.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

function required(value, instruction) {
  if (!value) {
    throw new Error(`Release blocked. ${instruction}`);
  }
  return value;
}

async function readExtension(registry, name, version, read) {
  required(
    /^[\w-]+\.[\w-]+$/.test(name),
    "Select a publisher.extension identity.",
  );
  const [publisher, extension] = name.split(".");
  const marketplace = registry === "vscode-marketplace";
  const url = marketplace
    ? `https://marketplace.visualstudio.com/_apis/public/gallery/publishers/${publisher}/vsextensions/${extension}/${version}/vspackage`
    : `https://open-vsx.org/api/${publisher}/${extension}/${version}`;
  const response = await read(url, { redirect: "manual" });
  if (response.status === 404) {
    return false;
  }
  if (marketplace) {
    // The gallery streams the VSIX. Don't buffer or download a large package.
    await response.body?.cancel();
    return required(
      response.status === 200 &&
        /octet-stream|vsix|zip/i.test(response.headers.get("content-type")),
      "Cannot verify the Marketplace VSIX.",
    );
  }
  required(response.ok, "Cannot read Open VSX.");
  const data = await response.json();
  return required(
    data.name === extension &&
      data.namespace === publisher &&
      data.version === version,
    "Unexpected Open VSX metadata.",
  );
}

async function chromeVersion(version, env, read) {
  const item = env.PRM_CHROME_WEB_STORE_ITEM;
  required(
    /^publishers\/[\w-]+\/items\/[a-p]{32}$/.test(item) &&
      env.PRM_CHROME_WEB_STORE_TOKEN,
    "Set PRM_CHROME_WEB_STORE_ITEM and a read-only PRM_CHROME_WEB_STORE_TOKEN for fetchStatus.",
  );
  const response = await read(
    `https://chromewebstore.googleapis.com/v2/${item}:fetchStatus`,
    {
      headers: { Authorization: `Bearer ${env.PRM_CHROME_WEB_STORE_TOKEN}` },
      redirect: "error",
    },
  );
  required(response.ok, "Cannot read Chrome Web Store status.");
  const data = await response.json();
  const channels = data.publishedItemRevisionStatus?.distributionChannels;
  required(
    data.name === item &&
      !data.submittedItemRevisionStatus &&
      channels?.length &&
      channels.every((c) => c.crxVersion),
    "Check the Chrome Web Store item and outstanding submissions.",
  );
  return channels.some((c) => c.crxVersion === version);
}

async function conanVersion(name, version, env, run) {
  const remote = env.PRM_CONAN_REMOTE;
  required(
    remote && /^[\w.-]+$/.test(remote) && /^[a-z0-9][\w.+-]*$/i.test(name),
    "Select PRM_CONAN_REMOTE and a named Conan recipe.",
  );
  const key = `${name}/${version}`;
  const { stdout } = await run("conan", [
    "list",
    key,
    "--remote",
    remote,
    "--format=json",
  ]);
  const recipes = JSON.parse(stdout)[remote];
  required(
    recipes &&
      typeof recipes === "object" &&
      !Array.isArray(recipes) &&
      !recipes.error,
    "Cannot read the selected Conan remote.",
  );
  return Object.hasOwn(recipes, key);
}

async function portVersion(name, version, env, request) {
  const repo = env.PRM_VCPKG_REGISTRY;
  required(
    repo &&
      /^[\w.-]+\/[\w.-]+$/.test(repo) &&
      /^[a-z0-9][a-z0-9-]*$/.test(name),
    "Set PRM_VCPKG_REGISTRY to the selected GitHub owner/repository.",
  );
  const file = await request(
    `/repos/${repo}/contents/versions/${name[0]}-/${name}.json`,
    { method: "GET" },
  );
  const { versions } = JSON.parse(
    Buffer.from(file.content, "base64").toString("utf8"),
  );
  const fields = [
    "version",
    "version-date",
    "version-semver",
    "version-string",
  ];
  required(
    Array.isArray(versions) &&
      versions.length &&
      versions.every(
        (v) =>
          fields.some((field) => typeof v[field] === "string") &&
          /^[a-f0-9]{40}$/.test(v["git-tree"]),
      ),
    "Cannot verify the vcpkg version database.",
  );
  return versions.some((v) => fields.some((field) => v[field] === version));
}

export async function recoveryEvidence(
  { registry, name, version, slug },
  {
    probe,
    request,
    read = fetch,
    env = process.env,
    run = promisify(execFile),
  },
) {
  const exact = (manifest_version_exists) => ({ manifest_version_exists });
  switch (registry) {
    case "open-vsx":
    case "vscode-marketplace":
      return exact(await readExtension(registry, name, version, read));
    case "chrome-web-store":
      return exact(await chromeVersion(version, env, read));
    case "conan":
      return exact(await conanVersion(name, version, env, run));
    case "vcpkg":
      return exact(await portVersion(name, version, env, request));
    case "swiftpm":
    case "cmake": {
      const tag = registry === "swiftpm" ? version.replace(/^v/, "") : version;
      const base = `/repos/${slug}`;
      const refs = await request(
        `${base}/git/matching-refs/tags/${encodeURIComponent(tag)}`,
        { method: "GET" },
      );
      required(Array.isArray(refs), "Cannot verify release tags.");
      if (!refs.some((r) => r.ref === `refs/tags/${tag}`)) {
        return exact(false);
      }
      if (registry === "cmake") {
        const release = await request(
          `${base}/releases/tags/${encodeURIComponent(tag)}`,
          { method: "GET" },
        );
        required(
          release.tag_name === tag && release.published_at && !release.draft,
          "Check the exact CMake GitHub release.",
        );
      }
      return exact(true);
    }
    default:
      return probe();
  }
}
