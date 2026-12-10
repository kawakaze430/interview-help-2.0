import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { verifySession } from "@/lib/auth/session";
import { isAiConfigured } from "@/lib/ai/config";
import { loadTaskOptions } from "@/lib/ai/task-options";
import { readJson } from "@/lib/application-documents";
import { extractedSchema } from "@/lib/application-data";
import { documentLabels } from "@/lib/document-labels";
import { prisma } from "@/lib/prisma";

import { MockInterview } from "./practice";

export const metadata: Metadata = { title: "Mock interview" };

export default async function MockInterviewPage({ params }: PageProps<"/applications/[id]/mock-interview">) {
  await verifySession();
  const { id } = await params;
  const [application, aiReady, options] = await Promise.all([
    prisma.application.findUnique({
      where: { id },
      select: { title: true, role: true, company: true, postingText: true, language: true, extracted: true },
    }),
    isAiConfigured(),
    loadTaskOptions(),
  ]);
  if (!application) notFound();

  const job = readJson(extractedSchema, application.extracted);
  const locale = documentLabels(application.language || options.language || job?.language).locale;
  return (
    <main className="min-h-screen bg-canvas px-4 py-8 text-ink sm:px-8 sm:py-12">
      <div className="mx-auto max-w-3xl">
        {/* Leave the practice document so the next page receives its own permissions policy. */}
        <a href={`/applications/${encodeURIComponent(id)}`} className="text-sm font-medium text-link underline-offset-4 hover:underline">
          ← Back to application
        </a>
        <h1 className="mt-5 font-serif text-page">Mock interview</h1>
        <p className="mt-1 text-muted">{[application.role || application.title, application.company].filter(Boolean).join(" · ")}</p>
        {!application.postingText.trim() ? (
          <p className="mt-6 rounded-panel border border-line-card bg-card p-5">This application needs a saved job posting for interview practice.</p>
        ) : !aiReady ? (
          <p className="mt-6 rounded-panel border border-line-card bg-card p-5">
            <a href="/settings?section=ai" className="font-medium text-link underline underline-offset-2">
              Choose an AI provider in Settings
            </a>{" "}
            to start a mock interview.
          </p>
        ) : (
          <MockInterview id={id} locale={locale} />
        )}
      </div>
    </main>
  );
}
