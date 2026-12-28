import { realpath, readFile } from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { binEntries, readManifest } from "./pack-review.mjs";

/** Statically check each executable from the installed tarball. */
export async function verifyBins(cwd, destination, name, verbose) {
  const source = await readManifest(path.join(cwd, "package.json"));
  const prefix = path.join(destination, "install");
  const root = path.join(prefix, "node_modules", ...name.split("/"));
  // npm extracts the tarball's package/package.json unchanged.
  const packed = await readManifest(path.join(root, "package.json"));
  if (
    packed.name !== name ||
    source.name !== name ||
    packed.version !== source.version ||
    !packed.version
  ) {
    throw new Error("Installed package identity/version mismatch");
  }
  const removed = Object.keys(binEntries(source)).filter(
    (name) => !(name in binEntries(packed)),
  );
  if (removed.length > 0) {
    throw new Error(
      `the packed package.json has no bin ${removed.join(", ")}; npm removed it while packing, so correct the bin entries in package.json before the first publish`,
    );
  }
  const bins = Object.entries(binEntries(packed));
  if (bins.length === 0) {
    console.log("  The package has no bin entries.");
  }
  for (const [name, file] of bins) {
    const target = await realpath(path.join(root, file));
    const link = path.join(prefix, "node_modules", ".bin", name);
    if (
      !target.startsWith((await realpath(root)) + path.sep) ||
      binEntries(source)[name] !== file ||
      (process.platform === "win32"
        ? !(await readFile(`${link}.cmd`, "utf8"))
            .replaceAll("\\", "/")
            .includes(`../${packed.name}/${file.replace(/^\.\//, "")}`)
        : (await realpath(link)) !== target)
    ) {
      throw new Error(`Incorrect installed bin link for ${name}`);
    }
    if (verbose) {
      console.error(`Checking installed bin ${name}`);
    }
    const result = spawnSync(
      process.execPath,
      [
        "--experimental-import-meta-resolve",
        "--input-type=module",
        "--eval",
        await readFile(new URL("./bin-check.mjs", import.meta.url), "utf8"),
        "--",
        target,
        name,
        file,
        packed.name,
        prefix,
      ],
      {
        encoding: "utf8",
        env: { PRM_REVIEWED_BIN_SMOKE: process.env.PRM_REVIEWED_BIN_SMOKE },
      },
    );
    if (result.status !== 0) {
      throw new Error(result.stderr || "Bin check failed");
    }
    console.log(result.stdout.trimEnd());
  }
}
