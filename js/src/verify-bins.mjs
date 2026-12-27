import { realpath, readFile } from "node:fs/promises";
import path from "node:path";
import { stdout } from "node:process";
import { exec } from "./exec.mjs";
import { binEntries, readManifest } from "./pack-review.mjs";

/** Smoke-test every executable from the installed tarball. */
export async function verifyBins(cwd, destination, name, verbose) {
  const source = await readManifest(path.join(cwd, "package.json"));
  const prefix = path.join(destination, "install");
  const root = path.join(prefix, "node_modules", ...name.split("/"));
  // npm extracts the tarball's package/package.json unchanged.
  const packed = await readManifest(path.join(root, "package.json"));
  if (
    packed.name !== name ||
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
    // Windows links bins as .cmd shims, which cannot run without a shell.
    const command =
      process.platform === "win32"
        ? { program: "node", args: [path.join(root, file), "--version"] }
        : {
            program: path.join(prefix, "node_modules", ".bin", name),
            args: ["--version"],
          };
    if (verbose) {
      console.error(
        `+ (cd ${prefix} && ${[command.program, ...command.args].join(" ")})`,
      );
    }
    const run = () =>
      exec(command.program, command.args, {
        cwd: prefix,
        capture: true,
        mirror: verbose,
        stdin: "ignore",
      });
    let result = await run();
    if (
      result.code !== 0 &&
      /(?:unexpected|unknown|unsupported|unrecognized|invalid) (?:argument|option|flag)[^\n]*--version/i.test(
        `${result.stdout}\n${result.stderr}`,
      )
    ) {
      command.args[command.args.length - 1] = "--help";
      result = await run();
    }
    if (result.code !== 0) {
      if (!verbose) {
        stdout.write(String(result.stdout ?? ""));
        process.stderr.write(String(result.stderr ?? ""));
      }
      throw new Error(
        `bin ${name} (${file}) exited with status ${result.code} when run with ${command.args.at(-1)} from the installed tarball`,
      );
    }
    // A bin whose entry point never runs exits 0 without output.
    const output =
      String(result.stdout ?? "").trim() || String(result.stderr ?? "").trim();
    if (!output) {
      throw new Error(
        `bin ${name} (${file}) printed nothing when run with ${command.args.at(-1)} from the installed tarball; make sure it runs when started through the node_modules/.bin symlink`,
      );
    }
    console.log(`  ${name} ${command.args.at(-1)}: ${output.split("\n")[0]}`);
  }
}
