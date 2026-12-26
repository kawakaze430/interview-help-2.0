"use client";

import type { CreatePipelineLeverageInput as Plan, PipelineLeverageResult as Result } from "@/lib/prod/f64-pipeline-leverage";
import { PracticeEditor, Field, grid, action, panel } from "../practice-editor";

type Loop = Plan["loops"][number];
type Milestone = { id: string; revision?: string; role: string; company: string; stage: Loop["stage"]; meeting?: string; decision?: string; deadline?: string };
const iso = (d: string) => d && d + "T00:00:00.000Z";
const empty = (): Loop => ({ company: "", stage: "FINAL", expectedDecisionDateIso: "", priorityRank: 1, decision: "UNDECIDED" });

export default function Workspace({ applications }: { applications: Milestone[] }) {
  return <PracticeEditor<Plan, Result> title="Offer deadline planner" slug="pipeline-leverage" saveLabel="Check deadlines"
    initial={() => ({ targetAlignmentWeekIso: "", loops: [empty(), empty()], simulateDegraded: false })}
    label={d => d.loops.map(l => l.company).join(" · ")}
    description="Compare expected decisions with offer expiries. Imported dates are calendar dates. Review proposed changes before contacting a recruiter. This plan never sends messages."
    renderResult={(r, saved) => {
      const timeline = [...saved.loops].sort((a, b) => a.expectedDecisionDateIso.localeCompare(b.expectedDecisionDateIso));
      const start = Date.parse(timeline[0].expectedDecisionDateIso);
      const end = Math.max(...timeline.map(l => Date.parse(l.offerDeadlineDateIso || l.expectedDecisionDateIso)));
      const offset = (date: string) => (Date.parse(date) - start) * 100 / Math.max(end - start, 1);
      return <>
        <h3 className="font-semibold">{r.collisionCount} deadline conflicts</h3>
        {r.collisions.map((c, i) => <p key={i}>{c.earlierCompany} expires {c.gapDays ? c.gapDays + " days before" : "on the decision date for"} {c.laterCompany} · {c.severity}</p>)}
        {timeline.map(l => <div key={l.company} className={panel}>
          <p>{l.company} · decision {l.expectedDecisionDateIso.slice(0, 10)} · deadline {l.offerDeadlineDateIso?.slice(0, 10) || "unknown"}</p>
          <div className="relative mx-2 h-2 rounded bg-slate-300" aria-hidden="true">
            <div className="absolute h-2 min-w-2 -translate-x-1 rounded bg-sky-700" style={{ left: offset(l.expectedDecisionDateIso) + "%", width: (offset(l.offerDeadlineDateIso || l.expectedDecisionDateIso) - offset(l.expectedDecisionDateIso)) + "%" }}/>
          </div>
          <p>{r.recommendations.find(a => a.company === l.company)?.rationale}</p>
          <p>Chosen action · {(l.decision || "UNDECIDED").replaceAll("_", " ")}</p>
        </div>)}
      </>;
    }}>
    {({ draft: d, change }) => <>
      <Field label="Target week" type="date" required value={d.targetAlignmentWeekIso.slice(0, 10)} onChange={v => change({ targetAlignmentWeekIso: iso(v) })}/>
      {d.loops.map((l, i) => {
        const update = (patch: Partial<Loop>) => change({ loops: d.loops.map((v, j) => i === j ? { ...v, ...patch } : v) });
        const source = applications.find(a => a.id === l.sourceId);
        const meeting = source?.meeting;
        return <fieldset key={i} className={panel}>
          <legend>Process {i + 1}</legend>
          {applications.length > 0 && <details><summary>Import or refresh from applications</summary>
            {applications.map(a => <button type="button" key={a.id} className={action} onClick={() => update({
              sourceId: a.id, sourceRevision: a.revision, company: a.company, stage: a.stage, expectedDecisionDateIso: iso(a.decision || ""),
              offerDeadlineDateIso: a.deadline ? iso(a.deadline) : undefined, decision: "UNDECIDED",
            })}>{a.company} · {a.role}</button>)}</details>}
          {l.sourceId && (!source || source.revision !== l.sourceRevision) && <p role="alert">
            The linked application changed or closed. Refresh the dates or remove this process before acting.
          </p>}
          {meeting && <p>Next interview · {new Date(meeting).toLocaleString()}</p>}
          <div className={grid}>
            <Field label="Employer" required maxLength={120} value={l.company} onChange={company => update({ company, sourceId: undefined, sourceRevision: undefined })}/>
            <Field label="Stage" value={l.stage} options={["SCREEN", "TECH", "ONSITE", "FINAL", "OFFER"]} onChange={v => update({ stage: v as Loop["stage"] })}/>
            <Field label="Expected decision" type="date" required value={l.expectedDecisionDateIso.slice(0, 10)} onChange={v => update({ expectedDecisionDateIso: iso(v), decision: "UNDECIDED" })}/>
            <Field label="Offer expiry" type="date" value={l.offerDeadlineDateIso?.slice(0, 10) ?? ""} onChange={v => update({ offerDeadlineDateIso: iso(v) || undefined, decision: "UNDECIDED" })}/>
            <Field label="My decision" options={["UNDECIDED", "ASK_EARLIER", "REQUEST_EXTENSION", "KEEP_DATE"]} value={l.decision ?? "UNDECIDED"} onChange={v => update({ decision: v as Loop["decision"] })}/>
          </div>
          {d.loops.length > 2 && <button type="button" className={action} onClick={() => change({ loops: d.loops.filter((_, j) => i !== j) })}>Remove process</button>}
        </fieldset>;
      })}
      <button className={action} type="button" disabled={d.loops.length >= 12} onClick={() => change({ loops: [...d.loops, empty()] })}>Add process</button>
    </>}
  </PracticeEditor>;
}
