import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";

const workflow = readFileSync(new URL("../.github/workflows/build.yml", import.meta.url), "utf8");
const [build, publish] = workflow.split("\n  publish:\n");

test("dependency installation and build have only read access", () => {
  assert.match(build, /permissions:\s+contents: read/);
  assert.doesNotMatch(build, /contents: write|GH_TOKEN:|secrets\./);
  assert.match(build, /persist-credentials: false/);
  for (const line of workflow.matchAll(/uses: (.*)/g)) {
    assert.match(line[1], /^actions\/[a-z-]+@[a-f0-9]{40}$/);
  }
});

test("publication verifies the approved source and package independently", () => {
  assert.match(publish, /environment: release/);
  assert.match(publish, /needs: build/);
  assert.match(publish, /APPROVED_COMMIT/);
  assert.match(publish, /APPROVED_SHA256/);
  assert.match(publish, /sha256sum --check --strict/);
  assert.match(publish, /--verify-tag/);
  assert.doesNotMatch(publish, /checkout@|npm |git push/);
  assert.ok(publish.indexOf("--check") < publish.indexOf("gh release create"));
});
