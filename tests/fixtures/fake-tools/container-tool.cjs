// Deterministic Docker/credential-helper process for both CLI implementations.
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const helper = path.basename(__filename).startsWith("docker-credential-");
const digest = `sha256:${"a".repeat(64)}`;
fs.appendFileSync(
  process.env.FAKE_STATE + "/container.jsonl",
  JSON.stringify({ helper, args, cwd: process.cwd() }) + "\n",
);
if (helper || args[0] === "login") {
  let input = "";
  process.stdin.on("data", (data) => {
    input += data;
  });
  process.stdin.on("end", () => {
    if (helper) {
      console.log(
        JSON.stringify({
          Username: "publisher",
          Secret: "stored-container-secret",
        }),
      );
    } else {
      if (input !== "stored-container-secret\n") {
        process.exitCode = 1;
        return;
      }
      console.log("Login Succeeded");
    }
  });
} else if (args[0] === "info") {
  process.exitCode = process.env.FAKE_DOCKER_FAIL === "info" ? 1 : 0;
  console.log("28.0.0");
} else if (process.env.FAKE_DOCKER_FAIL === args[0]) {
  console.error("simulated Docker failure");
  process.exitCode = 1;
} else if (args[0] === "push") {
  console.log(`latest: digest: ${digest} size: 1234`);
} else if (args[0] === "buildx") {
  console.log(
    JSON.stringify(
      process.env.FAKE_DOCKER_FAIL === "digest"
        ? `sha256:${"b".repeat(64)}`
        : digest,
    ),
  );
} else {
  // Deliberately split a credential across writes to exercise streamed redaction.
  process.stdout.write("stored-container-");
  setImmediate(() => console.log("secret"));
}
