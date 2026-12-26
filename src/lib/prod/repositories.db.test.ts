import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestClient, resetDatabase } from "@/test/db";
import type { FeatureStateRepository } from "./batch01-repositories";
import { PrismaUsageLedgerRepository } from "./batch01-repositories";
import {
  PrismaResumeTailoringRepository,
  PrismaAtsFitScorerRepository,
  PrismaGmailStageSyncRepository,
  PrismaOfferModelerRepository,
  PrismaCompanyDossierRepository,
} from "./batch01-repositories";
import {
  PrismaJobClipperRepository,
  PrismaFunnelAnalyticsRepository,
  PrismaCoachReviewRepository,
  PrismaRebacIncidentRepository,
  PrismaAiRoutingTraceRepository,
} from "./batch02-repositories";
import {
  PrismaTelemetrySloRepository,
  PrismaMcpToolInvocationRepository,
  PrismaCloudEventOutboxRepository,
  PrismaSearchSyncCheckpointRepository,
  PrismaCiQualitySnapshotRepository,
} from "./batch03-repositories";
import {
  PrismaApiKeyGrantRepository,
  PrismaStoragePartitionCatalogRepository,
  PrismaSecurityAuditLedgerRepository,
  PrismaOnboardingProgressRepository,
  PrismaBillingEntitlementRepository,
} from "./batch04-repositories";
import {
  PrismaPerfBenchmarkRunRepository,
  PrismaCollabCrdtSnapshotRepository,
  PrismaReportScheduleRepository,
  PrismaDocumentExportJobRepository,
  PrismaExperimentAssignmentRepository,
} from "./batch05-repositories";
import {
  PrismaCommsDeliveryLogRepository,
  PrismaEnterpriseScimSyncRepository,
  PrismaGraphSyncEntityRepository,
  PrismaAudioMediaSessionRepository,
  PrismaOcrExtractionJobRepository,
} from "./batch06-repositories";
import {
  PrismaDeploymentReleaseMetaRepository,
  PrismaInstalledExtensionRepository,
  PrismaI18nOverrideBundleRepository,
  PrismaMobileSyncCursorRepository,
  PrismaAutonomousAgentRunRepository,
} from "./batch07-repositories";
import {
  PrismaRegionalShardDirectoryRepository,
  PrismaEcosystemFederationLinkRepository,
  PrismaWebWorkspaceSessionRepository,
  PrismaDesktopSyncStateRepository,
  PrismaPlatformIntegrationBindingRepository,
} from "./batch08-repositories";
import {
  PrismaPacingOverlaySessionRepository,
  PrismaWhiteboardDrillSessionRepository,
  PrismaCodeThinkAloudSessionRepository,
  PrismaConsentDisclosureLogRepository,
  PrismaLoopNarrativeSessionRepository,
} from "./batch09-repositories";
import {
  PrismaCompanyIntelDossierRepository,
  PrismaStressInterrupterSimRepository,
  PrismaAccentClaritySessionRepository,
  PrismaMultiPersonaPanelSessionRepository,
  PrismaPostInterviewMemoryDumpRepository,
} from "./batch10-repositories";
import {
  PrismaTakeHomeRepoReviewRepository,
  PrismaStoryAntiRepetitionGuardRepository,
  PrismaExecAmbiguityDrillRepository,
  PrismaCompNegotiationRoleplayRepository,
  PrismaBlindPeerSwapMatchRepository,
} from "./batch11-repositories";
import {
  PrismaWeakSpotScheduleRepository,
  PrismaDomainCaseStudySimRepository,
  PrismaPreCallGroundingSessionRepository,
  PrismaProjectKnowledgeGraphRepository,
  PrismaJargonTranslatorDrillRepository,
} from "./batch12-repositories";
import {
  PrismaOfflineCommuteDrillRepository,
  PrismaThankYouFollowUpDraftRepository,
  PrismaCodeGrillSessionRepository,
  PrismaPipelineLeveragePlanRepository,
  PrismaBehavioralRedFlagAuditRepository,
} from "./batch13-repositories";
import {
  PrismaEyeContactFramingCheckRepository,
  PrismaAdaptivePrepPlanRepository,
  PrismaReferenceBriefPackRepository,
  PrismaRejectionAutopsyRepository,
  PrismaBilingualSwitchDrillRepository,
} from "./batch14-repositories";
import {
  PrismaCareerPivotReframeRepository,
  PrismaConsentQuickCardRepository,
  PrismaAsyncVideoBoothRepository,
  PrismaE2eeInterviewVaultRepository,
  PrismaCohortPrepPackRepository,
} from "./batch15-repositories";
import {
  PrismaCultureSignalMatrixRepository,
  PrismaMcpCareerCoachSessionRepository,
  PrismaReadinessIndexSyncRepository,
  PrismaOpenWeightGpuPlanRepository,
  PrismaAutonomousNlExecutionRepository,
} from "./batch16-repositories";

