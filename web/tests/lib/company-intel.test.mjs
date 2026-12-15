// /companies pure module: keys, sanitizing, ratings, aggregate, CSV, headcount.
// Run:  node --test tests/lib/company-intel.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SHEET_HEADERS, DEFAULT_WEIGHTS, MAP_AXES, companyKey, sanitizeIntel, sanitizeUserEdits,
  effectiveRatings, compositeScore, aggregateCompanies, toCsv, parseHeadcount, mapScale,
} from "../../src/lib/company-intel.mjs";

const NOW = "2026-12-13T10:00:00.000Z";

test("companyKey strips legal suffixes and blanks withheld employers", () => {
  assert.equal(companyKey("Acme, Inc."), "acme");
  assert.equal(companyKey("  Acme Corp "), "acme");
  assert.equal(companyKey("Acme Co., Ltd."), "acme");
  assert.equal(companyKey("Siemens AG"), "siemens");
  assert.equal(companyKey("Adyen B.V."), "adyen");
  assert.equal(companyKey("Acme Labs"), "acmelabs");
  assert.equal(companyKey("Costco"), "costco");
  assert.equal(companyKey("Visa"), "visa");
  assert.equal(companyKey("?"), "");
  assert.equal(companyKey(""), "");
  assert.equal(companyKey(undefined), "");
  assert.equal(companyKey("Confidential"), "");
});

test("sanitizeIntel caps strings, filters URLs, clamps scores", () => {
  const rec = sanitizeIntel({
    name: "  Acme\u0000 Inc ",
    industry: "x".repeat(500),
    coreValues: "v".repeat(900),
    website: "javascript:alert(1)",
    linkedin: "https://www.linkedin.com/company/acme",
    ownership: "Publicly traded",
    competitors: "Globex, Initech; Globex",
    founded: 2012,
    news: [{ headline: "Raised", date: "2026-01-02", url: "ftp://x" }, { url: "https://a.test" }],
    sources: ["https://acme.test/about", { title: "Bad", url: "not a url" }, { title: "Dup", url: "https://acme.test/about" }],
    ai: { roleFit: { score: 7.4, why: "Strong" }, comp: { score: "nope" }, interest: { score: 5 } },
  }, { now: NOW, cli: "claude" });
  assert.equal(rec.name, "Acme Inc");
  assert.equal(rec.industry.length, 200);
  assert.equal(rec.coreValues.length, 600);
  assert.equal(rec.website, "");
  assert.equal(rec.linkedin, "https://www.linkedin.com/company/acme");
  assert.equal(rec.ownership, "public");
  assert.deepEqual(rec.competitors, ["Globex", "Initech"]);
  assert.equal(rec.founded, "2012");
  assert.deepEqual(rec.news, [{ headline: "Raised", date: "2026-01-02", url: "" }]);
  assert.deepEqual(rec.sources, [{ title: "", url: "https://acme.test/about" }]);
  assert.deepEqual(rec.ai, { roleFit: { score: 5, why: "Strong" }, comp: null });
  assert.equal("interest" in rec.ai, false);
  assert.equal(rec.researchedAt, NOW);
  assert.equal(rec.cli, "claude");
});

test("sanitizeIntel caps news at 5 and sources at 8", () => {
  const rec = sanitizeIntel({
    news: Array.from({ length: 9 }, (_, i) => ({ headline: `h${i}` })),
    sources: Array.from({ length: 12 }, (_, i) => ({ url: `https://s.test/${i}` })),
  }, { now: NOW, cli: "codex" });
  assert.equal(rec.news.length, 5);
  assert.equal(rec.sources.length, 8);
});

test("sanitizeIntel returns null for junk or a name-only object", () => {
  for (const junk of [null, "text", 42, [], [{ name: "Acme" }]]) assert.equal(sanitizeIntel(junk, { now: NOW, cli: "x" }), null);
  assert.equal(sanitizeIntel({ name: "Acme", website: "nope", ai: { roleFit: null } }, { now: NOW, cli: "x" }), null);
  assert.ok(sanitizeIntel({ name: "Acme", ai: { comp: { score: 3, why: "ok" } } }, { now: NOW, cli: "x" }));
});

