"use client";

import { useState } from "react";
import type { CompNegotiationResult as Result, CreateCompNegotiationInput as Offer } from "@/lib/prod/f54-comp-negotiation";
import { PracticeEditor, Field, action, grid, panel } from "../practice-editor";

const amounts = [
  ["baseOfferUsd", "Base salary"], ["equityAnnualUsd", "Annual equity"], ["signOnUsd", "Sign-on bonus"],
  ["targetTotalCompUsd", "First-year target"], ["competingOfferUsd", "Competing offer"], ["floorUsd", "Walk-away minimum"],
] as const;
const money = (n: number) => "$" + n.toLocaleString("en-US");
type Source = { revision: string; company: string; role: string; salary: string };

function Discussion({ draft, saved, result, change }: {
  draft: Offer; saved: Offer; result: Result; change: (next: Partial<Offer>) => void;
}) {
  const [scenario, select] = useState<Result["scenarios"][number]["scenarioId"]>("band_cap");
  const [ask, setAsk] = useState(String(result.recommendedCounter.totalCompYearOneUsd));
  const [message, reply] = useState("");
  const response = result.scenarios.find(item => item.scenarioId === scenario);
  const state = result.negotiation;
  if (!state) return <p>Save a revision to start live rehearsal turns.</p>;
  const waiting = JSON.stringify(saved.exchanges ?? []) !== JSON.stringify(draft.exchanges ?? []) ||
    (draft.decision ?? "OPEN") !== state.outcome;
  const amount = Number(ask);
  return <section className={panel} aria-label="Negotiation rounds">
    <h2>Recruiter rehearsal</h2>
    <p>Simulated first-year package · {money(state.offerUsd)} · {state.hours} hours · {state.outcome}</p>
    <p>Rehearsal ceiling · {money(state.limitUsd)}. Changing starting terms recalculates all exchanges.</p>
    {state.history.map((entry, i) => <div key={i}>
      <p>You requested {money(entry.askUsd)} · {entry.message}</p>
      <p>Recruiter · {entry.recruiter} Revised package · {money(entry.revisedUsd)}</p>
    </div>)}
    {waiting ? <p>Save this revision to confirm your decision or receive the reply.</p> :
      state.outcome === "OPEN" ? <>
        {state.history.length < 10 && <>
          <label>Objection
            <select className={action} value={scenario} onChange={e => select(e.target.value as typeof scenario)}>
              {result.scenarios.map(item => <option key={item.scenarioId} value={item.scenarioId}>Practice · {item.label}</option>)}
            </select>
          </label>
          <blockquote>{response?.recruiterObjection}</blockquote>
          <Field type="number" label="Requested first-year package" value={ask} min={1} max={10000000} onChange={setAsk}/>
          <Field label="Your response to the recruiter" multiline value={message} onChange={reply} maxLength={1500}/>
          <button type="button" className={action} disabled={message.trim().length < 8 || !Number.isInteger(amount) ||
            amount < Math.max(1, draft.floorUsd ?? 0) || amount > 10000000 || (scenario === "competing_offer_proof" && !draft.competingOfferUsd)}
            onClick={() => { change({ exchanges: [...draft.exchanges ?? [], { scenario, askUsd: amount, message }] }); reply(""); }}>
            Add negotiation turn
          </button>
          {scenario === "competing_offer_proof" && !draft.competingOfferUsd && <p>Supply a real competing offer first.</p>}
        </>}
        <button type="button" className={action} disabled={state.offerUsd < (draft.floorUsd ?? 0)}
          onClick={() => change({ decision: "ACCEPTED" })}>Accept in rehearsal</button>
        <button type="button" className={action} onClick={() => change({ decision: "DECLINED" })}>Walk away</button>
      </> : null}
    {(waiting || state.history.length > 0 || state.outcome !== "OPEN") &&
      <button type="button" className={action} onClick={() => change({ exchanges: [], decision: "OPEN" })}>Reset negotiation rounds</button>}
  </section>;
}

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
    {({ draft: d, result, change, saved }) => <>
      {offers.length > 0 && <details><summary>Choose a saved offer</summary>
        {offers.map(o => <button key={o.revision} className={action} type="button" onClick={() => change({
          companyName: o.company, roleTitle: o.role, offerRevision: o.revision, baseOfferUsd: 0,
          equityAnnualUsd: 0, signOnUsd: 0, replies: {}, proposal: "", targetTotalCompUsd: 0, competingOfferUsd: 0,
          floorUsd: 0, explodingDeadlineHours: 72, exchanges: [], decision: "OPEN",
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
      <Field label="Simulated budget increase (%)" type="number" min={0} max={30} value={d.flexibilityPct ?? 10}
        onChange={v => change({ flexibilityPct: Number(v) })}/>
      {result && saved && <Discussion key={result.scenarioManifestSha256} draft={d} saved={saved} result={result} change={change}/>}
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
