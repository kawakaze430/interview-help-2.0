// Each pair maps the public roadmap slug and its Studio alias to one scope.
// A path absent from this registry never receives machine credential access.
export const studioPaths = [
  ["interview_help_2_0/evidence-anchored-resume-tailoring", "prod/resume-tailoring"],
  ["interview_help_2_0/multi-factor-ats-fit-scorer", "prod/ats-scorer"],
  ["interview_help_2_0/gmail-auto-stage-classifier", "prod/gmail-classifier"],
  ["interview_help_2_0/total-comp-equity-offer-modeler", "prod/offer-modeler"],
  ["interview_help_2_0/company-interviewer-dossiers", "prod/company-dossiers"],
  ["interview_help_2_0/browser-job-clipper-extension", "prod/job-clipper"],
  ["interview_help_2_0/application-funnel-analytics", "prod/funnel-analytics"],
  ["interview_help_2_0/coach-collaborative-review-mode", "prod/coach-review"],
  ["interview_help_2_0/r22-authzed-rebac-tenant-isolation", "prod/rebac-isolation"],
  ["interview_help_2_0/r38-unified-ai-router-dlp-guardrails", "prod/ai-router-dlp"],
  ["interview_help_2_0/r07-telemetry-error-usage-metering-hook", "prod/telemetry-slo"],
  ["interview_help_2_0/typed-mcp-server-tool-schema-contract", "prod/mcp-gateway"],
  ["interview_help_2_0/r03-cloudevents-durable-workflow-bridge", "prod/cloudevents-bridge"],
  ["interview_help_2_0/r24-hybrid-lexical-vector-search-adapter", "prod/hybrid-search"],
  ["interview_help_2_0/automated-contract-load-regression-ci-suite", "prod/ci-suite"],
  ["interview_help_2_0/frozen-v1-0-openapi-grpc-typed-client-sdks", "prod/openapi-sdk"],
  ["interview_help_2_0/postgres-object-store-partitioning-backup", "prod/storage-partitioning"],
  ["interview_help_2_0/r08-zero-knowledge-e2ee-sensitive-vault-mode", "prod/e2ee-vault"],
  ["interview_help_2_0/zero-friction-importer-interactive-templates", "prod/onboarding-importer"],
  ["interview_help_2_0/stripe-usage-metering-self-serve-billing", "prod/billing-metering"],
  ["interview_help_2_0/edge-caching-streaming-latency-optimization", "prod/edge-caching"],
  ["interview_help_2_0/r11-crdt-multiplayer-co-editing-presence", "prod/crdt-collab"],
  ["interview_help_2_0/r37-embedded-analytics-executive-dashboards", "prod/embedded-bi"],
  ["interview_help_2_0/r01-deterministic-pdf-branded-report-export", "prod/pdf-export"],
  ["interview_help_2_0/r16-feature-flags-controlled-rollout-sdk", "prod/feature-flags"],
  ["interview_help_2_0/r25-branded-email-edge-inbound-reply-pipe", "prod/email-edge"],
  ["interview_help_2_0/sso-saml-oidc-scim-immutable-audit-log", "prod/sso-scim"],
  ["interview_help_2_0/r42-lightrag-multi-hop-context-enrichment", "prod/lightrag-graph"],
  ["interview_help_2_0/r02-multilingual-tts-r10-voice-command-mode", "prod/multilingual-voice"],
  ["interview_help_2_0/r34-neural-ocr-r43-attachment-ingestion", "prod/neural-ocr"],
  ["interview_help_2_0/air-gapped-sovereign-docker-helm-bundle", "prod/sovereign-deploy"],
  ["interview_help_2_0/sandboxed-plugin-marketplace-hook-runtime", "prod/plugin-runtime"],
  ["interview_help_2_0/full-i18n-rtl-regional-compliance-pack", "prod/i18n-rtl-pack"],
  ["interview_help_2_0/offline-first-responsive-pwa-push-alerts", "prod/offline-pwa"],
  ["interview_help_2_0/self-optimizing-autonomous-domain-agent-v2", "prod/autonomous-agent-v2"],
  ["interview_help_2_0/active-active-multi-region-geo-replication", "prod/multi-region"],
  ["interview_help_2_0/cross-org-federated-sharing-data-marketplace", "prod/federated-sharing"],
  ["interview_help_2_0/standalone-web-application", "prod/standalone-web"],
  ["interview_help_2_0/standalone-desktop-application", "prod/standalone-desktop"],
  ["interview_help_2_0/final-platform-integration", "prod/platform-integration"],
  ["interview_help_2_0/cognitive-load-pacing-overlay", "prod/pacing-overlay"],
  ["interview_help_2_0/whiteboard-architecture-drill-studio", "prod/whiteboard-drill"],
  ["interview_help_2_0/code-think-aloud-clarity-coach", "prod/code-think-aloud"],
  ["interview_help_2_0/consent-transparent-disclosure-mode", "prod/consent-disclosure"],
  ["interview_help_2_0/multi-round-loop-narrative-threader", "prod/loop-narrative"],
  ["interview_help_2_0/company-eng-blog-10k-dossier", "prod/company-intel-dossier"],
  ["interview_help_2_0/stress-inoculation-interrupter-sim", "prod/stress-interrupter"],
  ["interview_help_2_0/accent-clarity-prosody-trainer", "prod/accent-clarity"],
  ["interview_help_2_0/multi-persona-panel-simulator", "prod/multi-persona-panel"],
  ["interview_help_2_0/post-interview-2-min-memory-dump", "prod/memory-dump"],
  ["interview_help_2_0/take-home-repo-readme-reviewer", "prod/take-home-reviewer"],
  ["interview_help_2_0/live-story-anti-repetition-guard", "prod/story-anti-repetition"],
  ["interview_help_2_0/staff-exec-ambiguity-probe-drills", "prod/exec-ambiguity-drill"],
  ["interview_help_2_0/offer-comp-negotiation-roleplay", "prod/comp-negotiation"],
  ["interview_help_2_0/blind-peer-swap-mock-exchange", "prod/blind-peer-swap"],
  ["interview_help_2_0/spaced-repetition-weak-spot-scheduler", "prod/weak-spot-scheduler"],
  ["interview_help_2_0/domain-case-study-sim", "prod/domain-case-study"],
  ["interview_help_2_0/pre-call-anxiety-grounding-mode", "prod/pre-call-grounding"],
  ["interview_help_2_0/personal-project-knowledge-graph", "prod/project-knowledge-graph"],
  ["interview_help_2_0/cross-functional-jargon-translator", "prod/jargon-translator"],
  ["interview_help_2_0/offline-air-gapped-commute-audio-drills", "prod/offline-commute-drills"],
  ["interview_help_2_0/contextual-thank-you-follow-up-drafter", "prod/thank-you-drafter"],
  ["interview_help_2_0/grill-me-on-my-code-github-mode", "prod/code-grill"],
  ["interview_help_2_0/pipeline-leverage-offer-deadline-planner", "prod/pipeline-leverage"],
  ["interview_help_2_0/behavioral-red-flag-blame-detector", "prod/behavioral-red-flag"],
  ["interview_help_2_0/local-on-device-eye-contact-framing-coach", "prod/eye-contact-coach"],
  ["interview_help_2_0/adaptive-7-14-30-day-loop-prep-planner", "prod/adaptive-prep-planner"],
  ["interview_help_2_0/reference-prep-backchannel-brief-pack", "prod/reference-brief-pack"],
  ["interview_help_2_0/failed-interview-root-cause-autopsy", "prod/rejection-autopsy"],
  ["interview_help_2_0/bilingual-code-switch-interview-drill", "prod/bilingual-switch-drill"],
  ["interview_help_2_0/career-pivot-narrative-reframer", "prod/career-pivot-reframer"],
  ["interview_help_2_0/consent-mode-acronym-fact-quick-card", "prod/consent-quick-card"],
  ["interview_help_2_0/async-one-way-video-screen-booth", "prod/async-video-booth"],
  ["interview_help_2_0/e2ee-interview-vault-zero-retention-purge", "prod/e2ee-interview-vault"],
  ["interview_help_2_0/candidate-owned-cohort-prep-packs", "prod/cohort-prep-pack"],
  ["interview_help_2_0/reverse-interview-culture-signal-tracker", "prod/culture-signal-tracker"],
  ["interview_help_2_0/mcp-personal-career-coach-server", "prod/mcp-career-coach"],
  ["interview_help_2_0/longitudinal-readiness-index-p7-sync", "prod/readiness-index-sync"],
  ["interview_help_2_0/open-weight-ai-model-research-gpu-fine-tuning-strategy", "prod/open-weight-gpu-strategy"],
  ["interview_help_2_0/autonomous-natural-language-ai-execution", "prod/autonomous-nl-execution"],
] as const;

const routes = new Map<string, string>();
studioPaths.forEach((pair, i) => {
  for (const path of pair) routes.set("/api/v2/" + path, "R06-F" + String(i + 1).padStart(2, "0"));
});

export function studioPath(pathname: string) {
  const match = /^(\/api\/v2\/[a-z0-9_]+\/[a-z0-9_-]+)(?:\/([\w-]{1,128})(\/stream)?)?\/?$/.exec(pathname);
  if (!match) return null;
  const feature = routes.get(match[1]);
  return feature ? { feature, resourceId: match[2], stream: Boolean(match[3]) } : null;
}

export function hasStudioToken(headers: Headers) {
  return headers.has("authorization") || headers.has("x-api-key");
}
