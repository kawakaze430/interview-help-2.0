"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { z } from "zod";

const record = z.object({
  id: z.string().min(1), version: z.number().int().positive(), status: z.string(),
  input: z.record(z.string(), z.unknown()), result: z.record(z.string(), z.unknown()),
  updatedAt: z.string(), degradedFallbackUsed: z.boolean(),
});
const history = z.object({ items: z.array(record), next: z.string().nullable() });
type Entry = z.infer<typeof record>;
const control = "rounded-lg border border-current/25 bg-transparent px-3 py-2 text-sm disabled:opacity-50";
export const action = control + " font-medium hover:bg-sky-500/10";
export const panel = "space-y-4 rounded-2xl border border-current/15 p-5";
export const grid = "grid gap-4 md:grid-cols-2";
export const lines = (text: string) => text.split("\n").map(v => v.trim()).filter(Boolean);

export function Field({ label, value, onChange, multiline, options, type = "text", ...props }: {
  label: string; value: string | number; onChange: (value: string) => void;
  options?: readonly string[]; multiline?: boolean; type?: string;
  min?: number | string; max?: number | string; step?: number; maxLength?: number; required?: boolean;
  disabled?: boolean; placeholder?: string;
}) {
  const shared = { ...props, value, className: control + " w-full min-w-0", onChange: (e: { target: { value: string } }) => onChange(e.target.value) };
  return <label className="block min-w-0 space-y-1 text-sm font-medium">
    <span>{label}</span>
    {options ? <select {...shared}>{options.map(s => <option key={s} value={s}>{s.replaceAll("_", " ")}</option>)}</select>
      : multiline ? <textarea {...shared} rows={4} /> : <input type={type} {...shared} />}
  </label>;
}

async function request(url: string, init: RequestInit) {
  const response = await fetch(url, { ...init, cache: "no-store", credentials: "same-origin" });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 409) throw Error("This copy is stale. Reload saved work before editing again.");
    throw Error(data?.error?.message || "Could not complete the request. Check your Studio access and retry.");
  }
  if (!data) throw Error("Empty response. Retry the same request.");
  return data;
}

export type Editor<T, R> = {
  draft: T;
  change: (value: Partial<T>) => void;
  saved?: T;
  result?: R;
};

