import { verifyNavigation } from "./npm-delivery.mjs";
import { connectAutomation } from "./automation.mjs";
import { detachedRunner, openInUserBrowser } from "./browser.mjs";
import { detectDefaultBrowser, openWithCommand } from "./default-browser.mjs";
import {
  identityProviderDomains,
  launchBrowser,
  signInDomains,
} from "./sign-in-import.mjs";
const PREFILLED_FORMS = new Set([
  "configure-trusted-publisher",
  "create-pending-publisher",
]);

export class SetupBrowserSession {
  async browser(step) {
    if (step.confirm && !this.options.yes) {
      console.log(`  ${step.description}`);
      const answer = await this.prompt(`${step.title}? [y/N] `);
      if (!/^(?:y|yes)$/i.test(answer)) {
        throw new Error(
          "the one-time first-publish token was declined; nothing was published",
        );
      }
    }
    // Only a form the tool fills needs the automated profile.
    const fill = PREFILLED_FORMS.has(step.id) && this.plan.trusted_publisher;
    await this.open(step.url, Boolean(fill));
    if (fill && this.automation) {
      await this.prefill(step.id === "create-pending-publisher");
      return;
    }
    await this.submitPrefilledSignIn({ formGraceMs: 3_000 });
    await this.prompt("Finish this step in the browser, then press Enter...");
    if (step.id === "create-pending-publisher") {
      this.conditions.delete("trust-missing");
    }
  }

  async prefill(pending = this.plan.mode !== "attach") {
    const { fillPublisherForm } = await import("./publisher-form.mjs");
    await fillPublisherForm(this, pending);
  }

  /**
   * Reuses a sign-in the person already completed in their own browser for a
   * registry that delegates to an identity provider, such as Docker Hub's
   * "Continue with GitHub". This runs before the form is submitted so the
   * provider sees the existing session instead of asking for a password or
   * passkey in the automated profile.
   */
  async importIdentityProviderCookies() {
    if (
      this.options.importIdentityProviderCookies === false ||
      this.importedIdentityProviderCookies ||
      identityProviderDomains(this.plan.registry).length === 0 ||
      typeof this.automation?.addCookies !== "function"
    ) {
      return undefined;
    }
    const { importSignInCookies } = await import("./sign-in-import.mjs");
    const source =
      this.options.signInCookieSource ??
      (process.platform === "darwin" ? { browser: "safari" } : undefined);
    if (!source) {
      return undefined;
    }
    try {
      const result = await importSignInCookies(
        this.automation,
        this.plan.registry,
        {
          source,
          route: this.options.signInRoute,
          ...this.options.importSignInOptions,
          warn: (message) => console.error(`warning: ${message}`),
        },
      );
      if (result.imported > 0) {
        this.importedIdentityProviderCookies = true;
        console.error(
          `  Imported ${result.imported} ${result.domains.join(" / ")} sign-in cookies from ${result.source.browser}.`,
        );
      }
      return result;
    } catch (error) {
      if (error.selection) {
        throw error;
      }
      console.error(
        `warning: could not import identity-provider cookies: ${error.message}`,
      );
      return undefined;
    }
  }

  /** Submit a login form the browser prefilled, without reading its values. */
  async submitPrefilledSignIn(options = {}) {
    if (!this.automation) {
      return undefined;
    }
    if (this.options.signInCookieSource) {
      await this.importIdentityProviderCookies();
    }
    const { nativeCapabilities } = await import("./native-capabilities.mjs");
    await nativeCapabilities(this, [
      ...new Set([
        ...signInDomains(this.plan.registry, this.options.signInRoute),
        ...identityProviderDomains(this.plan.registry),
      ]),
    ]);
    const { browserApplication, submitPrefilledSignIn } =
      await import("./publisher-form.mjs");
    return submitPrefilledSignIn(this.automation, {
      registry: this.plan.registry,
      route: this.options.signInRoute,
      state: (this.signInState ??= {}),
      app: browserApplication(this.options.browserOptions?.channel),
      pid: this.automation.pid?.(),
      log: this.options.log ?? console.error,
      ...options,
    });
  }

