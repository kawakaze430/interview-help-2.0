"use client";

import type { CompanyCultureInput as Firm, CreateCultureMatrixInput as Survey, CultureSignalMatrixResult as Scores, SignalType } from "@/lib/prod/f76-culture-signal-tracker";
import { PracticeEditor, Field, action, grid, panel } from "../practice-editor";

const questions = [
  "What changed after the last incident?",
  "How are promotion decisions challenged?",
  "What happens when a launch conflicts with time off?",
  "When did a junior colleague change your roadmap?",
  "How does the team decide which work to stop?",
  "Who measures on-call load and how is it reduced?",
];
type Answer = Firm["interviewerResponses"][number];
const answer = (question: string): Answer => ({ question, answer: "", signal: "YELLOW" });
const company = (): Firm => ({ companyName: "", interviewerResponses: [answer(questions[0])] });

export default function SignalTracker() {
  return <PracticeEditor<Survey, Scores> slug="culture-signal-tracker" title="Compare company cultures" saveLabel="Build scorecard"
    initial={() => ({ companies: [company()], simulateDegraded: false })}
    label={d => d.companies.map(c => c.companyName).join(" · ")}
    description="Compare up to five employers. Capture only answers you have permission to save. Your ratings count as green 100, yellow 50 and red 0. Treat a small sample with caution."
    renderResult={(r, saved) => <div className="overflow-x-auto">
      {saved.consentRecordedAt && <p>Permission confirmed · {saved.consentRecordedAt.slice(0, 10)}</p>}
      <table className="w-full text-left text-sm">
        <caption className="pb-4 text-left font-semibold">Side-by-side scorecard</caption>
        <thead><tr><th>Signal</th>{r.rankedCompanies.map(c => <th className="min-w-32 px-2" key={c.companyName}>{c.companyName}</th>)}</tr></thead>
        <tbody>{([["Score", "cultureScorePct"], ["Answers", "responseCount"], ["Green", "greenCount"], ["Yellow", "yellowCount"], ["Red", "redCount"], ["Risk", "riskLevel"]] as const)
          .map(([name, key]) => <tr className="border-t" key={key}><th className="py-2">{name}</th>
            {r.rankedCompanies.map(c => <td className="px-2" key={c.companyName}>{c[key]}{name === "Score" && "%"}</td>)}</tr>)}
          <tr><th>Notes</th>{r.rankedCompanies.map(c => <td key={c.companyName} className="align-top">
            {saved.companies.find(f => f.companyName === c.companyName)?.interviewerResponses.map((a, i) =>
              <details key={i}><summary>{a.signal} · {a.interviewedOn || "Undated"}</summary><p>{a.question}</p><p>{a.answer}</p></details>)}
          </td>)}</tr>
        </tbody>
      </table>
    </div>}>
    {({ draft: d, change }) => <>
      {d.companies.map((c, i) => {
        const update = (patch: Partial<Firm>) => change({ companies: d.companies.map((f, j) => j === i ? { ...f, ...patch } : f) });
        const answers = c.interviewerResponses;
        return <fieldset className={panel} key={i}>
          <legend>Company {i + 1}</legend>
          <Field required label="Company name" maxLength={120} value={c.companyName} onChange={companyName => update({ companyName })}/>
          {answers.map((a, k) => {
            const edit = (patch: Partial<Answer>) => update({ interviewerResponses: answers.map((v, j) => k === j ? { ...v, ...patch } : v) });
            return <div className="space-y-3 border-t pt-4" key={k}>
              <Field label="Question" required value={a.question} onChange={question => edit({ question })}/>
              <Field label="Answer" required multiline maxLength={2000} value={a.answer} onChange={v => edit({ answer: v })}/>
              <div className={grid}>
                <Field label="Interview date" required type="date" value={a.interviewedOn ?? ""} onChange={interviewedOn => edit({ interviewedOn })}/>
                <Field label="Rating" options={["GREEN", "YELLOW", "RED"]} value={a.signal} onChange={v => edit({ signal: v as SignalType })}/>
              </div>
              {answers.length > 1 && <button className={action} type="button" onClick={() => update({ interviewerResponses: answers.filter((_, j) => k !== j) })}>Remove answer</button>}
            </div>;
          })}
          <button className={action} type="button" disabled={answers.length >= 50}
            onClick={() => update({ interviewerResponses: [...answers, answer(questions[answers.length % questions.length])] })}>Add question</button>
          {d.companies.length > 1 && <button className={action} type="button" onClick={() => change({ companies: d.companies.filter((_, j) => i !== j) })}>Remove company</button>}
        </fieldset>;
      })}
      <button className={action} type="button" disabled={d.companies.length === 5}
        onClick={() => change({ companies: [...d.companies, company()] })}>Add company</button>
      <label className="block"><input type="checkbox" checked={!!d.consentRecordedAt} required
        onChange={e => change({ consentRecordedAt: e.target.checked ? new Date().toISOString() : undefined })}/> I have permission to save these notes.</label>
    </>}
  </PracticeEditor>;
}
