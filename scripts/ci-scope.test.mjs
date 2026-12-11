import assert from "node:assert/strict";
import { test } from "node:test";
import { classify } from "./ci-scope.mjs";

const active = (paths, mode) => Object.entries(classify(paths, mode)).filter(([,v])=>v).map(([k])=>k);
const all = ["web","api","domain","container","security","native"];
test("web-only changes run web checks; functional images are not ignored", () => {
  assert.deepEqual(active(["apps/web/src/App.tsx", "apps/web/public/logo.png"]), ["web"]);
});
test("API schema and money engine retain cross-workspace regressions", () => {
  for (const path of ["apps/api/src/schema.sql","packages/domain/src/money.ts","scripts/encrypted-bank-sync.ts"])
    assert.deepEqual(active([path]), ["web","api","domain"]);
});
test("dependency, CI and container changes require full verification", () => {
  for (const path of ["package-lock.json","apps/web/package.json",".github/workflows/verify-web-api.yml",".github/scripts/publish_android_apks.py","scripts/ci-scope.test.mjs","Dockerfile","docker/entrypoint.sh",".dockerignore"])
    assert.deepEqual(active([path]), all);
});
test("native source changes get lightweight checks; full native verification is explicit", () => {
  assert.deepEqual(active(["ios/BudgetHQ/App.swift","android/app/build.gradle.kts"]), ["native"]);
  assert.deepEqual(active(["ios/BudgetHQ/App.swift","apps/web/src/App.tsx"]), ["web","native"]);
});
test("documentation skips expensive checks", () => {
  assert.deepEqual(active(["docs/DEPLOYMENT.md","README.md","AGENTS.md","ios/README.md"]), []);
});
test("manual milestone, security-only and unknown diff fail closed", () => {
  assert.deepEqual(active([], "full"), all);
  assert.deepEqual(active([], "security"), ["security"]);
  assert.deepEqual(active(null), all);
  assert.deepEqual(active(["unexpected.config"]), all);
});
