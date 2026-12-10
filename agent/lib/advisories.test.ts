import { describe, expect, test } from "bun:test";
import {
  alertable,
  alertKey,
  clusterSeverity,
  clusterVulns,
  compareVersions,
  cvssScore,
  type Finding,
  fixedVersion,
  formatAlert,
  formatBaseline,
  isQuiet,
  missingSeverityAliases,
  planSends,
  type Vuln,
  withdrawalText,
} from "./advisories";
import { inRange } from "./osv";
import { MAX_MESSAGE } from "./telegram";

const dep = (name: string, version: string, source = "package.json") => ({
  ecosystem: "npm" as const,
  name,
  version,
  source,
});

const finding = (canonical: string, severity: Finding["severity"], published: string, n = 0) =>
  ({
    canonical,
    ids: [canonical],
    severity,
    summary: `Bug ${n}`,
    published,
    fix: null,
    hits: [{ repo: "app", dep: dep(`pkg${n}`, "1.0.0") }],
  }) satisfies Finding;

describe("CVSS calculator", () => {
  test("scores v3.0, v3.1 and v4.0 vectors, and returns null for anything else", () => {
    expect(cvssScore("CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H")).toBe(9.8);
    expect(cvssScore("CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:U/C:H/I:N/A:N")).toBe(6.5);
    expect(cvssScore("CVSS:3.0/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H")).toBe(10);
    expect(cvssScore("CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N")).toBe(9.3);
    expect(cvssScore("CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:N/VI:N/VA:H/SC:N/SI:N/SA:N")).toBe(8.7);
    expect(cvssScore("AV:N/AC:L/Au:N/C:P/I:P/A:P")).toBeNull();
    expect(cvssScore("CVSS:3.1/garbage")).toBeNull();
  });
});

describe("severity per alias cluster", () => {
  const ghsa: Vuln = {
    id: "GHSA-aaaa-bbbb-cccc",
    aliases: ["CVE-2026-1"],
    database_specific: { severity: "HIGH" },
  };
  const pysec: Vuln = { id: "PYSEC-2026-9", aliases: ["CVE-2026-1", "GHSA-aaaa-bbbb-cccc"] };
  const other: Vuln = { id: "GO-2026-7", aliases: ["CVE-2026-2"] };

  test("records that name each other form one cluster, canonical GHSA, else CVE, else OSV id", () => {
    const clusters = clusterVulns([pysec, other, ghsa]);
    expect(clusters.map((c) => c.canonical).sort()).toEqual(["CVE-2026-2", "GHSA-aaaa-bbbb-cccc"]);
    const c = clusters.find((x) => x.canonical.startsWith("GHSA"));
    expect(c?.records.map((r) => r.id).sort()).toEqual(["GHSA-aaaa-bbbb-cccc", "PYSEC-2026-9"]);
    expect(c?.ids.sort()).toEqual(["CVE-2026-1", "GHSA-aaaa-bbbb-cccc", "PYSEC-2026-9"]);
    expect(clusterVulns([{ id: "MAL-2026-3" }])[0]?.canonical).toBe("MAL-2026-3");
  });

  test("a record without severity takes its alias's text severity, never per record", () => {
    expect(clusterSeverity([pysec])).toBe("UNKNOWN");
    expect(clusterSeverity([pysec, ghsa])).toBe("HIGH");
    expect(
      clusterSeverity([
        ghsa,
        { id: "X", affected: [{ database_specific: { severity: "CRITICAL" } }] },
      ]),
    ).toBe("CRITICAL");
    expect(clusterSeverity([{ id: "X", database_specific: { severity: "MEDIUM" } }])).toBe(
      "MODERATE",
    );
  });

  test("text severity wins over CVSS; CVSS scores when there is no text; MAL- is malware", () => {
    const v4High = "CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:N/VI:N/VA:H/SC:N/SI:N/SA:N"; // 8.7
    const v3Crit = "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H"; // 9.8
    expect(clusterSeverity([{ id: "GO-1", severity: [{ type: "CVSS_V4", score: v4High }] }])).toBe(
      "HIGH",
    );
    expect(
      clusterSeverity([
        { id: "GO-1", affected: [{ severity: [{ type: "CVSS_V3", score: v3Crit }] }] },
      ]),
    ).toBe("CRITICAL");
    expect(
      clusterSeverity([
        {
          id: "G",
          database_specific: { severity: "LOW" },
          severity: [{ type: "V3", score: v3Crit }],
        },
      ]),
    ).toBe("LOW");
    expect(clusterSeverity([{ id: "GHSA-1", aliases: ["MAL-2026-1"] }])).toBe("MALWARE");
  });

  test("GHSA aliases are fetched only when no record in the cluster has a text severity", () => {
    expect(missingSeverityAliases([pysec])).toEqual(["GHSA-aaaa-bbbb-cccc"]);
    expect(missingSeverityAliases([pysec, ghsa])).toEqual([]);
    expect(missingSeverityAliases([other])).toEqual([]);
  });

  test("threshold: malware and unknown alert at either setting, LOW and MODERATE never", () => {
    expect(alertable("HIGH", "high")).toBe(true);
    expect(alertable("HIGH", "critical")).toBe(false);
    for (const min of ["high", "critical"] as const) {
      expect(alertable("CRITICAL", min)).toBe(true);
      expect(alertable("MALWARE", min)).toBe(true);
      expect(alertable("UNKNOWN", min)).toBe(true);
      expect(alertable("MODERATE", min)).toBe(false);
      expect(alertable("LOW", min)).toBe(false);
    }
  });
});

