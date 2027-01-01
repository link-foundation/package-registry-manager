import assert from "node:assert/strict";
import { test } from "node:test";

import { containerPackages, resolveDockerImage } from "../src/containers.mjs";

test("detects a Docker Hub image stored in IMAGE_NAME", () => {
  const [pkg] = containerPackages(
    ["Dockerfile"],
    [
      {
        name: "release.yml",
        contents: `name: Release
on: push
jobs:
  release:
    runs-on: ubuntu-latest
    env:
      REGISTRY: docker.io
      IMAGE_NAME: konard/hive-mind
    steps:
      - uses: docker/login-action@v3
        with:
          username: \${{ vars.DOCKERHUB_USERNAME }}
          password: \${{ secrets.DOCKERHUB_TOKEN }}
      - run: docker push \${{ env.IMAGE_NAME }}:\${{ github.sha }}
`,
      },
    ],
    { github_owner: "link-assistant", github_repository: "hive-mind" },
  );
  assert.equal(pkg.registry, "docker-hub");
  assert.equal(pkg.name, "konard/hive-mind");
});

test("prefers DOCKERHUB_IMAGE and ignores other registries", () => {
  const [pkg] = containerPackages(
    ["Dockerfile"],
    [
      {
        name: "release.yml",
        contents: `name: Release
on: push
jobs:
  release:
    runs-on: ubuntu-latest
    env:
      DOCKERHUB_IMAGE: acme/app
      IMAGE_NAME: ghcr.io/acme/other
    steps:
      - uses: docker/login-action@v3
        with:
          username: \${{ vars.DOCKERHUB_USERNAME }}
          password: \${{ secrets.DOCKERHUB_TOKEN }}
      - run: docker push \${{ env.DOCKERHUB_IMAGE }}:\${{ github.sha }}
`,
      },
    ],
    { github_owner: "acme", github_repository: "app" },
  );
  assert.equal(pkg.name, "acme/app");
});

test("optional Docker publishing requires both a configured image and selected context", async () => {
  const workflow = {
    name: "release.yml",
    contents:
      "jobs:\n  push:\n    env:\n      DOCKERHUB_IMAGE: ${{ vars.DOCKERHUB_IMAGE }}\n    steps:\n      - uses: docker/login-action@v3\n      - run: docker push ${{ env.DOCKERHUB_IMAGE }}\n",
  };
  const example = "examples/app/Dockerfile";
  assert.deepEqual(containerPackages([example], [workflow], {}), []);
  const [pkg] = containerPackages(["Dockerfile"], [workflow], {});
  assert.equal(pkg.publishable, false);
  const options = (value) => ({
    slug: "a/b",
    github: {
      variables: () => ({ effective: async () => ({ verified: true, value }) }),
    },
  });
  await resolveDockerImage(pkg, options(""));
  assert.equal(pkg.docker_gate, "disabled");
  workflow.contents +=
    "      - uses: docker/build-push-action@v6\n        with:\n          context: examples/app\n";
  const [selected] = containerPackages(["Dockerfile", example], [workflow], {});
  await resolveDockerImage(selected, options("owner/app"));
  assert.equal(selected.manifest, example);
  assert.equal(selected.name, "owner/app");
  assert.equal(selected.publishable, true);
});

import { selectionForProbe } from "../src/readiness.mjs";
import { containerStep } from "../src/container-publish.mjs";
test("exact image filters use the live gate and workflow context, including after disablement", async () => {
  const pkg = {
    registry: "docker-hub",
    name: "unknown-image",
    docker_gate: "indeterminate",
    publishable: false,
    container_context: "examples/app",
  };
  let value = "owner/selected";
  const select = () =>
    selectionForProbe(
      {
        repository: { github_owner: "owner", github_repository: "repo" },
        packages: [pkg],
      },
      {
        package: "owner/selected",
        github: {
          variables: () => ({
            effective: async () => ({ verified: true, value }),
          }),
        },
      },
    );
  const {
    packages: [selected],
  } = await select();
  assert.equal(containerStep(selected).container_context, "examples/app");
  assert.equal(
    containerStep(selected, { context: "." }).container_context,
    ".",
  );
  value = null;
  assert.equal((await select()).packages.length, 0);
  assert.equal(pkg.publishable, false);
});
