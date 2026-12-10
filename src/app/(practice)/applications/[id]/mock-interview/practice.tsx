"use client";

import { AudioLines, Copy, Mic, MicOff, Volume2 } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { copyText } from "@/lib/copy-text";
import {
  INTERVIEW_ANSWER_LIMIT,
  INTERVIEW_CRITERIA,
  INTERVIEW_QUESTION_LIMIT,
  STAR_STEPS,
  type InterviewScorecard,
  type InterviewTurn,
} from "@/lib/mock-interview";

import { finishMockInterview, nextInterviewQuestion } from "./actions";
import { useInterviewVoice } from "./voice";

const card = "rounded-panel border border-line-card bg-card p-5 sm:p-6";

export function MockInterview({ id, locale }: { id: string; locale: string }) {
  const [transcript, setTranscript] = useState<InterviewTurn[]>([]);
  const [question, setQuestion] = useState<string | null>(null);
  const [answer, setAnswer] = useState("");
  const [scorecard, setScorecard] = useState<InterviewScorecard | null>(null);
  const [busy, setBusy] = useState<"question" | "scorecard" | null>(null);
  const [error, setError] = useState("");
  const [copyStatus, setCopyStatus] = useState("");
  const activeHeading = useRef<HTMLHeadingElement>(null);
  const voice = useInterviewVoice(locale, (text) =>
    setAnswer((previous) => [previous.trim(), text].filter(Boolean).join(" ").slice(0, INTERVIEW_ANSWER_LIMIT)));
  const voiceBusy = voice.mode === "recording" || voice.mode === "checking";

  useEffect(() => {
    if (question || scorecard) activeHeading.current?.focus();
  }, [question, scorecard]);

  const send = async (finish: boolean) => {
    const draft = question && answer.trim() ? { question, answer: answer.trim() } : null;
    if (busy || voiceBusy || (!finish && question && !draft)) return;
    const turns = draft ? [...transcript, draft] : transcript;
    if (finish && turns.length === 0) return;
    const finishing = finish || turns.length === INTERVIEW_QUESTION_LIMIT;
    setBusy(finishing ? "scorecard" : "question");
    setError("");
    setCopyStatus("");
    voice.stopReading();
    try {
      if (finishing) {
        const result = await finishMockInterview({ id, transcript: turns });
        if (!result.ok) return setError(result.error);
        setScorecard(result.data);
        setQuestion(null);
      } else {
        const result = await nextInterviewQuestion({ id, transcript: turns });
        if (!result.ok) return setError(result.error);
        setQuestion(result.data);
      }
      setTranscript(turns);
      setAnswer("");
    } catch {
      setError("The interview response didn't arrive. Try again.");
    } finally {
      setBusy(null);
    }
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void send(false);
  };

  const copy = async () => {
    const text = transcript.map(({ question, answer }, index) => `${index + 1}. Interviewer: ${question}\nYou: ${answer}`).join("\n\n");
    setCopyStatus((await copyText(text)) ? "Transcript copied." : "Couldn't copy the transcript. You can select and copy its text.");
  };

  return (
    <div className="mt-6 space-y-4">
      {!question && !scorecard && (
        <section className={card}>
          <h2 className="font-serif text-section">Practice for this job</h2>
          <p className="mt-2 text-sm text-muted">
            Answer up to {INTERVIEW_QUESTION_LIMIT} questions by typing or using on-device speech. Your configured AI provider receives the job,
            relevant profile evidence, and the answers you submit. Copy the transcript before leaving to keep it.
          </p>
          <Button className="mt-4" disabled={busy !== null} onClick={() => void send(false)}>
            Start practice
          </Button>
        </section>
      )}

      {question && (
        <form className={card} onSubmit={submit}>
          <p className="text-meta text-muted">Question {transcript.length + 1} of {INTERVIEW_QUESTION_LIMIT}</p>
          <h2 ref={activeHeading} tabIndex={-1} className="mt-2 font-serif text-section">
            {question}
          </h2>
          <div className="mt-3 flex flex-wrap gap-2">
            {voice.playing ? (
              <Button type="button" variant="secondary" size="sm" onClick={voice.stopReading}>Stop reading</Button>
            ) : (
              <Button type="button" variant="secondary" size="sm" disabled={busy !== null || voiceBusy} onClick={() => voice.speak(question)}>
                <Volume2 size={15} aria-hidden="true" /> Read question
              </Button>
            )}
            {voice.mode === "recording" ? (
              <Button type="button" variant="secondary" size="sm" onClick={voice.stopRecording}>
                <MicOff size={15} aria-hidden="true" /> Stop microphone
              </Button>
            ) : voice.mode === "pack" ? (
              <Button type="button" variant="secondary" size="sm" disabled={busy !== null} onClick={() => void voice.install()}>
                <AudioLines size={15} aria-hidden="true" /> Download speech pack
              </Button>
            ) : (
              <Button type="button" variant="secondary" size="sm" disabled={busy !== null || voiceBusy} onClick={() => void voice.record()}>
                <Mic size={15} aria-hidden="true" /> Use microphone
              </Button>
            )}
          </div>
          <p role="status" className="mt-2 text-sm text-muted">
            {voice.mode === "recording" ? "Listening on this device…" : voice.notice || (voice.mode === "checking" ? "Checking on-device speech…" : "")}
          </p>

          <label htmlFor="interview-answer" className="mt-5 block text-sm font-medium">Your answer</label>
          <textarea
            id="interview-answer"
            rows={5}
            maxLength={INTERVIEW_ANSWER_LIMIT}
            value={answer}
            readOnly={busy !== null}
            onChange={(event) => setAnswer(event.target.value)}
            className="mt-2 w-full rounded-control border border-line-field bg-surface px-3 py-2.5 text-sm leading-relaxed focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
          />
          <div className="mt-4 flex flex-wrap gap-2">
            {transcript.length + 1 < INTERVIEW_QUESTION_LIMIT && (
              <Button type="submit" disabled={busy !== null || voiceBusy || !answer.trim()}>Submit answer</Button>
            )}
            <Button
              type="button"
              variant={transcript.length + 1 === INTERVIEW_QUESTION_LIMIT ? "primary" : "secondary"}
              disabled={busy !== null || voiceBusy || (!answer.trim() && transcript.length === 0)}
              onClick={() => void send(true)}
            >
              Finish and get scorecard
            </Button>
          </div>
        </form>
      )}

      {error && <p role="alert" className="rounded-control border border-line-card bg-card px-4 py-3 text-sm text-error-strong">{error}</p>}
      <p role="status" className={busy ? "text-sm text-muted" : "sr-only"}>
        {busy === "scorecard" ? "Preparing your scorecard…" : busy === "question" ? "Preparing a question…" : ""}
      </p>

      {scorecard && (
        <section className={card}>
          <h2 ref={activeHeading} tabIndex={-1} className="font-serif text-section">Interview scorecard</h2>
          <p className="mt-1 text-sm text-muted">Practice feedback based on your submitted answers.</p>
          <dl className="mt-4 grid gap-3 sm:grid-cols-3">
            {INTERVIEW_CRITERIA.map(({ key, label }) => (
              <div key={key} className="rounded-control border border-line-card bg-surface p-3">
                <dt className="text-sm font-medium">{label}</dt>
                <dd className="mt-2">
                  <p className="font-mono text-xl tabular-nums">{scorecard.assessments[key].score}<span className="text-sm text-muted"> / 100</span></p>
                  <p className="mt-1 text-sm text-muted">{scorecard.assessments[key].feedback}</p>
                </dd>
              </div>
            ))}
          </dl>
          <h3 className="mt-6 text-base font-semibold">Improved STAR answer outline</h3>
          <p className="mt-1 text-sm text-muted">{scorecard.example.question}</p>
          {scorecard.example.source && <p className="mt-1 text-meta text-muted">Profile evidence from {scorecard.example.source}</p>}
          <dl className="mt-2 divide-y divide-line">
            {STAR_STEPS.map(({ key, label, prompt }) => (
              <div key={key} className="grid gap-1 py-2.5 text-sm sm:grid-cols-[5rem_1fr]">
                <dt className="font-medium">{label}</dt>
                <dd className={scorecard.example.lines[key] ? "" : "text-muted"}>{scorecard.example.lines[key] ?? prompt}</dd>
              </div>
            ))}
          </dl>
          <Button variant="secondary" className="mt-4" onClick={() => {
            setScorecard(null);
            setTranscript([]);
            setCopyStatus("");
          }}>
            Reset practice
          </Button>
        </section>
      )}

      {transcript.length > 0 && (
        <section className={card} aria-labelledby="interview-transcript">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="interview-transcript" className="font-serif text-section">Transcript</h2>
            <Button variant="secondary" size="sm" onClick={() => void copy()}>
              <Copy size={15} aria-hidden="true" /> Copy transcript
            </Button>
          </div>
          <p role="status" className={copyStatus ? "mt-2 text-sm text-muted" : "sr-only"}>{copyStatus}</p>
          <ol className="mt-3 divide-y divide-line">
            {transcript.map(({ question, answer }, index) => (
              <li key={index} className="space-y-2 py-3 text-sm">
                <p className="font-medium">{index + 1}. {question}</p>
                <p className="whitespace-pre-wrap text-muted">{answer}</p>
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}
