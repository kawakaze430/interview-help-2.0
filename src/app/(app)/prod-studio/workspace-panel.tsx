"use client";

import { useEffect, useState } from "react";
import { ProdStudioClient } from "./prod-studio-client";

type Key = { id: string; label: string; keyPrefix: string; expiresAt: string | null };
type Workspace = { configured: boolean; tenantId?: string; keys: Key[] };

async function send<T>(method: string, body?: object): Promise<T> {
  const response = await fetch("/api/studio/keys", {
    method, headers: { "Content-Type": "application/json" }, cache: "no-store",
    body: body && JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error?.message ?? "Workspace request failed. Sign in and retry.");
  return result;
}

export function WorkspacePanel() {
  const [space, setSpace] = useState<Workspace>();
  const [error, setError] = useState("");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    send<Workspace>("GET").then(value => { if (alive) setSpace(value); })
      .catch(err => { if (alive) setError(err.message); });
    return () => { alive = false; };
  }, []);

  async function change(method: string, body?: object) {
    setBusy(true);
    setError("");
    try {
      if (method !== "GET") {
        const result = await send<{ secret?: string }>(method, body);
        setSecret(result.secret ?? "");
      }
      setSpace(await send<Workspace>("GET"));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Workspace unavailable.");
    } finally {
      setBusy(false);
    }
  }
  const control = "rounded border px-3 py-2 text-sm disabled:opacity-50";
  return <>
    <section aria-label="Studio workspace" className="mx-auto max-w-5xl space-y-3 p-6">
      <h2 className="text-xl font-semibold">Studio workspace</h2>
      {error && <div role="alert">{error} <button className={control} disabled={busy}
        onClick={() => change("GET")}>Refresh keys</button></div>}
      {!space && !error && <p role="status">Loading workspace…</p>}
      {space && !space.configured && <>
        <p>Create the first workspace for this installation. Only the signed-in owner can manage access.</p>
        <button className={control} disabled={busy} onClick={() => change("POST", { action: "setup" })}>Create workspace</button>
      </>}
      {space?.configured && <details open={!!secret || undefined}>
        <summary className="cursor-pointer">Member API keys · {space.tenantId}</summary>
        <p className="my-2 text-sm">Keys can read and edit member records. New keys expire after 30 days.</p>
        <fieldset disabled={busy} className="space-y-3">
          <form className="flex flex-wrap gap-2" onSubmit={e => {
            e.preventDefault();
            const label = new FormData(e.currentTarget).get("label");
            void change("POST", { action: "issue", days: 30, label });
          }}>
            <input className={control} name="label" aria-label="New key name" required maxLength={80} />
            <button className={control} disabled={!!secret}>Issue key</button>
          </form>
          {secret && <div role="status" className="break-all">Save this key now. It appears once.
            <code className="block py-2">{secret}</code>
            <button className={control} onClick={() => setSecret("")}>Hide secret</button></div>}
          {!space.keys.length && <p>No keys issued.</p>}
          {space.keys.map(key => <form key={key.id + key.label} className="flex flex-wrap items-center gap-2" onSubmit={e => {
            e.preventDefault();
            void change("PATCH", { id: key.id, label: new FormData(e.currentTarget).get("label") });
          }}>
            <input className={control} name="label" aria-label={"Name for " + key.label} defaultValue={key.label} required maxLength={80} />
            <span>{key.keyPrefix}… · {key.expiresAt ? key.expiresAt.slice(0, 10) : "No expiry"}</span>
            <button className={control}>Rename</button>
            <button className={control} type="button" onClick={() => {
              if (window.confirm("Revoke access for " + key.label + "?")) void change("DELETE", { id: key.id });
            }}>Revoke</button>
          </form>)}
        </fieldset>
      </details>}
    </section>
    {space?.configured && <ProdStudioClient />}
  </>;
}
