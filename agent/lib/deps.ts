// Dependencies from manifests and lockfiles (PRD sections 1 and 8): direct dependencies come from the
// manifest, with the exact version from the nearest lockfile at or above the manifest's folder (a
// workspace monorepo keeps one lockfile at its root), else the range's minimum. Seven lockfile
// formats: package-lock.json, pnpm-lock.yaml, yarn.lock, bun.lock, poetry.lock, uv.lock, Cargo.lock.

export type Ecosystem = "npm" | "PyPI" | "Go" | "crates.io";
export type Dep = { ecosystem: Ecosystem; name: string; version: string | null; source: string };

/** The lowest version a range allows. Wildcards, workspace and non-registry references give null. */
export const minOfRange = (r: string): string | null => {
  if (/^(\*|x$|latest|workspace:|file:|link:|portal:|npm:|git|http|github:|\.|\/)/.test(r.trim()))
    return null;
  const m = r.match(/(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?/);
  if (!m) return null;
  const n = (v?: string) => (v && /^\d+$/.test(v) ? v : "0");
  return `${m[1]}.${n(m[2])}.${n(m[3])}`;
};

const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/") + 1) : "");
const norm = (n: string) => n.toLowerCase().replace(/[-_.]+/g, "-"); // PEP 503

/** The folder and every folder above it: "a/b/" → ["a/b/", "a/", ""]. */
export function ancestors(dir: string): string[] {
  const out = [dir];
  let d = dir;
  while (d) {
    d = dirOf(d.slice(0, -1));
    out.push(d);
  }
  return out;
}

type Lock = { path: string; text: string };

/** The nearest lockfile of the given names, in the manifest's folder or the closest one above. */
export function findLock(files: Record<string, string>, dir: string, names: string[]): Lock | null {
  for (const d of ancestors(dir))
    for (const name of names) {
      const path = `${d}${name}`;
      if (files[path] !== undefined) return { path, text: files[path] };
    }
  return null;
}

/** Looks a direct dependency up in a lockfile: `rel` is the manifest's folder under the lock's. */
type LockLookup = (name: string, range: string, rel: string) => string | undefined;

function packageLock(text: string): LockLookup {
  let j: {
    packages?: Record<string, { version?: string }>;
    dependencies?: Record<string, { version?: string }>;
  } = {};
  try {
    j = JSON.parse(text);
  } catch {}
  return (name, _range, rel) =>
    j.packages?.[`${rel}node_modules/${name}`]?.version ??
    j.packages?.[`node_modules/${name}`]?.version ??
    j.dependencies?.[name]?.version;
}

const unquote = (s: string) => s.replace(/^['"]|['"]$/g, "");

/** pnpm: the importer for the manifest's folder (`.` at the root), lockfile v5 to v9. */
function pnpmLock(text: string): LockLookup {
  const importers = new Map<string, Map<string, string>>();
  let importer = ".";
  let inImporters = false;
  let depIndent = -1;
  let pending: string | null = null;
  const put = (name: string, version: string) => {
    const v = (version.split("(")[0] ?? "").trim();
    if (!/^\d/.test(v)) return; // link:, file: and the like
    const m = importers.get(importer) ?? new Map<string, string>();
    m.set(name, v);
    importers.set(importer, m);
  };
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      inImporters = line.startsWith("importers:");
      importer = ".";
      depIndent = /^(dependencies|devDependencies|optionalDependencies):/.test(line) ? 2 : -1;
      continue;
    }
    if (inImporters && indent === 2) {
      importer = unquote(line.trim().replace(/:$/, ""));
      depIndent = -1;
      continue;
    }
    const section = line.trim().match(/^(dependencies|devDependencies|optionalDependencies):$/);
    if (section) {
      depIndent = indent + 2;
      continue;
    }
    if (depIndent < 0) continue;
    if (indent < depIndent) {
      depIndent = -1;
      continue;
    }
    if (indent === depIndent) {
      const m = line.trim().match(/^('[^']+'|"[^"]+"|[^\s:]+):\s*(.*)$/);
      if (!m?.[1]) continue;
      pending = unquote(m[1]);
      if (m[2]) {
        put(pending, unquote(m[2]));
        pending = null;
      }
    } else if (pending) {
      const v = line.trim().match(/^version:\s*(.+)$/);
      if (v?.[1]) {
        put(pending, unquote(v[1]));
        pending = null;
      }
    }
  }
  return (name, _range, rel) => {
    const key = rel ? rel.slice(0, -1) : ".";
    const own = importers.get(key)?.get(name);
    if (own) return own;
    for (const m of importers.values()) if (m.has(name)) return m.get(name);
    return undefined;
  };
}

/** yarn v1 and berry: each block lists the descriptors (`name@range`) it resolves. */
function yarnLock(text: string): LockLookup {
  const byDescriptor = new Map<string, string>();
  const byName = new Map<string, string>();
  for (const block of text.split(/\n(?=\S)/)) {
    const [header, ...body] = block.split("\n");
    if (!header?.endsWith(":") || header.startsWith("#") || header.startsWith("__metadata"))
      continue;
    const version = body.map((l) => l.match(/^\s+version:?\s+"?([^"\s]+)"?/)?.[1]).find(Boolean);
    if (!version) continue;
    for (const raw of header.slice(0, -1).split(",")) {
      const d = unquote(raw.trim());
      const at = d.lastIndexOf("@");
      if (at <= 0) continue;
      byDescriptor.set(d, version);
      if (!byName.has(d.slice(0, at))) byName.set(d.slice(0, at), version);
    }
  }
  return (name, range) =>
    byDescriptor.get(`${name}@${range}`) ??
    byDescriptor.get(`${name}@npm:${range}`) ??
    byName.get(name);
}

/** bun.lock (text, JSONC): `"name": ["name@version", …]` at the top of `packages`. */
function bunLock(text: string): LockLookup {
  const out = new Map<string, string>();
  const re = /^\s{4}"((?:@[^/"]+\/)?[^/"]+)":\s*\["(?:@[^/"]+\/)?[^@"]+@([^"]+)"/gm;
  for (const m of text.matchAll(re)) if (m[1] && m[2] && /^\d/.test(m[2])) out.set(m[1], m[2]);
  return (name) => out.get(name);
}

