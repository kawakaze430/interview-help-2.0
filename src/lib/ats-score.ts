import type { ThemeLayout } from "@/generated/prisma/enums";
import type { Requirement, Unit } from "@/lib/application-data";
import { citationText } from "@/lib/citation";
import { documentLabels } from "@/lib/document-labels";
import type { ProfileData } from "@/lib/profile";
import { resumeContent, sectionsWithContent } from "@/lib/resume-content";
import { customKey, DEFAULT_SECTION_LAYOUT, sectionOfUnit, shownSections, type SectionLayout } from "@/lib/resume-sections";
import { bulletLines } from "@/lib/unit-text";

type AtsTerm = { keyword: string; requirement: string };
export type AtsKeyword = AtsTerm & {
  status: "present" | "supported" | "gap";
  evidence: string | null;
  fixable: boolean;
};

type AtsFactor = {
  key: "keywords" | "role" | "impact" | "format";
  label: string;
  score: number | null;
  detail: string;
};

export type AtsAnalysis = { score: number | null; factors: AtsFactor[]; keywords: AtsKeyword[] };

type AtsResumeInput = {
  profile: ProfileData;
  units: readonly Unit[] | null;
  requirements: readonly Requirement[];
  role: string;
  sections?: SectionLayout;
  layout?: ThemeLayout;
  language?: string | null;
  knownGaps?: readonly string[];
};

const normalized = (text: string) => text.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu, " ");
const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whole terms, including punctuation used in skill names such as C++ and Node.js. */
export function containsAtsKeyword(text: string, keyword: string): boolean {
  const term = normalized(keyword);
  if (!/[\p{L}\p{N}]/u.test(term)) return false;
  const pattern = `(?<![\\p{L}\\p{N}_+#])(?<![\\p{L}\\p{N}]\\.)${escapeRegex(term)}(?![\\p{L}\\p{N}_+#]|\\.[\\p{L}\\p{N}])`;
  return new RegExp(pattern, "u").test(normalized(citationText(text)));
}

/** A skill or language counts only when it appears in the requirement's own words. */
export function atsKeywords(requirements: readonly Requirement[]): AtsTerm[] {
  return requirements.flatMap((requirement) => {
    const keyword = requirement.kind === "skill" ? requirement.skill : requirement.kind === "language" ? requirement.language : null;
    if (!keyword?.trim() || !containsAtsKeyword(requirement.text, keyword)) return [];
    return [{ keyword: keyword.trim(), requirement: requirement.text }];
  });
}

