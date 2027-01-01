import { launchChannels } from "./browser-catalogue.mjs";
import { importSources } from "./sign-in-import.mjs";

export const HELP = `Usage: package-registry-manager-js [global options] <command>

Commands:
  inspect                         Discover supported package manifests
  plan [--registry <registry>]    Print ordered setup plans
  setup --registry <registry>     Bootstrap or attach trusted publishing
  setup --all                     Set up every publishable package in one session
  status                          Show live release jobs and registry versions
  status --capabilities           Show the provider and evidence for each step
  setup --onboard                 Check the selected registry account (--register, --account REFERENCE)
  setup --audit-provider NAME     Verify or provision Conan Audit (--register, --recover-audit, --replace-audit)
  setup --jfrog                   Compare an operator-owned PRM_JFROG_PLAN and reconcile trust with --execute --yes
  setup --publish-conan           Test and publish a recipe (--conan-remote NAME, --configure-conan, --conan-contribution BRANCH)
                                  Provider changes require --registry NAME --execute --yes
  status --ci-health              Include independent default branch checks
  status --verify-release         Verify targeted NuGet logs, tags and downloads

Global options:
  -h, --help                      Print this help
  -V, --version                   Print the version
  --repository <path>             Inspect a checkout, repeat for setup --all
  --verify-publishers             Verify npm, crates.io, PyPI and NuGet settings using the browser
  --keep-browser-open             Leave dedicated Chromium running for reuse
  --org <org> | --user <login>      Scan repositories through gh-manager
  --scan-checkpoint <directory>     Persist and resume completed account inspections
  --secret-name <template>         Secret name; supports {REGISTRY}, {REPO}, {ORG}
  --rotate-token <secret>          Explicitly replace a legacy crates.io token
  --migrate                       Convert jobs to OIDC with token fallback, then verify releases
  --delete-token-secrets          Opt in to verified unused token and expiry cleanup
  --token-expiry-days <N>          Read browser token inventory in account scans
  --format <text|json>            Output format (default: text)
  --offline                       Use local evidence only for status
  --verbose                       Print command details and output, and
                                  list the manifests inspection skipped

Plan and setup options:
  --publisher-only                Reconcile only the selected NuGet policy and NUGET_USER
  --recover-release <version>     Reconcile setup and verify a new release from the current head
  --allow-release-push <sha>      Authorize one empty commit on that exact default-branch head
  --verify-release                Also watch the release workflow and confirm
                                  that the next version has provenance
  --workflow <file>               Trusted-publisher workflow file in
                                  .github/workflows, when detection finds
                                  several or the wrong one
  --add-publish-job                Propose missing publishing jobs in a draft PR;
                                  --workflow chooses its target file
  --environment <name>            GitHub environment of the trusted publisher
  --ref <branch|pr>               Bootstrap a pushed branch or PR head before merge
  --package <name>                Plan only this package, or select it for
                                  setup when a registry has several

Status options:
  --run <id>                      Read this release run instead of the newest
  --wait                          Poll until the release run finishes
  --interval-ms <N>               Poll interval for --wait (default: 5000)
  --timeout-ms <N>                Wait limit for --wait (default: 1800000)
  --require-ready                 Exit nonzero unless publishers are verified
  --require-published             Exit nonzero unless every version is on its
                                  registry
  --no-release                    Skip GitHub release-run lookups

Setup options:
  --dry-run                       Print the flow without running it (default)
  --execute                       Run the flow and open a visible browser
  --yes                           Confirm publishing, secret changes, and
                                  form submission in advance; Docker Hub
                                  tokens are generated and old managed tokens
                                  revoked automatically
  --no-browser                    Print the setup URL instead
  --open-with <app>               Open sign-in and approval pages in this
                                  application instead of the default browser,
                                  such as "Google Chrome" (macOS) or firefox
  --container-path auto|local|web|oidc  Container publishing route (default: auto)
  --container-tag TAG              Image tag (default: manifest version or latest)
  --container-context DIR          Build context relative to repository (workflow context or .)
  --container-latest               Also push :latest (explicit opt-in)
  --manual                        Keep legacy registry setup; crates.io: create, use, and revoke the
                                  first-publish token by hand instead of
                                  through the crates.io API
  --sign-out                      Sign out at the end of setup: npm logout
                                  for the npm session this run signed in, and
                                  removal of the crates.io sign-in it brought
                                  into the automated profile. Without it the
                                  next run reuses both sessions; npm ends its
                                  session token after two hours
  --browser <default|automated>   Open sign-in and approval pages in your
                                  default browser, or in the automated profile;
                                  npm reuses the automated profile
  --browser-channel <channel>     Installed browser channel (default: chrome):
                                  ${launchChannels().join(", ")}
  --browser-executable <path>     Installed browser executable to launch
                                  instead of the channel's
  --browser-profile <path>        Dedicated automation profile, used to fill
                                  forms (default: per-user state directory)
  --browser-import <browser>[:<profile>]|default|auto
                                  Copy data from your installed browser profile:
                                  ${importSources().join(", ")}
                                  into the automated profile; default takes the
                                  system default browser, auto discovers
                                  registry cookies and pauses for ambiguity
  --browser-import-scope <full|domains>
                                  Import the whole profile, or only the
                                  registry's sign-in cookies (default: full
                                  for a named browser, domains otherwise)
  --browser-attach <mode>         Fill forms in your own browser instead:
                                  snapshot[:<profile>] launches a temporary
                                  copy of your profile, extension drives your
                                  running browser through the Browser
                                  Commander extension
  --browser-pref <key=value>      Browser preference for the automated
                                  profile, such as intl.accept_languages=en;
                                  may be repeated
  --browser-restriction <name>    Launch restriction or preset, such as
                                  no-extensions; may be repeated
`;