/** uv.lock, poetry.lock and Cargo.lock: `[[package]]` tables. Two versions: the range's major. */
function tomlLock(text: string): LockLookup {
  const out = new Map<string, string[]>();
  for (const m of text.matchAll(
    /\[\[package\]\]\s*\nname\s*=\s*"([^"]+)"\s*\nversion\s*=\s*"([^"]+)"/g,
  ))
    if (m[1] && m[2]) out.set(norm(m[1]), [...(out.get(norm(m[1])) ?? []), m[2]]);
  return (name, range) => {
    const all = out.get(norm(name));
    if (!all?.length) return undefined;
    // Semver compatibility: the major, or major.minor below 1.0 (0.7 and 0.8 are incompatible).
    const compat = (v: string) => {
      const [a, b] = v.split(".");
      return a === "0" ? `0.${b}` : a;
    };
    const min = minOfRange(range);
    return all.find((v) => min !== null && compat(v) === compat(min)) ?? all[0];
  };
}

function lockLookup(path: string, text: string): LockLookup {
  const file = path.slice(path.lastIndexOf("/") + 1);
  if (file === "package-lock.json") return packageLock(text);
  if (file === "pnpm-lock.yaml") return pnpmLock(text);
  if (file === "yarn.lock") return yarnLock(text);
  if (file === "bun.lock") return bunLock(text);
  return tomlLock(text);
}

const NPM_LOCKS = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock"];
const PY_LOCKS = ["uv.lock", "poetry.lock"];

