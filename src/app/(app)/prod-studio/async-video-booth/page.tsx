"use client";

import { useEffect, useRef, useState } from "react";
import type { CreateAsyncVideoBoothInput as Take, AsyncVideoBoothResult as Feedback } from "@/lib/prod/f73-async-video-booth";
import { Field, PracticeEditor, action, grid, panel, type Editor } from "../practice-editor";

type Phase = "ready" | "requesting" | "preparing" | "recording" | "processing" | "finished" | "discarded";
function Booth({ draft, change, saved }: Editor<Take, Feedback>) {
  const [phase, setPhase] = useState<Phase>("ready");
  const [seconds, setSeconds] = useState(30);
  const [clip, setClip] = useState("");
  const [fault, setFault] = useState("");
  const video = useRef<HTMLVideoElement>(null);
  const playback = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const element = playback.current;
    if (!element || !clip || !draft.transcript || typeof VTTCue === "undefined") return;
    const track = element.textTracks[0] ?? element.addTextTrack("captions", "Your typed transcript");
    const cue = new VTTCue(0, draft.actualDurationSec, draft.transcript);
    track.addCue(cue);
    return () => track.removeCue(cue);
  }, [clip, draft.transcript, draft.actualDurationSec]);
  const release = useRef<() => void>(() => {});
  const finish = useRef<() => void>(() => {});

  useEffect(() => {
    function hide() { release.current(); }
    window.addEventListener("pagehide", hide);
    return () => { window.removeEventListener("pagehide", hide); hide(); };
  }, []);

  async function start() {
    if (phase !== "ready" || saved || draft.promptText.trim().length < 5) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setFault("Recording needs a supported browser and a secure connection.");
      return;
    }
    setFault("");
    setPhase("requesting");
    let cancelled = false;
    let media: MediaStream | undefined;
    let recorder: MediaRecorder | undefined;
    let timer: number | undefined;
    let url = "";
    let started = 0;
    let duration = 0;
    function stopTracks() {
      window.clearInterval(timer);
      media?.getTracks().forEach(t => t.stop());
      if (video.current) video.current.srcObject = null;
    }
    function hidden() {
      if (document.hidden) fail("Recording stopped because you left the booth.");
    }
    function dispose() {
      cancelled = true;
      document.removeEventListener("visibilitychange", hidden);
      if (recorder?.state === "recording") recorder.stop();
      stopTracks();
      if (url) URL.revokeObjectURL(url);
    }
    function fail(reason: string) {
      if (cancelled) return;
      dispose();
      setFault(reason);
      setPhase(started ? "discarded" : "ready");
    }
    release.current = dispose;
    try {
      media = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 } }, audio: true,
      });
      if (cancelled) { stopTracks(); return; }
      if (document.hidden || !video.current) return fail("Return to the page and try again.");
      document.addEventListener("visibilitychange", hidden);
      media.getTracks().forEach(t => { t.onended = () => fail("Camera or microphone disconnected."); });
      video.current.srcObject = media;
      const rec = new MediaRecorder(media, { videoBitsPerSecond: 1200000 });
      recorder = rec;
      const parts: Blob[] = [];
      let size = 0;
      rec.ondataavailable = e => {
        if (cancelled || !e.data.size) return;
        size += e.data.size;
        if (size > 64 * 1024 * 1024) return fail("Recording exceeded the local size limit.");
        parts.push(e.data);
      };
      rec.onerror = () => fail("This recording could not be completed.");
      rec.onstop = () => {
        if (cancelled) return;
        stopTracks();
        if (!parts.length || duration < 1) return fail("No usable take. Start a new entry.");
        url = URL.createObjectURL(new Blob(parts, { type: rec.mimeType }));
        setClip(url);
        setPhase("finished");
        change({ actualDurationSec: duration });
      };
      finish.current = () => {
        if (rec.state !== "recording") return;
        duration = Math.max(1, Math.round((performance.now() - started) / 1000));
        setPhase("processing");
        document.removeEventListener("visibilitychange", hidden);
        rec.stop();
        stopTracks();
      };
      const prepDeadline = performance.now() + 30000;
      setPhase("preparing");
      setSeconds(30);
      timer = window.setInterval(() => {
        const now = performance.now();
        if (!started && now >= prepDeadline) {
          try { rec.start(1000); } catch { fail("Could not start the recorder."); return; }
          started = now;
          setPhase("recording");
        }
        const left = Math.max(0, Math.ceil(((started ? started + 120000 : prepDeadline) - now) / 1000));
        setSeconds(left);
        if (started && left === 0) finish.current();
      }, 100);
    } catch {
      fail("Camera and microphone unavailable. Check device permissions and retry.");
    }
  }

  const live = ["requesting", "preparing", "recording", "processing"].includes(phase);
  return <>
    <Field label="Interview question" required value={draft.promptText} disabled={phase !== "ready" || !!saved}
      onChange={promptText => change({ promptText })}/>
    {!saved && phase === "ready" && <button type="button" className={action} disabled={draft.promptText.trim().length < 5}
      onClick={() => void start()}>Allow devices and start</button>}
    <video ref={video} className={live ? "aspect-video w-full rounded-xl bg-black" : "hidden"}
      aria-label="Live camera preview" muted autoPlay playsInline />
    {live && <div className={panel}>
      <p role="timer">{phase} · {seconds}s</p>
      {phase === "recording" && <button type="button" className={action} onClick={() => finish.current()}>Finish take</button>}
      <button type="button" className={action} onClick={() => { release.current(); setPhase("discarded"); }}>Cancel and release devices</button>
    </div>}
    {fault && <p role="alert">{fault}</p>}
    {phase === "discarded" && <p>Start a new entry for another take.</p>}
    {clip && <>
      <video controls ref={playback} playsInline className="w-full rounded-xl" aria-label="Local playback" src={clip}/>
      <button type="button" className={action} onClick={() => { release.current(); setClip(""); setPhase("discarded"); }}>Delete local video</button>
    </>}
    {(draft.actualDurationSec > 0 || saved) && <>
      <p>Recorded {draft.actualDurationSec}s. Type what you said to evaluate the take.</p>
      <Field label="Transcript to save" multiline required value={draft.transcript} maxLength={8000} onChange={transcript => change({ transcript })}/>
      <label className="block"><input type="checkbox" required/> Save my question, transcript, timing and scores to Studio.</label>
    </>}
  </>;
}

export default function VideoPractice() {
  return <PracticeEditor<Take, Feedback> slug="async-video-booth" title="One-take interview booth"
    description="30 seconds to prepare, then up to 2 minutes on camera. Video and audio stay in this tab. Leaving the booth discards the take. Save a written transcript only if you want feedback."
    initial={() => ({ promptText: "", prepSeconds: 30, recordSeconds: 120, singleTakeEnforced: true, actualDurationSec: 0, transcript: "", simulateDegraded: false })}
    validate={d => !d.actualDurationSec ? "Record one take before scoring." : undefined}
    label={d => d.promptText.slice(0, 55)} saveLabel="Score transcript"
    renderResult={r => <><p>{r.rubricScorePct}% · {r.rubric.wordsPerMinute} words per minute</p>
      <div className={grid}><p>Clarity · {r.rubric.clarityScorePct}%</p><p>Pacing · {r.rubric.pacingScorePct}%</p>
        <p>Structure · {r.rubric.structureScorePct}%</p><p>Impact · {r.rubric.impactScorePct}%</p></div>
      <p>{r.rubric.fillerWordCount} filler words · {r.rubric.quantifiedMetricCount} quantified results</p></>}>
    {editor => <Booth {...editor}/>}
  </PracticeEditor>;
}
