import { verifySession } from "@/lib/auth/session";
import { CASE_STUDY_CATALOG } from "@/lib/prod/f57-domain-case-study";
import CasePlayer from "./case-player";

export default async function Page() {
  await verifySession();
  return <CasePlayer catalog={Object.values(CASE_STUDY_CATALOG).flat().map(c => ({
    caseId: c.caseId, pack: c.pack, title: c.title, durationMin: c.durationMin, prompt: c.prompt, difficulty: c.difficulty, exhibits: c.exhibits,
  }))} />;
}