const db = createTestClient();
beforeAll(() => resetDatabase(db));
afterAll(() => db.$disconnect());

const cases: [string, FeatureStateRepository, Record<string, string | number | boolean>][] = [
  ["ResumeTailoring", new PrismaResumeTailoringRepository(db), {}],
  ["AtsFitScorer", new PrismaAtsFitScorerRepository(db), { overallScore: 5, cacheHit: true }],
  ["GmailStageSync", new PrismaGmailStageSyncRepository(db), { stage: "valid", lamportClock: 5 }],
  ["OfferModeler", new PrismaOfferModelerRepository(db), { totalCompAnnual: 5, confidenceScore: 5 }],
  ["CompanyDossier", new PrismaCompanyDossierRepository(db), { companySlug: "valid", policyVerified: true }],
  ["JobClipper", new PrismaJobClipperRepository(db), { sourceDomain: "valid", estimatedMemoryMb: 5 }],
  ["FunnelAnalytics", new PrismaFunnelAnalyticsRepository(db), { conversionRateBps: 5, scheduledTriggers: 5 }],
  ["CoachReview", new PrismaCoachReviewRepository(db), { abiVersion: "valid", isolateQuotaMs: 5 }],
  ["RebacIncident", new PrismaRebacIncidentRepository(db), { decision: "valid", zedToken: "valid" }],
  ["AiRoutingTrace", new PrismaAiRoutingTraceRepository(db), { selectedModel: "valid", dlpRedactionsCount: 5 }],
  ["TelemetrySlo", new PrismaTelemetrySloRepository(db), { serviceName: "valid", retainedTraceCount: 5 }],
  ["McpToolInvocation", new PrismaMcpToolInvocationRepository(db), { toolName: "valid", approvalStatus: "valid" }],
  ["CloudEventOutbox", new PrismaCloudEventOutboxRepository(db), { eventType: "valid", dispatchAttempt: 5 }],
  ["SearchSyncCheckpoint", new PrismaSearchSyncCheckpointRepository(db), { indexName: "valid", fusedHitCount: 5 }],
  ["CiQualitySnapshot", new PrismaCiQualitySnapshotRepository(db), { pipelineId: "valid", driftCount: 5 }],
  ["ApiKeyGrant", new PrismaApiKeyGrantRepository(db), { grantScope: "valid", contractVersion: "valid" }],
  ["StoragePartitionCatalog", new PrismaStoragePartitionCatalogRepository(db), { partitionKey: "valid", retentionDays: 5 }],
  ["SecurityAuditLedger", new PrismaSecurityAuditLedgerRepository(db), { vaultResourceId: "valid", decisionEffect: "valid" }],
  ["OnboardingProgress", new PrismaOnboardingProgressRepository(db), { templateSlug: "valid", completionPercent: 5 }],
  ["BillingEntitlement", new PrismaBillingEntitlementRepository(db), { planTier: "valid", meteredUnits: 5 }],
  ["PerfBenchmarkRun", new PrismaPerfBenchmarkRunRepository(db), { cacheNamespace: "valid", latencyReductionPct: 5 }],
  ["CollabCrdtSnapshot", new PrismaCollabCrdtSnapshotRepository(db), { documentId: "valid", lamportClock: 5 }],
  ["ReportSchedule", new PrismaReportScheduleRepository(db), { dashboardId: "valid", tokenTtlSeconds: 5 }],
  ["DocumentExportJob", new PrismaDocumentExportJobRepository(db), { templateKey: "valid", pageCount: 5 }],
  ["ExperimentAssignment", new PrismaExperimentAssignmentRepository(db), { flagKey: "valid", assignedVariant: "valid" }],
  ["CommsDeliveryLog", new PrismaCommsDeliveryLogRepository(db), { senderDomain: "valid", recipientCount: 5 }],
  ["EnterpriseScimSync", new PrismaEnterpriseScimSyncRepository(db), { idpProtocol: "valid", syncedTupleCount: 5 }],
  ["GraphSyncEntity", new PrismaGraphSyncEntityRepository(db), { graphNamespace: "valid", hopCount: 5 }],
  ["AudioMediaSession", new PrismaAudioMediaSessionRepository(db), { localeCode: "valid", ttfaMs: 5 }],
  ["OcrExtractionJob", new PrismaOcrExtractionJobRepository(db), { ocrEngine: "valid", pageCount: 5 }],
  ["DeploymentReleaseMeta", new PrismaDeploymentReleaseMetaRepository(db), { chartVersion: "valid", replicaCount: 5 }],
  ["InstalledExtension", new PrismaInstalledExtensionRepository(db), { pluginSlug: "valid", capabilityCount: 5 }],
  ["I18nOverrideBundle", new PrismaI18nOverrideBundleRepository(db), { localeCode: "valid", gzipBytes: 5 }],
  ["MobileSyncCursor", new PrismaMobileSyncCursorRepository(db), { deviceId: "valid", pendingMutations: 5 }],
  ["AutonomousAgentRun", new PrismaAutonomousAgentRunRepository(db), { agentProfile: "valid", stepBudget: 5 }],
  ["RegionalShardDirectory", new PrismaRegionalShardDirectoryRepository(db), { homeRegion: "valid", replicaRegionsCount: 5 }],
  ["EcosystemFederationLink", new PrismaEcosystemFederationLinkRepository(db), { partnerOrgId: "valid", negotiatedCapCount: 5 }],
  ["WebWorkspaceSession", new PrismaWebWorkspaceSessionRepository(db), { workspaceSlug: "valid", activeRoute: "valid" }],
  ["DesktopSyncState", new PrismaDesktopSyncStateRepository(db), { deviceId: "valid", lastSeq: 5 }],
  ["PlatformIntegrationBinding", new PrismaPlatformIntegrationBindingRepository(db), { platformId: "valid", bindingStatus: "valid" }],
  ["PacingOverlaySession", new PrismaPacingOverlaySessionRepository(db), { wpm: 5, monologueAlertCount: 5 }],
  ["WhiteboardDrillSession", new PrismaWhiteboardDrillSessionRepository(db), { templateSlug: "valid", bottleneckCount: 5 }],
  ["CodeThinkAloudSession", new PrismaCodeThinkAloudSessionRepository(db), { language: "valid", alignmentScorePct: 5 }],
  ["ConsentDisclosureLog", new PrismaConsentDisclosureLogRepository(db), { policyMode: "valid", covertHooksBlocked: 5 }],
  ["LoopNarrativeSession", new PrismaLoopNarrativeSessionRepository(db), { loopKey: "valid", duplicateWarningCnt: 5 }],
  ["CompanyIntelDossier", new PrismaCompanyIntelDossierRepository(db), { companyTicker: "valid", citedClaimsCount: 5 }],
  ["StressInterrupterSim", new PrismaStressInterrupterSimRepository(db), { toneProfile: "valid", interruptionCount: 5 }],
  ["AccentClaritySession", new PrismaAccentClaritySessionRepository(db), { flaggedTermsCount: 5, clarityScorePct: 5 }],
  ["MultiPersonaPanelSession", new PrismaMultiPersonaPanelSessionRepository(db), { panelistCount: 5, crossProbeCount: 5 }],
  ["PostInterviewMemoryDump", new PrismaPostInterviewMemoryDumpRepository(db), { extractedQuestions: 5, identifiedGaps: 5 }],
  ["TakeHomeRepoReview", new PrismaTakeHomeRepoReviewRepository(db), { repoName: "valid", defenseQuestionCount: 5 }],
  ["StoryAntiRepetitionGuard", new PrismaStoryAntiRepetitionGuardRepository(db), { maxCosinePct: 5, nudgeTriggered: true }],
  ["ExecAmbiguityDrill", new PrismaExecAmbiguityDrillRepository(db), { levelBand: "valid", overallScorePct: 5 }],
  ["CompNegotiationRoleplay", new PrismaCompNegotiationRoleplayRepository(db), { scenarioCount: 5, targetTotalCompUsd: 5 }],
  ["BlindPeerSwapMatch", new PrismaBlindPeerSwapMatchRepository(db), { blindAlias: "valid", levelBand: "valid" }],
  ["WeakSpotSchedule", new PrismaWeakSpotScheduleRepository(db), { autoRequeuedCount: 5, totalDrillsCount: 5 }],
  ["DomainCaseStudySim", new PrismaDomainCaseStudySimRepository(db), { verticalPack: "valid", packCatalogCount: 5 }],
  ["PreCallGroundingSession", new PrismaPreCallGroundingSessionRepository(db), { durationSec: 5, calmReadinessPct: 5 }],
  ["ProjectKnowledgeGraph", new PrismaProjectKnowledgeGraphRepository(db), { nodeCount: 5, twoHopMatchesCount: 5 }],
  ["JargonTranslatorDrill", new PrismaJargonTranslatorDrillRepository(db), { audiencePersona: "valid", clarityScore1To5: 5 }],
  ["OfflineCommuteDrill", new PrismaOfflineCommuteDrillRepository(db), { durationMin: 5, queuedPromptsCount: 5 }],
  ["ThankYouFollowUpDraft", new PrismaThankYouFollowUpDraftRepository(db), { clicheCount: 5, lineCount: 5 }],
  ["CodeGrillSession", new PrismaCodeGrillSessionRepository(db), { repoName: "valid", questionCount: 5 }],
  ["PipelineLeveragePlan", new PrismaPipelineLeveragePlanRepository(db), { activeLoopsCount: 5, collisionCount: 5 }],
  ["BehavioralRedFlagAudit", new PrismaBehavioralRedFlagAuditRepository(db), { flaggedCount: 5, iToWeRatioPct: 5 }],
  ["EyeContactFramingCheck", new PrismaEyeContactFramingCheckRepository(db), { eyeContactScorePct: 5, uploadedVideoBytes: 5 }],
  ["AdaptivePrepPlan", new PrismaAdaptivePrepPlanRepository(db), { horizonDays: 5, scheduledDaysCount: 5 }],
  ["ReferenceBriefPack", new PrismaReferenceBriefPackRepository(db), { referenceCount: 5, talkingPointsCount: 5 }],
  ["RejectionAutopsy", new PrismaRejectionAutopsyRepository(db), { linkedGapsCount: 5, recoveryDrillsCount: 5 }],
  ["BilingualSwitchDrill", new PrismaBilingualSwitchDrillRepository(db), { primaryLocale: "valid", secondaryLocale: "valid", switchLatencyMs: 5 }],
  ["CareerPivotReframe", new PrismaCareerPivotReframeRepository(db), { pivotQaCount: 5, pitchWordCount: 5 }],
  ["ConsentQuickCard", new PrismaConsentQuickCardRepository(db), { matchedCardCount: 5, lookupLatencyMs: 5 }],
  ["AsyncVideoBooth", new PrismaAsyncVideoBoothRepository(db), { prepSeconds: 5, recordSeconds: 5, rubricScorePct: 5 }],
  ["E2eeInterviewVault", new PrismaE2eeInterviewVaultRepository(db), { plaintextStoredBytes: 5, cryptoShredded: true }],
  ["CohortPrepPack", new PrismaCohortPrepPackRepository(db), { packSignatureValid: true, adminReadBlocked: true }],
  ["CultureSignalMatrix", new PrismaCultureSignalMatrixRepository(db), { companyCount: 5, topCultureScorePct: 5 }],
  ["McpCareerCoachSession", new PrismaMcpCareerCoachSessionRepository(db), { exposedToolsCount: 5, scopeVerified: true }],
  ["ReadinessIndexSync", new PrismaReadinessIndexSyncRepository(db), { readinessIndexScore: 5, optInSyncEnabled: true, employerLeakZero: true }],
  ["OpenWeightGpuPlan", new PrismaOpenWeightGpuPlanRepository(db), { estimatedVramGb: 5, estimatedRunCostUsd: 5 }],
  ["AutonomousNlExecution", new PrismaAutonomousNlExecutionRepository(db), { stepCount: 5, dagAcyclicVerified: true }],
];

