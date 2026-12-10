"use client";

import { X } from "lucide-react";
import { Dialog } from "radix-ui";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import type { ActionResult } from "@/lib/action";
import type { AtsAnalysis } from "@/lib/ats-score";

import type { AtsKeywordFix } from "./ats-actions";

const KEYWORD_STATUS = {
  present: "In the resume",
  supported: "Supported by the profile",
  gap: "Needs supporting evidence",
} satisfies Record<AtsAnalysis["keywords"][number]["status"], string>;

export function AtsPanel({
  getAnalysis,
  canFix = true,
  onPreview,
  onApply,
}: {
  getAnalysis: () => AtsAnalysis;
  canFix?: boolean;
  onPreview: (keyword: string, requirement: string) => Promise<ActionResult<AtsKeywordFix>>;
  onApply: (fix: AtsKeywordFix) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [review, setReview] = useState<AtsKeywordFix | null>(null);
  const [request, setRequest] = useState<"preview" | "apply" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const headingId = useId();
  const title = useRef<HTMLHeadingElement>(null);
  const reviewTitle = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (review) reviewTitle.current?.focus();
  }, [review]);

  const analysis = open && !review ? getAnalysis() : null;
  const pending = request !== null;

  const changeOpen = (next: boolean) => {
    if (pending) return;
    setOpen(next);
    if (!next) {
      setReview(null);
      setError(null);
    }
  };

  const preview = async (keyword: string, requirement: string) => {
    setError(null);
    setRequest("preview");
    try {
      const result = await onPreview(keyword, requirement);
      if (result.ok) setReview(result.data);
      else setError(result.error);
    } catch {
      setError("Couldn’t prepare the preview. Try again.");
    } finally {
      setRequest(null);
    }
  };

  const apply = async (fix: AtsKeywordFix) => {
    setError(null);
    setRequest("apply");
    try {
      const applied = await onApply(fix);
      setReview(null);
      if (applied) setOpen(false);
      else {
        setError("Couldn’t apply this preview. Review a fresh suggestion before trying again.");
        title.current?.focus();
      }
    } catch {
      setError("Couldn’t confirm the update. Refresh your resume before trying again.");
      setReview(null);
      title.current?.focus();
    } finally {
      setRequest(null);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={changeOpen}>
      <Dialog.Trigger asChild>
        <Button variant="text" size="sm">ATS score</Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/40" />
        <Dialog.Content
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            title.current?.focus();
          }}
          className="fixed top-1/2 left-1/2 z-50 max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-xl -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-panel border border-line-card bg-card p-5 shadow-menu sm:p-6"
        >
          <div className="flex items-start justify-between gap-4">
            <div>
              <Dialog.Title ref={title} tabIndex={-1} className="font-serif text-[22px] leading-tight">
                ATS compatibility
              </Dialog.Title>
              <Dialog.Description className="mt-1 text-sm text-muted">
                An estimate based on the visible tailored resume and the saved job requirements.
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <Button variant="text" size="sm" disabled={pending} aria-label="Close ATS report">
                <X size={16} aria-hidden="true" />
              </Button>
            </Dialog.Close>
          </div>
          <p role="status" className={pending ? "mt-3 text-sm text-muted" : "sr-only"}>
            {request === "preview" ? "Preparing a preview…" : request === "apply" ? "Applying the change…" : ""}
          </p>
          {error && <p role="alert" className="mt-3 text-sm text-error-strong">{error}</p>}
          {review ? (
            <section className="mt-5 space-y-4" aria-labelledby={headingId}>
              <div>
                <h3 ref={reviewTitle} id={headingId} tabIndex={-1} className="text-sm font-semibold">
                  Review fix for {review.keyword}
                </h3>
                <p className="mt-1 text-sm text-muted">{review.unitLabel}</p>
              </div>
              <div className="rounded-control border border-line bg-surface p-3 text-sm">
                <h4 className="font-medium">Profile evidence</h4>
                <p className="mt-1 whitespace-pre-wrap break-words">{review.evidence}</p>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="min-w-0 rounded-control border border-line p-3 text-sm">
                  <h4 className="font-medium">Current text</h4>
                  <p className="mt-1 whitespace-pre-wrap break-words">{review.before}</p>
                </div>
                <div className="min-w-0 rounded-control border border-line p-3 text-sm">
                  <h4 className="font-medium">Suggested text</h4>
                  <p className="mt-1 whitespace-pre-wrap break-words">{review.after}</p>
                </div>
              </div>
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  variant="secondary"
                  disabled={pending}
                  onClick={() => {
                    setReview(null);
                    title.current?.focus();
                  }}
                >
                  Cancel preview
                </Button>
                <Button disabled={pending || !canFix} onClick={() => void apply(review)}>Apply to resume</Button>
              </div>
              {!canFix && <p className="text-right text-sm text-muted">Finish editing the resume before applying this fix.</p>}
            </section>
          ) : analysis && (
            <div className="mt-5 space-y-5">
              <div className="rounded-panel border border-line-card bg-surface px-4 py-3">
                {analysis.score === null ? (
                  <p className="text-sm font-medium">There isn’t enough information for an overall score.</p>
                ) : (
                  <p className="flex items-baseline gap-1 font-mono text-2xl font-semibold tabular-nums">
                    {analysis.score}<span className="text-sm font-normal text-muted">/100</span>
                  </p>
                )}
              </div>
              <dl aria-label="Score breakdown" className="grid gap-3 sm:grid-cols-2">
                {analysis.factors.map((factor) => (
                  <div key={factor.key} className="rounded-control border border-line-card px-3 py-2 text-sm">
                    <dt className="font-medium">{factor.label}</dt>
                    <dd className="mt-1">
                      <span className="font-medium tabular-nums">{factor.score === null ? "Unavailable" : `${factor.score}/100`}</span>
                      <p className="mt-0.5 text-muted">{factor.detail}</p>
                    </dd>
                  </div>
                ))}
              </dl>
              <section aria-labelledby={headingId}>
                <h3 id={headingId} className="text-sm font-semibold">Keywords</h3>
                {!canFix && analysis.keywords.some((item) => item.fixable) && (
                  <p className="mt-1 text-sm text-muted">Safe fixes are available after you finish editing the resume.</p>
                )}
                {analysis.keywords.length === 0 ? (
                  <p className="mt-1 text-sm text-muted">Check the saved job requirements to identify keywords.</p>
                ) : (
                  <ul className="mt-2 divide-y divide-line border-y border-line">
                    {analysis.keywords.map((item) => (
                      <li key={item.keyword} className="flex flex-wrap items-start justify-between gap-2 py-3">
                        <div className="min-w-0 flex-1 basis-52 text-sm break-words">
                          <p className="font-medium">{item.keyword}</p>
                          <p className="text-muted">{KEYWORD_STATUS[item.status]}</p>
                          {item.requirement !== item.keyword && <p className="mt-1 text-muted">{item.requirement}</p>}
                          {item.evidence && <p className="mt-1">{item.evidence}</p>}
                        </div>
                        {item.status === "supported" && item.fixable && (
                          <Button
                            variant="secondary"
                            size="sm"
                            aria-label={`Review fix for ${item.keyword}`}
                            disabled={!canFix || pending}
                            onClick={() => void preview(item.keyword, item.requirement)}
                          >
                            Review fix
                          </Button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
