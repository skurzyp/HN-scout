// PROTOTYPE, throwaway. Watched dependencies from manifests + lockfiles (PRD section 8): direct deps
// from the manifest, the exact version from the lockfile when present, else the range's minimum.
// Deliberately naive parsers: the point is to see which formats are easy and which are not.

export type Ecosystem = "npm" | "PyPI" | "Go" | "crates.io";
export type WatchedDep = { repo: string; ecosystem: Ecosystem; name: string; version: string | null; source: string; how: string };

const minOfRange = (r: string): string | null => {
  const m = r.match(/(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?([-+][\w.]+)?/);
  if (!m || /^(\*|latest|workspace:|file:|link:|git|http)/.test(r.trim())) return null;
  const n = (v?: string) => (v && /^\d+$/.test(v) ? v : "0");
  return `${m[1]}.${n(m[2])}.${n(m[3])}`;
};

const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/") + 1) : "");

const norm = (n: string) => n.toLowerCase().replace(/[-_.]+/g, "-"); // PEP 503

function pyLock(files: Record<string, string>, dir: string): { path: string; versions: Record<string, string> } | null {
  for (const name of ["uv.lock", "poetry.lock"]) {
    const path = Object.keys(files).find((f) => f === `${dir}${name}`) ?? Object.keys(files).find((f) => f === name);
    if (!path) continue;
    const versions: Record<string, string> = {};
    for (const m of files[path].matchAll(/\[\[package\]\]\s*\nname\s*=\s*"([^"]+)"\s*\nversion\s*=\s*"([^"]+)"/g)) versions[norm(m[1])] = m[2];
    return { path, versions };
  }
  return null;
}

export function watchedDeps(repo: string, files: Record<string, string>): { deps: WatchedDep[]; skipped: string[] } {
  const deps: WatchedDep[] = [];
  const skipped: string[] = [];
  const pyPush = (path: string, name: string, version: string | null, how: string) => {
    const lock = pyLock(files, dirOf(path));
    const locked = lock?.versions[norm(name)];
    if (locked) deps.push({ repo, ecosystem: "PyPI", name, version: locked, source: lock!.path, how: "lockfile" });
    else if (version) deps.push({ repo, ecosystem: "PyPI", name, version, source: path, how });
    else skipped.push(`${path}: ${name} (no lower bound, no lockfile entry)`);
  };
  for (const [path, text] of Object.entries(files)) {
    const dir = dirOf(path);
    if (path.endsWith("package.json")) {
      let pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
      try {
        pkg = JSON.parse(text);
      } catch {
        skipped.push(`${path}: invalid JSON`);
        continue;
      }
      const LOCKS = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock"];
      const lockPath = LOCKS.map((l) => `${dir}${l}`).find((f) => f in files) ?? LOCKS.find((f) => f in files); // workspace root
      const lockVersion = lockPath ? npmLockVersions(lockPath, files[lockPath]) : {};
      for (const [name, range] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
        const locked = lockVersion[name];
        const v = locked ?? minOfRange(range);
        if (!v) skipped.push(`${path}: ${name}@${range} (unparseable range)`);
        else deps.push({ repo, ecosystem: "npm", name, version: v, source: locked ? lockPath! : path, how: locked ? "lockfile" : "range minimum" });
      }
    } else if (path.endsWith("go.mod")) {
      const block = text.match(/require\s*\(([\s\S]*?)\)/g) ?? [];
      const lines = [...block.flatMap((b) => b.split("\n")), ...(text.match(/^require\s+\S+\s+\S+.*$/gm) ?? [])];
      for (const l of lines) {
        const m = l.trim().replace(/^require\s+/, "").match(/^([\w./-]+)\s+(v[\w.+-]+)(.*)$/);
        if (m && !m[3].includes("// indirect")) deps.push({ repo, ecosystem: "Go", name: m[1], version: m[2].replace(/^v/, ""), source: path, how: "go.mod" });
      }
    } else if (path.endsWith("requirements.txt")) {
      for (const l of text.split("\n")) {
        const m = l.trim().match(/^([A-Za-z0-9_.-]+)\s*(==|>=|~=)\s*([\w.]+)/);
        if (m) pyPush(path, m[1], m[3], m[2] === "==" ? "pinned" : "range minimum");
        else if (l.trim() && !l.startsWith("#") && !l.startsWith("-")) skipped.push(`${path}: ${l.trim()}`);
      }
    } else if (path.endsWith("pyproject.toml")) {
      // PEP 621 `dependencies = [...]` only; Poetry's [tool.poetry.dependencies] table is a second format.
      const arr = text.match(/^dependencies\s*=\s*\[([\s\S]*?)\]/m)?.[1] ?? "";
      for (const s of arr.match(/"([^"]+)"/g) ?? []) {
        const m = s.slice(1, -1).match(/^([A-Za-z0-9_.-]+)(?:\[.*\])?\s*(?:(==|>=|~=)\s*([\w.]+))?/);
        if (m) pyPush(path, m[1], m[3] ?? null, m[2] === "==" ? "pinned" : "range minimum");
      }
      if (/\[tool\.poetry\.dependencies\]/.test(text)) skipped.push(`${path}: Poetry table not parsed in the prototype`);
    } else if (path.endsWith("Cargo.toml")) {
      const sec = text.match(/\[dependencies\]([\s\S]*?)(\n\[|$)/)?.[1] ?? "";
      for (const l of sec.split("\n")) {
        const m = l.match(/^([\w-]+)\s*=\s*(?:"([^"]+)"|\{.*version\s*=\s*"([^"]+)")/);
        if (m) deps.push({ repo, ecosystem: "crates.io", name: m[1], version: minOfRange(m[2] ?? m[3]), source: path, how: "range minimum" });
      }
    }
  }
  return { deps, skipped };
}

// Lockfile versions for npm-family lockfiles. package-lock v2/v3 is JSON; pnpm-lock v9 is YAML;
// yarn.lock v1 is its own format and berry is YAML-ish. Only the easy cases are handled here.
function npmLockVersions(path: string, text: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (path.endsWith("package-lock.json")) {
    try {
      const j = JSON.parse(text) as { packages?: Record<string, { version?: string }> };
      for (const [k, v] of Object.entries(j.packages ?? {})) {
        const m = k.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)$/);
        if (m && v.version) out[m[1]] = v.version;
      }
    } catch {}
  } else if (path.endsWith("pnpm-lock.yaml")) {
    // importers: . : dependencies: name: { specifier, version: 1.2.3(peer@x) }
    const re = /^\s{6}('?[@\w./-]+'?):\n\s{8}specifier:.*\n\s{8}version:\s*([^\s(]+)/gm;
    for (const m of text.matchAll(re)) out[m[1].replace(/'/g, "")] = m[2];
  } else if (path.endsWith("bun.lock")) {
    // bun.lock is JSONC (trailing commas): "name": ["name@1.2.3", ...]
    for (const m of text.matchAll(/^\s{4}"((?:@[^/"]+\/)?[^/"]+)":\s*\["(?:@[^/"]+\/)?[^@"]+@([^"]+)"/gm)) out[m[1]] = m[2];
  } else if (path.endsWith("yarn.lock")) {
    for (const m of text.matchAll(/^"?((?:@[^/@"]+\/)?[^@"\s]+)@[^\n]*:\n\s+version:?\s+"?([^"\n]+)"?/gm)) out[m[1]] = m[2];
  }
  return out;
}
