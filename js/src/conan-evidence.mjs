import path from "node:path";
import { lstat, readFile, realpath } from "node:fs/promises";

const safe = /^[\w.+/-]+$/;
const clean = (s) =>
  typeof s === "string" && safe.test(s) && s.length < 200 ? s : undefined;
export function localSource(root) {
  // Resolve an OS-provided alias (such as a short temp path) once. Only
  // the root may be an alias, never a script or lockfile beneath it.
  let canonicalRoot;
  return async (file) => {
    if (
      !safe.test(file) ||
      path.isAbsolute(file) ||
      file.split("/").includes("..")
    ) {
      return;
    }
    try {
      canonicalRoot ??= realpath(root);
      const name = path.resolve(await canonicalRoot, file);
      const info = await lstat(name);
      if (
        info.isFile() &&
        info.size < 524288 &&
        path.relative(name, await realpath(name)) === ""
      ) {
        return await readFile(name, "utf8");
      }
    } catch {
      /* A dynamic or absent script is not proof. */
    }
  };
}

function enabled(step) {
  return (
    step &&
    !/^(?:false|0|never\(\)|failure\(\)|cancelled\(\))$/i.test(
      String(step.if ?? "").replace(/\$\{\{|\}\}|\s/g, ""),
    )
  );
}
function statements(text) {
  return String(text)
    .replace(/\\\r?\n/g, " ")
    .split("\n")
    .flatMap((line) => {
      const command = line.replace(/\s+#.*$/, "").trim();
      if (
        !command ||
        /^(?:#|echo\b|printf\b|assert\b|test\b|false\b)/.test(command)
      ) {
        return [];
      }
      return command
        .split(/\s+&&\s+|;\s+/)
        .map((s) => s.replace(/^(?:if\s+)?(?:!\s+)?(?:exec\s+)?/, "").trim());
    });
}
const conan = /^(?:jf\s+)?["']?(?:[^\s"']*\/)?conan["']?\s+(.+)/;
function scriptName(command, dir) {
  const match =
    /^(?:(?:bash|sh|pwsh|python3?|node)\s+)?["']?(?:\.\/)?([\w./-]+\.(?:sh|bash|ps1|py|m?js))["']?(?:\s|$)/.exec(
      command,
    );
  if (
    !match ||
    /(?:^|\/)(?:tests?|fixtures?|mocks?|experiments|test[_-]|mock[_-])(?:\/|[^/]*)/i.test(
      match[1],
    )
  ) {
    return;
  }
  const file = path.posix.join(dir, match[1]);
  return file.startsWith("../") || file.startsWith("/") ? undefined : file;
}
function build(command, file) {
  const row = {
    command: command.split(/\s/)[0],
    source: file,
    profiles: { build: [], host: [] },
    settings: { build: [], host: [] },
    options: { build: [], host: [] },
  };
  const args = command.replace(/["']/g, "");
  for (const [, flag, context, value] of args.matchAll(
    /\s(--profile|-pr|--settings|-s|--options|-o)(?::(h|b|build|host))?[=\s]+([^\s]+)/g,
  )) {
    const kind =
      flag.startsWith("-p") || flag === "--profile"
        ? "profiles"
        : flag.endsWith("s") && flag !== "--options"
          ? "settings"
          : "options";
    if (/^[\w.*+:=/-]+$/.test(value) && !/password|secret|token/i.test(value)) {
      row[kind][context?.startsWith("b") ? "build" : "host"].push(value);
    }
  }
  const lock = /--lockfile[=\s]+([^\s]+)/.exec(args)?.[1];
  if (lock) {
    row.lockfile = clean(
      lock.replace(/^\$(?:cpp_dir|script_dir)/, path.posix.dirname(file)),
    );
  }
  const version = /--version[=\s]+([^\s]+)/.exec(args)?.[1];
  if (version) {
    row.version = clean(version) ?? "from-script";
  }
  return row;
}

function setting(value, env) {
  const variable = /^\$\{\{\s*(?:env|vars)\.([\w]+)\s*\}\}$/.exec(value)?.[1];
  return variable ? (env[variable] ?? `vars.${variable}`) : value;
}
function exchange(step, env, permission) {
  if (
    !/^jfrog\/setup-jfrog-cli@/i.test(step.uses) &&
    !/^jf\s+(?:eot|exchange-oidc-token)\s/m.test(step.run ?? "")
  ) {
    return;
  }
  const opts = step.with ?? {};
  const provider = setting(
    opts["oidc-provider-name"] ??
      /^jf\s+(?:eot|exchange-oidc-token)\s+([\w.-]+)\s/m.exec(step.run)?.[1] ??
      /--oidc-provider-name[= ]+([\w.-]+)/.exec(step.run)?.[1],
    env,
  );
  if (!provider) {
    return;
  }
  return {
    id: clean(step.id),
    provider: clean(provider),
    audience: clean(
      setting(
        opts["oidc-audience"] ??
          /--oidc-audience[= ]+([\w.-]+)/.exec(step.run)?.[1],
        env,
      ),
    ),
    tenant: publicUrl(setting(opts.JF_URL ?? env.JF_URL, env)),
    permission,
  };
}
function publicUrl(value) {
  if (/^vars\.[\w]+$/.test(value)) {
    return value;
  }
  try {
    const url = new URL(value);
    if (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    ) {
      return url.href.replace(/\/$/, "");
    }
  } catch {
    /* Dynamic URL. */
  }
}
function fromExchange(value, oidc, field = "oidc-token") {
  return (
    Boolean(oidc?.id) &&
    String(value).replace(/\s/g, "") ===
      `\${{steps.${oidc.id}.outputs.${field}}}`
  );
}
export async function traceJobs(doc, workflow, read) {
  const rows = [];
  for (const [job, config] of Object.entries(doc?.jobs ?? {})) {
    if (!enabled(config) || !Array.isArray(config.steps)) {
      continue;
    }
    const access = config.permissions ?? doc.permissions;
    const permission = access?.["id-token"] === "write";
    const row = {
      workflow,
      job,
      environment: clean(config.environment?.name ?? config.environment),
      scripts: [],
      audits: [],
      scanners: [],
      builds: [],
      external_recipes: [],
      cache: [],
      uploads: [],
      legacy: [],
      exchanges: [],
    };
    let oidc, remote, login;
    for (const [index, step] of config.steps.entries()) {
      if (!enabled(step)) {
        continue;
      }
      const env = { ...doc.env, ...config.env, ...step.env };
      const current = exchange(step, env, permission);
      for (const [name, value] of Object.entries(env)) {
        if (
          /^(?:CONAN_(?:PASSWORD|LOGIN_USERNAME|AUDIT_PROVIDER_TOKEN_[A-Z_0-9]+)|JF_(?:ACCESS_TOKEN|PASSWORD))$/.test(
            name,
          ) &&
          /secrets\./.test(value) &&
          !row.legacy.includes(name)
        ) {
          row.legacy.push(name);
        }
      }
      if (current) {
        current.step = index;
        oidc = current;
        row.exchanges.push(current);
      }
      if (
        /^actions\/checkout@/.test(step.uses) &&
        clean(step.with?.repository) &&
        clean(step.with?.path)
      ) {
        row.external_recipes.push({
          repository: step.with.repository,
          ref: clean(step.with.ref),
          path: step.with.path,
          recipe: clean(step.with["sparse-checkout"] ?? env.RECIPE_FOLDER),
        });
      }
      const dir =
        step["working-directory"] ??
        config.defaults?.run?.["working-directory"] ??
        doc.defaults?.run?.["working-directory"] ??
        ".";
      if (!safe.test(dir)) {
        continue;
      }
      const seen = new Set();
      const visit = async (source, file, depth) => {
        if (depth > 6 || seen.size > 32) {
          return;
        }
        for (const cmd of statements(source)) {
          const name = scriptName(cmd, dir);
          if (name && seen.size < 32 && !seen.has(name)) {
            seen.add(name);
            const body = await read(name);
            if (body) {
              row.scripts.push(name);
              await visit(body, name, depth + 1);
            }
          }
          if (/^(?:osv-scanner|trivy|grype|jf audit)\s/.test(cmd)) {
            row.scanners.push(cmd.split(" ")[0]);
          }
          const args = conan.exec(cmd)?.[1];
          if (!args) {
            continue;
          }
          if (/^(?:create|install)\s/.test(args)) {
            const info = build(args, file);
            info.step = index;
            if (info.command === "install") {
              const flags = args.replace(/["']/g, "");
              const remotes = [
                ...flags.matchAll(/\s(?:--remote|-r)[=\s]+(\S+)/g),
              ];
              const policy = [
                ...flags.matchAll(/\s(?:--build|-b)[=\s]+(\S+)/g),
              ];
              const target =
                remotes.length === 1 ? clean(remotes[0][1]) : undefined;
              info.remote = target;
              info.binary_only =
                policy.length === 1 && policy[0][1] === "never";
              if (target && remote?.name === target && login?.name === target) {
                info.url = remote.url;
                info.authentication = login.mode;
              }
            }
            if (
              info.version === "from-script" &&
              typeof env.VERSION === "string"
            ) {
              const output =
                /^\$\{\{\s*(steps\.[\w-]+\.outputs\.[\w-]+)\s*\}\}$/.exec(
                  env.VERSION,
                );
              info.version_source = output?.[1] ?? clean(env.VERSION);
            }
            row.builds.push(info);
          }
          const cache = /^cache\s+(save|restore|check-integrity)\b/.exec(args);
          if (cache) {
            row.cache.push(cache[1]);
          }
          if (/^audit\s+(?:list|scan)\s/.test(args)) {
            const selected =
              /(?:^|\s)(?:--provider|-p)[=\s]+([^\s]+)/
                .exec(args)?.[1]
                ?.replace(/["']/g, "") ?? "conancenter";
            if (!/^[\w-]+$/.test(selected)) {
              continue;
            }
            const provider = selected.replaceAll("-", "_").toUpperCase();
            const key = `CONAN_AUDIT_PROVIDER_TOKEN_${provider}`;
            const value = env[key];
            const runtime = fromExchange(value, oidc);
            const mode = runtime
              ? provider === "CONANCENTER"
                ? "invalid-public-exchange"
                : "oidc"
              : value && /steps\.|ACTIONS_ID_TOKEN/.test(value)
                ? "unverified-runtime"
                : "token";
            row.audits.push({
              provider,
              selected,
              mode,
              step: index,
              source: file,
              exchange: runtime ? oidc : undefined,
              scope: /--sbom/.test(args)
                ? "sbom"
                : /--lockfile/.test(args)
                  ? "runtime"
                  : "graph",
            });
          }
          const add = /^remote\s+add\s+([\w.-]+)\s+["']?([^\s"']+)/.exec(args);
          if (add) {
            const url = add[2].replace(
              /^\$\{?(\w+)\}?$/,
              (_, key) => setting(env[key], env) ?? "",
            );
            remote = { name: add[1], url: publicUrl(url) };
          }
          const auth = /^remote\s+(?:login|auth)\s+([\w.-]+)/.exec(args);
          if (auth) {
            const keys = ["CONAN_LOGIN_USERNAME", "CONAN_PASSWORD"];
            const legacy = keys.filter(
              (k) => String(env[k]).replace(/\s/g, "") === `\${{secrets.${k}}}`,
            );

            const runtime =
              fromExchange(env.CONAN_PASSWORD, oidc) &&
              fromExchange(env.CONAN_LOGIN_USERNAME, oidc, "oidc-user");
            login = {
              name: auth[1],
              mode: runtime
                ? "oidc"
                : legacy.length === 2
                  ? "token"
                  : "unknown",
              exchange: runtime ? oidc : undefined,
            };
          }
          if (/^upload\s/.test(args) && !args.includes("--dry-run")) {
            const target = /(?:^|\s)(?:--remote|-r)[=\s]+["']?([\w.-]+)/.exec(
              args,
            )?.[1];
            row.uploads.push({
              source: file,
              step: index,
              remote: target,
              url: remote && remote.name === target ? remote.url : undefined,
              auth: target && login?.name === target ? login : undefined,
            });
          }
        }
      };
      await visit(step.run ?? "", `.github/workflows/${workflow}`, 0);
    }
    if (
      row.audits.length ||
      row.cache.length ||
      row.uploads.length ||
      row.builds.length ||
      row.exchanges.length ||
      row.scanners.length ||
      row.legacy.length
    ) {
      rows.push(row);
    }
  }
  return rows;
}
