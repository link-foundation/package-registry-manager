/* global Application */
/* exported run */
// JavaScript for Automation. Only inspect native dialogs, never web content.
// A missing Accessibility grant must never cause an application activation.
// eslint-disable-next-line no-unused-vars
function run() {
  const system = Application("System Events");
  const hosts =
    /^(?:LocalAuthenticationRemoteService|SecurityAgent|AuthenticationServicesAgent|Google Chrome.*|Chromium|Brave Browser|Microsoft Edge|Vivaldi|Firefox)$/;
  for (const name of system.applicationProcesses
    .name()
    .filter((n) => hosts.test(n))) {
    const host = system.applicationProcesses.byName(name);
    for (const window of host.windows()) {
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
          !/\bnpmjs\.com\b/i.test(label) ||
          !/touch id|passkey|security key/i.test(label)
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
