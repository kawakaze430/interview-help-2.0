"use client";

import type { CreateAdaptivePrepPlanInput as Plan, AdaptivePrepPlanResult as Result } from "@/lib/prod/f67-adaptive-prep-planner";
import { PracticeEditor, Field, action, grid, panel } from "../practice-editor";

type Gap = Plan["gaps"][number];
function dateOf(plan: Plan, day: number) {
  if (!plan.interviewDateIso) return "";
  return new Date(Date.parse(plan.interviewDateIso) - (plan.horizonDays + 1 - day) * 86400000).toISOString().slice(0, 10);
}
const blank = (topic = ""): Gap => ({ topic, severity: "HIGH", estimatedMinutes: 45 });

export default function Workspace({ topics, occupied = [], today = "" }: { topics: string[]; occupied?: string[]; today?: string }) {
  return <PracticeEditor<Plan, Result> title="Adaptive prep calendar" slug="adaptive-prep-planner" saveLabel="Build calendar"
    description="Plan backward from your interview. Skip unavailable days and mark completed sessions to protect them when you revise the plan."
    initial={() => ({ targetRole: "", interviewDateIso: "", horizonDays: 7, dailyMinutesBudget: 60, skippedDayIndices: [], completed: [], gaps: [blank()], simulateDegraded: false })}
    validate={d => d.interviewDateIso.slice(0, 10) <= today ? "Choose a future interview date." : undefined}
    label={d => d.targetRole + " · " + d.horizonDays + " days"}
    renderResult={r => <><p>{r.scheduledDaysCount} practice days · {r.rebalancedDaysCount} skipped</p>
      <ol>{r.schedule.map(s => <li className="border-b py-2" key={s.dayNumber}>{s.dateIso.slice(0, 10)} · {s.focusTopic} · {s.allocatedMinutes} min</li>)}</ol></>}>
    {({ draft: d, change, result }) => <>
      <div className={grid}>
        <Field label="Target role" required maxLength={120} value={d.targetRole} onChange={targetRole => change({ targetRole })}/>
        <Field label="Interview date" type="date" disabled={!!d.completed?.length} required value={d.interviewDateIso.slice(0, 10)}
          onChange={v => change({ interviewDateIso: v && v + "T00:00:00.000Z" })}/>
        <Field label="Planning days" options={["7", "14", "30"]} disabled={!!d.completed?.length} value={d.horizonDays}
          onChange={v => change({ horizonDays: Number(v) as Plan["horizonDays"], skippedDayIndices: [] })}/>
        <Field label="Daily minutes" type="number" min={20} max={240} value={d.dailyMinutesBudget} onChange={v => change({ dailyMinutesBudget: Number(v) })}/>
      </div>
      {topics.length > 0 && <details><summary>Import application gaps and weak reviews</summary>
        {topics.map(t => <button key={t} className={action} type="button" disabled={d.gaps.length >= 20}
          onClick={() => change({ gaps: [...d.gaps.filter(g => g.topic), blank(t.slice(0, 120))] })}>{t}</button>)}</details>}
      {d.gaps.map((g, i) => {
        const update = (part: Partial<Gap>) => change({ gaps: d.gaps.map((v, j) => i === j ? { ...v, ...part } : v) });
        return <div key={i} className={grid}>
          <Field label="Topic" required maxLength={120} value={g.topic} onChange={topic => update({ topic })}/>
          <Field label="Priority" options={["HIGH", "MEDIUM", "LOW"]} value={g.severity} onChange={v => update({ severity: v as Gap["severity"] })}/>
          <Field type="number" label="Minutes per session" min={15} max={240} value={g.estimatedMinutes} onChange={v => update({ estimatedMinutes: Number(v) })}/>
          {d.gaps.length > 1 && <button type="button" className={action} onClick={() => change({ gaps: d.gaps.filter((_, j) => i !== j) })}>Remove</button>}
        </div>;
      })}
      <button className={action} type="button" disabled={d.gaps.length >= 20} onClick={() => change({ gaps: [...d.gaps, blank()] })}>Add topic</button>
      <div className={panel}>
        <h2>Availability</h2>
        {d.interviewDateIso && <button type="button" className={action} onClick={() => {
          const unavailable = Array.from({ length: d.horizonDays }, (_, i) => i + 1).filter(day => {
            const date = dateOf(d, day);
            return (date < today || occupied.includes(date)) && !d.completed?.some(item => item.dayNumber === day);
          });
          change({ skippedDayIndices: [...new Set([...d.skippedDayIndices, ...unavailable])] });
        }}>Skip past and booked days</button>}
        {Array.from({ length: d.horizonDays }, (_, i) => i + 1).map(day => {
          const date = dateOf(d, day);
          const skip = d.skippedDayIndices.includes(day);
          const finished = d.completed?.some(c => c.dayNumber === day);
          const block = result?.schedule.find(s => s.dayNumber === day && s.dateIso.slice(0, 10) === date);
          return <div key={day} className="flex flex-wrap gap-4">
            {date && <span>{date}{occupied.includes(date) ? " · interview booked" : ""}</span>}
            <label><input type="checkbox" disabled={finished} checked={skip} onChange={() => change({ skippedDayIndices: skip ?
              d.skippedDayIndices.filter(x => x !== day) : [...d.skippedDayIndices, day] })}/> Skip day {day}</label>
            {block && !skip && <label><input type="checkbox" checked={!!finished} onChange={() => change({ completed: finished
              ? d.completed?.filter(c => c.dayNumber !== day)
              : [...d.completed ?? [], { dayNumber: day, focusTopic: block.focusTopic, allocatedMinutes: block.allocatedMinutes }] })}/> Finished day {day} · {block.focusTopic}</label>}
          </div>;
        })}
      </div>
    </>}
  </PracticeEditor>;
}
