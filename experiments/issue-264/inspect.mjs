import { readFileSync, readdirSync } from "node:fs";
import { detectPublisher } from "../../js/src/publishers.mjs";
const root = process.argv[2],
  directory = root + "/.github/workflows/";
const workflows = readdirSync(directory).map((name) => ({
  name,
  contents: readFileSync(directory + name, "utf8"),
}));
for (const registry of process.argv.slice(3)) {
  console.log(registry, await detectPublisher(root, workflows, registry));
}
