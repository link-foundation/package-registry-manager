// A first-parent walk is deliberately narrower than a positive compare result.
// Only accept a release protocol whose authorship, patch and tag we can check.
const targets = {
  cpp: [
    "C++",
    "deploy-cpp.yml",
    "Platform.Memory.TemplateLibrary",
    "cpp/Platform.Memory/Platform.Memory.TemplateLibrary.nuspec",
  ],
  csharp: [
    "C#",
    "csharp.yml",
    "Platform.Memory",
    "csharp/Platform.Memory/Platform.Memory.csproj",
  ],
};

export async function releaseChain({
  slug,
  workflow,
  tip,
  trigger,
  pkg,
  read,
}) {
  if (tip === trigger) {
    return [];
  }
  const target = Object.keys(targets).find(
    (key) => targets[key][1] === workflow,
  );
  if (
    slug.toLowerCase() !== "linksplatform/memory" ||
    !target ||
    pkg.name !== targets[target][2] ||
    (pkg.manifest && pkg.manifest !== targets[target][3])
  ) {
    return null;
  }
  const chain = [];
  let sha = tip;
  while (sha !== trigger) {
    if (
      chain.length >= Object.keys(targets).length ||
      !/^[a-f0-9]{40}$/.test(sha)
    ) {
      return null;
    }
    const c = await read(`/repos/${slug}/commits/${sha}`);
    const [, kind, version] =
      /\n\nMemory-Release: (cpp|csharp)\/(\d+\.\d+\.\d+)$/.exec(
        c.commit?.message ?? "",
      ) ?? [];
    if (
      !kind ||
      c.sha !== sha ||
      c.parents?.length !== 1 ||
      chain.some((item) => item.target === kind) ||
      c.author?.login !== "github-actions[bot]" ||
      c.committer?.login !== "github-actions[bot]"
    ) {
      return null;
    }
    const [label, , , manifest] = targets[kind];
    const file = c.files?.find((f) => f.filename === manifest);
    const changed = file?.patch
      ?.split("\n")
      .filter((line) => line.startsWith("+"));
    // A bot-authored commit can still carry unrelated edits, including
    // changes inside the manifest. Only version and release notes may vary.
    const edits =
      file?.patch?.split("\n").filter((line) => /^[+-]/.test(line)) ?? [];
    const validEdits = ["+", "-"].every((sign) => {
      const body = edits
        .filter((line) => line.startsWith(sign))
        .map((line) => line.slice(1))
        .join("\n");
      return !body
        .replace(/<(releaseNotes|PackageReleaseNotes)>[^<]*<\/\1>/gi, "")
        .replace(/<(version|VersionPrefix)>\d+\.\d+\.\d+<\/\1>/gi, "")
        .trim();
    });
    const versions = changed
      ?.map(
        (line) =>
          /^\+\s*<(version|VersionPrefix)>([^<]+)<\/\1>\s*$/i.exec(line)?.[2],
      )
      .filter(Boolean);
    if (
      c.commit.message !==
        `Release ${label} ${version}\n\nMemory-Release: ${kind}/${version}` ||
      !validEdits ||
      versions?.length !== 1 ||
      versions[0] !== version ||
      file.status !== "modified" ||
      c.files.some(
        (f) =>
          f !== file &&
          !(f.filename === "CHANGELOG.md" && f.status === "modified") &&
          !(
            f.status === "removed" &&
            /^changelog\.d\/[\w.-]+\.md$/.test(f.filename) &&
            f.filename.includes(`.${kind}.`)
          ),
      )
    ) {
      return null;
    }
    const tag = `${kind}_${version}`;
    const ref = await read(`/repos/${slug}/git/ref/tags/${tag}`);
    if (ref?.object?.type !== "commit" || ref.object.sha !== sha) {
      return null;
    }
    chain.push({ sha, target: kind, tag, version });
    sha = c.parents[0].sha;
  }
  return chain.some(
    (item) =>
      item.target === target &&
      item.version === (pkg.expected_version ?? pkg.version),
  )
    ? chain.reverse()
    : null;
}

export function cachedRead(cache, key, load) {
  if (!cache.has(key)) {
    cache.set(key, Promise.resolve().then(load));
  }
  return cache.get(key);
}

export function uploadMethods(source, pkg, job) {
  if (
    typeof source !== "string" ||
    /already exists|Conflict|skipping duplicate|login failed/i.test(source)
  ) {
    return [];
  }
  const expected = pkg.expected_version ?? pkg.version;
  const methods = [];
  const accepted = (version, selected_method) => ({
    job: job.name,
    package_id: pkg.name,
    version,
    publication: "accepted",
    selected_method,
  });
  const pushes = source.match(/Pushing .*?\.nupkg/gi) ?? [];
  if (pushes.length > 1) {
    return [];
  }
  if (
    expected &&
    pushes.length === 1 &&
    /Run NuGet\/login@/i.test(source) &&
    /dotnet nuget push/i.test(source) &&
    /Your package was pushed\./i.test(source) &&
    ["api.nuget.org/", "www.nuget.org/"].some((host) =>
      source
        .toLowerCase()
        .includes(
          `pushing ${pkg.name}.${expected}.nupkg to 'https://${host}`.toLowerCase(),
        ),
    )
  ) {
    methods.push(accepted(expected, "trusted-publishing"));
  }
  for (const line of source.split("\n")) {
    const start = line.indexOf("{");
    if (start < 0) {
      continue;
    }
    try {
      const e = JSON.parse(line.slice(start));
      if (
        ["trusted-publishing", "token-fallback"].includes(e.selected_method) &&
        e.publication === "accepted" &&
        (!expected || expected === e.version) &&
        e.package_id?.toLowerCase() === pkg.name.toLowerCase() &&
        /^[0-9][0-9a-z.+-]*$/i.test(e.version ?? "")
      ) {
        methods.push(accepted(e.version, e.selected_method));
      }
    } catch {
      /* Other log lines are not evidence. */
    }
  }
  return methods;
}
