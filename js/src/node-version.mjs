/** Minimum runtime for the CLI and its GitHub dependencies. */
export const NODE_ENGINES = ">=26.14.0";

export function supportsNode(version) {
  const [major, minor] = String(version)
    .replace(/^v/, "")
    .split(".")
    .map(Number);
  return major > 26 || (major === 26 && minor >= 14);
}

export function nodeRequirement(version) {
  return `package-registry-manager needs Node.js 26.14 or newer (found ${version})`;
}
