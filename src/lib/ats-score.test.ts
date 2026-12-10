import { describe, expect, it } from "vitest";

import type { Requirement, Unit } from "@/lib/application-data";
import { atsKeywords, atsRoleEvidence, containsAtsKeyword, scoreAtsResume } from "@/lib/ats-score";
import { demoProfile } from "@/lib/demo-profile";

const skill = (keyword: string, text = `Experience with ${keyword}`): Requirement => ({ kind: "skill", text, skill: keyword, years: null, language: null });
const unit = (id: string, text: string): Unit => ({ id, label: id, text });

function fixture() {
  const profile = demoProfile();
  profile.basics.headline = "Product Designer";
  profile.skills = [
    { id: "s1", name: "C++", group: "" },
    { id: "s2", name: "Git", group: "" },
  ];
  profile.experience = [{
    ...profile.experience[0],
    role: "Product Designer",
    bullets: "• Shipped dashboard updates using **Python**\n• Currently learning Kubernetes",
    skillIds: ["s1"],
  }];
  profile.projects = [{
    ...profile.projects[0],
    name: "Forecasting dashboard",
    bullets: "1. Built forecasting features with machine learning",
    skillIds: [],
  }];
  profile.facts = [{ id: "secret", text: "Private discussion about Helm" }];
  const units = [
    unit(`experience:${profile.experience[0].id}`, "Improved onboarding for 12 customers\nDocumented the workflow in 2025"),
    unit(`project:${profile.projects[0].id}`, "Presented findings"),
    unit("summary", "Designed JavaScript applications with Node.js"),
  ];
  return { profile, units, role: "Senior Product Designer", layout: "SINGLE" as const };
}

describe("ATS keywords", () => {
  it("matches complete terms across casing, emphasis and spacing", () => {
    expect(containsAtsKeyword("Developed with **C++** and NODE.JS.", "C++")).toBe(true);
    expect(containsAtsKeyword("Developed with **C++** and NODE.JS.", "node.js")).toBe(true);
    expect(containsAtsKeyword("Advanced data\u00a0   analysis.", "Data analysis")).toBe(true);
    expect(containsAtsKeyword("Designed JavaScript apps", "Java")).toBe(false);
    expect(containsAtsKeyword("Worked with C++ and C#", "C")).toBe(false);
    expect(containsAtsKeyword("Worked with Node.js", "JS")).toBe(false);
    expect(containsAtsKeyword("Documented the work", " ")).toBe(false);
  });

  it("requires the extracted named skill or language to occur in the original requirement", () => {
    expect(atsKeywords([
      skill("Git", "Experience with version control"),
      skill("C++", "Proficiency with C++"),
      { kind: "language", text: "Write fluently in Spanish", language: "Spanish", years: null, skill: null },
      { kind: "years", text: "4+ years of experience", years: 4, skill: null, language: null },
    ])).toEqual([
      { keyword: "C++", requirement: "Proficiency with C++" },
      { keyword: "Spanish", requirement: "Write fluently in Spanish" },
    ]);
  });
});

describe("the ATS estimate", () => {
  it("distinguishes printed terms, role evidence, profile-only skills and gaps", () => {
    const input = fixture();
    const result = scoreAtsResume({
      ...input,
      requirements: ["C++", "Node.js", "Python", "Git", "Kubernetes", "Helm", "Java", "machine learning"].map((name) => skill(name)),
    });
    expect(result.keywords.map(({ keyword, status, fixable }) => [keyword, status, fixable])).toEqual([
      ["C++", "present", false],
      ["Node.js", "present", false],
      ["Python", "supported", true],
      ["Git", "supported", false],
      ["Kubernetes", "gap", false],
      ["Helm", "gap", false],
      ["Java", "gap", false],
      ["machine learning", "supported", true],
    ]);
    expect(result.keywords.find(({ keyword }) => keyword === "Python")?.evidence).toBe("Product Designer");
    expect(result.keywords.find(({ keyword }) => keyword === "machine learning")?.evidence).toBe("Forecasting dashboard");
    expect(result.factors.map(({ key, score }) => [key, score])).toEqual([
      ["keywords", 25], ["role", 67], ["impact", 33], ["format", 100],
    ]);
    expect(result.score).toBe(48);
  });

  it("uses visible units and returns the profile bullet verbatim for an eligible role or project", () => {
    const { profile, units } = fixture();
    expect(atsRoleEvidence(profile, units, "Python")).toEqual([{
      unitId: units[0].id, role: "Product Designer", evidence: "Shipped dashboard updates using **Python**",
    }]);
    expect(atsRoleEvidence(profile, units, "machine learning")).toEqual([{
      unitId: units[1].id, role: "Forecasting dashboard", evidence: "Built forecasting features with machine learning",
    }]);
    expect(atsRoleEvidence(profile, units, "Kubernetes")).toEqual([]);
    expect(atsRoleEvidence(profile, units.slice(1), "Python")).toEqual([]);
    expect(atsRoleEvidence(profile, units, "Python", { order: [], off: ["experience"] })).toEqual([]);
    const result = scoreAtsResume({ ...fixture(), requirements: [skill("C++"), skill("Python")], sections: { order: [], off: ["experience"] } });
    expect(result.keywords.map(({ status, fixable }) => [status, fixable])).toEqual([["supported", false], ["supported", false]]);
  });

  it("does not double count repeated terms or offer a rewrite for explicitly declared gaps", () => {
    const result = scoreAtsResume({
      ...fixture(),
      requirements: [skill("Python"), skill("PYTHON", "Knowledge of PYTHON"), skill("C++")],
      knownGaps: ["Knowledge of PYTHON", "Must be confident writing daily in C++"],
    });
    expect(result.keywords.map(({ keyword, status, fixable }) => [keyword, status, fixable])).toEqual([
      ["Python", "gap", false],
      ["C++", "gap", false],
    ]);
    expect(result.factors.find(({ key }) => key === "keywords")?.score).toBe(0);
  });

  it("handles partial and missing inputs without assigning points for unavailable evidence", () => {
    const input = { ...fixture(), requirements: [] };
    expect(scoreAtsResume({ ...input, units: null })).toEqual({ score: null, factors: [], keywords: [] });
    expect(scoreAtsResume({ ...input, role: "" }).score).toBeNull();
    const partial = scoreAtsResume({ ...input, layout: "SPLIT" });
    expect(partial.factors.map(({ score }) => score)).toEqual([null, 67, 33, 50]);
    expect(partial.score).toBe(53);

    const complete = scoreAtsResume({ ...input, requirements: [skill("C++")], role: "Product Designer", units: [
      unit(input.units[0].id, "Improved onboarding for 12 customers"),
    ] });
    expect(complete.score).toBe(100);
  });
});
