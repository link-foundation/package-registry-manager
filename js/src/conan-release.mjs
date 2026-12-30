import path from "node:path";
import { realpath } from "node:fs/promises";
import { invoke } from "./conan-runtime.mjs";

export function matrix(release) {
  if (!release) {
    return [{ name: "default", args: [] }];
  }
  const { profiles, lockfile } = release;
  if (
    !Array.isArray(profiles) ||
    !profiles.length ||
    profiles.length > 32 ||
    !lockfile
  ) {
    throw new Error("invalid-release");
  }
  const names = new Set();
  const file = (value) => {
    if (
      typeof value !== "string" ||
      !/^[\w./-]+$/.test(value) ||
      path.isAbsolute(value) ||
      value.split("/").includes("..")
    ) {
      throw new Error("invalid-release");
    }
    return value;
  };
  return profiles.map(
    ({ name, build, host, os, arch, settings = [], options = [] }) => {
      if (
        ![name, os, arch].every(
          (v) => typeof v === "string" && /^[\w.-]+$/.test(v),
        ) ||
        names.has(name)
      ) {
        throw new Error("invalid-release");
      }
      names.add(name);
      const args = ["-s:h", `os=${os}`, "-s:h", `arch=${arch}`];
      for (const [flag, values] of [
        ["-s", settings],
        ["-o", options],
      ]) {
        for (const v of values) {
          if (
            !/^[hb]:(?:[\w.*+-]+\/[\w.*+-]+:)?[\w.*:+-]+=[\w.+-]+$/.test(v) ||
            /^h:(?:os|arch)=/.test(v) ||
            /token|secret|password/i.test(v)
          ) {
            throw new Error("invalid-release");
          }
          args.push(`${flag}:${v[0]}`, v.slice(2));
        }
      }
      return {
        name,
        os,
        arch,
        host: file(host),
        build: file(build),
        lockfile: file(lockfile),
        args,
      };
    },
  );
}

export async function resolveRelease(input, release) {
  if (!release) {
    return input;
  }
  const profiles = matrix(release);
  const { root } = input;
  const inside = async (relative) => {
    const file = await realpath(path.resolve(root, relative));
    if (!file.startsWith((await realpath(root)) + path.sep)) {
      throw new Error("invalid-release");
    }
    return file;
  };
  for (const p of profiles) {
    p.args.push(
      `--lockfile=${await inside(p.lockfile)}`,
      `-pr:b=${await inside(p.build)}`,
      `-pr:h=${await inside(p.host)}`,
    );
  }
  let { packages } = input;
  if (release.external) {
    const { repository, sha, checkout, recipe, name, version } =
      release.external;
    if (
      !/^[\w.-]+\/[\w.-]+$/.test(repository) ||
      !/^[a-f0-9]{40}$/.test(sha) ||
      !recipe.endsWith("/conanfile.py")
    ) {
      throw new Error("invalid-release");
    }
    const cwd = await inside(checkout);
    const git = async (...args) => (await invoke("git", args, { cwd })).trim();
    const url = (await git("remote", "get-url", "origin")).replace(
      /\.git$/,
      "",
    );
    const manifest = await inside(path.join(checkout, recipe));
    if (
      !manifest.startsWith(cwd + path.sep) ||
      ![
        `https://github.com/${repository}`,
        `git@github.com:${repository}`,
      ].includes(url) ||
      (await git("rev-parse", "HEAD")) !== sha ||
      (await git("status", "--porcelain", "--ignored")) ||
      !(await git("ls-files", "--error-unmatch", recipe))
    ) {
      throw new Error("unverified-checkout");
    }
    packages = [{ registry: "conan", manifest, name, version }];
  }
  return { ...input, packages, profiles, buildInfo: release.buildInfo };
}

