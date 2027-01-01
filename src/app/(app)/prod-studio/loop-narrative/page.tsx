"use client";

import type { CreateLoopNarrativeInput, LoopNarrativeAnalysisResult, LoopRoundEntry } from "@/lib/prod/f45-loop-narrative";
import { PracticeEditor, Field, action, grid, panel } from "../practice-editor";

const blank = (roundNumber: number): LoopRoundEntry =>
  ({ roundNumber, interviewerName: "", storyId: "", storySummary: "", metricsUsed: [] });

export default function LoopNarrative() {
  return <PracticeEditor<CreateLoopNarrativeInput, LoopNarrativeAnalysisResult>
    title="Interview story map" slug="loop-narrative" saveLabel="Compare rounds"
    description="Track what each interviewer heard. Reuse the same story ID for the same event, even if you tell it differently."
    initial={() => ({ loopKey: "", rounds: [blank(1)], candidateStoryBank: [], simulateDegraded: false })}
    label={d => d.loopKey + " · " + d.rounds[0].interviewerName}
    renderResult={(r, saved) => <>
      <p>{r.uniqueStoriesUsed} distinct stories · {r.roundsCovered.length} rounds</p>
      <p>{r.comparedEntries ?? 0} earlier entries compared when saved</p>
      {r.limitedHistory && <p role="alert">Comparison includes the 50 most recent saved sessions for this loop.</p>}
      {r.timeline && <ol aria-label="Round timeline">{r.timeline.map((event, i) =>
        <li key={i}>Round {event.round} · {event.interviewer} · {event.story}{event.fromHistory ? " · previous session" : ""}</li>)}</ol>}
      {r.bridge && <p>{r.bridge}</p>}
      <h3 className="font-medium">{r.duplicateWarningCnt} cross-round warnings</h3>
      {r.duplicateWarnings.map((warning, i) => <p key={i} className="rounded border-l-4 border-amber-500 p-3">
        {warning.interviewerA} → {warning.interviewerB} · {warning.message}
      </p>)}
      <p>Repeated metrics · {r.reusedMetrics.join(", ") || "None"}</p>
      {saved.reuseReason && <p>Reason for reuse · {saved.reuseReason}</p>}
      {!!r.history?.length && <details><summary>Earlier reviews</summary>
        {r.history.map(v => <p key={v.version}>Revision {v.version} · {v.duplicateCount} warnings · {v.reusedMetrics} repeated metrics{v.reason && " · " + v.reason}</p>)}
      </details>}
      {r.suggestedFreshStories.map(story => <p key={story.storyId}>Try {story.storyId} · {story.storySummary}</p>)}
    </>}>
    {({ draft: d, change }) => <>
      <Field label="Loop ID" value={d.loopKey} placeholder="company-role" onChange={loopKey => change({ loopKey })} required maxLength={96} />
      <p className="text-sm">Reuse a loop ID to compare rounds across saved sessions. Use letters, numbers, dots, underscores and hyphens. Enter at least three characters.</p>
      {d.rounds.map((row, i) => {
        const update = (patch: Partial<LoopRoundEntry>) => change({ rounds: d.rounds.map((r, j) => i === j ? { ...r, ...patch } : r) });
        const repeat = d.rounds.some((other, j) => j < i && other.roundNumber !== row.roundNumber &&
          !!row.storyId.trim() && other.storyId.trim().toLowerCase() === row.storyId.trim().toLowerCase());
        return <fieldset key={i} className={panel}>
          <legend>Story {i + 1}</legend>
          <div className={grid}>
            <Field label="Round" value={row.roundNumber} options={["1", "2", "3", "4", "5"]} onChange={v => update({ roundNumber: Number(v) })}/>
            <Field label="Interviewer" value={row.interviewerName} onChange={interviewerName => update({ interviewerName })} required maxLength={120}/>
            <Field label="Story ID" value={row.storyId} onChange={storyId => update({ storyId })} required maxLength={96}/>
            <Field label="Metrics, one per line" multiline value={row.metricsUsed.join("\n")} onChange={v => update({ metricsUsed: v ? v.split("\n") : [] })}/>
          </div>
          {repeat && <p role="status">Already used in another round. Consider a different example.</p>}
          <Field label="Story summary" multiline required maxLength={1000} value={row.storySummary} onChange={storySummary => update({ storySummary })}/>
          {d.rounds.length > 1 && <button className={action} type="button" onClick={() => change({ rounds: d.rounds.filter((_, j) => i !== j) })}>Remove story</button>}
        </fieldset>;
      })}
      <button type="button" className={action} disabled={d.rounds.length >= 25}
        onClick={() => change({ rounds: [...d.rounds, blank(Math.min(5, d.rounds.at(-1)!.roundNumber + 1))] })}>Add round</button>
      <Field label="Reason for intentional reuse (optional)" value={d.reuseReason ?? ""} maxLength={500}
        onChange={reuseReason => change({ reuseReason })}/>
      <p className="text-sm">You can save an intentional repeat. Warnings stay visible. The last 25 review summaries are retained.</p>
      <details className="space-y-3"><summary>Alternative stories</summary>
        {d.candidateStoryBank.map((story, i) => {
          const update = (patch: Partial<typeof story>) => change({ candidateStoryBank: d.candidateStoryBank.map((s, j) => i === j ? { ...s, ...patch } : s) });
          return <div key={i} className={grid}>
            <Field required label="Alternative ID" value={story.storyId} onChange={storyId => update({ storyId })}/>
            <Field required label="Alternative summary" value={story.storySummary} onChange={storySummary => update({ storySummary })}/>
            <Field label="Tags, one per line" multiline value={story.tags.join("\n")} onChange={v => update({ tags: v ? v.split("\n") : [] })}/>
            <button type="button" className={action} onClick={() => change({ candidateStoryBank: d.candidateStoryBank.filter((_, j) => i !== j) })}>Remove alternative</button>
          </div>;
        })}
        <button type="button" className={action} disabled={d.candidateStoryBank.length >= 50}
          onClick={() => change({ candidateStoryBank: [...d.candidateStoryBank, { storyId: "", storySummary: "", tags: [] }] })}>Add alternative</button>
      </details>
    </>}
  </PracticeEditor>;
}
