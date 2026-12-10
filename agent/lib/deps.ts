// Dependencies from manifests and lockfiles (PRD sections 1 and 8): direct dependencies come from the
// manifest, with the exact version from a lockfile next to it when there is one, else the range's
// minimum. Stage 5 extends this to every lockfile format the Urgent alerts need.

export type Ecosystem = "npm" | "PyPI" | "Go" | "crates.io";
export type Dep = { ecosystem: Ecosystem; name: string; version: string | null; source: string };

const minOfRange = (r: string): string | null => {
  if (/^(\*|latest|workspace:|file:|link:|git|http)/.test(r.trim())) return null;
  const m = r.match(/(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?/);
  if (!m) return null;
  const n = (v?: string) => (v && /^\d+$/.test(v) ? v : "0");
  return `${m[1]}.${n(m[2])}.${n(m[3])}`;
};

const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/") + 1) : "");
const norm = (n: string) => n.toLowerCase().replace(/[-_.]+/g, "-"); // PEP 503

function findLock(files: Record<string, string>, dir: string, names: string[]) {
  for (const name of names) {
    const path = `${dir}${name}`;
    if (files[path] !== undefined) return { path, text: files[path] };
  }
  for (const name of names) if (files[name] !== undefined) return { path: name, text: files[name] }; // workspace root
  return null;
}

function npmLockVersions(path: string, text: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (path.endsWith("package-lock.json")) {
    try {
      const j = JSON.parse(text) as { packages?: Record<string, { version?: string }> };
      for (const [k, v] of Object.entries(j.packages ?? {})) {
        const m = k.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)$/);
        if (m?.[1] && v.version) out[m[1]] = v.version;
      }
    } catch {}
  } else if (path.endsWith("pnpm-lock.yaml")) {
    const re = /^\s{6}('?[@\w./-]+'?):\n\s{8}specifier:.*\n\s{8}version:\s*([^\s(]+)/gm;
    for (const m of text.matchAll(re)) if (m[1] && m[2]) out[m[1].replace(/'/g, "")] = m[2];
  } else if (path.endsWith("bun.lock")) {
    const re = /^\s{4}"((?:@[^/"]+\/)?[^/"]+)":\s*\["(?:@[^/"]+\/)?[^@"]+@([^"]+)"/gm;
    for (const m of text.matchAll(re)) if (m[1] && m[2]) out[m[1]] = m[2];
  } else if (path.endsWith("yarn.lock")) {
    const re = /^"?((?:@[^/@"]+\/)?[^@"\s]+)@[^\n]*:\n\s+version:?\s+"?([^"\n]+)"?/gm;
    for (const m of text.matchAll(re)) if (m[1] && m[2]) out[m[1]] = m[2];
  }
  return out;
}

function tomlLockVersions(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of text.matchAll(
    /\[\[package\]\]\s*\nname\s*=\s*"([^"]+)"\s*\nversion\s*=\s*"([^"]+)"/g,
  ))
    if (m[1] && m[2]) out[norm(m[1])] = m[2];
  return out;
}

/** Direct dependencies of one repo, from the dependency files `repoFacts` read. */
export function parseDeps(files: Record<string, string>): Dep[] {
  const deps: Dep[] = [];
  const py = (path: string, name: string, version: string | null) => {
    const lock = findLock(files, dirOf(path), ["uv.lock", "poetry.lock"]);
    const locked = lock ? tomlLockVersions(lock.text)[norm(name)] : undefined;
    if (locked && lock) deps.push({ ecosystem: "PyPI", name, version: locked, source: lock.path });
    else deps.push({ ecosystem: "PyPI", name, version, source: path });
  };
  for (const [path, text] of Object.entries(files)) {
    if (path.endsWith("package.json")) {
      let pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
      try {
        pkg = JSON.parse(text);
      } catch {
        continue;
      }
      const lock = findLock(files, dirOf(path), [
        "package-lock.json",
        "pnpm-lock.yaml",
        "yarn.lock",
        "bun.lock",
      ]);
      const locked = lock ? npmLockVersions(lock.path, lock.text) : {};
      for (const [name, range] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
        const exact = locked[name];
        deps.push({
          ecosystem: "npm",
          name,
          version: exact ?? minOfRange(range),
          source: exact && lock ? lock.path : path,
        });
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
        const m = l.trim().match(/^([A-Za-z0-9_.-]+)\s*(?:(==|>=|~=)\s*([\w.]+))?/);
        if (m?.[1] && !l.trim().startsWith("#") && !l.trim().startsWith("-"))
          py(path, m[1], m[3] ?? null);
      }
    } else if (path.endsWith("pyproject.toml")) {
      const arr = text.match(/^dependencies\s*=\s*\[([\s\S]*?)\]/m)?.[1] ?? "";
      for (const s of arr.match(/"([^"]+)"/g) ?? []) {
        const m = s
          .slice(1, -1)
          .match(/^([A-Za-z0-9_.-]+)(?:\[.*\])?\s*(?:(==|>=|~=)\s*([\w.]+))?/);
        if (m?.[1]) py(path, m[1], m[3] ?? null);
      }
      const poetry = text.match(/\[tool\.poetry\.dependencies\]([\s\S]*?)(\n\[|$)/)?.[1] ?? "";
      for (const l of poetry.split("\n")) {
        const m = l.match(/^([\w.-]+)\s*=\s*(?:"([^"]+)"|\{.*version\s*=\s*"([^"]+)")/);
        if (m?.[1] && m[1] !== "python") py(path, m[1], minOfRange(m[2] ?? m[3] ?? ""));
      }
    } else if (path.endsWith("Cargo.toml")) {
      const sec = text.match(/\[dependencies\]([\s\S]*?)(\n\[|$)/)?.[1] ?? "";
      const lock = findLock(files, dirOf(path), ["Cargo.lock"]);
      const locked = lock ? tomlLockVersions(lock.text) : {};
      for (const l of sec.split("\n")) {
        const m = l.match(/^([\w-]+)\s*=\s*(?:"([^"]+)"|\{.*version\s*=\s*"([^"]+)")/);
        if (!m?.[1]) continue;
        const exact = locked[norm(m[1])];
        deps.push({
          ecosystem: "crates.io",
          name: m[1],
          version: exact ?? minOfRange(m[2] ?? m[3] ?? ""),
          source: exact && lock ? lock.path : path,
        });
      }
    }
  }
  return deps;
}

export const depLabel = (d: Pick<Dep, "name" | "version">) =>
  d.version ? `${d.name} ${d.version}` : d.name;