export function checkedTarget(graph, ref, profile, binary) {
  const target = binary(graph, ref);
  if (!target || !profile.os) {
    return target;
  }
  const node = Object.values(graph.graph.nodes).find(
    (n) => n.ref?.split("#")[0] === ref && n.package_id === target.id,
  );
  return node?.settings?.os === profile.os &&
    node.settings.arch === profile.arch
    ? target
    : null;
}

export async function publishMatrix(
  input,
  io,
  remote,
  pkg,
  ref,
  binary,
  presence,
) {
  const profiles = input.profiles ?? matrix();
  const results = [];
  const blocked = (reason, detail = {}) => ({
    status: "blocked",
    reason,
    profiles: results,
    ...detail,
  });
  const builds = [];
  // Validate the entire matrix and check for conflicts before the first write.
  for (const profile of profiles) {
    const target = checkedTarget(
      await io.create(pkg, profile),
      ref,
      profile,
      binary,
    );
    if (!target) {
      return blocked("unverified-build", { profile: profile.name });
    }
    if (
      builds.some(
        (b) =>
          b.target.revision !== target.revision ||
          (b.target.id === target.id && b.target.prev !== target.prev),
      )
    ) {
      return blocked("revision-conflict");
    }
    const check = async () =>
      presence(await io.list(remote, ref), remote.name, target);
    const before = await check();
    if (before !== "present") {
      if (!["missing", "missing-binary"].includes(before)) {
        return blocked(before);
      }
      const permission = await io.permission(remote, target);
      if (permission !== "verified") {
        return blocked(permission, {
          action:
            "Confirm deploy access to the recipe and binary on the local target with its owner.",
        });
      }
    }
    builds.push({ profile, target, check, before });
  }
  const ci = await io.reconcile(
    pkg,
    remote,
    builds.map((b) => b.target),
  );
  if (ci.status === "blocked") {
    return blocked("ci-configuration", { ci });
  }
  for (const { profile, target, check, before } of builds) {
    const latest = await check();
    if (latest !== "present") {
      if (
        latest !== before &&
        !(before === "missing" && latest === "missing-binary")
      ) {
        return blocked("remote-changed");
      }
      try {
        await io.upload(remote, target);
      } catch {
        if ((await check()) !== "present") {
          return blocked("upload-interrupted", {
            resume:
              "Repeat with the same locked profiles to upload only missing revisions.",
          });
        }
      }
      if ((await check()) !== "present") {
        return blocked("upload-unverified");
      }
    }
    const consumer = checkedTarget(
      await io.install(remote, target, profile),
      ref,
      profile,
      binary,
    );
    if (consumer?.pattern !== target.pattern) {
      return blocked("install-unverified", { profile: profile.name });
    }
    results.push({
      name: profile.name,
      os: profile.os,
      arch: profile.arch,
      target,
      previous: before,
      consumer: "verified",
    });
  }
  const build_info = input.buildInfo
    ? await io.buildInfo(remote, input.buildInfo, results)
    : "not-requested";
  return {
    status: ci.status === "verified" ? "verified" : "local-verified",
    automation: ci.status === "verified" ? "verified" : "unverified",
    identity: "verified",
    deploy: "verified",
    channel: remote.channel,
    remote: remote.name,
    profiles: results,
    target: results[0].target,
    previous: results[0].previous,
    ci,
    consumer: "verified",
    build_info,
  };
}

// The input lock pins dependencies only. Conan adds the built recipe's exact
// revision to the output lock. Use it for the clean install without enabling
// --lockfile-partial or modifying the operator's lockfile.
export function profileArguments(profile, home) {
  const args = profile?.args ?? [];
  if (!profile?.lockfile || !home) {
    return { create: args, install: args };
  }
  const lock = path.join(home, `consumer-${profile.name}.lock`);
  return {
    create: [...args, `--lockfile-out=${lock}`],
    install: args.map((arg) =>
      arg.startsWith("--lockfile=") ? `--lockfile=${lock}` : arg,
    ),
  };
}