it.each(cases)("%s persists scoped state, rejects stale writes and retains tombstones", async (name, repo, extra) => {
  const input = {
    tenantId: "a", actorId: "owner", idempotencyKey: name,
    payloadHash: "hash", status: "ready", payloadJson: { name }, resultJson: { ok: true },
    auditChecksum: "verified", degradedFallbackUsed: false, ...extra,
  };
  const row = await repo.create(input);
  expect(row).toMatchObject({ ...extra, payloadJson: { name }, status: input.status });
  expect(await repo.findByIdempotencyKey("a", name)).toEqual(row);
  expect(await repo.findByIdempotencyKey("b", name)).toBeNull();
  expect(await repo.findById("b", row.id)).toBeNull();
  expect(await repo.list("b")).toEqual([]);
  expect(await repo.list("a", 0)).toEqual([row]);
  const change = { ...input, expectedVersion: row.version, id: row.id, status: "updated" };
  expect(await repo.updateWithVersion({ ...change, tenantId: "b" })).toBeNull();
  expect(await repo.updateWithVersion(change)).toMatchObject({ version: row.version + 1, status: "updated" });
  expect(await repo.updateWithVersion(change)).toBeNull();
  expect(await repo.softDelete("b", row.id)).toBe(false);
  expect(await repo.softDelete("a", row.id)).toBe(true);
  expect(await repo.softDelete("a", row.id)).toBe(false);
  expect(await repo.findById("a", row.id)).toBeNull();
  expect(await repo.list("a", 500)).toEqual([]);
  expect(await repo.findByIdempotencyKey("a", name)).toMatchObject({ deletedAt: expect.any(Date) });
});

it("meters once per tenant, feature and resource", async () => {
  const ledger = new PrismaUsageLedgerRepository(db);
  const charge = { tenantId: "a", featureCode: "F01", actorId: "owner", resourceId: "id", unitsConsumed: 4 };
  expect(await ledger.sumUsage("a", "F01")).toBe(0);
  await ledger.recordUsage(charge);
  await expect(ledger.recordUsage(charge)).rejects.toMatchObject({ code: "P2002" });
  await ledger.recordUsage({ ...charge, tenantId: "b" });
  expect(await ledger.sumUsage("a", "F01")).toBe(4);
});