  /**
   * Closes the tab a failed sign-in attempt used, so expired links do not
   * leave one npm tab behind per retry.
   */
  async closeSignInPage() {
    const page = this.automation;
    if (!page) {
      return false;
    }
    try {
      if (typeof page.closePage === "function") {
        await page.closePage();
        return true;
      }
      if (typeof page.close === "function") {
        await page.close();
        this.automation = null;
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  /** Blocks until macOS is unlocked, then refocuses the automated browser. */
  async waitForScreenUnlock(options = {}) {
    const { waitForScreenUnlock } = await import("./session-lock.mjs");
    return waitForScreenUnlock({
      focus:
        this.plan.registry === "npm" || this.options.publisherAudit
          ? undefined
          : () => this.activateBrowser(),
      log: this.options.log ?? console.error,
      ...options,
    });
  }

  /** Brings the automated browser to the front after the screen unlocks. */
  async activateBrowser() {
    if (!this.automation) {
      return false;
    }
    const [{ browserApplication }, { focusApplication }] = await Promise.all([
      import("./publisher-form.mjs"),
      import("./session-lock.mjs"),
    ]);
    return focusApplication({
      app: browserApplication(this.options.browserOptions?.channel),
      pid: this.automation.pid?.(),
    });
  }

  async open(url, automate = false, { reuse = false, approval = false } = {}) {
    if (this.options.noBrowser) {
      console.log(`Open ${url}`);
      return;
    }
    if (!automate && this.options.browser !== "automated") {
      const app = this.options.openWith;
      console.error(
        `Opening browser page in ${app ?? this.defaultBrowserLabel()}`,
      );
      try {
        if (app) {
          const { program, args } = openWithCommand(url, app);
          await detachedRunner()(program, args);
        } else {
          await openInUserBrowser(url);
        }
      } catch {
        if (approval) {
          throw new Error("opener failed");
        }
        console.error(
          `warning: could not open ${app ?? "your default browser"}`,
        );
      }
      return;
    }
    const page = await this.visiblePage(url);
    try {
      if (this.options.publisherAudit || this.plan.registry === "npm") {
        if (!reuse) {
          await page.selectOrigin?.(url);
        }
      }
      const response = await page.goto(url);
      if (approval) {
        await verifyNavigation(page, url, response);
      }
    } catch (error) {
      // A browser closed during navigation must not swallow the link.
      if (approval || !this.automation?.closed?.()) {
        throw error;
      }
      await this.automation.close().catch(() => {});
      this.automation = null;
      await (await this.visiblePage(url)).goto(url);
    }
  }

  /**
   * The automated page, launched once. The crates.io sign-in step offers
   * `--browser-import default|auto` itself, once it knows a sign-in is missing.
   */
  async automatedPage(
    browser = this.options.browserOptions,
    quiet = false,
    headless = false,
    startUrl,
  ) {
    quiet ||= this.options.quietBrowser;
    await this.waitForScreenUnlock();
    if (this.automation?.closed?.()) {
      await this.automation.close().catch(() => {});
      this.automation = null;
    }
    if (!this.automation) {
      const domains = this.options.domains ?? signInDomains(this.plan.registry);
      this.automation = await (
        this.options.connectAutomation ?? connectAutomation
      )({
        browser: await launchBrowser(browser, domains, {
          deferred: ["crates-io", "nuget"].includes(this.plan.registry),
          verbose: quiet ? false : this.options.verbose,
          ...this.options.importDiscovery,
        }),
        headless,
        // Registry setup must never clean up unrelated restored tabs.
        passive: true,
        startUrl,
        profile: this.options.browserProfile,
        verbose: quiet ? false : this.options.verbose,
        domains,
      });
      this.ensureCleanupRegistered();
    }
    return this.automation;
  }

  /** Bring authentication and approval work into a visible browser. */
  async visiblePage(startUrl) {
    if (this.automation?.closed?.()) {
      await this.automation.close().catch(() => {});
      this.automation = null;
    }
    if (this.automation?.headless) {
      await this.automation.close();
      this.automation = null;
    }
    return this.automatedPage(undefined, false, false, startUrl);
  }

  /** Relaunches the automated browser with other options, such as an import. */
  async reconnect(browser) {
    await this.automation?.close();
    this.automation = null;
    return this.automatedPage(browser);
  }

  /**
   * Names the default browser once per run, so maintainers know where to look.
   * Runs before npm starts: links are opened from a synchronous output callback.
   */
  async detectDefaultBrowser() {
    const { noBrowser, browser, openWith, verbose } = this.options;
    if (noBrowser || openWith || browser === "automated") {
      return;
    }
    this.browserName ??= (await detectDefaultBrowser({ verbose })) ?? "";
  }

  defaultBrowserLabel() {
    return this.browserName
      ? `${this.browserName}, your default browser`
      : "your default browser";
  }
}
