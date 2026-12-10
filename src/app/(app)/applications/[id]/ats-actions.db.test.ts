import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Extracted } from "@/lib/application-data";
import { createTestClient, resetDatabase, TEST_PROFILE_ID } from "@/test/db";

import { restoreUnit } from "./actions";
import { applyAtsKeywordFix, previewAtsKeywordFix } from "./ats-actions";

const db = vi.hoisted(() => ({ client: undefined as ReturnType<typeof createTestClient> | undefined }));
vi.mock("@/lib/prisma", async () => {
  const { createTestClient } = await import("@/test/db");
  db.client = createTestClient();
  return { prisma: db.client };
});
const auth = vi.hoisted(() => ({ signedIn: true }));
vi.mock("@/lib/auth/session", () => ({
  getSession: async () => auth.signedIn ? { persistent: false, issuedAt: new Date(), expiresAt: new Date(Date.now() + 60_000) } : null,
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const prisma = () => db.client!;
const id = "app-1";
const request = { id, keyword: "SQL" };
const evidence = "Audited inventory feeds with SQL and cut reconciliation time by 20%.";
const changedError = "The resume, profile evidence or requirement changed. Preview the fix again.";
const resume = [
  { id: "summary", label: "Summary", text: "Analyst and report author" },
  { id: "experience:e1", label: "Northwind", text: "Built a reporting dashboard" },
  { id: "experience:e2", label: "Labyrinth", text: "Maintained the reconciliation process", unverified: ["existing flag"] },
];
const extracted = {
  title: "Reporting analyst", company: null, role: "Analyst", location: null, mode: null, salary: null, deadline: null,
  requirements: [
    { text: "Experience using SQL", kind: "skill", skill: "SQL", years: null, language: null },
    { text: "Experience using Rust", kind: "skill", skill: "Rust", years: null, language: null },
  ],
  asksForReferences: false, language: "English",
} satisfies Extracted;

beforeEach(async () => {
  auth.signedIn = true;
  await resetDatabase(prisma());
  await prisma().experience.createMany({ data: [
    { id: "e1", profileId: TEST_PROFILE_ID, role: "Designer", bullets: "Built a reporting dashboard" },
    { id: "e2", profileId: TEST_PROFILE_ID, role: "Analyst", bullets: evidence },
  ] });
  await prisma().application.create({ data: {
    id, profileId: TEST_PROFILE_ID, title: "Reporting analyst", postingText: "Rust development at scale. Experience using SQL.", extracted,
    documents: { create: [{ kind: "RESUME", units: resume }] },
  } });
});

afterAll(() => prisma().$disconnect());

const resumeKey = { applicationId_kind: { applicationId: id, kind: "RESUME" as const } };
const document = () => prisma().document.findUniqueOrThrow({ where: resumeKey, include: { versions: true } });

async function preview() {
  const result = await previewAtsKeywordFix(request);
  if (!result.ok) throw new Error(result.error);
  return result.data;
}

describe("an ATS keyword fix", () => {
  it("previews the exact candidate-authored bullet from the matching role and can apply and undo it", async () => {
    const fix = await preview();
    expect(fix).toMatchObject({ unitId: "experience:e2", evidence, before: resume[2].text, after: `${resume[2].text}\n${evidence}` });
    expect(await document()).toMatchObject({ units: resume, versions: [] });

    const applied = await applyAtsKeywordFix({ ...request, revision: fix.revision });
    if (!applied.ok) throw new Error(applied.error);
    const { previous, unit } = applied.data;
    expect(previous).toEqual(resume[2]);
    expect(unit).toEqual({ ...resume[2], text: fix.after });
    expect(await document()).toMatchObject({ units: [resume[0], resume[1], unit], versions: [{ cause: "REGENERATED", detail: "ATS keyword fix" }] });
    expect(await previewAtsKeywordFix(request)).toMatchObject({ ok: false });

    expect(await restoreUnit({ id, document: "RESUME", unitId: unit.id, text: previous.text, unverified: previous.unverified, expected: unit.text })).toMatchObject({ ok: true });
    expect(await document()).toMatchObject({ units: resume });
  });

  it("rejects posting text or a general profile skill as evidence for a role bullet", async () => {
    await prisma().skill.create({ data: { profileId: TEST_PROFILE_ID, name: "Rust" } });
    expect(await previewAtsKeywordFix({ id, keyword: "Rust" })).toMatchObject({ ok: false });
    expect(await previewAtsKeywordFix({ id, keyword: "Reporting" })).toMatchObject({ ok: false });
    expect(await document()).toMatchObject({ units: resume, versions: [] });
  });

  it("rejects a prior revision after the resume is edited", async () => {
    const fix = await preview();
    const changed = [resume[0], resume[1], { ...resume[2], text: "Rewrote this in another tab" }];
    await prisma().document.update({ where: resumeKey, data: { units: changed } });
    expect(await applyAtsKeywordFix({ ...request, revision: fix.revision })).toEqual({ ok: false, error: changedError });
    expect(await document()).toMatchObject({ units: changed, versions: [] });
  });

  it("rejects a prior revision after the evidence bullet is replaced", async () => {
    const fix = await preview();
    await prisma().experience.update({ where: { id: "e2" }, data: { bullets: "Reviewed monthly SQL reports." } });
    expect(await applyAtsKeywordFix({ ...request, revision: fix.revision })).toEqual({ ok: false, error: changedError });
    expect(await document()).toMatchObject({ units: resume, versions: [] });
  });

  it("rechecks the posting requirements before applying a preview", async () => {
    const fix = await preview();
    const requirements = [{ ...extracted.requirements[0], text: "Expert knowledge of SQL" }, extracted.requirements[1]];
    await prisma().application.update({ where: { id }, data: { extracted: { ...extracted, requirements } } });
    expect(await applyAtsKeywordFix({ ...request, revision: fix.revision })).toEqual({ ok: false, error: changedError });
    await prisma().application.update({ where: { id }, data: { extracted: { ...extracted, requirements: [] } } });
    expect(await applyAtsKeywordFix({ ...request, revision: fix.revision })).toMatchObject({ ok: false });
    expect(await document()).toMatchObject({ units: resume, versions: [] });
  });

  it("keeps the user's explicit gaps and hidden resume sections out of suggestions", async () => {
    await prisma().knownGap.create({ data: { applicationId: id, requirement: "Experience using SQL" } });
    expect(await previewAtsKeywordFix(request)).toMatchObject({ ok: false });
    await prisma().knownGap.deleteMany({ where: { applicationId: id } });
    await prisma().application.update({ where: { id }, data: { sections: { order: [], off: ["experience"] } } });
    expect(await previewAtsKeywordFix(request)).toMatchObject({ ok: false });
  });

  it("requires a session to read or apply suggestions", async () => {
    const fix = await preview();
    auth.signedIn = false;
    expect(await previewAtsKeywordFix(request)).toMatchObject({ ok: false });
    expect(await applyAtsKeywordFix({ ...request, revision: fix.revision })).toMatchObject({ ok: false });
    expect(await document()).toMatchObject({ units: resume, versions: [] });
  });
});
