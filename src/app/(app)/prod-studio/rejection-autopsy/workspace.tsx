"use client";

import Link from "next/link";
import { useState } from "react";
import type { CreateRejectionAutopsyInput as Review, InterviewStage, RejectionAutopsyResult as Result } from "@/lib/prod/f69-rejection-autopsy";
import { PracticeEditor, action, Field, panel } from "../practice-editor";

type Source = { id: string; label: string; notes: string[]; company: string };
function Queue({ saved, result, reviewId }: { saved: Review; result: Result; reviewId: string }) {
  const [state, setState] = useState("idle");
  if (!result.approvedDrills.length || !saved.interviewDateIso) return null;
  async function schedule() {
    if (!saved.interviewDateIso || Date.parse(saved.interviewDateIso) <= Date.now()) return setState("date");
    setState("working");
    try {
      const body = JSON.stringify({ interviewDateIso: saved.interviewDateIso, drills: result.approvedDrills.map(d => ({
        conceptId: d.drillId, title: d.drillPrompt.slice(0, 200), scorePct: 0, estimatedMinutes: 3,
      })) });
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([reviewId, body])));
      const key = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
      const response = await fetch("/api/v2/prod/weak-spot-scheduler", { method: "POST", body,
        headers: { "Content-Type": "application/json", "Idempotency-Key": "recovery-" + key } });
      if (!response.ok || !(await response.json()).id) throw Error();
      setState("saved");
    } catch { setState("failed"); }
  }
  return <div className={panel}>
    <p>Queue {result.approvedDrills.length} approved drills as new topics with a starting score of zero. This creates a schedule and uses one unit.</p>
    {state === "saved" ? <Link href="/prod-studio/weak-spot-scheduler" className="underline">Open scheduled reviews</Link> :
      <button type="button" disabled={state === "working"} className={action} onClick={() => void schedule()}>Queue approved drills</button>}
    {state === "date" && <p role="alert">Choose and save a future interview date.</p>}
    {state === "failed" && <p role="alert">Could not confirm the schedule. Check scheduler availability and retry.</p>}
  </div>;
}

export default function Workspace({ sources }: { sources: Source[] }) {
  return <PracticeEditor<Review, Result> title="Interview recovery plan" slug="rejection-autopsy" saveLabel="Review evidence"
    description="Compare direct feedback with your own debrief. Suggested drills are hypotheses. Select only those you want to practice."
    label={d => d.companyName + " · " + d.stageReached}
    initial={() => ({ companyName: "", stageReached: "SYSTEM_DESIGN", rejectionFeedback: "", debriefNotes: [], approved: [], simulateDegraded: false })}
    validate={d => d.approved?.length && !d.interviewDateIso ? "Set a date before scheduling." : undefined}
    renderResult={(r, saved, record) => <>
      <p>{r.linkedGapsCount} practice areas · {r.approvedDrills.length} approved</p>
      {record.dirty ? <p>Save your revisions before scheduling.</p> :
        <Queue key={JSON.stringify([record.id, r.approvedDrills, saved.interviewDateIso])} reviewId={record.id} saved={saved} result={r}/>}
    </>}>
    {({ draft: d, change, result, saved }) => {
      const sameEvidence = saved && d.companyName === saved.companyName && d.stageReached === saved.stageReached &&
        saved.rejectionFeedback === d.rejectionFeedback && saved.debriefNotes.join("\n") === d.debriefNotes.join("\n");
      return <>
      {sources.length > 0 && <details><summary>Use notes from an application</summary>
        {sources.map(s => <button type="button" key={s.id} className={action} onClick={() => change({
          companyName: s.company, debriefNotes: s.notes, rejectionFeedback: "", approved: [],
        })}>{s.label}</button>)}</details>}
      <Field label="Company" required value={d.companyName} onChange={companyName => change({ companyName, approved: [] })}/>
      <Field label="Interview stage" value={d.stageReached} options={["RECRUITER_SCREEN", "TECH_SCREEN", "SYSTEM_DESIGN", "ONSITE_LOOP", "HIRING_MANAGER", "FINAL_PANEL"]}
        onChange={v => change({ stageReached: v as InterviewStage, approved: [] })}/>
      <Field label="Feedback received" multiline required maxLength={4000} value={d.rejectionFeedback} onChange={rejectionFeedback => change({ rejectionFeedback, approved: [] })}/>
      <Field label="Your debrief, one note per line" required multiline value={d.debriefNotes.join("\n")} onChange={v => change({ debriefNotes: v.split("\n"), approved: [] })}/>
      {result && !sameEvidence && <p>Save the changes to recheck the evidence before selecting more drills.</p>}
      {sameEvidence && result?.gaps.map((gap, i) => {
        const drill = result.recoveryDrills[i];
        const selected = d.approved?.includes(drill.drillId);
        return <div key={gap.gapId} className={panel}>
          <h3>{gap.category.replaceAll("_", " ")}</h3>
          {gap.excerpt ? <blockquote>{gap.evidenceSource === "DEBRIEF_NOTES" ? "Your notes" : "Employer feedback"} · {gap.excerpt}</blockquote>
            : <p>Suggested for this interview stage. No supporting quote.</p>}
          <p>{drill.drillPrompt}</p>
          <label><input type="checkbox" checked={!!selected} onChange={() => change({ approved: selected
            ? d.approved?.filter(id => id !== drill.drillId) : [...d.approved ?? [], drill.drillId] })}/> Practice this drill</label>
        </div>;
      })}
      {result && <Field label="Next interview" type="date" value={d.interviewDateIso?.slice(0, 10) || ""} onChange={v => change({ interviewDateIso: v ? v + "T00:00:00.000Z" : undefined })}/>}
    </>; }}
  </PracticeEditor>;
}