/** Direct dependencies of one repo, from the dependency files `repoFacts` read. */
export function parseDeps(files: Record<string, string>): Dep[] {
  const deps: Dep[] = [];
  const cache = new Map<string, LockLookup>();
  const lookup = (lock: Lock) => {
    const hit = cache.get(lock.path);
    if (hit) return hit;
    const l = lockLookup(lock.path, lock.text);
    cache.set(lock.path, l);
    return l;
  };
  /** Pushes one dependency, locked when the nearest lockfile has it, else at the range minimum
   * (PEP 508 pins are kept as written). */
  const add = (
    ecosystem: Ecosystem,
    path: string,
    locks: string[],
    name: string,
    range: string,
    fallback = minOfRange(range),
  ) => {
    const lock = findLock(files, dirOf(path), locks);
    const rel = lock ? dirOf(path).slice(dirOf(lock.path).length) : "";
    const exact = lock ? lookup(lock)(name, range, rel) : undefined;
    if (exact && lock) deps.push({ ecosystem, name, version: exact, source: lock.path });
    else deps.push({ ecosystem, name, version: fallback, source: path });
  };
  for (const [path, text] of Object.entries(files)) {
    if (path.endsWith("package.json")) {
      let pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
      try {
        pkg = JSON.parse(text);
      } catch {
        continue;
      }
      for (const [name, range] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
        if (minOfRange(range) === null) {
          deps.push({ ecosystem: "npm", name, version: null, source: path });
          continue; // a workspace or non-registry reference: no lockfile entry means anything
        }
        add("npm", path, NPM_LOCKS, name, range);
      }
    } else if (path.endsWith("go.mod")) {
      const blocks = text.match(/require\s*\(([\s\S]*?)\)/g) ?? [];
      const lines = [
        ...blocks.flatMap((b) => b.split("\n")),
        ...(text.match(/^require\s+\S+\s+\S+.*$/gm) ?? []),
      ];
      for (const l of lines) {
        const m = l
          .trim()
          .replace(/^require\s+/, "")
          .match(/^([\w./-]+)\s+(v[\w.+-]+)(.*)$/);
        if (m?.[1] && m[2] && !m[3]?.includes("// indirect"))
          deps.push({ ecosystem: "Go", name: m[1], version: m[2].replace(/^v/, ""), source: path });
      }
    } else if (path.endsWith("requirements.txt")) {
      for (const l of text.split("\n")) {
        const t = l.trim();
        if (!t || t.startsWith("#") || t.startsWith("-")) continue;
        const m = t.match(/^([A-Za-z0-9_.-]+)(?:\[[^\]]*\])?\s*(?:(==|>=|~=)\s*([\w.]+))?/);
        if (m?.[1]) add("PyPI", path, PY_LOCKS, m[1], m[3] ?? "", m[3] ?? null);
      }
    } else if (path.endsWith("pyproject.toml")) {
      const arr = text.match(/^dependencies\s*=\s*\[([\s\S]*?)\]/m)?.[1] ?? "";
      for (const s of arr.match(/"([^"]+)"/g) ?? []) {
        const m = s
          .slice(1, -1)
          .match(/^([A-Za-z0-9_.-]+)(?:\[.*\])?\s*(?:(==|>=|~=)\s*([\w.]+))?/);
        if (m?.[1]) add("PyPI", path, PY_LOCKS, m[1], m[3] ?? "", m[3] ?? null);
      }
      const poetry = text.match(/\[tool\.poetry\.dependencies\]([\s\S]*?)(\n\[|$)/)?.[1] ?? "";
      for (const l of poetry.split("\n")) {
        const m = l.match(/^([\w.-]+)\s*=\s*(?:"([^"]+)"|\{.*version\s*=\s*"([^"]+)")/);
        if (m?.[1] && m[1] !== "python") add("PyPI", path, PY_LOCKS, m[1], m[2] ?? m[3] ?? "");
      }
    } else if (path.endsWith("Cargo.toml")) {
      const sec = text.match(/\[dependencies\]([\s\S]*?)(\n\[|$)/)?.[1] ?? "";
      for (const l of sec.split("\n")) {
        const m = l.match(/^([\w-]+)\s*=\s*(?:"([^"]+)"|\{.*version\s*=\s*"([^"]+)")/);
        if (m?.[1]) add("crates.io", path, ["Cargo.lock"], m[1], m[2] ?? m[3] ?? "");
      }
    }
  }
  return deps;
}

/**
 * The version of one package in a freshly fetched dependency file (the check before an alert is
 * sent), or null when the file no longer lists it.
 */
export function versionIn(path: string, text: string, name: string): string | null {
  const file = path.slice(path.lastIndexOf("/") + 1);
  if (NPM_LOCKS.includes(file) || [...PY_LOCKS, "Cargo.lock"].includes(file))
    return lockLookup(path, text)(name, "", "") ?? null;
  return parseDeps({ [path]: text }).find((d) => d.name === name)?.version ?? null;
}

export const depLabel = (d: Pick<Dep, "name" | "version">) =>
  d.version ? `${d.name} ${d.version}` : d.name;