const tentative = /\b(?:no (?:experience|knowledge)|lack(?:ing)? (?:experience|knowledge)|(?:never|not|haven['’]t) (?:used|worked with)|without|unfamiliar with|new to|currently learning|(?:hope|plan) to learn|interested in learning)\b/iu;

/** Use a candidate's recorded bullet as evidence, with its wording intact. */
export function atsRoleEvidence(profile: ProfileData, units: readonly Unit[], keyword: string, sections = DEFAULT_SECTION_LAYOUT) {
  const roles = new Map<string, { role: string; bullets: string }>([
    ...profile.experience.map((entry) => [`experience:${entry.id}`, { role: entry.role, bullets: entry.bullets }] as const),
    ...profile.projects.map((entry) => [`project:${entry.id}`, { role: entry.name, bullets: entry.bullets }] as const),
  ]);

  return units.flatMap(({ id }) => {
    const role = roles.get(id);
    const section = sectionOfUnit(id, profile);
    if (!role || !section || sections.off.includes(section)) return [];
    const evidence = bulletLines(role.bullets).split("\n").find((line) => !tentative.test(line) && containsAtsKeyword(line, keyword));
    return evidence ? [{ unitId: id, role: role.role, evidence }] : [];
  });
}

/** Evidence for an omitted term. Keep contact details and private profile notes out of the analysis. */
function profileEvidence(profile: ProfileData, keyword: string): string | null {
  const typed = [...profile.skills, ...profile.languages].find((entry) => normalized(entry.name) === normalized(keyword));
  if (typed) return typed.name;

  const entries = [
    ...profile.experience.map((entry) => ({ label: entry.role, text: [entry.role, ...bulletLines(entry.bullets).split("\n")] })),
    ...profile.projects.map((entry) => ({ label: entry.name, text: [entry.name, ...bulletLines(entry.bullets).split("\n")] })),
    ...profile.education.map((entry) => ({ label: entry.degree, text: [entry.degree, entry.notes] })),
    ...profile.certifications.map((entry) => ({ label: entry.name, text: [entry.name] })),
    ...profile.publications.map((entry) => ({ label: "Publication", text: [entry.citation] })),
    ...profile.customSections.flatMap((section) => section.items.map((entry) => ({ label: section.title, text: [entry.title, entry.details] }))),
  ];
  const entry = entries.find(({ text }) => text.some((line) => !tentative.test(line) && containsAtsKeyword(line, keyword)));
  return entry ? entry.label.trim() || "Profile entry" : null;
}

function visibleResume(profile: ProfileData, units: readonly Unit[], sections: SectionLayout, language?: string | null) {
  const resume = resumeContent(profile, { units: [...units] }, documentLabels(language));
  const shown = new Set(shownSections(sections, sectionsWithContent(resume)));
  const roles = [
    ...(shown.has("experience") ? resume.experience : []),
    ...(shown.has("volunteering") ? resume.volunteering : []),
  ];
  const projects = shown.has("projects") ? resume.projects : [];
  const bullets = [...roles, ...projects].flatMap((entry) => entry.bullets);
  const titles = [resume.headline, ...roles.map((entry) => entry.role)];
  const text = [
    ...titles,
    ...bullets,
    ...roles.flatMap((entry) => [entry.descriptor, ...entry.skills]),
    ...projects.flatMap((entry) => [entry.name, ...entry.skills]),
    ...(shown.has("summary") ? [resume.summary] : []),
    ...(shown.has("skills") ? [resume.skills] : []),
    ...(shown.has("languages") ? [resume.languages] : []),
    ...(shown.has("education") ? resume.education.flatMap((entry) => [entry.degree, entry.notes]) : []),
    ...(shown.has("certifications") ? resume.certifications.map((entry) => entry.name) : []),
    ...(shown.has("publications") ? resume.publications.map((entry) => entry.citation) : []),
    ...resume.customSections
      .filter((section) => shown.has(customKey(section.id)))
      .flatMap((section) => section.items.flatMap((entry) => [entry.title, entry.subtitle, ...entry.bullets])),
  ].flatMap((part) => part.split("\n").filter((line) => line.trim() !== ""));
  const hasStandardSection = ["experience", "volunteering", "projects", "education"].some((section) => shown.has(section));
  return { text, titles, bullets, hasStandardSection };
}

const percentage = (hit: number, total: number): number | null => total > 0 ? Math.round(100 * hit / total) : null;
const titleWords = (title: string) => (normalized(title).match(/[\p{L}\p{N}][\p{L}\p{N}+#]*/gu) ?? [])
  .filter((word) => !["and", "for", "in", "of", "the", "to"].includes(word));
const measurable = /(?:[$€£¥]\s*\d|\b\d[\d.,]*\s*(?:[%×]|(?:[kmb]|x|hours?|minutes?|days?|weeks?|months?|customers?|users?|clients?|projects?|teams?|people|requests?|campaigns?|tickets?|reports?|orders?|units?)\b))/iu;

export function scoreAtsResume({
  profile, units, requirements, role, sections = DEFAULT_SECTION_LAYOUT, layout, language, knownGaps = [],
}: AtsResumeInput): AtsAnalysis {
  if (!units?.length) return { score: null, factors: [], keywords: [] };

  const { text, titles, bullets, hasStandardSection } = visibleResume(profile, units, sections, language);
  if (text.length === 0) return { score: null, factors: [], keywords: [] };

  const terms = atsKeywords(requirements);
  const known = new Set(knownGaps.map(normalized));
  // The fit panel may store a longer wording for the same requirement.
  const termsWithKnownGap = new Set(terms
    .filter((term) => known.has(normalized(term.requirement)) || knownGaps.some((gap) => containsAtsKeyword(gap, term.keyword)))
    .map((term) => normalized(term.keyword)));
  const seen = new Set<string>();
  const keywords = terms.flatMap((term): AtsKeyword[] => {
    const key = normalized(term.keyword);
    if (seen.has(key)) return [];
    seen.add(key);
    if (termsWithKnownGap.has(key)) return [{ ...term, status: "gap", evidence: null, fixable: false }];
    if (text.some((part) => containsAtsKeyword(part, term.keyword))) {
      return [{ ...term, status: "present", evidence: null, fixable: false }];
    }
    const roleEvidence = atsRoleEvidence(profile, units, term.keyword, sections)[0];
    const evidence = roleEvidence?.role.trim() || profileEvidence(profile, term.keyword);
    return evidence || roleEvidence
      ? [{ ...term, status: "supported", evidence: evidence || "Profile bullet", fixable: Boolean(roleEvidence) }]
      : [{ ...term, status: "gap", evidence: null, fixable: false }];
  });

  const included = keywords.filter((term) => term.status === "present").length;
  const jobTitle = [...new Set(titleWords(role))];
  const bestTitle = Math.max(0, ...titles.map((title) => {
    const words = new Set(titleWords(title));
    return jobTitle.filter((word) => words.has(word)).length;
  }));
  const quantities = bullets.filter((bullet) => measurable.test(citationText(bullet))).length;
  const formatPassed = Number(hasStandardSection) + Number(layout === "SINGLE");
  const headingsDetail = hasStandardSection
    ? "A standard experience, project or education section is visible."
    : "No standard experience, project or education section is visible.";
  const layoutDetail = layout === "SINGLE"
    ? "The layout uses one column."
    : layout ? "The layout uses side headings or a sidebar." : "Layout is unavailable.";
  const factors: AtsFactor[] = [
    {
      key: "keywords", label: "Keyword coverage", score: percentage(included, keywords.length),
      detail: keywords.length ? `${included} of ${keywords.length} identifiable job keywords appear in the resume.` : "The saved posting has no identifiable skill or language keywords.",
    },
    {
      key: "role", label: "Role alignment", score: percentage(bestTitle, jobTitle.length),
      detail: jobTitle.length ? `${bestTitle} of ${jobTitle.length} job title terms match a visible resume role or headline.` : "No job title is available for comparison.",
    },
    {
      key: "impact", label: "Quantified impact", score: percentage(quantities, bullets.length),
      detail: bullets.length ? `${quantities} of ${bullets.length} visible role or project bullets contain a recognizable quantity.` : "The resume has no visible role or project bullets to assess.",
    },
    {
      key: "format", label: "Formatting", score: percentage(formatPassed, layout ? 2 : 1),
      detail: `${headingsDetail} ${layoutDetail}`,
    },
  ];

  const weights = { keywords: 45, role: 25, impact: 15, format: 15 };
  const available = factors.filter((factor) => factor.score !== null);
  const weight = available.reduce((total, factor) => total + weights[factor.key], 0);
  const points = available.reduce((total, factor) => total + weights[factor.key] * (factor.score ?? 0), 0);
  const score = keywords.length || jobTitle.length ? Math.round(points / weight) : null;
  return { score, factors, keywords };
}
