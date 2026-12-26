"use client";

import type { CreateExecAmbiguityDrillInput as Drill, ExecAmbiguityDrillResult as Score, LevelBand } from "@/lib/prod/f53-exec-ambiguity-drill";
import { PracticeEditor, Field, action, panel, grid } from "../practice-editor";

const prompts = [
  "Retention has fallen for two quarters. Decide where to invest the next six months.",
  "Two product groups both want ownership of identity. Propose an operating model.",
  "A committed launch now conflicts with reliability work. Negotiate a roadmap.",
];

export default function ExecutivePractice() {
  return <PracticeEditor<Drill, Score> slug="exec-ambiguity-drill" title="Executive decision drill"
    description="Clarify the brief, commit to a strategy and answer follow-up questions. Scores use a local, versioned rubric. Use the highlighted sentences to check the feedback."
    initial={() => ({ levelBand: "DIRECTOR", promptText: prompts[0], proposedStrategy: "", clarifyingQuestions: [], turns: [], simulateDegraded: false })}
    label={d => d.levelBand + " · " + d.promptText.slice(0, 50)} saveLabel="Score strategy"
    validate={d => d.clarifyingQuestions.every(q => !q.trim()) ? "Ask at least one clarifying question." : undefined}
    renderResult={r => <>
      <p className="text-xl font-semibold">{r.overallScorePct}% overall · {r.rubricVersion}</p>
      {([["Scope", r.scopingScorePct, r.evidence.scope], ["Trade-offs", r.tradeoffScorePct, r.evidence.alternatives],
        ["Alignment", r.alignmentScorePct, r.evidence.alignment]] as const).map(([label, score, quotes]) =>
        <section key={label} className={panel}><h3>{label} · {score}%</h3>
          <progress aria-label={label} value={score} max={100} />
          {quotes.length ? quotes.map((s, i) => <blockquote key={i}>{s}</blockquote>) : <p>No explicit evidence found.</p>}
        </section>)}
    </>}>
    {({ draft: d, change, result }) => <>
      <div className={grid}>
        <Field label="Seniority" options={["L6_STAFF", "L7_PRINCIPAL", "DIRECTOR", "VP"]} value={d.levelBand}
          onChange={v => change({ levelBand: v as LevelBand, turns: [] })}/>
        <Field label="Practice brief" options={prompts} value={d.promptText}
          onChange={promptText => change({ promptText, turns: [], clarifyingQuestions: [], proposedStrategy: "" })}/>
      </div>
      <Field label="Clarifying questions, one per line" multiline required value={d.clarifyingQuestions.join("\n")}
        onChange={v => change({ clarifyingQuestions: v.split("\n") })}/>
      <Field label="Decision and alternatives" multiline required maxLength={4000} value={d.proposedStrategy}
        onChange={proposedStrategy => change({ proposedStrategy })}/>
      {d.turns?.map((turn, index) => <Field key={index} label={turn.probe} required multiline value={turn.answer}
        onChange={answer => change({ turns: d.turns?.map((t, i) => i === index ? { ...t, answer } : t) })}/>)}
      {result?.followUpProbes.map(probe => <button key={probe} type="button" className={action + " block text-left"}
        disabled={(d.turns?.length ?? 0) >= 6 || d.turns?.some(t => t.probe === probe)}
        onClick={() => change({ turns: [...d.turns ?? [], { probe, answer: "" }] })}>Answer probe · {probe}</button>)}
    </>}
  </PracticeEditor>;
}
