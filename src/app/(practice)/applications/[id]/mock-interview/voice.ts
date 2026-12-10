"use client";

import { useEffect, useRef, useState } from "react";

type Availability = "available" | "downloadable" | "downloading" | "unavailable";
type LocalSpeechOptions = { langs: string[]; processLocally: true };
type Recognition = {
  processLocally: boolean;
  lang: string;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
};

type RecognitionConstructor = {
  new (): Recognition;
  available?: (options: LocalSpeechOptions) => Promise<Availability>;
  install?: (options: LocalSpeechOptions) => Promise<boolean>;
};

function recognitionConstructor() {
  const browser = window as Window & { SpeechRecognition?: RecognitionConstructor; webkitSpeechRecognition?: RecognitionConstructor };
  return browser.SpeechRecognition ?? browser.webkitSpeechRecognition;
}

const typeInstead = "You can type your answer below.";

export function useInterviewVoice(locale: string, onText: (text: string) => void) {
  const recognition = useRef<Recognition | null>(null);
  const current = useRef(true);
  const speaking = useRef<SpeechSynthesisUtterance | null>(null);
  const [mode, setMode] = useState<"idle" | "checking" | "recording" | "pack">("idle");
  const [notice, setNotice] = useState("");
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    current.current = true;
    return () => {
      current.current = false;
      const active = recognition.current;
      recognition.current = null;
      active?.abort();
      if (speaking.current) window.speechSynthesis.cancel();
    };
  }, []);

  const speechOptions: LocalSpeechOptions = { langs: [locale], processLocally: true };

  const record = async () => {
    setNotice("");
    setMode("checking");
    try {
      const Speech = recognitionConstructor();
      if (!Speech?.available || !("processLocally" in Speech.prototype)) throw new Error();
      const availability = await Speech.available(speechOptions);
      if (!current.current) return;
      if (availability !== "available") {
        setMode(availability === "downloadable" && Speech.install ? "pack" : "idle");
        setNotice(availability === "downloadable" && Speech.install
          ? `Install this language’s speech pack to use the microphone. ${typeInstead}`
          : `On-device speech is currently unavailable for this language. ${typeInstead}`);
        return;
      }

      const active = new Speech();
      active.lang = locale;
      active.processLocally = true;
      active.onresult = ({ results }) => {
        if (recognition.current !== active) return;
        const text = Array.from(results).map((result) => result[0]?.transcript ?? "").join(" ").trim();
        if (text) onText(text);
      };
      active.onerror = ({ error }) => {
        if (recognition.current !== active) return;
        setNotice(error === "not-allowed" || error === "service-not-allowed"
          ? `Microphone access is unavailable. ${typeInstead}`
          : `The microphone couldn't transcribe that answer. ${typeInstead}`);
      };
      active.onend = () => {
        if (recognition.current !== active) return;
        recognition.current = null;
        setMode("idle");
      };

      stopReading();
      recognition.current = active;
      setMode("recording");
      active.start();
    } catch {
      if (!current.current) return;
      recognition.current = null;
      setMode("idle");
      setNotice(`On-device speech is unavailable in this browser. ${typeInstead}`);
    }
  };

  const install = async () => {
    setMode("checking");
    setNotice("Downloading the on-device speech pack…");
    try {
      const installed = await recognitionConstructor()?.install?.(speechOptions);
      if (current.current) setNotice(installed ? "Speech pack installed. Select Use microphone when you're ready." : `Couldn't install the speech pack. ${typeInstead}`);
    } catch {
      if (current.current) setNotice(`Couldn't install the speech pack. ${typeInstead}`);
    } finally {
      if (current.current) setMode("idle");
    }
  };

  const speak = (question: string) => {
    const synthesis = window.speechSynthesis;
    const voice = synthesis?.getVoices().find((voice) => voice.localService && voice.lang.toLowerCase() === locale.toLowerCase())
      ?? synthesis?.getVoices().find((voice) => voice.localService && voice.lang.split("-")[0] === locale.split("-")[0]);
    if (!synthesis || !voice || !window.SpeechSynthesisUtterance) {
      setNotice("No on-device voice is available for this language. Read the question above.");
      return;
    }
    if (speaking.current) synthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(question);
    utterance.voice = voice;
    utterance.lang = voice.lang;
    const done = () => {
      if (speaking.current !== utterance) return;
      speaking.current = null;
      if (current.current) setPlaying(false);
    };
    utterance.onend = done;
    utterance.onerror = done;
    speaking.current = utterance;
    setNotice("");
    setPlaying(true);
    synthesis.speak(utterance);
  };

  const stopReading = () => {
    if (!speaking.current) return;
    speaking.current = null;
    window.speechSynthesis.cancel();
    setPlaying(false);
  };

  return { mode, notice, playing, record, install, speak, stopReading, stopRecording: () => recognition.current?.stop() };
}
