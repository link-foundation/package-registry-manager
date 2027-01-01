/* global Application */
/* exported run */
// JavaScript for Automation. Only inspect native dialogs, never web content.
// A missing Accessibility grant must never cause an application activation.
// eslint-disable-next-line no-unused-vars
function run() {
  const system = Application("System Events");
  const hosts =
    /^(?:LocalAuthenticationRemoteService|SecurityAgent|AuthenticationServicesAgent|Google Chrome.*|Chromium|Brave Browser|Microsoft Edge|Vivaldi|Firefox)$/;
  const processes = system.applicationProcesses;
  const names = processes.name();
  for (let index = 0; index < names.length; index++) {
    const name = names[index];
    if (!hosts.test(name)) {
      continue;
    }
    // The dedicated profile may be a second process with the same name.
    const host = processes[index];
    let windows;
    try {
      windows = host.windows();
    } catch {
      continue;
    }
    for (const window of windows) {
      const dialogs = window.sheets();
      if (
        /^AX(?:Dialog|SystemDialog)$/.test(window.subrole()) ||
        /Service|Agent/.test(name)
      ) {
        dialogs.push(window);
      }
      for (const dialog of dialogs) {
        const label = [
          dialog.name(),
          ...dialog.staticTexts.value(),
          ...dialog
            .groups()
            .map((group) => group.staticTexts.value().join(" ")),
        ].join(" ");
        if (
          !/(?:^|[^a-z0-9.-])(?:www\.)?npmjs\.com(?![a-z0-9.-])/i.test(label) ||
          !/touch id|passkey|security key|sicherheitsschlüssel|clé de sécurité|llave de seguridad|セキュリティ キー|ключ безопасности|安全密钥/i.test(
            label,
          )
        ) {
          continue;
        }
        if (host.frontmost() && window.attributes.byName("AXMain").value()) {
          return "visible";
        }
        window.actions.byName("AXRaise").perform();
        host.frontmost = true;
        return "raised";
      }
    }
  }
  return "absent";
}