describe("dedupe and fix versions", () => {
  test("the key is (canonical id, repo)", () => {
    expect(alertKey("GHSA-1", "my-app")).toBe("GHSA-1|my-app");
    expect(alertKey("GHSA-1", "my-app")).not.toBe(alertKey("GHSA-1", "cli"));
  });

  test("versions compare by number, and a pre-release sorts before its release", () => {
    expect(compareVersions("4.17.20", "4.17.3")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0-beta.1", "1.0.0")).toBeLessThan(0);
    expect(compareVersions("v1.2", "1.2.0")).toBe(0);
  });

  test("the fix is the smallest fixed version above the one in use", () => {
    const v: Vuln = {
      id: "GHSA-1",
      affected: [
        {
          package: { ecosystem: "npm", name: "lodash" },
          ranges: [
            { type: "SEMVER", events: [{ introduced: "0" }, { fixed: "4.17.12" }] },
            { type: "SEMVER", events: [{ introduced: "4.17.15" }, { fixed: "4.17.21" }] },
            { type: "GIT", events: [{ introduced: "abc" }, { fixed: "def" }] },
          ],
        },
      ],
    };
    expect(fixedVersion([v], dep("lodash", "4.17.20"))).toBe("4.17.21");
    expect(fixedVersion([v], dep("lodash", "4.17.1"))).toBe("4.17.12");
    expect(fixedVersion([v], dep("other", "1.0.0"))).toBeNull();
  });
});

describe("quiet hours", () => {
  test("from 22:00 until the digest time, read in the Owner's clock", () => {
    expect(isQuiet("21:59", "08:00")).toBe(false);
    expect(isQuiet("22:00", "08:00")).toBe(true);
    expect(isQuiet("03:00", "08:00")).toBe(true);
    expect(isQuiet("07:59", "08:00")).toBe(true);
    expect(isQuiet("08:00", "08:00")).toBe(false);
    // A digest time after 22:00 leaves only the stretch between them.
    expect(isQuiet("22:30", "23:00")).toBe(true);
    expect(isQuiet("23:30", "23:00")).toBe(false);
    expect(isQuiet("03:00", "23:00")).toBe(false);
  });
});

describe("bursts", () => {
  test("at most 5 alerts each, worst first then newest; the rest fold into one summary", () => {
    const fs = [
      finding("A", "HIGH", "2026-01-01", 1),
      finding("B", "CRITICAL", "2025-01-01", 2),
      finding("C", "HIGH", "2026-06-01", 3),
      finding("D", "MALWARE", "2024-01-01", 4),
      finding("E", "UNKNOWN", "2026-01-01", 5),
      finding("F", "HIGH", "2020-01-01", 6),
      finding("G", "HIGH", "2021-01-01", 7),
    ];
    const plan = planSends(fs);
    expect(plan.single.map((f) => f.canonical)).toEqual(["D", "B", "C", "A", "G"]);
    expect(plan.folded.map((f) => f.canonical)).toEqual(["F", "E"]);
    expect(planSends(fs.slice(0, 3)).folded).toEqual([]);
  });

  test("the baseline fits one message: totals, the 10 worst, the rest counted by package", () => {
    const many = Array.from({ length: 60 }, (_, i) => ({
      ...finding(`GHSA-${i}`, i % 3 ? "HIGH" : "CRITICAL", `2026-01-${(i % 28) + 1}`, i % 4),
      summary: "x".repeat(300),
    }));
    const text = formatBaseline(many, { repos: ["app"], watched: 140, min: "high" });
    expect(text.length).toBeLessThanOrEqual(MAX_MESSAGE);
    expect(text).toContain("20 CRITICAL");
    expect(text).toContain("40 HIGH");
    expect(text).toMatch(/and \d+ more: pkg\d ×\d+/);
    expect(formatBaseline([], { repos: ["app"], watched: 3, min: "critical" })).toContain(
      "No open Advisories",
    );
  });

  test("an alert escapes OSV text and names every affected repo with its file", () => {
    const f: Finding = {
      ...finding("GHSA-35jh-r3h4-6jhm", "HIGH", "2026-01-01"),
      ids: ["GHSA-35jh-r3h4-6jhm", "CVE-2021-23337"],
      summary: "Command <injection> & more",
      fix: "4.17.21",
      hits: [
        { repo: "my-app", dep: dep("lodash", "4.17.20", "package-lock.json") },
        { repo: "cli", dep: dep("lodash", "4.17.19") },
      ],
    };
    const html = formatAlert(f);
    expect(html).toContain("🚨 HIGH · <b>lodash 4.17.20</b> (npm)");
    expect(html).toContain("Command &lt;injection&gt; &amp; more");
    expect(html).toContain("Repos: my-app (package-lock.json), cli (package.json, 4.17.19)");
    expect(html).toContain("Fix: upgrade to ≥ 4.17.21");
    expect(html).toContain("https://osv.dev/vulnerability/GHSA-35jh-r3h4-6jhm");
    expect(html).toContain("https://github.com/advisories/GHSA-35jh-r3h4-6jhm");
    expect(formatAlert({ ...f, severity: "MALWARE", fix: null })).toMatch(
      /^🦠 MALWARE[\s\S]*No fixed version yet/,
    );
  });
});

describe("withdrawals", () => {
  test("a duplicate names the id it lives on as; anything else gives its date and reason", () => {
    expect(
      withdrawalText({
        id: "GHSA-aaaa-aaaa-aaaa",
        withdrawn: "2026-12-01T10:00:00Z",
        summary: "Duplicate Advisory: XSS in foo",
        details:
          "## Duplicate Advisory\nThis advisory has been withdrawn because it is a duplicate of GHSA-bbbb-bbbb-bbbb. This link is maintained to preserve external references.",
      }),
    ).toBe(
      '↩️ Withdrawn: GHSA-aaaa-aaaa-aaaa was a duplicate advisory. It lives on as <a href="https://osv.dev/vulnerability/GHSA-bbbb-bbbb-bbbb">GHSA-bbbb-bbbb-bbbb</a>.',
    );
    expect(
      withdrawalText({
        id: "GHSA-cccc-cccc-cccc",
        withdrawn: "2026-12-02T10:00:00Z",
        details: "This advisory was withdrawn because the <code> is not affected. Details follow.",
      }),
    ).toBe(
      "↩️ Withdrawn on 2026-12-02: GHSA-cccc-cccc-cccc (This advisory was withdrawn because the &lt;code&gt; is not affected.)",
    );
  });
});

describe("GitHub fallback", () => {
  test("a GitHub advisory counts only for the versions in its vulnerable range", () => {
    expect(inRange("4.17.20", ">= 4.0.0, <= 4.17.23")).toBe(true);
    expect(inRange("4.18.0", ">= 4.0.0, <= 4.17.23")).toBe(false);
    expect(inRange("2.0.1", "< 2.2.0")).toBe(true);
    expect(inRange("1.0.1", "= 1.0.0")).toBe(false);
    expect(inRange("1.0.0", null)).toBe(true);
  });
});
