"use client";

import type { CreateWeakSpotScheduleInput as Plan, WeakSpotScheduleResult as Result } from "@/lib/prod/f56-weak-spot-scheduler";
import { PracticeEditor, Field, action, grid, panel } from "../practice-editor";

type Drill = Plan["drills"][number];
const blank = (conceptId: string): Drill => ({ conceptId, title: "", scorePct: 0, estimatedMinutes: 2, previousEasiness: 2.5, previousIntervalDays: 0, repetitions: 0 });
const iso = (value: string) => value ? new Date(value).toISOString() : "";
function local(value: string) {
  if (!value) return "";
  const d = new Date(value);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
function calendar(r: Result) {
  const stamp = (v: string) => v.replace(/[-:]/g, "").slice(0, 15) + "Z";
  const rows = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Interview Help//Practice//EN"];
  for (const item of (r.reviewDays ?? [r.dailyMicroDrillQueue]).flatMap(day => day.drills)) {
    const date = stamp(item.nextReviewAt);
    const title = item.title.replace(/[\r\n]/g, " ").replace(/[\\,;]/g, "\\$&");
    rows.push("BEGIN:VEVENT", "UID:" + encodeURIComponent(item.conceptId) + "-" + r.scheduleSnapshotSha256 + "@practice",
      "DTSTAMP:" + stamp(new Date().toISOString()), "DTSTART:" + date, "DURATION:PT" + item.estimatedMinutes + "M",
      "SUMMARY:" + title, "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:PT0M", "DESCRIPTION:Practice review", "END:VALARM", "END:VEVENT");
  }
  return "data:text/calendar;charset=utf-8," + encodeURIComponent([...rows, "END:VCALENDAR", ""].join("\r\n"));
}

export default function Scheduler({ missed = [] }: { missed?: Drill[] }) {
  return <PracticeEditor<Plan, Result> title="Weak-spot review queue" slug="weak-spot-scheduler"
    description="Enter the score from each attempt. Scores under 70% restart the interval. Your next practice set fits ten minutes. All dates are shown in your local time."
    saveLabel="Schedule reviews" initial={() => ({ interviewDateIso: "", timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, drills: [blank(crypto.randomUUID())], simulateDegraded: false })}
    validate={d => !(Date.parse(d.interviewDateIso) > Date.now()) ? "Choose a future interview." : undefined}
    label={d => d.drills[0].title + " · " + d.interviewDateIso.slice(0, 10)}
    renderResult={r => <>
      <p>{r.autoRequeuedCount} requeued · {r.dailyMicroDrillQueue.totalMinutes} of 10 minutes</p>
      {r.dailyMicroDrillQueue.drills.length > 0 &&
        <a className="underline" download="practice.ics" href={calendar(r)}>Download review reminders</a>}
      {r.reviewDays?.map(day => <p key={day.drills[0].nextReviewAt}>
        {new Date(day.drills[0].nextReviewAt).toLocaleDateString()} · {day.totalMinutes} minutes · {day.drills.map(t => t.title).join(", ")}
      </p>)}
      {Boolean(r.unscheduledIds?.length) && <p role="alert">Some reviews cannot fit before the interview. Shorten or move them.</p>}
      {r.scheduledDrills.map(item => <div key={item.conceptId} className={panel}>
        <strong>{item.title}</strong>
        <p>{item.scorePct}% · {item.autoRequeued ? "Requeued" : "Spaced review"} · {item.estimatedMinutes} min</p>
        {r.unscheduledIds?.includes(item.conceptId) && <p>No available slot</p>}
        <p>Due {new Date(item.nextReviewAt).toLocaleString()} · {item.repetitions} successful reviews</p>
        {r.dailyMicroDrillQueue.drills.some(d => d.conceptId === item.conceptId) && <p>In your next practice set</p>}
      </div>)}
    </>}>
    {({ draft: d, change, result, saved }) => <>
      {missed.length > 0 && <section aria-label="Missed cases">
        <h2>Recent case scores below 70%</h2>
        <p>From your last 100 graded attempts. Add a case to schedule its next review.</p>
        {missed.map(topic => {
          const existing = d.drills.some(t => t.conceptId === topic.conceptId);
          const replace = d.drills.length === 1 && !d.drills[0].title.trim();
          return <div key={topic.conceptId}>
            {existing ? <span>{topic.title} · Already included</span> :
              d.drills.length < 50 && <button type="button" className={action}
                onClick={() => change({ drills: replace ? [topic] : [...d.drills, topic] })}>
                Add case · {topic.title} · {topic.scorePct}%
              </button>}
          </div>;
        })}
      </section>}
      <p>Schedule zone · {d.timeZone || "UTC"}</p>
      <Field label="Interview time" type="datetime-local" required value={local(d.interviewDateIso)}
        onChange={v => change({ interviewDateIso: iso(v) })}/>
      {d.drills.map((drill, i) => {
        const update = (v: Partial<Drill>) => change({ drills: d.drills.map((x, j) => i === j ? { ...x, ...v } : x) });
        const last = saved?.drills.find(r => r.conceptId === drill.conceptId);
        const next = result?.scheduledDrills.find(r => r.conceptId === drill.conceptId);
        return <fieldset className={panel} key={drill.conceptId}>
          <legend>Concept {i + 1}</legend>
          <Field required label="Topic" value={drill.title} maxLength={200} onChange={title => update({ title, reviewedAt: drill.reviewedAt ?? new Date().toISOString() })}/>
          <div className={grid}>
            <Field required type="number" label="Attempt score (%)" min={0} max={100} value={drill.scorePct}
              onChange={v => update({ scorePct: Number(v), reviewedAt: new Date().toISOString(), snoozeUntil: undefined,
                ...(next && last ? { previousIntervalDays: next.intervalDays, previousEasiness: next.easinessFactor,
                  repetitions: next.repetitions, attempts: [...last.attempts ?? [], { at: last.reviewedAt ?? new Date().toISOString(), scorePct: last.scorePct }].slice(-100) } : {}) })}/>
            <Field required label="Minutes" type="number" min={1} max={10} value={drill.estimatedMinutes} onChange={v => update({ estimatedMinutes: Number(v) })}/>
          </div>
          <Field label="Defer until (optional)" type="datetime-local" value={local(drill.snoozeUntil || "")}
            onChange={v => update({ snoozeUntil: iso(v) || undefined })}/>
          {drill.attempts?.length ? <p>Previous scores · {drill.attempts.map(a => a.scorePct + "%").join(" → ")}</p> : null}
          {d.drills.length > 1 && <button className={action} type="button" onClick={() => change({ drills: d.drills.filter((_, j) => i !== j) })}>Remove topic</button>}
        </fieldset>;
      })}
      <button className={action} type="button" disabled={d.drills.length >= 50} onClick={() => change({ drills: [...d.drills, blank(crypto.randomUUID())] })}>Add topic</button>
    </>}
  </PracticeEditor>;
}