test("sanitizeUserEdits keeps present keys, null clears, junk refused", () => {
  assert.deepEqual(sanitizeUserEdits({ interest: 4.6, roleFit: null, comp: "2", board: true, notes: " hi\r\nthere\u0007 " }),
    { interest: 5, roleFit: null, comp: 2, board: true, notes: "hi\nthere" });
  assert.deepEqual(sanitizeUserEdits({ interest: "" }), { interest: null });
  assert.deepEqual(sanitizeUserEdits({ notes: "n".repeat(1500) }).notes.length, 1000);
  assert.equal(sanitizeUserEdits({ interest: 0, comp: 9, board: "yes", other: 1 }), null);
  assert.equal(sanitizeUserEdits(null), null);
  assert.equal(sanitizeUserEdits([]), null);
});

test("effectiveRatings: user wins, AI fills roleFit/comp, interest never from AI", () => {
  const intel = { ai: { roleFit: { score: 3, why: "" }, comp: { score: 4, why: "" }, interest: { score: 5 } } };
  assert.deepEqual(effectiveRatings(intel, { roleFit: 5, comp: null }), {
    roleFit: { value: 5, from: "you" },
    interest: null,
    comp: { value: 4, from: "ai" },
  });
  assert.deepEqual(effectiveRatings(intel, { interest: 2 }).interest, { value: 2, from: "you" });
  assert.deepEqual(effectiveRatings(null, undefined), { roleFit: null, interest: null, comp: null });
});

test("compositeScore renormalizes over known ratings", () => {
  const r = (roleFit, interest, comp) => ({
    roleFit: roleFit && { value: roleFit, from: "you" },
    interest: interest && { value: interest, from: "you" },
    comp: comp && { value: comp, from: "ai" },
  });
  assert.equal(compositeScore(r(5, 5, 5), DEFAULT_WEIGHTS), 100);
  assert.equal(compositeScore(r(1, 1, 1), DEFAULT_WEIGHTS), 0);
  // (2*1 + 2*0.5) / 4 = 0.75 with comp unknown
  assert.equal(compositeScore(r(5, 3, null), DEFAULT_WEIGHTS), 75);
  assert.equal(compositeScore(r(null, null, null), DEFAULT_WEIGHTS), null);
  assert.equal(compositeScore(r(5, null, null), { roleFit: 0, interest: 2, comp: 1 }), null);
  assert.equal(compositeScore(r(5, 1, null), { roleFit: 0, interest: 2, comp: 1 }), 0);
  assert.equal(compositeScore({ roleFit: 4 }, undefined), 75);
});

test("aggregateCompanies merges sources by key, names, counts, caps and sorts", () => {
  const rows = aggregateCompanies({
    applications: [
      { company: "Acme Inc", role: "PM", url: "[ad](https://acme.test/1)", status: "Applied", score: "4.2/5" },
      { company: "acme", role: "Designer", url: "https://acme.test/2", status: "Evaluated", score: "3.1/5" },
      { company: "?", role: "Mystery", url: "https://x.test", status: "Applied", score: "4/5" },
    ],
    inbox: [
      { company: "ACME", role: "Eng 1", url: "https://acme.test/3", location: "Remote", compensation: "" },
      { company: "Acme", role: "Eng 2", url: "https://acme.test/4", location: "remote", compensation: "$150k" },
      { company: "Acme", role: "Eng 3", url: "https://acme.test/5", location: "NYC" },
      { company: "Acme", role: "dup", url: "https://acme.test/2" },
      { company: "Globex", role: "Eng", url: "https://globex.test/1" },
    ],
    watched: ["Initech", "Globex Corporation"],
    store: {
      version: 1,
      weights: DEFAULT_WEIGHTS,
      companies: {
        hooli: { name: "Hooli", user: { board: true, interest: 4 } },
        acme: { name: "", intel: { name: "Acme" } },
      },
    },
  });
  assert.deepEqual(rows.map((r) => r.key), ["hooli", "acme", "globex", "initech"]);
  const [hooli, acme, globex, initech] = rows;
  assert.equal(hooli.board, true);
  assert.equal(hooli.openRoles + hooli.inTracker, 0);
  assert.deepEqual(hooli.user, { board: true, interest: 4 });
  assert.equal(acme.name, "Acme Inc");
  assert.equal(acme.inTracker, 2);
  assert.equal(acme.openRoles, 4);
  assert.deepEqual(acme.statuses, ["Applied", "Evaluated"]);
  assert.equal(acme.bestScore, 4.2);
  assert.equal(acme.postingPay, "$150k");
  assert.deepEqual(acme.locations, ["Remote", "NYC"]);
  assert.deepEqual(acme.jobs.map((j) => j.url), ["https://acme.test/1", "https://acme.test/2", "https://acme.test/3", "https://acme.test/4"]);
  assert.deepEqual(acme.intel, { name: "Acme" });
  assert.equal(globex.name, "Globex");
  assert.equal(globex.watched, true);
  assert.equal(initech.watched, true);
  assert.equal(initech.openRoles, 0);
  assert.equal(rows.some((r) => r.name === "?"), false);
});

