"use client";

import { useState } from "react";
import { BATCH01_TABS } from "./prod-studio-client";

const entries = BATCH01_TABS.flatMap(({ page, code, label }) => page ? [{ page, code, label }] : []);

export function StudioDirectory() {
  const [filter, setFilter] = useState("");
  const query = filter.trim().toLowerCase();
  const matches = entries.filter(item => [item.label, item.code, item.page].join(" ").toLowerCase().includes(query));
  return <main className="mx-auto max-w-5xl space-y-5 p-6">
    <h1 className="text-2xl font-semibold">Interview Studio</h1>
    <label className="block">Find a practice tool
      <input className="mt-2 block w-full rounded border bg-transparent p-2" type="search"
        value={filter} onChange={event => setFilter(event.target.value)} />
    </label>
    <p role="status">{matches.length} of {entries.length} installed tools</p>
    {!matches.length && <button type="button" className="underline" onClick={() => setFilter("")}>Clear search</button>}
    <nav aria-label="Studio features" className="grid gap-3 sm:grid-cols-2">
      {matches.map(item => <a key={item.code} href={item.page}
        className="rounded-xl border border-current/20 p-4 hover:bg-sky-500/10">
        <span className="block text-xs opacity-75">{item.code}</span>
        <span className="font-medium">{item.label}</span>
      </a>)}
    </nav>
  </main>;
}
