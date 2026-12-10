import { describe, expect, test } from "bun:test";
import { type Dep, parseDeps, versionIn } from "./deps";

const label = (deps: Dep[]) =>
  deps.map((d) => `${d.ecosystem}:${d.name}@${d.version} (${d.source})`).sort();

const pkg = (deps: Record<string, string>) => JSON.stringify({ dependencies: deps });

describe("lockfile formats", () => {
  test("package-lock.json, nested under a workspace package before the hoisted copy", () => {
    const d = parseDeps({
      "package-lock.json": JSON.stringify({
        packages: {
          "node_modules/zod": { version: "4.6.7" },
          "apps/web/node_modules/zod": { version: "3.25.0" },
        },
      }),
      "package.json": pkg({ zod: "^4.0.0" }),
      "apps/web/package.json": pkg({ zod: "^3.20.0" }),
    });
    expect(label(d)).toEqual([
      "npm:zod@3.25.0 (package-lock.json)",
      "npm:zod@4.6.7 (package-lock.json)",
    ]);
  });

  test("pnpm-lock.yaml, by importer", () => {
    const lock = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      zod:
        specifier: ^4.0.0
        version: 4.6.7
  packages/cli:
    dependencies:
      '@types/node':
        specifier: ^22.0.0
        version: 22.10.1
      next:
        specifier: ^15.0.0
        version: 15.1.0(react@19.0.0)

packages:

  zod@4.6.7:
    resolution: {integrity: sha512-x}
`;
    const d = parseDeps({
      "pnpm-lock.yaml": lock,
      "package.json": pkg({ zod: "^4.0.0" }),
      "packages/cli/package.json": pkg({ "@types/node": "^22.0.0", next: "^15.0.0" }),
    });
    expect(label(d)).toEqual([
      "npm:@types/node@22.10.1 (pnpm-lock.yaml)",
      "npm:next@15.1.0 (pnpm-lock.yaml)",
      "npm:zod@4.6.7 (pnpm-lock.yaml)",
    ]);
  });

  test("yarn.lock, v1 and berry, by the manifest's range", () => {
    const v1 = `# yarn lockfile v1

"lodash@^4.17.15", lodash@^4.17.20:
  version "4.17.20"
  resolved "https://registry.yarnpkg.com/lodash/-/lodash-4.17.20.tgz"

lodash@^3.0.0:
  version "3.10.1"
`;
    const berry = `__metadata:
  version: 8

"@babel/core@npm:^7.20.0":
  version: 7.26.0
  resolution: "@babel/core@npm:7.26.0"
`;
    expect(
      label(parseDeps({ "yarn.lock": v1, "package.json": pkg({ lodash: "^4.17.20" }) })),
    ).toEqual(["npm:lodash@4.17.20 (yarn.lock)"]);
    expect(
      label(parseDeps({ "yarn.lock": berry, "package.json": pkg({ "@babel/core": "^7.20.0" }) })),
    ).toEqual(["npm:@babel/core@7.26.0 (yarn.lock)"]);
  });

  test("bun.lock", () => {
    const lock = `{
  "lockfileVersion": 1,
  "workspaces": { "": { "name": "app", "dependencies": { "ai": "7.1.4" } } },
  "packages": {
    "@upstash/redis": ["@upstash/redis@1.41.1", "", {}, "sha512-x"],
    "ai": ["ai@7.1.4", "", { "dependencies": {} }, "sha512-y"],
  }
}`;
    const d = parseDeps({
      "bun.lock": lock,
      "package.json": pkg({ ai: "7.1.4", "@upstash/redis": "^1.41.0", local: "workspace:*" }),
    });
    expect(label(d)).toEqual([
      "npm:@upstash/redis@1.41.1 (bun.lock)",
      "npm:ai@7.1.4 (bun.lock)",
      "npm:local@null (package.json)",
    ]);
  });

  test("poetry.lock", () => {
    const lock = `[[package]]
name = "Requests"
version = "2.31.0"
description = "Python HTTP for Humans."

[[package]]
name = "urllib3"
version = "1.26.18"
`;
    const pyproject = `[tool.poetry.dependencies]
python = "^3.11"
requests = "^2.28"
urllib3 = { version = "^1.26", optional = true }
`;
    expect(label(parseDeps({ "poetry.lock": lock, "pyproject.toml": pyproject }))).toEqual([
      "PyPI:requests@2.31.0 (poetry.lock)",
      "PyPI:urllib3@1.26.18 (poetry.lock)",
    ]);
  });

  test("uv.lock", () => {
    const lock = `version = 1
requires-python = ">=3.12"

[[package]]
name = "torch"
version = "2.0.1"
source = { registry = "https://pypi.org/simple" }

[[package]]
name = "pydantic-core"
version = "2.27.1"
source = { registry = "https://pypi.org/simple" }
`;
    const pyproject = `[project]
name = "x"
dependencies = [
  "torch>=2.0",
  "pydantic_core",
]
`;
    expect(label(parseDeps({ "uv.lock": lock, "pyproject.toml": pyproject }))).toEqual([
      "PyPI:pydantic_core@2.27.1 (uv.lock)",
      "PyPI:torch@2.0.1 (uv.lock)",
    ]);
  });

  test("Cargo.lock, picking the version that matches the manifest's major", () => {
    const lock = `[[package]]
name = "rand"
version = "0.7.3"

[[package]]
name = "rand"
version = "0.8.5"

[[package]]
name = "serde"
version = "1.0.215"
`;
    const cargo = `[package]
name = "x"

[dependencies]
serde = { version = "1.0", features = ["derive"] }
rand = "0.8"
`;
    expect(label(parseDeps({ "Cargo.lock": lock, "Cargo.toml": cargo }))).toEqual([
      "crates.io:rand@0.8.5 (Cargo.lock)",
      "crates.io:serde@1.0.215 (Cargo.lock)",
    ]);
  });
});

describe("lockfile lookup", () => {
  test("a manifest with no lockfile beside it uses the nearest one above it", () => {
    const d = parseDeps({
      "bun.lock": '  "packages": {\n    "zod": ["zod@4.6.7", "", {}, "x"],\n  }',
      "packages/api/package-lock.json": JSON.stringify({
        packages: { "node_modules/zod": { version: "4.1.0" } },
      }),
      "apps/web/package.json": pkg({ zod: "^4.0.0" }),
      "packages/api/sub/package.json": pkg({ zod: "^4.0.0" }),
    });
    expect(label(d)).toEqual([
      "npm:zod@4.1.0 (packages/api/package-lock.json)",
      "npm:zod@4.6.7 (bun.lock)",
    ]);
  });

  test("the re-check reads one package's version from a fresh lockfile or manifest", () => {
    const lock = JSON.stringify({ packages: { "node_modules/zod": { version: "4.6.8" } } });
    expect(versionIn("package-lock.json", lock, "zod")).toBe("4.6.8");
    expect(versionIn("package-lock.json", lock, "gone")).toBeNull();
    expect(versionIn("requirements.txt", "flask>=3.1\n", "flask")).toBe("3.1");
  });
});
