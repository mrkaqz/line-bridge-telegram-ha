/** The add-on packaging against the code it packages. No YAML library, so the files stay simple. */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const app = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, app), "utf8");
const config = read("config.yaml");
const dockerfile = read("Dockerfile");

/** The keys nested two spaces under a top-level `name:`. */
function keys(yaml: string, name: string): string[] {
  const block = new RegExp(`^${name}:\\n((?:  .*\\n)+)`, "m").exec(yaml)?.[1] ?? "";
  return [...block.matchAll(/^  (\w+):/gm)].map((m) => m[1]!);
}

test("config.yaml and package.json carry the same version", () => {
  assert.equal(/^version: "([^"]+)"$/m.exec(config)?.[1], JSON.parse(read("package.json")).version);
});

test("the options are exactly the ones config.ts reads, and translated", () => {
  const names = [...read("src/config.ts").matchAll(/\b(?:text|id)\("(\w+)"/g)].map((m) => m[1]!).sort();
  assert.equal(names.length, 3);
  for (const section of ["options", "schema"]) assert.deepEqual(keys(config, section).sort(), names, section);
  for (const language of ["en", "th"]) {
    const yaml = read(`translations/${language}.yaml`);
    assert.deepEqual(keys(yaml, "configuration").sort(), names, language);
    assert.equal(yaml.match(/^    name: \S/gm)?.length, names.length, language);
    assert.equal(yaml.match(/^    description: \S/gm)?.length, names.length, language);
  }
});

test("Supervisor waits longer than main.ts takes to force its exit", () => {
  const forced = Number(/STOP_MS = ([\d_]+)/.exec(read("src/main.ts"))![1]!.replaceAll("_", ""));
  assert.ok(Number(/^timeout: (\d+)$/m.exec(config)![1]) * 1000 > forced);
});

test("every database main.ts opens is left out of backups", () => {
  const databases = [...read("src/main.ts").matchAll(/"([\w-]+\.db)"/g)].map((m) => m[1]!);
  assert.equal(databases.length, 2);
  for (const name of databases) assert.ok(config.includes(`  - "${name}*"\n`), name);
});

test("the image gets a Node that package.json accepts, and every source file", () => {
  const [, major, minor] = /^FROM node:(\d+)\.(\d+)\.\d+-alpine[\d.]*$/m.exec(dockerfile)!;
  assert.equal(major, "24");
  assert.ok(Number(minor) >= 11);
  const allowed = read(".dockerignore").split("\n");
  assert.equal(allowed.find((line) => line && !line.startsWith("#")), "*");
  for (const file of readdirSync(new URL("src/", app), { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue;
    const folder = file.parentPath.replaceAll("\\", "/").replace(/.*\/src/, "src").replace(/\/$/, "");
    assert.ok(file.name.endsWith(".ts") && allowed.includes(`!${folder}/*.ts`), `${folder}/${file.name}`);
  }
});

test("packaging files use LF", () => {
  const files = [
    "../repository.yaml", "../README.md", "config.yaml", "Dockerfile", ".dockerignore", "DOCS.md",
    "CHANGELOG.md", "translations/en.yaml", "translations/th.yaml",
  ];
  for (const file of files) assert.ok(!read(file).includes("\r"), file);
});

test("the app writes English only", () => {
  for (const file of readdirSync(new URL("src/", app), { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue;
    const found = readFileSync(`${file.parentPath}/${file.name}`, "utf8").split("\n").filter((l) => /\p{Script=Thai}/u.test(l));
    assert.deepEqual(found, [], file.name);
  }
});