export function PracticeEditor<T extends object, R>({ slug, title, description, initial, label, children, renderResult, saveLabel = "Save entry", validate }: {
  slug: string; title: string; description: string; initial: () => T; label: (data: T) => string;
  children: (editor: Editor<T, R>) => ReactNode; renderResult: (result: R, saved: T, record: { id: string; dirty: boolean }) => ReactNode;
  saveLabel?: string; validate?: (draft: T) => string | undefined;
}) {
  const url = "/api/v2/prod/" + slug;
  const [draft, setDraft] = useState<T>(initial);
  const [saved, setSaved] = useState<Entry>();
  const [rows, setRows] = useState<Entry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [fault, setFault] = useState("");
  const [notice, setNotice] = useState("");
  const [dirty, setDirty] = useState(false);
  const [generation, setGeneration] = useState(0);
  const attempt = useRef<{ key: string; body: string } | null>(null);
  const locked = useRef(false);
  const busy = loading || saving;
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const abort = new AbortController();
    request(url, { signal: abort.signal }).then(data => {
      if (abort.signal.aborted) return;
      const page = history.parse(data);
      setRows(page.items);
      setCursor(page.next);
      setReady(true);
    }).catch(() => {
      if (!abort.signal.aborted) setFault("Could not open your history. Check your workspace and retry.");
    }).finally(() => { if (!abort.signal.aborted) setLoading(false); });
    return () => abort.abort();
  }, [url, refresh]);

  function open(entry?: Entry) {
    if (dirty && !window.confirm("Discard unsaved edits?")) return;
    setSaved(entry);
    setDraft(entry ? entry.input as T : initial());
    setGeneration(g => g + 1);
    attempt.current = null;
    setDirty(false);
    setFault("");
    setNotice("");
  }

  async function write(remove = false) {
    if (locked.current || busy || !ready) return;
    if (remove && (!saved || !window.confirm("Archive this saved entry? Unsaved edits will be lost."))) return;
    const problem = !remove && validate?.(draft);
    if (problem) { setFault(problem); return; }
    locked.current = true;
    setSaving(true);
    setFault("");
    setNotice("");
    try {
      const body = JSON.stringify(saved ? { ...draft, expectedVersion: saved.version } : draft);
      if (!saved && attempt.current?.body !== body) attempt.current = { body, key: crypto.randomUUID() };
      const item = saved ? url + "/" + encodeURIComponent(saved.id) : url;
      const data = await request(item, remove
        ? { method: "DELETE", headers: { "If-Match": String(saved!.version) } }
        : { method: saved ? "PATCH" : "POST", body, headers: { "Content-Type": "application/json",
          ...(!saved ? { "Idempotency-Key": attempt.current!.key } : {}) } });
      if (remove) {
        if (!data.deleted || data.id !== saved?.id) throw Error("Archive could not be verified. Reload saved work.");
        setRows(current => current.filter(r => r.id !== data.id));
        setSaved(undefined);
        setDraft(initial());
        setGeneration(g => g + 1);
        setNotice("Archived.");
      } else {
        const entry = record.parse(data);
        setSaved(entry);
        setDraft(entry.input as T);
        setRows(current => [entry, ...current.filter(r => r.id !== entry.id)]);
        setNotice("Saved revision " + entry.version + ".");
      }
      attempt.current = null;
      setDirty(false);
    } catch (err) {
      setFault(err instanceof Error && !(err instanceof z.ZodError) ? err.message : "Unexpected response. Retry to confirm.");
    } finally {
      locked.current = false;
      setSaving(false);
    }
  }

  async function more(next: string) {
    setSaving(true);
    setFault("");
    try {
      const page = history.parse(await request(url + "?before=" + encodeURIComponent(next), {}));
      setRows(current => [...current, ...page.items.filter(e => !current.some(r => r.id === e.id))]);
      setCursor(page.next);
    } catch { setFault("Could not load earlier work. Try again."); }
    finally { setSaving(false); }
  }

  return <main className="mx-auto max-w-6xl space-y-6 px-5 py-8">
    <Link href="/prod-studio" className="text-sm underline">Back to Studio</Link>
    <header className="space-y-2">
      <h1 className="text-3xl font-semibold tracking-tight">{title}</h1>
      <p className="max-w-2xl text-sm leading-6">{description}</p>
    </header>
    {fault && <div role="alert" className={panel}>{fault} <button type="button" className={action} disabled={busy} onClick={() => {
      setFault(""); setLoading(true); setRefresh(n => n + 1);
    }}>Reload saved work</button></div>}
    <div className="grid items-start gap-6 lg:grid-cols-[16rem_1fr]">
      <aside className={panel} aria-label="Saved work">
        <h2 className="font-semibold">Saved work</h2>
        <button className={action} disabled={busy || !ready} onClick={() => open()}>New entry</button>
        {loading ? <p role="status">Opening history…</p> : ready && !rows.length && <p>No saved entries yet.</p>}
        {rows.map(r => <button className={action + " block w-full break-words text-left aria-pressed:bg-sky-500/15"}
          key={r.id} disabled={busy} aria-pressed={saved?.id === r.id} onClick={() => open(r)}>
          {label(r.input as T)}<span className="block text-xs opacity-75">{r.updatedAt.slice(0, 10)} · v{r.version}</span>
        </button>)}
        {cursor && <button className={action} disabled={busy} onClick={() => void more(cursor)}>Earlier entries</button>}
      </aside>
      <div className="min-w-0 space-y-5">
        <form className={panel} onSubmit={e => { e.preventDefault(); void write(); }}>
          <fieldset className="min-w-0 space-y-4" key={generation} disabled={busy || !ready}>
            {children({ draft, change: v => { setDraft(prev => ({ ...prev, ...v })); setDirty(true); setNotice(""); },
              saved: saved?.input as T | undefined, result: saved?.result as R | undefined })}
            <div className="flex flex-wrap items-center gap-3">
              <button className={action + " bg-sky-800 text-white hover:bg-sky-900"}>{saving ? "Working…" : saved ? "Save revision" : saveLabel}</button>
              {saved && <button type="button" className={action} onClick={() => void write(true)}>Archive</button>}
              <span role="status">{notice || (dirty ? "Unsaved changes" : "")}</span>
            </div>
          </fieldset>
        </form>
        {saved && <section className={panel} aria-label="Saved results">
          <h2 className="font-semibold">Results · revision {saved.version}</h2>
          {saved.degradedFallbackUsed && <p role="alert">Limited analysis. Retry when service recovers.</p>}
          {renderResult(saved.result as R, saved.input as T, { id: saved.id, dirty })}
        </section>}
      </div>
    </div>
  </main>;
}
