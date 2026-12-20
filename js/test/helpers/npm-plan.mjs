import { inspectRepository } from "../../src/discovery.mjs";
import { buildPlans } from "../../src/plan.mjs";

export async function planForRepository(repository, state, options) {
  const inspection = await inspectRepository(repository);
  Object.assign(
    inspection.packages.find((item) => item.name === "pipeline-app"),
    state,
  );
  return buildPlans(inspection, ["npm"], options).find(
    (plan) => plan.package.name === "pipeline-app",
  );
}
