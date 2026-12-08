import assert from "node:assert/strict";
import { test } from "node:test";

import { containerPackages } from "../src/containers.mjs";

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