test("aggregateCompanies tolerates a bare checkout", () => {
  assert.deepEqual(aggregateCompanies({}), []);
});

test("toCsv: header row, quoting, job cells, formula guard", () => {
  const [row] = aggregateCompanies({
    applications: [{ company: "=HYPERLINK(\"x\")", role: "PM, Growth", url: "https://e.test/1", status: "Applied", score: "4/5" }],
    store: {
      companies: {
        hyperlinkx: {
          name: "=HYPERLINK(\"x\")",
          user: { interest: 5 },
          intel: {
            industry: "Fintech", ownership: "private", competitors: ["A", "B"], founded: "2015",
            news: [{ headline: "Raised", date: "2026-01-02", url: "https://n.test" }],
            ai: { roleFit: { score: 4, why: "" }, comp: null },
          },
        },
      },
    },
  });
  const csv = toCsv([row], DEFAULT_WEIGHTS);
  const lines = csv.split("\r\n");
  assert.equal(lines[0], SHEET_HEADERS.join(","));
  assert.equal(SHEET_HEADERS.length, 25);
  assert.ok(csv.endsWith("\r\n"));
  assert.ok(lines[1].startsWith(`"'=HYPERLINK(""x"")",Fintech,`));
  assert.ok(csv.includes(`,Private,`));
  assert.ok(csv.includes(`"A, B"`));
  assert.ok(csv.includes(`"https://e.test/1\nPM, Growth"`));
  // roleFit 4 (ai), interest 5 (you), comp blank, score (2*0.75 + 2*1) / 4 = 88
  assert.ok(csv.includes(`,4,5,,88,`));
  assert.ok(csv.includes(`2026-01-02 Raised (https://n.test)`));
});

test("parseHeadcount", () => {
  assert.equal(parseHeadcount("10k+"), 10000);
  assert.equal(parseHeadcount("51-200"), 125);
  assert.equal(parseHeadcount("1,001-5,000 employees"), 3000);
  assert.equal(parseHeadcount("11-50 employees"), 30);
  assert.equal(parseHeadcount("about 500 members"), 500);
  assert.equal(parseHeadcount("1.5M"), 1500000);
  assert.equal(parseHeadcount(""), null);
  assert.equal(parseHeadcount("unknown"), null);
});

test("MAP_AXES ids and getters", () => {
  assert.deepEqual(MAP_AXES.map((a) => a.id), ["roleFit", "interest", "comp", "score", "openRoles", "employees", "founded"]);
  const row = { openRoles: 3, intel: { employees: "51-200", founded: "Founded in 2014", ai: { roleFit: { score: 2 } } }, user: { interest: 4 } };
  const get = (id) => MAP_AXES.find((a) => a.id === id).get(row, DEFAULT_WEIGHTS);
  assert.equal(get("roleFit"), 2);
  assert.equal(get("interest"), 4);
  assert.equal(get("comp"), null);
  assert.equal(get("openRoles"), 3);
  assert.equal(get("employees"), 125);
  assert.equal(get("founded"), 2014);
  assert.equal(MAP_AXES.find((a) => a.id === "employees").log, true);
});

test("mapScale: whole ticks for counts and years, labelled ends inside one decade", () => {
  const axis = (id) => MAP_AXES.find((a) => a.id === id);
  const ticks = (id, values) => { const s = mapScale(axis(id), values, 0, 100); return s.ticks.map(s.label); };
  assert.deepEqual(ticks("openRoles", [0, 3]), ["0", "1", "2", "3"]);
  assert.deepEqual(ticks("openRoles", [0, 0]), ["0", "1"]);
  assert.deepEqual(ticks("openRoles", [2, 13]), ["0", "5", "10", "15"]);
  assert.deepEqual(ticks("employees", [125, 350]), ["125", "350"]);
  assert.deepEqual(ticks("founded", [2010]), ["2009", "2010", "2011"]);
  assert.deepEqual(ticks("roleFit", [3]), ["1", "2", "3", "4", "5"]);
  assert.deepEqual(ticks("score", [40]), ["0", "25", "50", "75", "100"]);
});
