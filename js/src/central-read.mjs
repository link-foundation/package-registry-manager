import centralPage from "./central-page.mjs";

/** Retry only reads. Navigation can destroy the JavaScript context mid-fetch. */
export async function readCentralPage(page, expected, action = "read") {
  if (!["read", "tokens"].includes(action)) {
    throw new Error("Expected a Central read");
  }
  const script = `(${centralPage})(${JSON.stringify(expected)},${JSON.stringify(action)})`;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const state = await page.evaluate(script);
      if (state.status !== "transition") {
        return state;
      }
    } catch (error) {
      if (
        !/execution context|navigation|document unloaded|timed? ?out/i.test(
          error.message,
        )
      ) {
        break;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return { status: "transport-unknown", reason: "Central page did not settle" };
}
