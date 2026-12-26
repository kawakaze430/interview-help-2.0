"use client";

import { useEffect, useEffectEvent, useState } from "react";
import type { CreateDomainCaseStudyInput as Attempt, DomainCaseStudyResult as Result, CaseDefinition, VerticalPack } from "@/lib/prod/f57-domain-case-study";
import { PracticeEditor, Field, action, panel, type Editor } from "../practice-editor";

type Case = Omit<CaseDefinition, "rubricKeywords">;
type Props = { catalog: Case[] };

function Exercise({ catalog, draft, change, saved }: Props & Editor<Attempt, Result>) {
  const options = catalog.filter(c => c.pack === draft.verticalPack);
  const item = options.find(c => c.caseId === draft.caseId) ?? options[0];
  const [start, setStart] = useState<number>();
  const [now, setNow] = useState(0);
  const duration = item.durationMin * 60;
  const remaining = Math.max(0, duration - Math.floor(start === undefined ? draft.elapsedMin * 60 : (now - start) / 1000));
  const expired = !remaining;
  const running = start !== undefined && !expired;
  const updateClock = useEffectEvent(() => {
    const time = Date.now();
    setNow(time);
    if (start !== undefined) {
      const elapsed = Math.max(0, (time - start) / 60000);
      if (Math.floor(draft.elapsedMin * 60) !== Math.floor(elapsed * 60)) {
        change({ elapsedMin: Math.min(item.durationMin, elapsed) });
      }
    }
  });
  useEffect(() => {
    if (!running || saved) return;
    const timer = window.setInterval(() => updateClock(), 250);
    return () => window.clearInterval(timer);
  }, [running, saved]);

  function choose(verticalPack: VerticalPack, caseId?: string) {
    if (draft.candidateAnalysis && !window.confirm("Clear this answer and change cases?")) return;
    setStart(undefined);
    change({ verticalPack, caseId: caseId || catalog.find(c => c.pack === verticalPack)!.caseId, candidateAnalysis: "", elapsedMin: 0 });
  }

  return <>
    <Field label="Case pack" disabled={!!saved} options={["PM_PRODUCT_SENSE", "CLINICAL_OSCE", "MBB_CONSULTING"]}
      value={draft.verticalPack} onChange={v => choose(v as VerticalPack)}/>
    <label className="block">Case study
      <select className={action + " w-full"} value={item.caseId} disabled={!!saved} onChange={e => choose(draft.verticalPack, e.target.value)}>
        {options.map(c => <option key={c.caseId} value={c.caseId}>{c.title}</option>)}
      </select>
    </label>
    <p>{item.difficulty} · {item.durationMin} minutes</p>
    <p>{item.prompt}</p>
    {item.exhibits.map(ex => <details className={panel} key={ex.exhibitId}>
      <summary>{ex.title}</summary>
      <table className="w-full text-left"><thead><tr><th>Measure</th><th>Value</th><th>Trend</th></tr></thead>
        <tbody>{ex.metrics.map(m => <tr key={m.label}><th>{m.label}</th><td>{m.value}</td><td>{m.trend}</td></tr>)}</tbody>
      </table>
      <p>{ex.notes}</p>
    </details>)}
    {!saved && (start === undefined ? <button type="button" className={action}
      onClick={() => { const t = Date.now(); setNow(t); setStart(t); }}>Start timer</button>
      : <p role="timer">{expired ? "Time up. Submit your answer." : Math.floor(remaining / 60) + ":" + String(remaining % 60).padStart(2, "0")}</p>)}
    <Field label="Your recommendation" disabled={!saved && (!running || expired)} multiline maxLength={12000}
      value={draft.candidateAnalysis} onChange={candidateAnalysis => change({ candidateAnalysis,
        elapsedMin: saved ? saved.elapsedMin : Math.min(item.durationMin, Math.max(0, (Date.now() - start!) / 60000)) })}/>
  </>;
}

export default function CasePlayer({ catalog }: Props) {
  return <PracticeEditor<Attempt, Result> title="Timed case practice" slug="domain-case-study" saveLabel="Grade attempt"
    description="Inspect the exhibits and start the timer. The rubric scores the structure and terms in your answer. Clinical scenarios are fictional interview exercises."
    initial={() => ({ verticalPack: "PM_PRODUCT_SENSE", caseId: "PM-01", candidateAnalysis: "", elapsedMin: 0, simulateDegraded: false })}
    label={d => d.caseId || d.verticalPack}
    validate={d => d.candidateAnalysis.trim().length < 10 ? "Start a case and enter at least ten characters." : undefined}
    renderResult={r => <>
      <h3>{r.selectedCase.title} · {r.rubricScorePct}%</h3>
      <p>Structure · {r.structureScorePct}%</p>
      <p>Time left · {r.timerRemainingMin} minutes</p>
      <p>Covered · {r.matchedKeywords.join(", ") || "None"}</p>
      <p>Revisit · {r.missingKeywords.join(", ") || "No missing terms"}</p>
      <details><summary>Evidence · {r.rubricVersion}</summary>
        <p>Terms contribute 70% and answer structure contributes 30%. An expired timer costs ten points.</p>
        {r.citedEvidence.map(e => <blockquote key={e.term}><strong>{e.term}</strong> · {e.quote}</blockquote>)}
      </details>
    </>}>
    {editor => <Exercise catalog={catalog} {...editor}/>}
  </PracticeEditor>;
}
