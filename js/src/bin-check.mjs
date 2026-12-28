import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

// Shared with the Rust bootstrap. Never import a package to inspect it.
function checkBin(target, bin, file, name, prefix) {
  const text = readFileSync(target, "utf8");
  if (!/^#![^\n]*\bnode(?:\s|$)/.test(text)) {
    throw new Error(`Invalid Node shebang for bin ${bin}`);
  }
  const run = (args) =>
    spawnSync(process.execPath, args, {
      cwd: prefix,
      env: {
        HOME: prefix,
        USERPROFILE: prefix,
        PATH: dirname(process.execPath),
      },
      encoding: "utf8",
      timeout: 10000,
      killSignal: "SIGKILL",
      maxBuffer: 65536,
    });
  const syntax = run(["--check", target]);
  if (syntax.status !== 0) {
    throw new Error(`Invalid syntax for bin ${bin}`);
  }
  const require = createRequire(target);
  for (const [, kind, specifier] of text.matchAll(
    /(?:^|[;\s=])(require\s*\(|import\s*\(?|from)\s*["']([^"'\n]+)["']/gm,
  )) {
    try {
      if (kind.startsWith("require")) {
        require.resolve(specifier);
      } else {
        const url = import.meta.resolve(specifier, pathToFileURL(target));
        if (url.startsWith("file:") && !statSync(fileURLToPath(url)).isFile()) {
          throw new Error();
        }
      }
    } catch {
      throw new Error(`Broken import in bin ${bin}: ${specifier}`);
    }
  }
  const flag = ["--help", "--version"].find(
    (f) => process.env.PRM_REVIEWED_BIN_SMOKE === `${name}:${bin}:${f}`,
  );
  if (!flag) {
    return `  ${bin}: static checks passed, CLI interface unverified`;
  }
  const result = run([target, flag]);
  if (result.error) {
    throw new Error(`Smoke test for ${bin} failed or timed out`);
  }
  if (result.status !== 0) {
    throw new Error(
      `bin ${bin} (${file}) exited with status ${result.status} when run with ${flag} from the installed tarball`,
    );
  }
  const output = result.stdout.trim() || result.stderr.trim();
  if (!output) {
    throw new Error(
      `bin ${bin} (${file}) printed nothing when run with ${flag} from the installed tarball`,
    );
  }
  return `  ${bin} ${flag}: ${output.split("\n")[0]}`;
}
console.log(checkBin(...process.argv.slice(1)));
