"use client";

import type { CompNegotiationResult as Result, CreateCompNegotiationInput as Offer } from "@/lib/prod/f54-comp-negotiation";
import { PracticeEditor, Field, action, grid, panel } from "../practice-editor";

const amounts = [
  ["baseOfferUsd", "Base salary"], ["equityAnnualUsd", "Annual equity"], ["signOnUsd", "Sign-on bonus"],
  ["targetTotalCompUsd", "First-year target"], ["competingOfferUsd", "Competing offer"], ["floorUsd", "Walk-away minimum"],
] as const;
const money = (n: number) => "$" + n.toLocaleString("en-US");
type Source = { revision: string; company: string; role: string; salary: string };

export default function Workspace({ offers }: { offers: Source[] }) {
  return <PracticeEditor<Offer, Result> slug="comp-negotiation" title="Negotiation rehearsal" saveLabel="Start rehearsal"
    description="Enter annual amounts in whole US dollars. Practice five objections and save your own counterproposal. Nothing is sent to an employer."
    label={d => d.companyName + " · " + d.roleTitle}
    initial={() => ({ currency: "USD", companyName: "", roleTitle: "", baseOfferUsd: 0, equityAnnualUsd: 0, signOnUsd: 0, targetTotalCompUsd: 0, explodingDeadlineHours: 72, simulateDegraded: false })}
    renderResult={r => <>
      <div className={grid}><p>First year · {money(r.yearOneTotalCompUsd)}</p><p>Recurring · {money(r.steadyStateTotalCompUsd)}</p></div>
      {r.belowFloor && <p role="alert">Below your minimum. Request revised terms before deciding.</p>}
      <p>Suggested first-year counter · {money(r.recommendedCounter.totalCompYearOneUsd)}</p>
      <p>{money(r.recommendedCounter.baseUsd)} base + {money(r.recommendedCounter.equityAnnualUsd)} annual equity + {money(r.recommendedCounter.signOnUsd)} sign-on</p>
      <p>{r.unanswered.length} objections left · {r.leverageState.replaceAll("_", " ")}</p>
    </>}>
    {({ draft: d, result, change }) => <>
      {offers.length > 0 && <details><summary>Choose a saved offer</summary>
        {offers.map(o => <button key={o.revision} className={action} type="button" onClick={() => change({
          companyName: o.company, roleTitle: o.role, offerRevision: o.revision, baseOfferUsd: 0,
          equityAnnualUsd: 0, signOnUsd: 0, replies: {}, proposal: "", targetTotalCompUsd: 0, competingOfferUsd: 0,
          floorUsd: 0, explodingDeadlineHours: 72,
        })}>{o.company} · {o.role} · {o.salary}</button>)}
        <p>Confirm the currency and enter each amount yourself.</p>
      </details>}
      {d.offerRevision && <p>{offers.some(o => o.revision === d.offerRevision) ? "Linked to the current offer." : "The original offer changed or was removed. Review your saved amounts."}</p>}
      <div className={grid}>
        <Field label="Company" required value={d.companyName ?? ""} onChange={companyName => change({ companyName, offerRevision: "" })}/>
        <Field label="Role" required value={d.roleTitle ?? ""} onChange={roleTitle => change({ roleTitle, offerRevision: "" })}/>
        {amounts.map(([key, label]) => <Field key={key} type="number" label={label} value={d[key] || ""}
          min={key === "targetTotalCompUsd" || key === "baseOfferUsd" ? 1 : 0}
          required={key === "targetTotalCompUsd" || key === "baseOfferUsd"} onChange={v => change({ [key]: Number(v) })}/>)}
        <Field label="Hours to respond" type="number" min={1} max={720} value={d.explodingDeadlineHours} onChange={v => change({ explodingDeadlineHours: Number(v) })}/>
      </div>
      {result?.scenarios.map(s => <details className={panel} key={s.scenarioId}>
        <summary>{s.label}{d.replies?.[s.scenarioId] ? " · practiced" : ""}</summary>
        <blockquote>{s.recruiterObjection}</blockquote>
        <Field label={"Reply to " + s.label} multiline maxLength={1500} value={d.replies?.[s.scenarioId] ?? ""}
          onChange={v => change({ replies: { ...d.replies, [s.scenarioId]: v } })}/>
        <p>{s.batnaLeverageGuidance}</p>
        <p>{s.candidateCounterScript}</p>
        <button type="button" className={action} onClick={() => change({ proposal: d.replies?.[s.scenarioId] || s.candidateCounterScript })}>Use as draft</button>
      </details>)}
      {result && <Field label="Counterproposal" multiline value={d.proposal ?? ""} onChange={proposal => change({ proposal })} maxLength={5000}/>}
    </>}
  </PracticeEditor>;
}
