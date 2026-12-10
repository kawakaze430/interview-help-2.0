"use server";

import { createHash } from "node:crypto";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import type { Prisma } from "@/generated/prisma/client";
import { DocumentKind, VersionCause } from "@/generated/prisma/enums";
import { action, ActionError } from "@/lib/action";
import { sourcesFor, unverifiedFacts } from "@/lib/ai/fact-guard";
import { extractedSchema, unitsSchema, type Unit } from "@/lib/application-data";
import { readJson } from "@/lib/application-documents";
import { atsRoleEvidence, scoreAtsResume } from "@/lib/ats-score";
import { updateDocuments } from "@/lib/document-units";
import { readFrozenCopy } from "@/lib/frozen-copy";
import { prisma } from "@/lib/prisma";
import { loadProfile } from "@/lib/profile-data";
import { loadProfileSettings } from "@/lib/profiles";
import { sectionLayoutSchema } from "@/lib/resume-sections";

const fixInput = z.object({ id: z.string().min(1), keyword: z.string().trim().min(1).max(160) });

export type AtsKeywordFix = {
  keyword: string;
  unitId: string;
  unitLabel: string;
  evidence: string;
  before: string;
  after: string;
  revision: string;
};

async function keywordFix(db: Prisma.TransactionClient, id: string, keyword: string, units: readonly Unit[]): Promise<AtsKeywordFix> {
  const application = await db.application.findUnique({
    where: { id },
    select: {
      title: true, role: true, language: true, profileId: true, frozen: true, sections: true, extracted: true,
      knownGaps: { select: { requirement: true } },
    },
  });
  if (!application) throw new ActionError("That application no longer exists.");

  const copy = readFrozenCopy(application.frozen);
  const [profile, sections] = await Promise.all([
    copy ? { ...copy.profile, photo: null } : loadProfile(application.profileId, db),
    readJson(sectionLayoutSchema, application.sections) ?? loadProfileSettings(application.profileId, db).then((settings) => settings.resumeSections),
  ]);
  const requirements = readJson(extractedSchema, application.extracted)?.requirements ?? [];
  const knownGaps = application.knownGaps.map(({ requirement }) => requirement);
  const ats = scoreAtsResume({ profile, units, requirements, role: application.role || application.title, sections, language: application.language, knownGaps });
  const term = ats.keywords.find((row) => row.keyword === keyword && row.status === "supported" && row.fixable);
  if (!term) {
    throw new ActionError("This keyword no longer has an eligible fix in the current resume. Check its latest ATS results.");
  }

  const candidate = atsRoleEvidence(profile, units, keyword, sections)[0];
  const unit = candidate && units.find(({ id }) => id === candidate.unitId);
  if (!unit || unverifiedFacts(candidate.evidence, sourcesFor(profile, null, "")).length > 0) {
    throw new ActionError("There is no verified bullet to add for this keyword.");
  }

  // Preserve the existing bullets. The only addition is the candidate's own wording from this role or project.
  const before = unit.text;
  const separator = before && !before.endsWith("\n") ? "\n" : "";
  const after = `${before}${separator}${candidate.evidence}`;
  if (after.length > 10_000) throw new ActionError("This resume section is too long to add another bullet.");

  const revision = createHash("sha256").update(JSON.stringify([id, term, units, unit.id, candidate.evidence])).digest("hex");
  return { keyword, unitId: unit.id, unitLabel: unit.label, evidence: candidate.evidence, before, after, revision };
}

/** Shows a candidate-authored bullet in context without changing the resume. */
export const previewAtsKeywordFix = action(fixInput, async ({ id, keyword }) => {
  return prisma.$transaction(async (tx) => {
    const document = await tx.document.findUnique({
      where: { applicationId_kind: { applicationId: id, kind: DocumentKind.RESUME } },
      select: { units: true },
    });
    if (!document) throw new ActionError("Create a tailored resume before fixing a keyword.");
    return keywordFix(tx, id, keyword, unitsSchema.parse(document.units));
  });
});

/** Saves the reviewed suggestion if its evidence and draft still match. */
export const applyAtsKeywordFix = action(
  fixInput.extend({ revision: z.string().regex(/^[a-f0-9]{64}$/) }),
  async ({ id, keyword, revision }) => {
    const result = await updateDocuments(id, async (documents, tx) => {
      const units = documents[DocumentKind.RESUME];
      if (!units) throw new ActionError("The tailored resume is no longer available.");

      const fix = await keywordFix(tx, id, keyword, units);
      if (fix.revision !== revision) throw new ActionError("The resume, profile evidence or requirement changed. Preview the fix again.");

      const unit = units.find(({ id }) => id === fix.unitId)!;
      const previous = { ...unit };
      unit.text = fix.after;
      return { previous, unit: { ...unit } };
    }, { version: { cause: VersionCause.REGENERATED, detail: "ATS keyword fix" } });
    revalidatePath(`/applications/${id}`);
    return result;
  },
);
