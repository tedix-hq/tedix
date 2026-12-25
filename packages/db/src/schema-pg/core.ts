import type { KERNEL_HOME_APPROVAL_MIRROR_STATUS_VALUES } from "../schema/kernel-child-run-coordination";
import type { connectionInstances as d1ConnectionInstances } from "../schema/connection-instances";
import type { connectionProviders as d1ConnectionProviders } from "../schema/connection-providers";
import type { connectionProviderSettings as d1ConnectionProviderSettings } from "../schema/connection-providers";
import type { tediControlPlaneBindingHistory as d1TediControlPlaneBindingHistory } from "../schema/control-plane-history";
import type { tediConsoleGrants as d1TediConsoleGrants } from "../schema/tedi-console";
import type { knowledgeEntries as d1KnowledgeEntries } from "../schema/cognitive";
import type { promotionDecisions as d1PromotionDecisions } from "../schema/earned-delegation-promotions";
import type { entrustableActivities as d1EntrustableActivities } from "../schema/earned-delegation-roles";
import type { competencyObservations as d1CompetencyObservations } from "../schema/competency-observations";
import type { competencyObservationAttestations as d1CompetencyObservationAttestations } from "../schema/competency-observations";
import type { delegationValueClaims as d1DelegationValueClaims } from "../schema/delegation-value-claims";
import type { tediOwnerPermissions as d1TediOwnerPermissions } from "../schema/earned-delegation-entrustments";
import type { tediEntrustmentGrants as d1TediEntrustmentGrants } from "../schema/earned-delegation-entrustments";
import type { harnessSubjectVersions as d1HarnessSubjectVersions } from "../schema/harness-versions";
import type { artifactReleaseReviews as d1ArtifactReleaseReviews } from "../schema/artifact-releases";
import type { DeletionInventorySourceResult } from "@tedix/api-contract/schemas/deletion-inventory";
import type { OrganizationStorageSource } from "../schema/deletion-inventory";
import type { harnessEvalRuns as d1HarnessEvalRuns } from "../schema/harness-evaluations";
import type { harnessSubjectEvalResults as d1HarnessSubjectEvalResults } from "../schema/harness-evaluations";
import type { harnessSubjectEvalRuns as d1HarnessSubjectEvalRuns } from "../schema/harness-evaluations";
import type { harnessVersions as d1HarnessVersions } from "../schema/harness-versions";
import type { tediArtifacts as d1TediArtifacts } from "../schema/tedi-artifacts";
import type { billingProviderCostEvidenceVersions as d1BillingProviderCostEvidenceVersions } from "../schema/billing-provider-costs";
import type { calendarCoordinatorConfigurations as d1CalendarCoordinatorConfigurations } from "../schema/calendar-coordinator";
import type { calendarCoordinatorMutations as d1CalendarCoordinatorMutations } from "../schema/calendar-coordinator";
import type { embeddedContactUsers as d1EmbeddedContactUsers } from "../schema/provider-installations";
import type { harnessEvalResults as d1HarnessEvalResults } from "../schema/harness-evaluations";
import type { harnessSubjectTraceBundles as d1HarnessSubjectTraceBundles } from "../schema/harness-trace-bundles";
import type { mcpEventSubscriptions as d1McpEventSubscriptions } from "../schema/mcp-event-subscriptions";
import type { opsAlertState as d1OpsAlertState } from "../schema/ops-alert-state";
import type { traceBundles as d1TraceBundles } from "../schema/harness-trace-bundles";
import type { docsBuilds as d1DocsBuilds } from "../schema/docs-sites";
import type { docsChanges as d1DocsChanges } from "../schema/docs-sites";
import type { docsReleases as d1DocsReleases } from "../schema/docs-sites";
import type { docsSites as d1DocsSites } from "../schema/docs-sites";
import type { mcpTasks as d1McpTasks } from "../schema/mcp-tasks";
import type { platformCronExecutions as d1PlatformCronExecutions } from "../schema/platform-cron-executions";
import type { providerEventChannels as d1ProviderEventChannels } from "../schema/provider-events";
import type { providerEventDeliveries as d1ProviderEventDeliveries } from "../schema/provider-events";
import type { providerEventSubscriptions as d1ProviderEventSubscriptions } from "../schema/provider-events";
import type { providerExecutionAttempts as d1ProviderExecutionAttempts } from "../schema/provider-executions";
import type { providerInstallations as d1ProviderInstallations } from "../schema/provider-installations";
import type { roleTemplates as d1RoleTemplates } from "../schema/role-templates";
import type { runnerThroughput as d1RunnerThroughput } from "../schema/runner-throughput";
import type { runtimeProfiles as d1RuntimeProfiles } from "../schema/control-plane-runtime-profiles";
import type { runtimeSubmissionAttempts as d1RuntimeSubmissionAttempts } from "../schema/runtime-submissions";
import type { skillRunArtifacts as d1SkillRunArtifacts } from "../schema/cognitive";
import type { skillUsageEvents as d1SkillUsageEvents } from "../schema/cognitive";
import type { tediCronExecutions as d1TediCronExecutions } from "../schema/cron-executions";
import type { tediCustomDomains as d1TediCustomDomains } from "../schema/tedi-custom-domains";
import type { tediEmailAddresses as d1TediEmailAddresses } from "../schema/tedi-email";
import type { tediEmailEvents as d1TediEmailEvents } from "../schema/tedi-email";
import type { tediPluginEvents as d1TediPluginEvents } from "../schema/plugins";
import type { tediPluginInstalls as d1TediPluginInstalls } from "../schema/plugins";
import type { tediPlugins as d1TediPlugins } from "../schema/plugins";
import type { tediProvisionalOutcomes as d1TediProvisionalOutcomes } from "../schema/approvals";
import type { tediRoleAssignments as d1TediRoleAssignments } from "../schema/earned-delegation-roles";
import type { tediRuntimeSnapshots as d1TediRuntimeSnapshots } from "../schema/tedi-runtime";
import type { tenantBehavioralEvalAssertionResults as d1TenantBehavioralEvalAssertionResults } from "../schema/tenant-behavioral-evals";
import type { tenantBehavioralEvalCaseAttempts as d1TenantBehavioralEvalCaseAttempts } from "../schema/tenant-behavioral-evals";
import type { tenantBehavioralEvalCaseRuns as d1TenantBehavioralEvalCaseRuns } from "../schema/tenant-behavioral-evals";
import type { tenantBehavioralEvalRuns as d1TenantBehavioralEvalRuns } from "../schema/tenant-behavioral-evals";
import type { tenantBundles as d1TenantBundles } from "../schema/tenant-bundles";
import type { workflowRunLedger as d1WorkflowRunLedger } from "../schema/workflow-runs";
import type { workspaceTemplateSets as d1WorkspaceTemplateSets } from "../schema/control-plane-policy-packs";
import type { workstationLeases as d1WorkstationLeases } from "../schema/workstations";
import type { workstationParticipants as d1WorkstationParticipants } from "../schema/workstations";
import type { workstationSessions as d1WorkstationSessions } from "../schema/workstations";
import type { workstations as d1Workstations } from "../schema/workstations";
import type { RoutingCalibrationAdjustmentRow } from "../schema/routing-mode";
import type {
	OptimizationSignalSource,
	OptimizationSignalStatus,
	OptimizationSignalType,
} from "../schema/tedi-optimization-signals";
import type { TenantBehavioralEvalRevisionSpec } from "@tedix/api-contract/schemas/tenant-behavioral-evals";
import type { ExpertiseLevel } from "../schema/tedi-expertise";
import type {
	CuriositySource,
	CuriosityStatus,
} from "../schema/tedi-curiosity-queue";
import type { TediArtifact, TediArtifactKind } from "../schema/tedi-artifacts";
import type { MuscleMemoryKind, MuscleMemoryOrigin } from "../schema/cognitive";
import type {
	AgentSessionEventKind,
	AgentSessionEventRow,
	AgentSessionEventStatus,
} from "../schema/agent-session-requests";
import type { WorkAgentSessionHarness } from "../schema/work-agent-sessions";
import type { kernelConversations as d1KernelConversations } from "../schema/kernel-conversations";
import type { kernelRuntimeRuns as d1KernelRuntimeRuns } from "../schema/kernel-runtime-runs";
import type { organizationMembers as d1OrganizationMembers } from "../schema/organization-members";
import type {
	osBlueprintRevisions as d1OsBlueprintRevisions,
	osBlueprints as d1OsBlueprints,
} from "../schema/os-blueprints";
import type { osCollaborationProposals as d1OsCollaborationProposals } from "../schema/os-collaboration-proposals";
import type {
	osGadgetRevisions as d1OsGadgetRevisions,
	osGadgets as d1OsGadgets,
} from "../schema/os-gadgets";
import type { osGadgetStateMutations as d1OsGadgetStateMutations } from "../schema/os-gadget-state";
import type {
	osWorkspaceAccessEdges as d1OsWorkspaceAccessEdges,
	osWorkspaceCollaborators as d1OsWorkspaceCollaborators,
	osWorkspaceEvents as d1OsWorkspaceEvents,
	osWorkspaceShareLinks as d1OsWorkspaceShareLinks,
} from "../schema/os-collaborators";
import type {
	osWorkspaceProjects as d1OsWorkspaceProjects,
	osWorkspaceResources as d1OsWorkspaceResources,
} from "../schema/os-workspaces";
import type { osWorkspaceSkillDraftProposals as d1OsWorkspaceSkillDraftProposals } from "../schema/os-workspace-skill-drafts";
import type { projects as d1Projects } from "../schema/projects";
import type {
	skillRuns as d1SkillRuns,
	skillSchedules as d1SkillSchedules,
} from "../schema/cognitive";
import type { userConfigs as d1UserConfigs } from "../schema/user-configs";
import type { workspaceOutputIndex as d1WorkspaceOutputIndex } from "../schema/workspace-feed";
import type { apiKeys as d1ApiKeys } from "../schema/api-keys";
import type { externalAgentPrincipals as d1ExternalAgentPrincipals } from "../schema/external-agent-identity";
import type {
	osShareLinkInvitees as d1OsShareLinkInvitees,
	osShareLinks as d1OsShareLinks,
} from "../schema/os-shares";
import type { decisionEdges as d1DecisionEdges } from "../schema/decision-graph";
import type {
	osApprovalRules as d1OsApprovalRules,
	runtimeApprovalPolicyDecisions as d1RuntimeApprovalPolicyDecisions,
} from "../schema/os-approval-rules";
import type { osReviewFeedback as d1OsReviewFeedback } from "../schema/os-shares";
import type { tediApprovalExecutionReceipts as d1TediApprovalExecutionReceipts } from "../schema/approval-simulations";
import type { tediApprovalRequests as d1TediApprovalRequests } from "../schema/approvals";
import type { agentSessionRequests as d1AgentSessionRequests } from "../schema/agent-session-requests";
import type {
	capabilityLinks as d1CapabilityLinks,
	orgCapabilities as d1OrgCapabilities,
} from "../schema/capabilities";
import type { dispatcherHealthReports as d1DispatcherHealthReports } from "../schema/dispatcher-health";
import type { osGadgetExecutions as d1OsGadgetExecutions } from "../schema/os-gadget-executions";
import type { osWorkspaces as d1OsWorkspaces } from "../schema/os-workspaces";
import type { policyPacks as d1PolicyPacks } from "../schema/control-plane-policy-packs";
import type { runtimeSubmissions as d1RuntimeSubmissions } from "../schema/runtime-submissions";
import type { skillEntries as d1SkillEntries } from "../schema/cognitive";
import type {
	tediEmailMessages as d1TediEmailMessages,
	tediEmailThreads as d1TediEmailThreads,
} from "../schema/tedi-email";
import type { tediObjectives as d1TediObjectives } from "../schema/tedi-objectives";
import type { tediRuntimeEvents as d1TediRuntimeEvents } from "../schema/runtime-event-ledgers";
import type { tedis as d1Tedis } from "../schema/tedis";
import type { workAgentSessions as d1WorkAgentSessions } from "../schema/work-agent-sessions";
import type {
	workApprovalDecisions as d1WorkApprovalDecisions,
	workApprovalProposals as d1WorkApprovalProposals,
} from "../schema/work-approvals";
import type {
	workAttemptInspections as d1WorkAttemptInspections,
	workAttemptMessages as d1WorkAttemptMessages,
	workAttemptSteps as d1WorkAttemptSteps,
} from "../schema/work-attempt-activity";
import type { workAttemptOutcomes as d1WorkAttemptOutcomes } from "../schema/work-attempts";
import type {
	workBudgetReservations as d1WorkBudgetReservations,
	workResourcePools as d1WorkResourcePools,
	workResourceReservations as d1WorkResourceReservations,
} from "../schema/work-factory";
import type {
	workCases as d1WorkCases,
	workProjectHealthJudgments as d1WorkProjectHealthJudgments,
} from "../schema/work-cases";
import type { workEvents as d1WorkEvents } from "../schema/work-events";
import type { workEvidence as d1WorkEvidence } from "../schema/work-evidence";
import type {
	workInteractionAttention as d1WorkInteractionAttention,
	workInteractionCardPresentations as d1WorkInteractionCardPresentations,
	workInteractionCardRevisions as d1WorkInteractionCardRevisions,
	workInteractionDeliveries as d1WorkInteractionDeliveries,
	workInteractionReplyDrafts as d1WorkInteractionReplyDrafts,
	workInteractionResponses as d1WorkInteractionResponses,
	workInteractions as d1WorkInteractions,
} from "../schema/work-interactions";
import type {
	workItemComments as d1WorkItemComments,
	workItemRelations as d1WorkItemRelations,
	workItems as d1WorkItems,
} from "../schema/work-items";
import type { workItemSources as d1WorkItemSources } from "../schema/work-item-sources";
import type { workDue as d1WorkDue } from "../schema/work-due";
import type { routingOutcomeSnapshots as d1RoutingOutcomeSnapshots } from "../schema/routing-mode";
import type { ContentSourceConfigJson } from "../schema/content-sources";
import type { MemoryRevision } from "@tedix/agent-governance/types";
import type {
	TediMemoryAuthorType,
	TediMemoryDocumentKind,
	TediMemoryStorePlane,
} from "../schema/tedi-memory";
import type {
	DecisionGraphEdgeKind,
	DecisionGraphNodeKind,
} from "@tedix/api-contract/schemas/decision-graph";
import type {
	GraphProjectionEntityKind,
	GraphProjectionMaintenanceEnvironment,
	GraphProjectionMaintenanceOperation,
	GraphProjectionMaintenanceStatus,
	GraphProjectionOperation,
	GraphProjectionReadinessState,
	GraphProjectionRepairPhase,
} from "../schema/graph-projection";
import type {
	GraphBenchmarkAggregateMetrics,
	GraphBenchmarkCaseMetrics,
	GraphBenchmarkClaimSupport,
	GraphBenchmarkEdge,
	GraphBenchmarkGraduationGates,
	GraphBenchmarkPath,
	GraphBenchmarkProjectionSnapshot,
} from "../schema/graph-retrieval-benchmarks";
import type { ApiKeyScope, ApiKeyMetadata } from "../schema/api-keys";
import { MEMORY_FACT_TYPES } from "@tedix/api-contract/constants/enums";
import {
	FACT_PRIORITIES,
	FACT_VISIBILITIES,
	MEMORY_REVIEW_STATUSES,
	MEMORY_SCOPES,
	MEMORY_USE_POLICIES,
} from "../schema/memory-fact-policy";
import type { MemoryPolicyOverrides } from "@tedix/api-contract/schemas/memory-policy";
import type {
	MemoryEntityType,
	MemoryEntityActorType,
	MemoryEntityResolutionInverse,
	MemoryEntityResolutionOperation,
} from "../schema/memory-entities";
import { WORK_HEALTH_STATUS_VALUES } from "../schema/work-case-status";
import type {
	BillingProviderCostQuality,
	BillingProviderUsageKind,
	BillingProviderUsageUnit,
	BillingUsageQuarantineReason,
	BillingReservationStatus,
	BillingUsageQuality,
	BillingUsageSource,
} from "../schema/billing-usage";
import type {
	CreditNoticeDeliveryChannel,
	BillingCreditSubjectKind,
	CreditNoticeDeliveryStatus,
} from "../schema/billing-credits";
import type {
	BillingAccountStatus,
	BillingMode,
	BillingPlanKey,
	BillingPlanStatus,
	BillingInferencePolicyScope,
	BillingReconciliationStatus,
	StripeWebhookEventStatus,
} from "../schema/billing";
import type {
	BillingGatewayReconciliationStatus,
	GatewayReconciliationCoverage,
} from "../schema/billing-gateway-reconciliations";
import type { CreditFxRate } from "@tedix/api-contract/schemas/billing";
import type {
	HistoricalDecisionEvent,
	HistoricalExposure,
} from "@tedix/api-contract/schemas/billing-historical-exposure";
import type {
	OrganizationFeatures,
	OrganizationMetadata,
} from "../schema/organizations";
import type { CommitmentWakeSource } from "../schema/commitment-wake-outbox";
import { createdByKinds } from "../schema/os-actor-kinds";
import type {
	PrincipalType,
	PrincipalIdentityStatus,
} from "../schema/principal-identities";
import type { OrganizationPermission } from "@tedix/api-contract/schemas/user-settings";
import type { RationaleRecord } from "@tedix/api-contract/schemas/rationale-records";
import type {
	RoutingDecisionDetail,
	RoutingMode,
	RoutingModeScope,
	RoutingModeSource,
} from "@tedix/api-contract/schemas/routing-mode";
import type {
	RoutingProfileScope,
	RoutingProfilePatch,
} from "@tedix/api-contract/schemas/routing-profile";
import type {
	DecisionSnapshot,
	DecisionExposureInput,
	DecisionOutcome,
	DecisionDelayedOutcome,
} from "@tedix/api-contract/schemas/decision-learning";
/**
 * Core Postgres schema: the source `db:migrate:generate` diffs to write
 * drizzle-pg migrations. Edit these tables directly.
 *
 * The following deployed objects stay owned by drizzle-pg migrations:
 * - every trigger and trigger function;
 * - the partitioned kernel_archive_pilot.kernel_runtime_events rehearsal table;
 * - memory_facts.recall_vector and its GIN index, so ordinary full-row reads
 *   and portable snapshots do not load the trigger-maintained search vector;
 * - the retired tables cutover_changes, tedi_tasks, work_approval_executions,
 *   work_case_dependencies and work_item_projections, kept until a reviewed
 *   drop migration removes them.
 *
 * Core queries import these tables directly. Retention copies rows into the
 * SQLite log tables in `src/schema` by column name, so a table in
 * `queries/d1-retention-tables.ts` keeps the same names on both sides.
 */
import type {
	WorkAttemptOutcome,
	WorkAttemptRuntimeState,
} from "../schema/work-attempts";
import type {
	WorkAdmission,
	WorkAdmissionDecision,
} from "../schema/work-factory";
import type { WorkExecutorType } from "../schema/work-item-enums";
import type { EmbeddedUsageAttribution } from "@tedix/api-contract/schemas/embedded-usage-attribution";
import type { TediCallCost } from "../schema/tedi-usage";
import type {
	D1RetentionMode,
	D1RetentionPolicyRow,
} from "../schema/d1-retention";
import type { SkillEntry, SkillUsageOutcome } from "../schema/cognitive";
import type { WorkBudgetMode, WorkBudgetScope } from "../schema/work-budget";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { AdapterConfig, AdapterType } from "../schema/adapters";
import type { AppConfigVersionStatus } from "../schema/app-config-versions";
import type {
	McpPaymentAccountStatus,
	McpPaymentCustodyMode,
	McpPaymentSignerProvider,
	McpPaymentEventType,
	McpPaymentStatus,
	McpPaymentPolicyMode,
	McpPaymentReservationStatus,
} from "../schema/mcp-payments";
import type { KernelRequestSnapshot } from "@tedix/api-contract/schemas/kernel-request";
import type {
	BillingServiceCreditReservationStatus,
	BillingServiceKey,
	BillingServiceOperationKey,
	BillingServiceRateCardStatus,
} from "../schema/billing-service-credits";
import type {
	WorkspaceChangeActor,
	WorkspaceChangeKind,
	WorkspaceChangeSummary,
} from "@tedix/api-contract/schemas/workspace-feed";
import type { SensitiveDataLatch } from "@tedix/api-contract/schemas/sensitive-data-latch";
import type { OsDerivedAccessEnvelope } from "@tedix/api-contract/schemas/os-collaboration";
import type { SkillRunCostSummary } from "@tedix/api-contract/schemas/skill-run-schemas";
import {
	LEARNING_CHANGE_KINDS,
	LEARNING_IMPROVEMENT_STATUSES,
	LEARNING_INTERACTION_KINDS,
	LEARNING_MEASUREMENT_WINDOWS,
	LEARNING_PROMOTION_ROUTES,
	LEARNING_SCOPE_KINDS,
	LEARNING_SIGNAL_CLASSES,
	LEARNING_SUBJECT_KINDS,
} from "@tedix/api-contract/schemas/learning-feedback";
import { sql } from "drizzle-orm";
import type { MachineToolCallStatus } from "@tedix/api-contract/schemas/machine-tool-calls";
import type { StoredMachineToolName } from "@tedix/api-contract/schemas/machine-tool-names";
import type { MACHINE_STORED_GRANT_TOOL_VALUES } from "@tedix/api-contract/schemas/machine-grants";
import type { MachineToolCallRequesterType } from "../schema/machines";
import type { CmsSiteConfig } from "../schema/cms-sites";
import type {
	AppStatus as CatalogAppStatus,
	AuthType as CatalogAuthType,
	CatalogToolSource,
	Category as CatalogCategory,
	ConnectorType as CatalogConnectorType,
	DeveloperType as CatalogDeveloperType,
	DistributionChannel as CatalogDistributionChannel,
	FirstSeen as CatalogFirstSeen,
	HealthData as CatalogHealthData,
	HealthStatus as CatalogHealthStatus,
	McpMetadata as CatalogMcpMetadata,
	ReviewStatus as CatalogReviewStatus,
	RichContent as CatalogRichContent,
	Scores as CatalogScores,
	Source as CatalogSource,
	SystemHints as CatalogSystemHints,
} from "../schema/catalog";
import type {
	ErrorClass as CatalogErrorClass,
	ToolDriftReportItem as CatalogToolDriftReportItem,
	TransportType as CatalogTransportType,
} from "../schema/catalog-sync";
import type {
	ToolTestErrorClass as CatalogToolTestErrorClass,
	ToolTestInputSource as CatalogToolTestInputSource,
	ToolTestType as CatalogToolTestType,
} from "../schema/catalog-mcp";
import type {
	SupportAnswerSchema,
	SupportConfiguration,
	SupportPublicUpdateSchema,
	SupportReport,
	SupportStatusSchema,
} from "@tedix/api-contract/schemas/support";
import type { WorkItemClass } from "@tedix/api-contract/schemas/work-item-record";
import type { UpstreamHealthRecord } from "@tedix/api-contract/schemas/upstream-health";
import type {
	ToolExecutionTaskSupport,
	ToolIcon,
	ToolInputJsonSchema,
	ToolJsonSchema,
	ToolSchemaDialect,
	ToolSchemaSource,
	ToolVisibility,
} from "@tedix/api-contract/schemas/tools";
import type {
	ToolAnnotations,
	ToolInvocationStatus,
	ToolWriteCapability,
} from "@tedix/api-contract/schemas/tool-policy-metadata";
import type { ResultStrategy } from "@tedix/api-contract/schemas/tool-result-strategy";
import type {
	ToolReviewDiff,
	ToolReviewPendingDefinition,
	ToolReviewState,
} from "../schema/tools";
import type { ApprovalStatus } from "../schema/approvals";
import type { z } from "zod";
import {
	pgSchema,
	pgSequence,
	pgTable,
	text,
	jsonb,
	bigint,
	boolean,
	doublePrecision,
	timestamp,
	primaryKey,
	foreignKey,
	uniqueIndex,
	index,
	check,
} from "drizzle-orm/pg-core";
import type { CatalogMcpSkillResources } from "../schema/catalog-mcp-content";
import type { AppMetadata } from "../schema/apps";
import {
	TEDI_RUN_STATUS_VALUES,
	TEDI_RUNTIME_BACKEND_VALUES,
	TEDI_RUNTIME_EVENT_KIND_VALUES,
} from "../schema/cognitive-runtime-enums";
import type {
	WorkItemDisposition,
	WorkItemKind,
} from "../schema/work-item-enums";
export const catalogSchema = pgSchema("catalog");
export const kernelArchivePilotSchema = pgSchema("kernel_archive_pilot");
export const archiveLakeSchema = pgSchema("archive_lake");
/**
 * The EU archive reader's only grant. Some primaries created it by hand with
 * their own grants, so Drizzle reads it and never recreates it.
 */
export const archiveLakeWorkCompletions = archiveLakeSchema
	.view("work_completions", {
		orgId: text("org_id"),
		workItemId: text("work_item_id"),
		occurredAt: text("occurred_at"),
	})
	.existing();
/** Ids for rebuilt billing_cost_rollups rows. */
export const billingCostRollupsIdSeq = pgSequence(
	"billing_cost_rollups_id_seq",
);
export const agentSessionEvents = pgTable(
	"agent_session_events",
	{
		sequence: bigint("sequence", { mode: "number" })
			.generatedByDefaultAsIdentity()
			.primaryKey(),
		id: text("id").notNull().unique(),
		organizationId: text("organization_id").notNull(),
		userId: text("user_id").notNull(),
		harness: text("harness").$type<WorkAgentSessionHarness>().notNull(),
		sessionKey: text("session_key").notNull(),
		repository: text("repository"),
		kind: text("kind").$type<AgentSessionEventKind>().notNull(),
		body: text("body").notNull(),
		bodyR2Key: text("body_r2_key"),
		hasActivity: boolean("has_activity").notNull().default(false),
		bodyArchivedAt: text("body_archived_at"),
		activity: text("activity"),
		sourceAt: text("source_at").notNull(),
		sourceKey: text("source_key").notNull(),
		status: text("status").$type<AgentSessionEventStatus>().notNull(),
		attempts: bigint("attempts", { mode: "number" }).notNull().default(0),
		claimedAt: text("claimed_at"),
		processedAt: text("processed_at"),
		lessonReflection:
			jsonb("lesson_reflection").$type<
				NonNullable<AgentSessionEventRow["lessonReflection"]>
			>(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_agent_session_events_org_user_source").on(
			t.organizationId,
			t.userId,
			t.sourceKey,
		),
		index("idx_agent_session_events_org_user_sequence").on(
			t.organizationId,
			t.userId,
			t.sequence,
		),
		index("idx_agent_session_events_org_user_status").on(
			t.organizationId,
			t.userId,
			t.status,
			t.sourceAt,
		),
		index("idx_agent_session_events_org_user_source_at").on(
			t.organizationId,
			t.userId,
			t.sourceAt,
			t.id,
		),
		index("idx_agent_session_events_session_order").on(
			t.organizationId,
			t.userId,
			t.harness,
			t.sessionKey,
			t.status,
			t.sourceAt,
			t.id,
		),
		index("idx_agent_session_events_session_kind_order").on(
			t.organizationId,
			t.userId,
			t.harness,
			t.sessionKey,
			t.kind,
			t.sourceAt,
			t.sourceKey,
		),
		index("idx_agent_session_events_body_retention")
			.on(t.processedAt, t.id)
			.where(sql`${t.status} = 'processed' AND ${t.bodyArchivedAt} IS NULL`),
		index("idx_agent_session_events_body_backfill")
			.on(t.processedAt, t.id)
			.where(
				sql`${t.status} = 'processed' AND ${t.bodyArchivedAt} IS NULL AND ${t.bodyR2Key} IS NULL`,
			),
		index("idx_agent_session_events_pending_heads").on(
			t.organizationId,
			t.userId,
			t.status,
			t.harness,
			t.sessionKey,
			t.sourceAt,
			t.id,
		),
		foreignKey({
			name: "agent_session_events_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const agentSessionRequests = pgTable(
	"agent_session_requests",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		userId: text("user_id").notNull(),
		harness: text("harness")
			.$type<
				NonNullable<(typeof d1AgentSessionRequests.$inferSelect)["harness"]>
			>()
			.notNull(),
		sessionKey: text("session_key").notNull(),
		repository: text("repository"),
		projectId: text("project_id"),
		filingRetryAt: text("filing_retry_at"),
		kind: text("kind")
			.$type<
				NonNullable<(typeof d1AgentSessionRequests.$inferSelect)["kind"]>
			>()
			.notNull(),
		text: text("text").notNull(),
		status: text("status")
			.$type<
				NonNullable<(typeof d1AgentSessionRequests.$inferSelect)["status"]>
			>()
			.notNull(),
		evidence: text("evidence"),
		turnsUnaddressed: bigint("turns_unaddressed", { mode: "number" })
			.notNull()
			.default(0),
		laneRunning: boolean("lane_running").notNull().default(false),
		lastReflectedAt: text("last_reflected_at"),
		sourceAt: text("source_at").notNull(),
		sourceKey: text("source_key").notNull(),
		statusChangedAt: text("status_changed_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_agent_session_requests_org_user_source").on(
			t.organizationId,
			t.userId,
			t.sourceKey,
		),
		index("idx_agent_session_requests_org_user_status").on(
			t.organizationId,
			t.userId,
			t.status,
			t.sourceAt,
		),
		index("idx_agent_session_requests_org_user_session").on(
			t.organizationId,
			t.userId,
			t.harness,
			t.sessionKey,
		),
		index("idx_agent_session_requests_open_unfiled")
			.on(t.organizationId, t.userId, t.sourceAt)
			.where(
				sql`${t.projectId} IS NULL AND ${t.status} NOT IN ('done', 'cancelled')`,
			),
		foreignKey({
			name: "agent_session_requests_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const apiKeyUsageReceipts = pgTable(
	"api_key_usage_receipts",
	{
		id: text("id").primaryKey(),
		batchId: text("batch_id").notNull(),
		observedAt: text("observed_at").notNull(),
	},
	(t) => [
		index("idx_api_key_usage_receipts_batch").on(t.batchId),
		index("idx_api_key_usage_receipts_observed_at").on(t.observedAt),
	],
);
export const apiKeys = pgTable(
	"api_keys",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		name: text("name").notNull(),
		description: text("description"),
		purpose: text("purpose", { enum: ["general", "external_agent_bootstrap"] })
			.notNull()
			.default("general"),
		keyHash: text("key_hash").notNull().unique(),
		keyPreview: text("key_preview").notNull(),
		scopes: jsonb("scopes").$type<ApiKeyScope[]>(),
		environment: text("environment", { enum: ["test", "live"] }).default(
			"test",
		),
		lastUsedAt: text("last_used_at"),
		requestsThisMonth: bigint("requests_this_month", {
			mode: "number",
		}).default(0),
		totalRequests: bigint("total_requests", { mode: "number" }).default(0),
		ipAllowlist: jsonb("ip_allowlist").$type<string[]>(),
		expiresAt: text("expires_at"),
		rateLimit: bigint("rate_limit", { mode: "number" }),
		status: text("status", { enum: ["active", "revoked", "expired"] }).default(
			"active",
		),
		rotatedAt: text("rotated_at"),
		rotationScheduleDays: bigint("rotation_schedule_days", { mode: "number" }),
		previousKeyHash: text("previous_key_hash"),
		previousKeyExpiresAt: text("previous_key_expires_at"),
		revokedAt: text("revoked_at"),
		revokedBy: text("revoked_by"),
		revokeReason: text("revoke_reason"),
		metadata: jsonb("metadata").$type<ApiKeyMetadata>(),
		createdBy: text("created_by"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_api_key_org").on(t.organizationId),
		index("idx_api_key_status").on(t.status),
		index("idx_api_key_env").on(t.environment),
		index("idx_api_key_hash").on(t.keyHash),
		foreignKey({
			name: "api_keys_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check(
			"api_keys_jsonb_guard",
			sql`((jsonb_typeof(metadata) = 'object'::text) AND (octet_length((metadata)::text) <= 16384) AND (jsonb_typeof(scopes) = 'array'::text) AND (jsonb_typeof(ip_allowlist) = 'array'::text))`,
		),
	],
);
export const appAdapterSecretBindings = pgTable(
	"app_adapter_secret_bindings",
	{
		id: text("id").primaryKey(),
		adapterId: text("adapter_id").notNull(),
		appId: text("app_id").notNull(),
		configPath: text("config_path").notNull(),
		secretId: text("secret_id").notNull(),
		secretScope: text("secret_scope", {
			enum: ["app", "organization"],
		}).notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("adapter_binding_unique").on(t.adapterId, t.configPath),
		index("idx_adapter_bindings_app").on(t.appId),
		index("idx_adapter_bindings_secret").on(t.secretId, t.secretScope),
		foreignKey({
			name: "app_adapter_secret_bindings_adapter_id_app_adapters_id_fk",
			columns: [t.adapterId],
			foreignColumns: [appAdapters.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "app_adapter_secret_bindings_app_id_apps_id_fk",
			columns: [t.appId],
			foreignColumns: [apps.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const appAdapters = pgTable(
	"app_adapters",
	{
		id: text("id").primaryKey(),
		appId: text("app_id").notNull(),
		name: text("name").notNull(),
		displayName: text("display_name"),
		adapterType: text("adapter_type").$type<AdapterType>().notNull(),
		config: jsonb("config").$type<AdapterConfig>(),
		fieldMappings: jsonb("field_mappings").$type<Record<string, string>>(),
		verticals: jsonb("verticals").$type<string[]>(),
		enabled: boolean("enabled").default(true),
		priority: bigint("priority", { mode: "number" }).default(0),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_app_adapters_type").on(t.adapterType),
		index("idx_app_adapters_enabled").on(t.appId, t.enabled),
		foreignKey({
			name: "app_adapters_app_id_apps_id_fk",
			columns: [t.appId],
			foreignColumns: [apps.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const appCatalog = catalogSchema.table(
	"app_catalog",
	{
		id: text("id").primaryKey(),
		slug: text("slug").unique(),
		name: text("name").notNull(),
		description: text("description"),
		modelDescription: text("model_description"),
		baseUrl: text("base_url"),
		mcpEndpointNormalized: text("mcp_endpoint_normalized"),
		mcpEndpointHash: text("mcp_endpoint_hash"),
		connectorType: text("connector_type")
			.$type<CatalogConnectorType>()
			.notNull(),
		distributionChannel: text(
			"distribution_channel",
		).$type<CatalogDistributionChannel>(),
		developerType: text("developer_type").$type<CatalogDeveloperType>(),
		status: text("status").$type<CatalogAppStatus>().default("ENABLED"),
		category: text("category").$type<CatalogCategory>(),
		developer: text("developer"),
		website: text("website"),
		privacyPolicy: text("privacy_policy"),
		termsOfService: text("terms_of_service"),
		isDiscoverable: boolean("is_discoverable").default(true),
		exploreShadowed: boolean("explore_shadowed").notNull().default(false),
		service: text("service"),
		logoUrl: text("logo_url"),
		logoUrlDark: text("logo_url_dark"),
		keywordsForDiscovery: jsonb("keywords_for_discovery").$type<
			string[] | null
		>(),
		keywordsForTriggering: jsonb("keywords_for_triggering").$type<
			string[] | null
		>(),
		version: text("version"),
		versionId: text("version_id"),
		versionNotes: text("version_notes"),
		reviewStatus: text("review_status").$type<CatalogReviewStatus>(),
		seoDescription: text("seo_description"),
		screenshots: jsonb("screenshots").$type<string[] | null>(),
		categories: jsonb("categories").$type<string[] | null>(),
		subCategories: jsonb("sub_categories").$type<string[] | null>(),
		hasWrites: boolean("has_writes").default(false),
		hasInteractive: boolean("has_interactive").default(false),
		hasFileSearch: boolean("has_file_search").default(false),
		hasDeepResearch: boolean("has_deep_research").default(false),
		hasSync: boolean("has_sync").default(false),
		authTypes: jsonb("auth_types").$type<CatalogAuthType[]>(),
		supportsFullActions: boolean("supports_full_actions"),
		mcpToolCount: bigint("mcp_tool_count", { mode: "number" }).default(0),
		mcpResourceCount: bigint("mcp_resource_count", { mode: "number" }).default(
			0,
		),
		mcpPromptCount: bigint("mcp_prompt_count", { mode: "number" }).default(0),
		protocolVersion: text("protocol_version"),
		supportsResources: boolean("supports_resources").default(false),
		supportsPrompts: boolean("supports_prompts").default(false),
		supportsSampling: boolean("supports_sampling").default(false),
		supportsRoots: boolean("supports_roots").default(false),
		healthStatus: text("health_status")
			.$type<CatalogHealthStatus>()
			.default("unknown"),
		safetyStatus: text("safety_status"),
		mcpMetadata: jsonb("mcp_metadata").$type<CatalogMcpMetadata>(),
		healthData: jsonb("health_data").$type<CatalogHealthData>(),
		scores: jsonb("scores").$type<CatalogScores>(),
		systemHints: jsonb("system_hints").$type<CatalogSystemHints>(),
		firstSeen: jsonb("first_seen").$type<CatalogFirstSeen>(),
		richContent: jsonb("rich_content").$type<CatalogRichContent>(),
		documentationUrl: text("documentation_url"),
		supportUrl: text("support_url"),
		scanAuthHeaders: text("scan_auth_headers"),
		scanConnectionId: text("scan_connection_id"),
		scanConnectionHeader: text("scan_connection_header"),
		scanConnectionTemplate: text("scan_connection_template"),
		scanOrganizationId: text("scan_organization_id"),
		scanClientCredentialsTokenUrl: text("scan_client_credentials_token_url"),
		rawData: jsonb("raw_data").$type<Record<string, JsonValue>>(),
		sourceCreatedAt: text("source_created_at"),
		lastSyncedAt: text("last_synced_at").notNull(),
		syncSource: text("sync_source").default("api"),
		toolSource: text("tool_source")
			.$type<CatalogToolSource>()
			.notNull()
			.default("upstream_mcp"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		vendorKey: text("vendor_key"),
	},
	(t) => [
		index("app_catalog_name_idx").on(t.name),
		index("app_catalog_vendor_key_idx").on(t.vendorKey),
		index("app_catalog_slug_idx").on(t.slug),
		index("app_catalog_connector_type_idx").on(t.connectorType),
		index("app_catalog_category_idx").on(t.category),
		index("app_catalog_distribution_channel_idx").on(t.distributionChannel),
		index("app_catalog_status_idx").on(t.status),
		index("app_catalog_is_discoverable_idx").on(t.isDiscoverable),
		index("app_catalog_developer_type_idx").on(t.developerType),
		index("app_catalog_health_status_idx").on(t.healthStatus),
		index("app_catalog_mcp_endpoint_idx").on(t.mcpEndpointNormalized),
		index("app_catalog_tool_source_idx").on(t.toolSource),
		uniqueIndex("app_catalog_mcp_endpoint_hash_unique").on(t.mcpEndpointHash),
		index("app_catalog_explore_name_idx")
			.on(t.name)
			.where(
				sql`((is_discoverable = true) AND (status = 'ENABLED'::text) AND (review_status = 'RELEASED'::text) AND (developer_type = ANY (ARRAY['TRUSTED_PARTNER'::text, 'OAI'::text, 'THIRD_PARTY'::text])) AND (explore_shadowed = false))`,
			),
		index("app_catalog_public_browse_name_idx")
			.on(t.name)
			.where(
				sql`((is_discoverable = true) AND (status = 'ENABLED'::text) AND (review_status = 'RELEASED'::text) AND (developer_type = ANY (ARRAY['TRUSTED_PARTNER'::text, 'OAI'::text, 'THIRD_PARTY'::text])))`,
			),
		index("app_catalog_search_lower_trgm_idx").using(
			"gin",
			sql`lower((coalesce(${t.name}, '') || E'\\x1f' || coalesce(${t.description}, '') || E'\\x1f' || coalesce(${t.developer}, '') || E'\\x1f' || coalesce(${t.slug}, '') || E'\\x1f' || coalesce(${t.modelDescription}, '') || E'\\x1f' || coalesce(${t.seoDescription}, '') || E'\\x1f' || coalesce(${t.keywordsForDiscovery}::text, '') || E'\\x1f' || coalesce(${t.keywordsForTriggering}::text, '') || E'\\x1f' || coalesce(${t.categories}::text, '') || E'\\x1f' || coalesce(${t.subCategories}::text, '')) COLLATE "C") gin_trgm_ops`,
		),
	],
);
export const appCatalogBrowseTotals = catalogSchema.table(
	"app_catalog_browse_totals",
	{
		id: text("id").primaryKey(),
		total: bigint("total", { mode: "number" }).notNull(),
		exploreTotal: bigint("explore_total", { mode: "number" }).notNull(),
	},
	(t) => [],
);
export const appCatalogCategoryTotals = catalogSchema.table(
	"app_catalog_category_totals",
	{
		category: text("category").primaryKey(),
		total: bigint("total", { mode: "number" }).notNull(),
	},
	(t) => [index("app_catalog_category_total_idx").on(t.total, t.category)],
);
export const appCatalogChanges = catalogSchema.table(
	"app_catalog_changes",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id").notNull(),
		changeType: text("change_type")
			.$type<"added" | "removed" | "updated" | "version_bump">()
			.notNull(),
		fieldName: text("field_name"),
		oldValue: text("old_value"),
		newValue: text("new_value"),
		versionBefore: text("version_before"),
		versionAfter: text("version_after"),
		detectedAt: text("detected_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		syncLogId: text("sync_log_id"),
	},
	(t) => [
		index("idx_catalog_changes_app").on(t.catalogAppId, t.detectedAt),
		index("idx_catalog_changes_type").on(t.changeType, t.detectedAt),
		foreignKey({
			name: "app_catalog_changes_catalog_app_id_app_catalog_id_fk",
			columns: [t.catalogAppId],
			foreignColumns: [appCatalog.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const appCatalogHealthHistory = catalogSchema.table(
	"app_catalog_health_history",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id").notNull(),
		checkedAt: text("checked_at").notNull(),
		status: text("status").$type<CatalogHealthStatus>().notNull(),
		connectTimeMs: bigint("connect_time_ms", { mode: "number" }),
		totalTimeMs: bigint("total_time_ms", { mode: "number" }),
		transportUsed: text("transport_used").$type<CatalogTransportType>(),
		authState: text("auth_state").$type<"none" | "required" | "failed">(),
		serverVersion: text("server_version"),
		toolCount: bigint("tool_count", { mode: "number" }),
		resourceCount: bigint("resource_count", { mode: "number" }),
		promptCount: bigint("prompt_count", { mode: "number" }),
		errorMessage: text("error_message"),
		errorClass: text("error_class").$type<CatalogErrorClass>(),
	},
	(t) => [
		index("health_history_checked_idx").on(t.checkedAt),
		index("health_history_app_checked_idx").on(
			t.catalogAppId,
			t.checkedAt,
			t.status,
		),
		foreignKey({
			name: "app_catalog_health_history_catalog_app_id_app_catalog_id_fk",
			columns: [t.catalogAppId],
			foreignColumns: [appCatalog.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const appCatalogMcpPrompts = catalogSchema.table(
	"app_catalog_mcp_prompts",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id").notNull(),
		promptName: text("prompt_name").notNull(),
		title: text("title"),
		description: text("description"),
		arguments: jsonb("arguments"),
		icons: jsonb("icons"),
		annotations: jsonb("annotations"),
		meta: jsonb("meta"),
		detectedAt: text("detected_at").notNull(),
		removedAt: text("removed_at"),
		lastSeenAt: text("last_seen_at").notNull(),
	},
	(t) => [
		uniqueIndex("mcp_prompts_app_name_unique").on(t.catalogAppId, t.promptName),
		foreignKey({
			name: "app_catalog_mcp_prompts_catalog_app_id_app_catalog_id_fk",
			columns: [t.catalogAppId],
			foreignColumns: [appCatalog.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const appCatalogMcpResourceTemplates = catalogSchema.table(
	"app_catalog_mcp_resource_templates",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id").notNull(),
		name: text("name").notNull(),
		title: text("title"),
		uriTemplate: text("uri_template").notNull(),
		description: text("description"),
		mimeType: text("mime_type"),
		icons: jsonb("icons"),
		annotations: jsonb("annotations"),
		meta: jsonb("meta"),
		detectedAt: text("detected_at").notNull(),
		removedAt: text("removed_at"),
		lastSeenAt: text("last_seen_at").notNull(),
	},
	(t) => [
		uniqueIndex("mcp_resource_tpl_app_name_unique").on(t.catalogAppId, t.name),
		foreignKey({
			name: "app_catalog_mcp_resource_templates_catalog_app_id_app_catalog_i",
			columns: [t.catalogAppId],
			foreignColumns: [appCatalog.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const appCatalogMcpResources = catalogSchema.table(
	"app_catalog_mcp_resources",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id").notNull(),
		uri: text("uri").notNull(),
		name: text("name"),
		title: text("title"),
		description: text("description"),
		mimeType: text("mime_type"),
		icons: jsonb("icons"),
		annotations: jsonb("annotations"),
		meta: jsonb("meta"),
		detectedAt: text("detected_at").notNull(),
		removedAt: text("removed_at"),
		lastSeenAt: text("last_seen_at").notNull(),
	},
	(t) => [
		uniqueIndex("mcp_resources_app_uri_unique").on(t.catalogAppId, t.uri),
		foreignKey({
			name: "app_catalog_mcp_resources_catalog_app_id_app_catalog_id_fk",
			columns: [t.catalogAppId],
			foreignColumns: [appCatalog.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const appCatalogMcpSkills = catalogSchema.table(
	"app_catalog_mcp_skills",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id").notNull(),
		skillUri: text("skill_uri").notNull(),
		frontmatter: jsonb("frontmatter")
			.$type<Record<string, JsonValue>>()
			.notNull(),
		resources: jsonb("resources").$type<CatalogMcpSkillResources>().notNull(),
		detectedAt: text("detected_at").notNull(),
		lastSeenAt: text("last_seen_at").notNull(),
	},
	(t) => [
		uniqueIndex("mcp_skills_app_uri_unique").on(t.catalogAppId, t.skillUri),
		index("mcp_skills_app_last_seen_idx").on(t.catalogAppId, t.lastSeenAt),
		foreignKey({
			name: "app_catalog_mcp_skills_catalog_app_id_app_catalog_id_fk",
			columns: [t.catalogAppId],
			foreignColumns: [appCatalog.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const appCatalogMcpTools = catalogSchema.table(
	"app_catalog_mcp_tools",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id").notNull(),
		toolName: text("tool_name").notNull(),
		title: text("title"),
		description: text("description"),
		inputSchema: jsonb("input_schema")
			.$type<ToolInputJsonSchema>()
			.notNull()
			.default(
				sql.raw(
					'\'{"type":"object","properties":{},"additionalProperties":false}\'',
				),
			),
		outputSchema: jsonb("output_schema").$type<ToolJsonSchema | null>(),
		icons: jsonb("icons").$type<ToolIcon[] | null>(),
		executionTaskSupport: text(
			"execution_task_support",
		).$type<ToolExecutionTaskSupport | null>(),
		annotations: jsonb("annotations").$type<ToolAnnotations | null>(),
		meta: jsonb("meta").$type<Record<string, JsonValue> | null>(),
		schemaDialect: text("schema_dialect").$type<ToolSchemaDialect>(),
		schemaSource: text("schema_source").$type<ToolSchemaSource>(),
		schemaSourceRef: text("schema_source_ref"),
		schemaSourceHash: text("schema_source_hash"),
		schemaSyncedAt: text("schema_synced_at"),
		detectedAt: text("detected_at").notNull(),
		removedAt: text("removed_at"),
		lastSeenAt: text("last_seen_at").notNull(),
		lastTestedAt: text("last_tested_at"),
		lastTestSuccess: boolean("last_test_success"),
		testSuccessRate: doublePrecision("test_success_rate"),
		avgLatencyMs: bigint("avg_latency_ms", { mode: "number" }),
		testCount: bigint("test_count", { mode: "number" }).default(0),
		exampleInput: jsonb("example_input").$type<Record<string, JsonValue>>(),
		exampleOutput: jsonb("example_output").$type<Record<string, JsonValue>>(),
		aiClarityScore: doublePrecision("ai_clarity_score"),
	},
	(t) => [
		uniqueIndex("mcp_tools_app_name_unique").on(t.catalogAppId, t.toolName),
		index("mcp_tools_last_tested_idx").on(t.lastTestedAt),
		index("mcp_tools_test_count_idx").on(t.testCount),
		index("mcp_tools_schema_source_idx").on(t.schemaSource),
		foreignKey({
			name: "app_catalog_mcp_tools_catalog_app_id_app_catalog_id_fk",
			columns: [t.catalogAppId],
			foreignColumns: [appCatalog.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		index("mcp_tools_description_lower_trgm_idx")
			.using(
				"gin",
				sql`lower((coalesce(${t.description}, '')) COLLATE "C") gin_trgm_ops`,
			)
			.where(sql`${t.removedAt} IS NULL`),
		index("mcp_tools_name_title_lower_trgm_idx")
			.using(
				"gin",
				sql`lower((coalesce(${t.toolName}, '') || E'\\x1f' || coalesce(${t.title}, '')) COLLATE "C") gin_trgm_ops`,
			)
			.where(sql`${t.removedAt} IS NULL`),
	],
);
export const appCatalogStoreListings = catalogSchema.table(
	"app_catalog_store_listings",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id").notNull(),
		source: text("source").$type<CatalogSource>().notNull(),
		sourceAppId: text("source_app_id").notNull(),
		regions: jsonb("regions").$type<string[]>(),
		storeUrl: text("store_url"),
		reviewStatus: text("review_status").$type<CatalogReviewStatus>(),
		authRequired: boolean("auth_required").default(false),
		storeLogoUrl: text("store_logo_url"),
		storeDescription: text("store_description"),
		popularityScore: bigint("popularity_score", { mode: "number" }),
		trendingScore: bigint("trending_score", { mode: "number" }),
		rank: bigint("rank", { mode: "number" }),
		worksWith: jsonb("works_with").$type<string[]>(),
		lastSyncedAt: text("last_synced_at").notNull(),
		rawData: jsonb("raw_data").$type<Record<string, JsonValue>>(),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("store_listings_source_id_unique").on(t.source, t.sourceAppId),
		index("store_listings_catalog_app_idx").on(t.catalogAppId),
		foreignKey({
			name: "app_catalog_store_listings_catalog_app_id_app_catalog_id_fk",
			columns: [t.catalogAppId],
			foreignColumns: [appCatalog.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const appCatalogSyncLogs = catalogSchema.table(
	"app_catalog_sync_logs",
	{
		id: text("id").primaryKey(),
		syncType: text("sync_type").notNull(),
		source: text("source").$type<CatalogSource>(),
		startedAt: text("started_at").notNull(),
		completedAt: text("completed_at"),
		appsDiscovered: bigint("apps_discovered", { mode: "number" }).default(0),
		appsUpdated: bigint("apps_updated", { mode: "number" }).default(0),
		appsRemoved: bigint("apps_removed", { mode: "number" }).default(0),
		appsFailed: bigint("apps_failed", { mode: "number" }).default(0),
		status: text("status").default("running"),
		error: text("error"),
		details: jsonb("details").$type<Record<string, JsonValue>>(),
	},
	(t) => [index("idx_app_catalog_sync_logs_started").on(t.startedAt, t.id)],
);
export const appCatalogToolTests = catalogSchema.table(
	"app_catalog_tool_tests",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id").notNull(),
		toolName: text("tool_name").notNull(),
		testedAt: text("tested_at").notNull(),
		testType: text("test_type").$type<CatalogToolTestType>().notNull(),
		inputSource: text("input_source")
			.$type<CatalogToolTestInputSource>()
			.notNull(),
		success: boolean("success").notNull(),
		latencyMs: bigint("latency_ms", { mode: "number" }),
		errorMessage: text("error_message"),
		errorClass: text("error_class").$type<CatalogToolTestErrorClass>(),
		inputUsed: jsonb("input_used").$type<Record<string, JsonValue>>(),
		outputReceived: jsonb("output_received").$type<Record<string, JsonValue>>(),
		outputValid: boolean("output_valid"),
		aiModel: text("ai_model"),
		aiPromptUsed: text("ai_prompt_used"),
		aiToolSelectionCorrect: boolean("ai_tool_selection_correct"),
		aiOutputQualityScore: doublePrecision("ai_output_quality_score"),
		aiTokensUsed: bigint("ai_tokens_used", { mode: "number" }),
	},
	(t) => [
		index("tool_tests_tested_at_idx").on(t.testedAt),
		index("tool_tests_success_idx").on(t.success),
		index("tool_tests_app_tool_tested_idx").on(
			t.catalogAppId,
			t.toolName,
			t.testedAt,
		),
		foreignKey({
			name: "app_catalog_tool_tests_catalog_app_id_app_catalog_id_fk",
			columns: [t.catalogAppId],
			foreignColumns: [appCatalog.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const appConfigVersions = pgTable(
	"app_config_versions",
	{
		id: text("id").primaryKey().default(sql.raw("gen_random_uuid()::text")),
		appId: text("app_id").notNull(),
		version: bigint("version", { mode: "number" }).notNull(),
		status: text("status")
			.$type<AppConfigVersionStatus>()
			.notNull()
			.default("draft"),
		config: jsonb("config").$type<JsonValue>().notNull(),
		changeSummary: text("change_summary"),
		publishedAt: text("published_at"),
		publishedBy: text("published_by"),
		activatedAt: text("activated_at"),
		activatedBy: text("activated_by"),
		createdBy: text("created_by"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_app_config_versions_app_version").on(t.appId, t.version),
		index("idx_app_config_versions_status").on(t.status),
		foreignKey({
			name: "app_config_versions_app_id_apps_id_fk",
			columns: [t.appId],
			foreignColumns: [apps.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const appSecrets = pgTable(
	"app_secrets",
	{
		id: text("id").primaryKey(),
		appId: text("app_id").notNull(),
		name: text("name").notNull(),
		encryptedValue: text("encrypted_value").notNull(),
		hint: text("hint"),
		keyVersion: bigint("key_version", { mode: "number" }).notNull().default(1),
		createdBy: text("created_by"),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		uniqueIndex("app_secret_unique").on(t.appId, t.name),
		foreignKey({
			name: "app_secrets_app_id_apps_id_fk",
			columns: [t.appId],
			foreignColumns: [apps.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const appToolCspDomains = pgTable(
	"app_tool_csp_domains",
	{
		id: text("id").primaryKey().default(sql.raw("gen_random_uuid()::text")),
		appToolId: text("app_tool_id").notNull(),
		domainType: text("domain_type").notNull(),
		domainUrl: text("domain_url").notNull(),
		active: boolean("active").default(true),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_app_tool_csp_domains_tool").on(t.appToolId),
		foreignKey({
			name: "app_tool_csp_domains_app_tool_id_app_tools_id_fk",
			columns: [t.appToolId],
			foreignColumns: [appTools.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const appTools = pgTable(
	"app_tools",
	{
		id: text("id").primaryKey(),
		appId: text("app_id").notNull(),
		toolTypeId: text("tool_type_id").notNull(),
		toolId: text("tool_id").notNull(),
		title: text("title").notNull(),
		description: text("description"),
		inputSchema: jsonb("input_schema")
			.$type<ToolInputJsonSchema>()
			.notNull()
			.default(
				sql.raw(
					'\'{"type":"object","properties":{},"additionalProperties":false}\'',
				),
			),
		outputSchema: jsonb("output_schema").$type<ToolJsonSchema>(),
		adapterScope: text("adapter_scope").default("primary"),
		resultStrategy: text("result_strategy")
			.$type<ResultStrategy>()
			.default("merge"),
		outputTemplate: text("output_template"),
		widgetRoute: text("widget_route"),
		widgetKey: text("widget_key"),
		widgetAccessible: boolean("widget_accessible").default(true),
		authRequired: boolean("auth_required").default(false),
		visibility: text("visibility").$type<ToolVisibility>().default("public"),
		icons: jsonb("icons").$type<ToolIcon[]>(),
		executionTaskSupport: text(
			"execution_task_support",
		).$type<ToolExecutionTaskSupport>(),
		annotations: jsonb("annotations").$type<ToolAnnotations>(),
		writeCapability: text("write_capability").$type<ToolWriteCapability>(),
		actionType: text("action_type"),
		sensitiveData: boolean("sensitive_data").notNull().default(false),
		publicEgress: boolean("public_egress").notNull().default(false),
		meta: jsonb("meta").$type<Record<string, JsonValue>>(),
		invocationStatus: jsonb("invocation_status").$type<ToolInvocationStatus>(),
		fileParams: jsonb("file_params").$type<string[]>(),
		widgetDescription: text("widget_description"),
		widgetPrefersBorder: boolean("widget_prefers_border").default(true),
		widgetDomain: text("widget_domain"),
		config: jsonb("config").$type<Record<string, JsonValue>>(),
		schemaDialect: text("schema_dialect").$type<ToolSchemaDialect>(),
		schemaSource: text("schema_source").$type<ToolSchemaSource>(),
		schemaSourceRef: text("schema_source_ref"),
		schemaSourceHash: text("schema_source_hash"),
		schemaSyncedAt: text("schema_synced_at"),
		contractHash: text("contract_hash"),
		enabled: boolean("enabled").default(true),
		reviewState: text("review_state")
			.$type<ToolReviewState>()
			.notNull()
			.default("live"),
		reviewDiff: jsonb("review_diff").$type<ToolReviewDiff>(),
		reviewBatchId: text("review_batch_id"),
		reviewPending: jsonb("review_pending").$type<ToolReviewPendingDefinition>(),
		sortOrder: bigint("sort_order", { mode: "number" }).default(0),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("idx_app_tool_unique").on(t.appId, t.toolId),
		index("idx_app_tools_app_enabled").on(t.appId, t.enabled),
		index("idx_app_tools_app_review").on(t.appId, t.reviewState),
		index("idx_app_tools_app_sort").on(t.appId, t.sortOrder),
		foreignKey({
			name: "app_tools_app_id_apps_id_fk",
			columns: [t.appId],
			foreignColumns: [apps.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const apps = pgTable(
	"apps",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		name: text("name").notNull(),
		slug: text("slug").notNull(),
		description: text("description"),
		customMcpDomain: text("custom_mcp_domain").unique(),
		openaiChallengeToken: text("openai_challenge_token"),
		openaiAppId: text("openai_app_id"),
		appStoreStatus: text("app_store_status", {
			enum: [
				"draft",
				"pending_verification",
				"pending_review",
				"approved",
				"rejected",
			],
		}).default("draft"),
		discoveryStatus: text("discovery_status", {
			enum: ["pending", "discovered", "scraping", "scraped", "failed"],
		}).default("pending"),
		primaryDomain: text("primary_domain"),
		visibility: text("visibility", {
			enum: ["public", "private", "disabled"],
		}).default("private"),
		logoUrl: text("logo_url"),
		metadata: jsonb("metadata").$type<AppMetadata>(),
		upstreamHealth: jsonb("upstream_health").$type<UpstreamHealthRecord>(),
		gatingMetadata: jsonb("gating_metadata").$type<Record<string, JsonValue>>(),
		sourceAppId: text("source_app_id"),
		catalogAppId: text("catalog_app_id"),
		activeConfigVersionId: text("active_config_version_id"),
		latestConfigVersion: bigint("latest_config_version", { mode: "number" })
			.notNull()
			.default(0),
		extractedAt: text("extracted_at"),
		aiSearchSyncedAt: text("ai_search_synced_at"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_app_org_slug").on(t.organizationId, t.slug),
		index("idx_app_slug").on(t.slug),
		index("idx_app_domain").on(t.customMcpDomain),
		index("idx_app_primary_domain").on(t.primaryDomain),
		index("idx_app_discovery").on(t.discoveryStatus),
		index("idx_app_visibility").on(t.visibility),
		index("idx_app_active_config_version").on(t.activeConfigVersionId),
		index("idx_app_source").on(t.sourceAppId),
		index("idx_app_catalog").on(t.catalogAppId),
		index("idx_app_mcp_audience").on(
			sql`COALESCE(NULLIF(${t.metadata} #>> '{mcpConfig,expectedAudience}', ''), 'https://' || COALESCE(${t.customMcpDomain}, ${t.slug} || '.mcp.tedix.dev') || '/mcp')`,
		),
		index("idx_app_mcp_descope_resource").on(
			sql`(${t.metadata} #>> '{mcpConfig,descopeResourceId}')`,
		),
		foreignKey({
			name: "apps_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "apps_source_app_id_apps_id_fk",
			columns: [t.sourceAppId],
			foreignColumns: [t.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "apps_catalog_app_id_app_catalog_id_fk",
			columns: [t.catalogAppId],
			foreignColumns: [appCatalog.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const artifactRedactionCandidates = pgTable(
	"artifact_redaction_candidates",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		parentArtifactId: text("parent_artifact_id").notNull(),
		parentContentDigest: text("parent_content_digest").notNull(),
		childArtifactId: text("child_artifact_id").notNull(),
		childContentDigest: text("child_content_digest").notNull(),
		idempotencyKey: text("idempotency_key").notNull(),
		createdByMemberId: text("created_by_member_id").notNull(),
		createdByUserId: text("created_by_user_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_artifact_redaction_candidates_child").on(
			t.childArtifactId,
		),
		uniqueIndex("uniq_artifact_redaction_candidates_idempotency").on(
			t.organizationId,
			t.parentArtifactId,
			t.idempotencyKey,
		),
		index("idx_artifact_redaction_candidates_parent").on(
			t.organizationId,
			t.parentArtifactId,
			t.createdAt,
		),
		foreignKey({
			name: "artifact_redaction_candidates_organization_id_organizations_id_",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "artifact_redaction_candidates_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
		foreignKey({
			name: "artifact_redaction_candidates_parent_artifact_id_tedi_artifacts",
			columns: [t.parentArtifactId],
			foreignColumns: [tediArtifacts.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
		foreignKey({
			name: "artifact_redaction_candidates_child_artifact_id_tedi_artifacts_",
			columns: [t.childArtifactId],
			foreignColumns: [tediArtifacts.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
	],
);
export const artifactReleaseReviews = pgTable(
	"artifact_release_reviews",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		candidateId: text("candidate_id").notNull(),
		eventType: text("event_type")
			.$type<
				NonNullable<(typeof d1ArtifactReleaseReviews.$inferSelect)["eventType"]>
			>()
			.notNull(),
		previousReviewId: text("previous_review_id").notNull(),
		targetApprovalId: text("target_approval_id"),
		childContentDigest: text("child_content_digest").notNull(),
		reviewerMemberId: text("reviewer_member_id").notNull(),
		reviewerUserId: text("reviewer_user_id").notNull(),
		reviewerDescopeUserId: text("reviewer_descope_user_id").notNull(),
		attestation: text("attestation").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_artifact_release_reviews_previous").on(
			t.candidateId,
			t.previousReviewId,
		),
		index("idx_artifact_release_reviews_candidate").on(
			t.organizationId,
			t.candidateId,
			t.createdAt,
		),
		index("idx_artifact_release_reviews_target").on(t.targetApprovalId),
		foreignKey({
			name: "artifact_release_reviews_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "artifact_release_reviews_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
		foreignKey({
			name: "artifact_release_reviews_candidate_id_artifact_redaction_candid",
			columns: [t.candidateId],
			foreignColumns: [artifactRedactionCandidates.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
	],
);
export const auditDeliveryOutbox = pgTable(
	"audit_delivery_outbox",
	{
		id: text("id").primaryKey(),
		ignoreDuplicates: boolean("ignore_duplicates").notNull().default(false),
		organizationId: text("organization_id").notNull(),
		actorId: text("actor_id").notNull(),
		actorType: text("actor_type").notNull(),
		action: text("action").notNull(),
		resourceType: text("resource_type").notNull(),
		resourceId: text("resource_id"),
		metadata: jsonb("metadata").$type<Record<string, JsonValue>>(),
		ipAddress: text("ip_address"),
		userAgent: text("user_agent"),
		timestamp: timestamp("timestamp", {
			withTimezone: true,
			mode: "date",
		}).notNull(),
		traceId: text("trace_id"),
	},
	(t) => [
		index("idx_audit_delivery_outbox_org_timestamp").on(
			t.organizationId,
			t.timestamp,
		),
		index("idx_audit_delivery_outbox_timestamp_id").on(t.timestamp, t.id),
		index("idx_audit_delivery_outbox_org_timestamp_id").on(
			t.organizationId,
			t.timestamp,
			t.id,
		),
		index("idx_audit_delivery_outbox_org_actor_timestamp").on(
			t.organizationId,
			t.actorId,
			t.timestamp,
		),
	],
);
export const auditEvents = pgTable(
	"audit_events",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		actorId: text("actor_id").notNull(),
		actorType: text("actor_type").notNull(),
		action: text("action").notNull(),
		resourceType: text("resource_type").notNull(),
		resourceId: text("resource_id"),
		metadata: jsonb("metadata").$type<Record<string, JsonValue>>(),
		ipAddress: text("ip_address"),
		userAgent: text("user_agent"),
		timestamp: timestamp("timestamp", {
			withTimezone: true,
			mode: "date",
		}).notNull(),
		traceId: text("trace_id"),
	},
	(t) => [
		index("idx_audit_events_org_timestamp").on(t.organizationId, t.timestamp),
		index("idx_audit_events_trace_id_timestamp").on(t.traceId, t.timestamp),
		index("idx_audit_events_timestamp").on(t.timestamp),
		index("idx_audit_events_action_timestamp").on(t.action, t.timestamp),
		index("idx_audit_events_resource").on(
			t.organizationId,
			t.resourceType,
			t.resourceId,
			t.timestamp,
		),
		index("idx_audit_events_org_actor_timestamp").on(
			t.organizationId,
			t.actorId,
			t.timestamp,
		),
	],
);
export const auditMetadataRefs = pgTable(
	"audit_metadata_refs",
	{
		organizationId: text("organization_id").notNull(),
		ref: text("ref").notNull(),
		kind: text("kind").notNull(),
		value: text("value").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.ref] }),
		uniqueIndex("audit_metadata_refs_org_kind_value_idx").on(
			t.organizationId,
			t.kind,
			t.value,
		),
	],
);
export const billingAccounts = pgTable(
	"billing_accounts",
	{
		organizationId: text("organization_id").primaryKey(),
		planVersionId: text("plan_version_id").notNull(),
		status: text("status")
			.$type<BillingAccountStatus>()
			.notNull()
			.default("trial"),
		billingMode: text("billing_mode")
			.$type<BillingMode>()
			.notNull()
			.default("trial"),
		stripeEnvironment: text("stripe_environment").$type<"test" | "live">(),
		stripeCustomerId: text("stripe_customer_id"),
		stripeSubscriptionId: text("stripe_subscription_id"),
		stripeCancelAtPeriodEnd: boolean("stripe_cancel_at_period_end"),
		stripeWebhookCustomerKey: text("stripe_webhook_customer_key"),
		stripeWebhookEventCreatedAt: bigint("stripe_webhook_event_created_at", {
			mode: "number",
		}),
		periodStart: text("period_start").notNull(),
		periodEnd: text("period_end").notNull(),
		overageEnabled: boolean("overage_enabled").notNull().default(false),
		hardSpendLimitMicros: bigint("hard_spend_limit_micros", { mode: "number" }),
		includedCreditsOverride: bigint("included_credits_override", {
			mode: "number",
		}),
		defaultMemberCapCredits: bigint("default_member_cap_credits", {
			mode: "number",
		}),
		graceEndsAt: text("grace_ends_at"),
		entitlementVersion: bigint("entitlement_version", { mode: "number" })
			.notNull()
			.default(1),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_billing_account_status").on(t.status, t.periodEnd),
		index("idx_billing_account_stripe_environment").on(t.stripeEnvironment),
		uniqueIndex("uniq_billing_account_stripe_customer")
			.on(t.stripeEnvironment, t.stripeCustomerId)
			.where(sql`(stripe_customer_id IS NOT NULL)`),
		uniqueIndex("uniq_billing_account_stripe_subscription")
			.on(t.stripeEnvironment, t.stripeSubscriptionId)
			.where(sql`(stripe_subscription_id IS NOT NULL)`),
		index("idx_billing_account_plan").on(t.planVersionId),
		foreignKey({
			name: "billing_accounts_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_accounts_plan_version_id_billing_plan_versions_id_fk",
			columns: [t.planVersionId],
			foreignColumns: [billingPlanVersions.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
	],
);
export const billingCallCostArchiveOutbox = pgTable(
	"billing_call_cost_archive_outbox",
	{
		callId: text("call_id").primaryKey(),
		organizationId: text("organization_id").notNull(),
	},
	(t) => [
		index("idx_billing_call_cost_archive_org_call").on(
			t.organizationId,
			t.callId,
		),
		foreignKey({
			name: "billing_call_cost_archive_outbox_call_id_tedi_call_costs_id_fk",
			columns: [t.callId],
			foreignColumns: [tediCallCosts.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_call_cost_archive_outbox_organization_id_organizations_",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const billingCloudflareDailyCosts = pgTable(
	"billing_cloudflare_daily_costs",
	{
		accountId: text("account_id").notNull(),
		service: text("service").notNull(),
		day: text("day").notNull(),
		costMicros: bigint("cost_micros", { mode: "number" }).notNull(),
		consumedQuantity: doublePrecision("consumed_quantity"),
		consumedUnit: text("consumed_unit"),
		fetchedAt: text("fetched_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.accountId, t.service, t.day] }),
		index("idx_cloudflare_daily_cost_day").on(t.day),
	],
);
export const billingCostRollups = pgTable(
	"billing_cost_rollups",
	{
		id: bigint("id", { mode: "number" }).primaryKey(),
		organizationId: text("organization_id").notNull(),
		day: text("day").notNull(),
		tediId: text("tedi_id"),
		sessionType: text("session_type").notNull(),
		source: text("source").notNull(),
		model: text("model").notNull(),
		provider: text("provider"),
		providerResource: text("provider_resource"),
		providerBaseUrl: text("provider_base_url"),
		deployment: text("deployment"),
		costBasis: text("cost_basis").notNull(),
		success: boolean("success").notNull(),
		inputTokens: bigint("input_tokens", { mode: "number" }).notNull(),
		outputTokens: bigint("output_tokens", { mode: "number" }).notNull(),
		cacheReadTokens: bigint("cache_read_tokens", { mode: "number" }).notNull(),
		cacheWriteTokens: bigint("cache_write_tokens", {
			mode: "number",
		}).notNull(),
		totalTokens: bigint("total_tokens", { mode: "number" }).notNull(),
		estimatedCostUsd: doublePrecision("estimated_cost_usd").notNull(),
		callCount: bigint("call_count", { mode: "number" }).notNull(),
		pricedCallCount: bigint("priced_call_count", { mode: "number" }).notNull(),
		unpricedTokens: bigint("unpriced_tokens", { mode: "number" }).notNull(),
		reviewedCallCount: bigint("reviewed_call_count", {
			mode: "number",
		}).notNull(),
		reviewedTokens: bigint("reviewed_tokens", { mode: "number" }).notNull(),
		reviewedCostMicros: bigint("reviewed_cost_micros", {
			mode: "number",
		}).notNull(),
		retiredCallCount: bigint("retired_call_count", {
			mode: "number",
		}).notNull(),
		latestSnapshotAt: text("latest_snapshot_at").notNull(),
		latestCallId: text("latest_call_id").notNull(),
		stale: boolean("stale").notNull().default(false),
		computedAt: text("computed_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("idx_billing_cost_rollups_grain").on(
			t.organizationId,
			t.day,
			t.tediId,
			t.sessionType,
			t.source,
			t.model,
			t.provider,
			t.providerResource,
			t.providerBaseUrl,
			t.deployment,
			t.costBasis,
			t.success,
		),
		foreignKey({
			name: "billing_cost_rollups_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const billingCreditCaps = pgTable(
	"billing_credit_caps",
	{
		organizationId: text("organization_id").notNull(),
		subjectKind: text("subject_kind").notNull(),
		subjectKey: text("subject_key").notNull(),
		monthlyCapCredits: bigint("monthly_cap_credits", {
			mode: "number",
		}).notNull(),
		updatedBy: text("updated_by"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		primaryKey({
			columns: [t.organizationId, t.subjectKind, t.subjectKey],
		}),
		foreignKey({
			name: "billing_credit_caps_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check(
			"chk_billing_credit_cap_nonnegative",
			sql`(monthly_cap_credits >= 0)`,
		),
	],
);
export const billingCreditConsumptions = pgTable(
	"billing_credit_consumptions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id"),
		userId: text("user_id"),
		kind: text("kind").notNull(),
		sourceRef: text("source_ref").notNull(),
		periodStart: text("period_start").notNull(),
		periodEnd: text("period_end").notNull(),
		credits: bigint("credits", { mode: "number" }).notNull(),
		includedCredits: bigint("included_credits", { mode: "number" }).notNull(),
		topUpCredits: bigint("top_up_credits", { mode: "number" }).notNull(),
		paygCredits: bigint("payg_credits", { mode: "number" }).notNull(),
		paygChargeMicros: bigint("payg_charge_micros", {
			mode: "number",
		}).notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_billing_credit_consumption_source").on(
			t.kind,
			t.sourceRef,
		),
		index("idx_billing_credit_consumption_org_period").on(
			t.organizationId,
			t.periodStart,
		),
		index("idx_billing_credit_consumption_created").on(t.createdAt),
		foreignKey({
			name: "billing_credit_consumptions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_credit_consumptions_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		check(
			"chk_billing_credit_consumption_split",
			sql`((credits >= 0) AND (included_credits >= 0) AND (top_up_credits >= 0) AND (payg_credits >= 0) AND (((included_credits + top_up_credits) + payg_credits) = credits) AND (payg_charge_micros >= 0))`,
		),
	],
);
export const billingCreditMeterOutbox = pgTable(
	"billing_credit_meter_outbox",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		consumptionId: text("consumption_id").notNull(),
		stripeCustomerId: text("stripe_customer_id").notNull(),
		stripeEnvironment: text("stripe_environment").notNull(),
		eventName: text("event_name").notNull(),
		quantity: bigint("quantity", { mode: "number" }).notNull(),
		idempotencyKey: text("idempotency_key").notNull(),
		status: text("status").notNull().default("pending"),
		attemptCount: bigint("attempt_count", { mode: "number" })
			.notNull()
			.default(0),
		nextAttemptAt: text("next_attempt_at").notNull(),
		leaseExpiresAt: text("lease_expires_at"),
		stripeEventId: text("stripe_event_id"),
		lastError: text("last_error"),
		sentAt: text("sent_at"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_credit_meter_outbox_idempotency").on(
			t.idempotencyKey,
		),
		uniqueIndex("uniq_billing_credit_meter_outbox_consumption").on(
			t.consumptionId,
		),
		index("idx_billing_credit_meter_outbox_retry").on(
			t.stripeEnvironment,
			t.status,
			t.nextAttemptAt,
			t.leaseExpiresAt,
		),
		foreignKey({
			name: "billing_credit_meter_outbox_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_credit_meter_outbox_consumption_id_billing_credit_consu",
			columns: [t.consumptionId],
			foreignColumns: [billingCreditConsumptions.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const billingCreditNoticeDeliveries = pgTable(
	"billing_credit_notice_deliveries",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		periodStart: text("period_start").notNull(),
		threshold: bigint("threshold", { mode: "number" }).notNull(),
		channel: text("channel").$type<CreditNoticeDeliveryChannel>().notNull(),
		subjectKey: text("subject_key").notNull().default(""),
		recipientUserId: text("recipient_user_id").notNull(),
		recipientEmail: text("recipient_email").notNull(),
		status: text("status")
			.$type<CreditNoticeDeliveryStatus>()
			.notNull()
			.default("pending"),
		attemptCount: bigint("attempt_count", { mode: "number" })
			.notNull()
			.default(0),
		nextAttemptAt: text("next_attempt_at").notNull(),
		leaseExpiresAt: text("lease_expires_at"),
		deliveryRef: text("delivery_ref"),
		lastError: text("last_error"),
		sentAt: text("sent_at"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_credit_notice_delivery").on(
			t.organizationId,
			t.periodStart,
			t.threshold,
			t.subjectKey,
			t.channel,
			t.recipientUserId,
		),
		index("idx_billing_credit_notice_delivery_retry").on(
			t.status,
			t.nextAttemptAt,
		),
		foreignKey({
			name: "billing_credit_notice_deliveries_organization_id_organizations_",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check(
			"chk_billing_credit_notice_delivery_threshold",
			sql`(threshold = ANY (ARRAY[(80)::bigint, (100)::bigint]))`,
		),
	],
);
export const billingCreditNotices = pgTable(
	"billing_credit_notices",
	{
		organizationId: text("organization_id").notNull(),
		periodStart: text("period_start").notNull(),
		threshold: bigint("threshold", { mode: "number" }).notNull(),
		reachedAt: text("reached_at").notNull(),
		deliveriesPlannedAt: text("deliveries_planned_at"),
	},
	(t) => [
		primaryKey({
			columns: [t.organizationId, t.periodStart, t.threshold],
		}),
		foreignKey({
			name: "billing_credit_notices_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check(
			"chk_billing_credit_notice_threshold",
			sql`(threshold = ANY (ARRAY[(80)::bigint, (100)::bigint]))`,
		),
		index("idx_billing_credit_notices_unplanned")
			.on(t.reachedAt)
			.where(sql`(deliveries_planned_at IS NULL)`),
	],
);
export const billingCreditTopUps = pgTable(
	"billing_credit_top_ups",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		credits: bigint("credits", { mode: "number" }).notNull(),
		consumedCredits: bigint("consumed_credits", { mode: "number" })
			.notNull()
			.default(0),
		sourceType: text("source_type").notNull(),
		sourceRef: text("source_ref"),
		packVersionId: text("pack_version_id"),
		idempotencyKey: text("idempotency_key").notNull(),
		expiresAt: text("expires_at").notNull(),
		metadata: jsonb("metadata").notNull().default({}),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_credit_top_up_idempotency").on(t.idempotencyKey),
		index("idx_billing_credit_top_up_org_expiry").on(
			t.organizationId,
			t.expiresAt,
		),
		foreignKey({
			name: "billing_credit_top_ups_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_credit_top_ups_pack_version_id_billing_top_up_pack_vers",
			columns: [t.packVersionId],
			foreignColumns: [billingTopUpPackVersions.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
		check(
			"chk_billing_credit_top_up_amounts",
			sql`((credits > 0) AND (consumed_credits >= 0) AND (consumed_credits <= credits))`,
		),
	],
);
export const billingCreditUsageTotals = pgTable(
	"billing_credit_usage_totals",
	{
		organizationId: text("organization_id").notNull(),
		periodStart: text("period_start").notNull(),
		periodEnd: text("period_end").notNull(),
		subjectKind: text("subject_kind")
			.$type<BillingCreditSubjectKind>()
			.notNull(),
		subjectKey: text("subject_key").notNull(),
		aiCredits: bigint("ai_credits", { mode: "number" }).notNull().default(0),
		codeRunCredits: bigint("code_run_credits", { mode: "number" })
			.notNull()
			.default(0),
		serviceCredits: bigint("service_credits", { mode: "number" })
			.notNull()
			.default(0),
		includedCredits: bigint("included_credits", { mode: "number" })
			.notNull()
			.default(0),
		topUpCredits: bigint("top_up_credits", { mode: "number" })
			.notNull()
			.default(0),
		paygCredits: bigint("payg_credits", { mode: "number" })
			.notNull()
			.default(0),
		paygChargeMicros: bigint("payg_charge_micros", { mode: "number" })
			.notNull()
			.default(0),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		primaryKey({
			columns: [t.organizationId, t.periodStart, t.subjectKind, t.subjectKey],
		}),
		foreignKey({
			name: "billing_credit_usage_totals_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const billingGatewayReconciliations = pgTable(
	"billing_gateway_reconciliations",
	{
		id: text("id").primaryKey(),
		day: text("day").notNull(),
		gatewayId: text("gateway_id").notNull(),
		provider: text("provider").notNull(),
		model: text("model").notNull().default(""),
		ledgerCostMicros: bigint("ledger_cost_micros", {
			mode: "number",
		}).notNull(),
		gatewayCostMicros: bigint("gateway_cost_micros", {
			mode: "number",
		}).notNull(),
		differenceMicros: bigint("difference_micros", { mode: "number" }).notNull(),
		ledgerRowCount: bigint("ledger_row_count", { mode: "number" })
			.notNull()
			.default(0),
		gatewayRequestCount: bigint("gateway_request_count", { mode: "number" })
			.notNull()
			.default(0),
		coverage: jsonb("coverage").$type<GatewayReconciliationCoverage>(),
		status: text("status")
			.$type<BillingGatewayReconciliationStatus>()
			.notNull(),
		computedAt: text("computed_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_gateway_reconciliation").on(
			t.day,
			t.gatewayId,
			t.provider,
			t.model,
		),
		index("idx_billing_gateway_reconciliation_status").on(t.status, t.day),
	],
);
export const billingHistoricalDecisions = pgTable(
	"billing_historical_decisions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		kind: text("kind").$type<"decision" | "revocation">().notNull(),
		decisionId: text("decision_id"),
		operationId: text("operation_id").notNull(),
		requestHash: text("request_hash").notNull(),
		payload: jsonb("payload").$type<HistoricalDecisionEvent>().notNull(),
		recordedBy: text("recorded_by").notNull(),
		recordedUserId: text("recorded_user_id").notNull(),
		recordedAt: text("recorded_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_historical_decision_revision").on(
			t.organizationId,
			t.tediId,
			t.revision,
		),
		uniqueIndex("uniq_historical_decision_operation").on(
			t.organizationId,
			t.tediId,
			t.operationId,
		),
		check(
			"historical_decision_kind",
			sql`((revision > 0) AND (((kind = 'decision'::text) AND (decision_id IS NULL)) OR ((kind = 'revocation'::text) AND (decision_id IS NOT NULL))))`,
		),
	],
);
export const billingHistoricalExposures = pgTable(
	"billing_historical_exposures",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		objectId: text("object_id").notNull(),
		objectName: text("object_name").notNull(),
		generation: bigint("generation", { mode: "number" }).notNull(),
		snapshotId: text("snapshot_id").notNull(),
		sourceHash: text("source_hash").notNull(),
		operationId: text("operation_id").notNull(),
		requestHash: text("request_hash").notNull(),
		exposure: text("exposure").$type<"UNKNOWN">().notNull(),
		payload: jsonb("payload").$type<HistoricalExposure>().notNull(),
		observedBy: text("observed_by").notNull(),
		observedUserId: text("observed_user_id").notNull(),
		observedAt: text("observed_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_historical_exposure_operation").on(
			t.organizationId,
			t.tediId,
			t.operationId,
		),
		uniqueIndex("uniq_historical_exposure_source").on(
			t.organizationId,
			t.tediId,
			t.objectId,
			t.generation,
			t.snapshotId,
		),
		check(
			"historical_exposure_unknown",
			sql`((exposure = 'UNKNOWN'::text) AND (generation > 0))`,
		),
	],
);
export const billingInferencePolicies = pgTable(
	"billing_inference_policies",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		scope: text("scope").$type<BillingInferencePolicyScope>().notNull(),
		subjectKey: text("subject_key").notNull(),
		tediId: text("tedi_id"),
		allowedModelTiers: jsonb("allowed_model_tiers").$type<
			Array<"economy" | "balanced" | "frontier">
		>(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_inference_policy_subject").on(
			t.organizationId,
			t.scope,
			t.subjectKey,
		),
		index("idx_billing_inference_policy_tedi").on(t.tediId),
		foreignKey({
			name: "billing_inference_policies_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_inference_policies_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check(
			"chk_billing_inference_policy_subject",
			sql`(((scope = 'organization'::text) AND (subject_key = 'organization'::text) AND (tedi_id IS NULL)) OR ((scope = 'tedi'::text) AND (subject_key = tedi_id) AND (tedi_id IS NOT NULL)))`,
		),
	],
);
export const billingMemberCreditNotices = pgTable(
	"billing_member_credit_notices",
	{
		organizationId: text("organization_id").notNull(),
		periodStart: text("period_start").notNull(),
		userId: text("user_id").notNull(),
		threshold: bigint("threshold", { mode: "number" }).notNull(),
		reachedAt: text("reached_at").notNull(),
		deliveriesPlannedAt: text("deliveries_planned_at"),
	},
	(t) => [
		primaryKey({
			columns: [t.organizationId, t.periodStart, t.userId, t.threshold],
		}),
		foreignKey({
			name: "billing_member_credit_notices_organization_id_organizations_id_",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check(
			"chk_billing_member_credit_notice_threshold",
			sql`(threshold = ANY (ARRAY[(80)::bigint, (100)::bigint]))`,
		),
		index("idx_billing_member_credit_notices_unplanned")
			.on(t.reachedAt)
			.where(sql`(deliveries_planned_at IS NULL)`),
	],
);
export const billingMemberCreditTopUps = pgTable(
	"billing_member_credit_top_ups",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		periodStart: text("period_start").notNull(),
		userId: text("user_id").notNull(),
		credits: bigint("credits", { mode: "number" }).notNull(),
		grantedBy: text("granted_by").notNull(),
		reason: text("reason"),
		idempotencyKey: text("idempotency_key").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_member_credit_top_up_idempotency").on(
			t.idempotencyKey,
		),
		index("idx_billing_member_credit_top_up_member").on(
			t.organizationId,
			t.periodStart,
			t.userId,
		),
		foreignKey({
			name: "billing_member_credit_top_ups_organization_id_organizations_id_",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check("chk_billing_member_credit_top_up_credits", sql`(credits > 0)`),
	],
);
export const billingPlanVersions = pgTable(
	"billing_plan_versions",
	{
		id: text("id").primaryKey(),
		planKey: text("plan_key").$type<BillingPlanKey>().notNull(),
		version: bigint("version", { mode: "number" }).notNull(),
		status: text("status")
			.$type<BillingPlanStatus>()
			.notNull()
			.default("draft"),
		name: text("name").notNull(),
		currency: text("currency").notNull().default("usd"),
		monthlyPriceMicros: bigint("monthly_price_micros", { mode: "number" })
			.notNull()
			.default(0),
		annualPriceMicros: bigint("annual_price_micros", { mode: "number" })
			.notNull()
			.default(0),
		includedMonthlyCredits: bigint("included_monthly_credits", {
			mode: "number",
		})
			.notNull()
			.default(0),
		creditFx: jsonb("credit_fx").$type<CreditFxRate>(),
		maxTedis: bigint("max_tedis", { mode: "number" }).notNull(),
		maxCronJobsPerTedi: bigint("max_cron_jobs_per_tedi", {
			mode: "number",
		}).notNull(),
		maxIterationsPerTask: bigint("max_iterations_per_task", {
			mode: "number",
		}).notNull(),
		allowOverage: boolean("allow_overage").notNull().default(false),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		effectiveAt: text("effective_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_plan_key_version").on(t.planKey, t.version),
		index("idx_billing_plan_active").on(t.planKey, t.status, t.effectiveAt),
	],
);
export const billingProviderCostEvidenceVersions = pgTable(
	"billing_provider_cost_evidence_versions",
	{
		id: text("id").primaryKey(),
		originalOrgId: text("original_org_id").notNull(),
		sourceGatewayId: text("source_gateway_id").notNull(),
		gatewayLogId: text("gateway_log_id").notNull(),
		sourceCallId: text("source_call_id").notNull(),
		scopeDigest: text("scope_digest").notNull(),
		originalSourceDigest: text("original_source_digest").notNull(),
		occurredAt: text("occurred_at").notNull(),
		recordedAt: text("recorded_at").notNull(),
		provider: text("provider").notNull(),
		nativeModel: text("native_model").notNull(),
		nativeFactsReceiptDigest: text("native_facts_receipt_digest").notNull(),
		basisFactsDigest: text("basis_facts_digest").notNull(),
		financialManifestDigest: text("financial_manifest_digest").notNull(),
		financialWorkId: text("financial_work_id").notNull(),
		financialSpecRevision: text("financial_spec_revision").notNull(),
		approvalProposalId: text("approval_proposal_id").notNull(),
		approvalDecisionId: text("approval_decision_id").notNull(),
		attemptId: text("attempt_id").notNull(),
		admissionId: text("admission_id").notNull(),
		createdByActorType: text("created_by_actor_type").notNull(),
		createdByActorId: text("created_by_actor_id").notNull(),
		createdBySessionId: text("created_by_session_id").notNull(),
		idempotencyDigest: text("idempotency_digest").notNull(),
		payloadDigest: text("payload_digest").notNull(),
		originalTediId: text("original_tedi_id"),
		originalRunId: text("original_run_id"),
		originalWorkId: text("original_work_id"),
		originalExecutionId: text("original_execution_id"),
		originalReservationId: text("original_reservation_id"),
		rateCertificateDigest: text("rate_certificate_digest"),
		reportedCostDecimal: text("reported_cost_decimal"),
		reportedReporter: text("reported_reporter"),
		supersedesEvidenceVersionId: text("supersedes_evidence_version_id"),
		originalSourceSnapshot: jsonb("original_source_snapshot")
			.$type<
				NonNullable<
					(typeof d1BillingProviderCostEvidenceVersions.$inferSelect)["originalSourceSnapshot"]
				>
			>()
			.notNull(),
		deploymentScope: jsonb("deployment_scope")
			.$type<
				NonNullable<
					(typeof d1BillingProviderCostEvidenceVersions.$inferSelect)["deploymentScope"]
				>
			>()
			.notNull(),
		rateCertificateSnapshot: jsonb("rate_certificate_snapshot").$type<
			NonNullable<
				(typeof d1BillingProviderCostEvidenceVersions.$inferSelect)["rateCertificateSnapshot"]
			>
		>(),
		reportedEstimateSnapshot: jsonb("reported_estimate_snapshot").$type<
			NonNullable<
				(typeof d1BillingProviderCostEvidenceVersions.$inferSelect)["reportedEstimateSnapshot"]
			>
		>(),
		financialManifestSnapshot: jsonb("financial_manifest_snapshot")
			.$type<
				NonNullable<
					(typeof d1BillingProviderCostEvidenceVersions.$inferSelect)["financialManifestSnapshot"]
				>
			>()
			.notNull(),
		approvalDecisionSnapshot: jsonb("approval_decision_snapshot")
			.$type<
				NonNullable<
					(typeof d1BillingProviderCostEvidenceVersions.$inferSelect)["approvalDecisionSnapshot"]
				>
			>()
			.notNull(),
		originalSourceVersion: bigint("original_source_version", {
			mode: "number",
		}).notNull(),
		inputTokens: bigint("input_tokens", { mode: "number" }).notNull(),
		outputTokens: bigint("output_tokens", { mode: "number" }).notNull(),
		cacheReadTokens: bigint("cache_read_tokens", { mode: "number" }).notNull(),
		cacheWriteTokens: bigint("cache_write_tokens", {
			mode: "number",
		}).notNull(),
		providerEstimatedCostMicros: bigint("provider_estimated_cost_micros", {
			mode: "number",
		}).notNull(),
		financialWorkVersion: bigint("financial_work_version", {
			mode: "number",
		}).notNull(),
		inputPriceMicrosPerMillion: bigint("input_price_micros_per_million", {
			mode: "number",
		}),
		outputPriceMicrosPerMillion: bigint("output_price_micros_per_million", {
			mode: "number",
		}),
		cacheReadPriceMicrosPerMillion: bigint(
			"cache_read_price_micros_per_million",
			{ mode: "number" },
		),
		cacheWritePriceMicrosPerMillion: bigint(
			"cache_write_price_micros_per_million",
			{ mode: "number" },
		),
		nativeUsageKnown: boolean("native_usage_known").notNull(),
		kind: text("kind")
			.$type<
				NonNullable<
					(typeof d1BillingProviderCostEvidenceVersions.$inferSelect)["kind"]
				>
			>()
			.notNull(),
		currency: text("currency")
			.$type<
				NonNullable<
					(typeof d1BillingProviderCostEvidenceVersions.$inferSelect)["currency"]
				>
			>()
			.notNull(),
		pricingBasis: text("pricing_basis")
			.$type<
				NonNullable<
					(typeof d1BillingProviderCostEvidenceVersions.$inferSelect)["pricingBasis"]
				>
			>()
			.notNull(),
	},
	(t) => [
		uniqueIndex("uniq_provider_cost_evidence_idempotency").on(
			t.idempotencyDigest,
		),
		index("idx_provider_cost_evidence_org_time_source").on(
			t.originalOrgId,
			t.occurredAt,
			t.sourceCallId,
		),
		uniqueIndex("uniq_provider_cost_evidence_child")
			.on(t.supersedesEvidenceVersionId)
			.where(sql`(supersedes_evidence_version_id IS NOT NULL)`),
		uniqueIndex("uniq_provider_cost_evidence_original_root")
			.on(t.originalOrgId, t.sourceGatewayId, t.gatewayLogId, t.sourceCallId)
			.where(sql`(supersedes_evidence_version_id IS NULL)`),
		check(
			"chk_provider_cost_evidence_known_safe",
			sql`(native_usage_known AND (kind = 'provider_estimate'::text) AND (currency = 'USD'::text) AND (length(original_org_id) > 0) AND (length(source_gateway_id) > 0) AND (length(gateway_log_id) > 0) AND (length(source_call_id) > 0) AND (length(scope_digest) = 64) AND (length(basis_facts_digest) = 64) AND ((original_source_version >= 1) AND (original_source_version <= '9007199254740991'::bigint)) AND ((input_tokens >= 0) AND (input_tokens <= '9007199254740991'::bigint)) AND ((output_tokens >= 0) AND (output_tokens <= '9007199254740991'::bigint)) AND ((cache_read_tokens >= 0) AND (cache_read_tokens <= '9007199254740991'::bigint)) AND ((cache_write_tokens >= 0) AND (cache_write_tokens <= '9007199254740991'::bigint)) AND ((provider_estimated_cost_micros >= 0) AND (provider_estimated_cost_micros <= '9007199254740991'::bigint)) AND ((financial_work_version >= 1) AND (financial_work_version <= '9007199254740991'::bigint)) AND (cache_read_tokens <= (input_tokens - cache_write_tokens)) AND (((pricing_basis = 'rate_estimated'::text) AND (rate_certificate_digest IS NOT NULL) AND (rate_certificate_snapshot IS NOT NULL) AND (input_price_micros_per_million IS NOT NULL) AND (output_price_micros_per_million IS NOT NULL) AND (cache_read_price_micros_per_million IS NOT NULL) AND (cache_write_price_micros_per_million IS NOT NULL) AND ((input_price_micros_per_million >= 0) AND (input_price_micros_per_million <= '9007199254740991'::bigint)) AND ((output_price_micros_per_million >= 0) AND (output_price_micros_per_million <= '9007199254740991'::bigint)) AND ((cache_read_price_micros_per_million >= 0) AND (cache_read_price_micros_per_million <= '9007199254740991'::bigint)) AND ((cache_write_price_micros_per_million >= 0) AND (cache_write_price_micros_per_million <= '9007199254740991'::bigint)) AND (reported_estimate_snapshot IS NULL) AND (reported_cost_decimal IS NULL) AND (reported_reporter IS NULL)) OR ((pricing_basis = 'reported_estimate'::text) AND (rate_certificate_digest IS NULL) AND (rate_certificate_snapshot IS NULL) AND (input_price_micros_per_million IS NULL) AND (output_price_micros_per_million IS NULL) AND (cache_read_price_micros_per_million IS NULL) AND (cache_write_price_micros_per_million IS NULL) AND (reported_estimate_snapshot IS NOT NULL) AND (reported_cost_decimal IS NOT NULL) AND (reported_reporter IS NOT NULL) AND (reported_reporter = 'cloudflare_ai_gateway'::text) AND ((length(reported_cost_decimal) >= 1) AND (length(reported_cost_decimal) <= 36)))))`,
		),
	],
);
export const billingProviderReconciliations = pgTable(
	"billing_provider_reconciliations",
	{
		id: text("id").primaryKey(),
		provider: text("provider").notNull(),
		providerResource: text("provider_resource").notNull().default(""),
		periodStart: text("period_start").notNull(),
		periodEnd: text("period_end").notNull(),
		ledgerCostMicros: bigint("ledger_cost_micros", {
			mode: "number",
		}).notNull(),
		providerCostMicros: bigint("provider_cost_micros", {
			mode: "number",
		}).notNull(),
		varianceMicros: bigint("variance_micros", { mode: "number" }).notNull(),
		usageRowCount: bigint("usage_row_count", { mode: "number" })
			.notNull()
			.default(0),
		status: text("status")
			.$type<BillingReconciliationStatus>()
			.notNull()
			.default("pending"),
		evidenceRef: text("evidence_ref"),
		reconciledBy: text("reconciled_by"),
		reconciledAt: text("reconciled_at"),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_provider_reconciliation").on(
			t.provider,
			t.providerResource,
			t.periodStart,
			t.periodEnd,
		),
		index("idx_billing_provider_reconciliation_status").on(
			t.status,
			t.periodEnd,
		),
	],
);
export const billingProviderUsage = pgTable(
	"billing_provider_usage",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id"),
		tediId: text("tedi_id"),
		reservationId: text("reservation_id"),
		gatewayLogId: text("gateway_log_id"),
		providerUsageId: text("provider_usage_id"),
		provider: text("provider").notNull(),
		model: text("model").notNull(),
		usageKind: text("usage_kind").$type<BillingProviderUsageKind>().notNull(),
		unit: text("unit").$type<BillingProviderUsageUnit>().notNull(),
		quantity: bigint("quantity", { mode: "number" }).notNull(),
		providerCostMicros: bigint("provider_cost_micros", { mode: "number" })
			.notNull()
			.default(0),
		providerCostQuality: text("provider_cost_quality")
			.$type<BillingProviderCostQuality>()
			.notNull()
			.default("estimated"),
		customerMeteringReady: boolean("customer_metering_ready")
			.notNull()
			.default(false),
		occurredAt: text("occurred_at").notNull(),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_billing_provider_usage_org_occurred").on(
			t.organizationId,
			t.occurredAt,
		),
		index("idx_billing_provider_usage_kind_occurred").on(
			t.usageKind,
			t.occurredAt,
		),
		uniqueIndex("uniq_billing_provider_usage_gateway_log")
			.on(t.gatewayLogId)
			.where(sql`(gateway_log_id IS NOT NULL)`),
		uniqueIndex("uniq_billing_provider_usage_provider_id")
			.on(t.providerUsageId)
			.where(sql`(provider_usage_id IS NOT NULL)`),
	],
);
export const billingServiceCreditControls = pgTable(
	"billing_service_credit_controls",
	{
		organizationId: text("organization_id").notNull(),
		serviceKey: text("service_key").$type<BillingServiceKey>().notNull(),
		enabled: boolean("enabled").notNull().default(true),
		monthlyCreditLimit: bigint("monthly_credit_limit", { mode: "number" }),
		perTediMonthlyLimit: bigint("per_tedi_monthly_limit", { mode: "number" }),
		monthlyProviderCostLimitMicros: bigint(
			"monthly_provider_cost_limit_micros",
			{ mode: "number" },
		),
		updatedBy: text("updated_by"),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_service_credit_control").on(
			t.organizationId,
			t.serviceKey,
		),
		foreignKey({
			name: "billing_service_credit_controls_organization_id_organizations_i",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const billingServiceCreditReservations = pgTable(
	"billing_service_credit_reservations",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		planVersionId: text("plan_version_id").notNull(),
		rateCardId: text("rate_card_id").notNull(),
		tediId: text("tedi_id"),
		userId: text("user_id"),
		serviceKey: text("service_key").$type<BillingServiceKey>().notNull(),
		operationKey: text("operation_key")
			.$type<BillingServiceOperationKey>()
			.notNull(),
		status: text("status")
			.$type<BillingServiceCreditReservationStatus>()
			.notNull()
			.default("reserved"),
		creditsReserved: bigint("credits_reserved", { mode: "number" }).notNull(),
		customerValueMicros: bigint("customer_value_micros", {
			mode: "number",
		}).notNull(),
		providerCostCeilingMicros: bigint("provider_cost_ceiling_micros", {
			mode: "number",
		}).notNull(),
		actualProviderCostMicros: bigint("actual_provider_cost_micros", {
			mode: "number",
		}),
		providerUsageId: text("provider_usage_id"),
		periodStart: text("period_start").notNull(),
		periodEnd: text("period_end").notNull(),
		idempotencyKey: text("idempotency_key").notNull(),
		rejectionCode: text("rejection_code"),
		expiresAt: text("expires_at").notNull(),
		settledAt: text("settled_at"),
		releasedAt: text("released_at"),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_service_reservation_idempotency").on(
			t.idempotencyKey,
		),
		uniqueIndex("uniq_billing_service_reservation_provider_usage")
			.on(t.providerUsageId)
			.where(sql`${t.providerUsageId} IS NOT NULL`),
		index("idx_billing_service_reservation_org_status").on(
			t.organizationId,
			t.serviceKey,
			t.status,
			t.expiresAt,
		),
		index("idx_billing_service_reservation_tedi_period").on(
			t.tediId,
			t.serviceKey,
			t.periodStart,
		),
		foreignKey({
			name: "billing_service_credit_reservations_organization_id_organizatio",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_service_credit_reservations_plan_version_id_billing_pla",
			columns: [t.planVersionId],
			foreignColumns: [billingPlanVersions.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_service_credit_reservations_rate_card_id_billing_servic",
			columns: [t.rateCardId],
			foreignColumns: [billingServiceRateCards.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_service_credit_reservations_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const billingServiceRateCards = pgTable(
	"billing_service_rate_cards",
	{
		id: text("id").primaryKey(),
		serviceKey: text("service_key").$type<BillingServiceKey>().notNull(),
		operationKey: text("operation_key")
			.$type<BillingServiceOperationKey>()
			.notNull(),
		version: bigint("version", { mode: "number" }).notNull(),
		status: text("status")
			.$type<BillingServiceRateCardStatus>()
			.notNull()
			.default("draft"),
		provider: text("provider").notNull(),
		providerEndpoint: text("provider_endpoint").notNull(),
		creditCost: bigint("credit_cost", { mode: "number" }).notNull(),
		customerValueMicros: bigint("customer_value_micros", {
			mode: "number",
		}).notNull(),
		providerCostCeilingMicros: bigint("provider_cost_ceiling_micros", {
			mode: "number",
		}).notNull(),
		effectiveAt: text("effective_at").notNull(),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_service_rate_card_version").on(
			t.serviceKey,
			t.operationKey,
			t.version,
		),
		index("idx_billing_service_rate_card_active").on(
			t.serviceKey,
			t.operationKey,
			t.status,
			t.effectiveAt,
		),
	],
);
export const billingSettlementCursors = pgTable(
	"billing_settlement_cursors",
	{
		name: text("name").primaryKey(),
		afterRowid: bigint("after_rowid", { mode: "number" }).notNull(),
		fullSweepAt: text("full_sweep_at").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [],
);
export const billingTopUpPackVersions = pgTable(
	"billing_top_up_pack_versions",
	{
		id: text("id").primaryKey(),
		packKey: text("pack_key").notNull(),
		version: bigint("version", { mode: "number" }).notNull(),
		status: text("status").notNull().default("draft"),
		name: text("name").notNull(),
		currency: text("currency").notNull().default("eur"),
		priceMicros: bigint("price_micros", { mode: "number" }).notNull(),
		credits: bigint("credits", { mode: "number" }).notNull(),
		validMonths: bigint("valid_months", { mode: "number" }).notNull(),
		stripeEnvironment: text("stripe_environment").notNull(),
		stripeLookupKey: text("stripe_lookup_key").notNull(),
		effectiveAt: text("effective_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_top_up_pack_version").on(
			t.packKey,
			t.version,
			t.stripeEnvironment,
		),
		uniqueIndex("uniq_billing_top_up_pack_lookup").on(
			t.stripeEnvironment,
			t.stripeLookupKey,
		),
		index("idx_billing_top_up_pack_active").on(
			t.stripeEnvironment,
			t.status,
			t.effectiveAt,
		),
		check(
			"chk_billing_top_up_pack_positive",
			sql`((price_micros > 0) AND (credits > 0) AND (valid_months > 0))`,
		),
	],
);
export const billingUsageCharges = pgTable(
	"billing_usage_charges",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id"),
		reservationId: text("reservation_id"),
		usagePeriodId: text("usage_period_id").notNull(),
		gatewayLogId: text("gateway_log_id"),
		providerUsageId: text("provider_usage_id"),
		provider: text("provider").notNull(),
		model: text("model").notNull(),
		source: text("source").$type<BillingUsageSource>().notNull(),
		inputTokens: bigint("input_tokens", { mode: "number" })
			.notNull()
			.default(0),
		outputTokens: bigint("output_tokens", { mode: "number" })
			.notNull()
			.default(0),
		includedTokensApplied: bigint("included_tokens_applied", { mode: "number" })
			.notNull()
			.default(0),
		meteredOverageTokens: bigint("metered_overage_tokens", { mode: "number" })
			.notNull()
			.default(0),
		providerCostMicros: bigint("provider_cost_micros", { mode: "number" })
			.notNull()
			.default(0),
		customerChargeMicros: bigint("customer_charge_micros", { mode: "number" })
			.notNull()
			.default(0),
		creditAppliedMicros: bigint("credit_applied_micros", { mode: "number" })
			.notNull()
			.default(0),
		credits: bigint("credits", { mode: "number" }).notNull().default(0),
		usageQuality: text("usage_quality")
			.$type<BillingUsageQuality>()
			.notNull()
			.default("gateway_reported"),
		providerCostQuality: text("provider_cost_quality")
			.$type<BillingProviderCostQuality>()
			.notNull()
			.default("estimated"),
		meteringReady: boolean("metering_ready").notNull().default(false),
		providerReconciledAt: text("provider_reconciled_at"),
		rateCardVersion: text("rate_card_version"),
		occurredAt: text("occurred_at").notNull(),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_charge_gateway_log")
			.on(t.gatewayLogId)
			.where(sql`${t.gatewayLogId} IS NOT NULL`),
		uniqueIndex("uniq_billing_charge_provider_usage")
			.on(t.providerUsageId)
			.where(sql`${t.providerUsageId} IS NOT NULL`),
		index("idx_billing_charge_org_occurred").on(t.organizationId, t.occurredAt),
		index("idx_billing_charge_monetary_eur")
			.on(t.organizationId, t.occurredAt)
			.where(
				sql`metadata #> '{monetaryQuote,schemaVersion}' = '1'::jsonb AND metadata #>> '{monetaryQuote,rateSnapshot,customerCurrency}' = 'EUR'`,
			),
		index("idx_billing_charge_created").on(t.createdAt),
		index("idx_billing_charge_reservation").on(t.reservationId),
		index("idx_billing_charge_org_run").on(
			t.organizationId,
			sql`(${t.metadata} #>> '{runId}'::text[])`,
		),
		foreignKey({
			name: "billing_usage_charges_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_usage_charges_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_usage_charges_reservation_id_billing_usage_reservations",
			columns: [t.reservationId],
			foreignColumns: [billingUsageReservations.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_usage_charges_usage_period_id_billing_usage_periods_id_",
			columns: [t.usagePeriodId],
			foreignColumns: [billingUsagePeriods.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const billingUsagePeriods = pgTable(
	"billing_usage_periods",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		planVersionId: text("plan_version_id").notNull(),
		periodStart: text("period_start").notNull(),
		periodEnd: text("period_end").notNull(),
		usedInputTokens: bigint("used_input_tokens", { mode: "number" })
			.notNull()
			.default(0),
		usedOutputTokens: bigint("used_output_tokens", { mode: "number" })
			.notNull()
			.default(0),
		providerCostMicros: bigint("provider_cost_micros", { mode: "number" })
			.notNull()
			.default(0),
		settlementVersion: bigint("settlement_version", { mode: "number" })
			.notNull()
			.default(0),
		lastSettlementId: text("last_settlement_id"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_usage_period").on(
			t.organizationId,
			t.periodStart,
			t.periodEnd,
		),
		index("idx_billing_usage_period_end").on(t.periodEnd),
		foreignKey({
			name: "billing_usage_periods_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_usage_periods_plan_version_id_billing_plan_versions_id_",
			columns: [t.planVersionId],
			foreignColumns: [billingPlanVersions.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
	],
);
export const billingUsageQuarantines = pgTable(
	"billing_usage_quarantines",
	{
		id: text("id").primaryKey(),
		gatewayLogId: text("gateway_log_id").notNull(),
		organizationId: text("organization_id"),
		reason: text("reason").$type<BillingUsageQuarantineReason>().notNull(),
		sourceSnapshotAt: text("source_snapshot_at").notNull(),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_usage_quarantine_gateway_log").on(t.gatewayLogId),
		index("idx_billing_usage_quarantine_reason_created").on(
			t.reason,
			t.createdAt,
		),
		index("idx_billing_usage_quarantine_created").on(t.createdAt),
	],
);
export const billingUsageReservations = pgTable(
	"billing_usage_reservations",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		planVersionId: text("plan_version_id").notNull(),
		tediId: text("tedi_id"),
		status: text("status")
			.$type<BillingReservationStatus>()
			.notNull()
			.default("reserved"),
		source: text("source").$type<BillingUsageSource>().notNull(),
		provider: text("provider").notNull(),
		model: text("model").notNull(),
		estimatedInputTokens: bigint("estimated_input_tokens", { mode: "number" })
			.notNull()
			.default(0),
		estimatedOutputTokens: bigint("estimated_output_tokens", { mode: "number" })
			.notNull()
			.default(0),
		estimatedChargeMicros: bigint("estimated_charge_micros", { mode: "number" })
			.notNull()
			.default(0),
		credits: bigint("credits", { mode: "number" }).notNull().default(0),
		userId: text("user_id"),
		periodStart: text("period_start").notNull(),
		periodEnd: text("period_end").notNull(),
		runId: text("run_id"),
		traceId: text("trace_id"),
		idempotencyKey: text("idempotency_key").notNull(),
		rejectionCode: text("rejection_code"),
		expiresAt: text("expires_at").notNull(),
		settledAt: text("settled_at"),
		releasedAt: text("released_at"),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_reservation_idempotency").on(t.idempotencyKey),
		index("idx_billing_reservation_org_status").on(
			t.organizationId,
			t.status,
			t.expiresAt,
		),
		index("idx_billing_reservation_status_expiry").on(t.status, t.expiresAt),
		index("idx_billing_reservation_plan").on(t.planVersionId),
		index("idx_billing_reservation_tedi_created").on(t.tediId, t.createdAt),
		index("idx_billing_reservation_org_created").on(
			t.organizationId,
			t.createdAt,
		),
		index("idx_billing_reservation_newest").on(t.createdAt, t.id),
		index("idx_billing_reservation_org_run").on(t.organizationId, t.runId),
		foreignKey({
			name: "billing_usage_reservations_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_usage_reservations_plan_version_id_billing_plan_version",
			columns: [t.planVersionId],
			foreignColumns: [billingPlanVersions.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_usage_reservations_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const billingUsageResetGrants = pgTable(
	"billing_usage_reset_grants",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		grantedBy: text("granted_by").notNull(),
		grantedAt: text("granted_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		reason: text("reason"),
		usedAt: text("used_at"),
		usedBy: text("used_by"),
		resetId: text("reset_id"),
	},
	(t) => [
		index("idx_billing_usage_reset_grants_org").on(
			t.organizationId,
			t.expiresAt,
		),
		foreignKey({
			name: "billing_usage_reset_grants_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const capabilityLinks = pgTable(
	"capability_links",
	{
		id: text("id").primaryKey(),
		capabilityId: text("capability_id").notNull(),
		organizationId: text("organization_id").notNull(),
		entityKind: text("entity_kind")
			.$type<
				NonNullable<(typeof d1CapabilityLinks.$inferSelect)["entityKind"]>
			>()
			.notNull(),
		entityId: text("entity_id").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_capability_links_target").on(
			t.capabilityId,
			t.entityKind,
			t.entityId,
		),
		index("idx_capability_links_org_entity").on(
			t.organizationId,
			t.entityKind,
			t.entityId,
		),
		foreignKey({
			name: "capability_links_capability_id_org_capabilities_id_fk",
			columns: [t.capabilityId],
			foreignColumns: [orgCapabilities.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "capability_links_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const chatDispatchIdempotency = pgTable(
	"chat_dispatch_idempotency",
	{
		idempotencyKey: text("idempotency_key").primaryKey(),
		tediId: text("tedi_id").notNull(),
		organizationId: text("organization_id"),
		conversationId: text("conversation_id").notNull(),
		runId: text("run_id"),
		status: text("status").notNull().default("queued"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		mappedAt: text("mapped_at"),
	},
	(t) => [
		index("idx_chat_dispatch_idem_tedi_convo").on(
			t.tediId,
			t.conversationId,
			t.createdAt,
		),
		index("idx_chat_dispatch_idem_run").on(t.tediId, t.runId),
		index("idx_chat_dispatch_idem_created").on(t.createdAt),
	],
);
export const cmsCaptureCronPauses = pgTable(
	"cms_capture_cron_pauses",
	{
		siteId: text("site_id").primaryKey(),
		slug: text("slug").notNull(),
		captureId: text("capture_id").notNull(),
		expiresAtUnix: bigint("expires_at_unix", { mode: "number" }).notNull(),
		drainedAtUnix: bigint("drained_at_unix", { mode: "number" }),
	},
	(t) => [],
);
export const cmsDeprovisionOperations = pgTable(
	"cms_deprovision_operations",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		slug: text("slug").notNull(),
		authoringAppId: text("authoring_app_id"),
		status: text("status", {
			enum: ["queued", "running", "succeeded", "failed"],
		})
			.notNull()
			.default("queued"),
		stage: text("stage").notNull().default("queued"),
		deleted: jsonb("deleted")
			.$type<string[]>()
			.notNull()
			.default(sql.raw("'[]'")),
		errors: jsonb("errors")
			.$type<string[]>()
			.notNull()
			.default(sql.raw("'[]'")),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("cms_deprovision_operations_org_idx").on(t.organizationId),
		index("cms_deprovision_operations_slug_status_created_idx").on(
			t.slug,
			t.status,
			t.createdAt,
		),
		foreignKey({
			name: "cms_deprovision_operations_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const cmsDomainClaims = pgTable(
	"cms_domain_claims",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		siteId: text("site_id"),
		hostname: text("hostname").notNull(),
		kind: text("kind")
			.$type<"primary" | "www_alias" | "organization">()
			.notNull()
			.default("primary"),
		verificationToken: text("verification_token").notNull(),
		providerHostnameId: text("provider_hostname_id"),
		status: text("status")
			.$type<
				| "pending"
				| "provisioning"
				| "active"
				| "removing"
				| "removing_provisioning"
			>()
			.notNull()
			.default("pending"),
		expiresAt: text("expires_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("cms_domain_claims_hostname_unique").on(t.hostname),
		uniqueIndex("cms_domain_claims_provider_unique").on(t.providerHostnameId),
		index("cms_domain_claims_site_idx").on(t.organizationId, t.siteId),
		foreignKey({
			name: "cms_domain_claims_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "cms_domain_claims_site_id_cms_sites_id_fk",
			columns: [t.siteId],
			foreignColumns: [cmsSites.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		uniqueIndex("cms_domain_claims_organization_unique")
			.on(t.organizationId)
			.where(sql`(kind = 'organization'::text)`),
		uniqueIndex("cms_domain_claims_site_pending_unique")
			.on(t.siteId)
			.where(sql`(status = 'pending'::text)`),
	],
);
export const cmsRestoreFences = pgTable(
	"cms_restore_fences",
	{
		siteId: text("site_id").primaryKey(),
		slug: text("slug").notNull(),
		generation: text("generation").notNull(),
		captureId: text("capture_id").notNull(),
		restoreEpoch: bigint("restore_epoch", { mode: "number" }),
		closedAt: text("closed_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [],
);
export const cmsRestorePermits = pgTable(
	"cms_restore_permits",
	{
		id: text("id").primaryKey(),
		siteId: text("site_id").notNull(),
		slug: text("slug").notNull(),
		restoreEpoch: bigint("restore_epoch", { mode: "number" })
			.notNull()
			.default(0),
		kind: text("kind").notNull(),
		enteredAt: text("entered_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [index("cms_restore_permits_site_slug_idx").on(t.siteId, t.slug)],
);
export const cmsSites = pgTable(
	"cms_sites",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		slug: text("slug").notNull(),
		name: text("name").notNull(),
		description: text("description"),
		status: text("status")
			.$type<"active" | "paused" | "provisioning">()
			.notNull()
			.default("active"),
		restoreEpoch: bigint("restore_epoch", { mode: "number" })
			.notNull()
			.default(0),
		canonicalUrl: text("canonical_url").notNull(),
		customDomain: text("custom_domain").unique(),
		publicPathPrefix: text("public_path_prefix"),
		templateSlug: text("template_slug").notNull().default("tedix"),
		config: jsonb("config").$type<CmsSiteConfig>(),
		mcpAppId: text("mcp_app_id"),
		authoringAppId: text("authoring_app_id"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("cms_sites_slug_unique").on(t.slug),
		index("cms_sites_org_idx").on(t.organizationId),
		index("cms_sites_status_idx").on(t.status),
		index("cms_sites_mcp_app_idx").on(t.mcpAppId),
		index("cms_sites_authoring_app_idx").on(t.authoringAppId),
		foreignKey({
			name: "cms_sites_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "cms_sites_mcp_app_id_apps_id_fk",
			columns: [t.mcpAppId],
			foreignColumns: [apps.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "cms_sites_authoring_app_id_apps_id_fk",
			columns: [t.authoringAppId],
			foreignColumns: [apps.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const commitmentWakeOutbox = pgTable(
	"commitment_wake_outbox",
	{
		id: text("id").primaryKey(),
		kind: text("kind").$type<"commitment_wake">().notNull(),
		orgId: text("org_id").notNull(),
		sourceKind: text("source_kind").$type<CommitmentWakeSource>().notNull(),
		sourceId: text("source_id").notNull(),
		changeKey: text("change_key"),
		dueAt: text("due_at").notNull(),
		nextSendAt: text("next_send_at").notNull(),
		cursor: jsonb("cursor").$type<{
			changedAt: string;
			key: string;
			tediId: string;
		}>(),
		completedAt: text("completed_at"),
	},
	(t) => [
		foreignKey({
			name: "commitment_wake_outbox_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const competencyObservationAttestations = pgTable(
	"competency_observation_attestations",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id").notNull(),
		observationId: text("observation_id").notNull(),
		principalType: text("principal_type")
			.$type<
				NonNullable<
					(typeof d1CompetencyObservationAttestations.$inferSelect)["principalType"]
				>
			>()
			.notNull(),
		principalId: text("principal_id").notNull(),
		verdict: text("verdict")
			.$type<
				NonNullable<
					(typeof d1CompetencyObservationAttestations.$inferSelect)["verdict"]
				>
			>()
			.notNull(),
		verificationMethod: text("verification_method").notNull(),
		independenceVerified: boolean("independence_verified").notNull(),
		authenticatedAt: text("authenticated_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_competency_attestation_principal").on(
			t.observationId,
			t.principalType,
			t.principalId,
		),
		index("idx_competency_attestation_org_principal").on(
			t.organizationId,
			t.principalType,
			t.principalId,
		),
		foreignKey({
			name: "competency_observation_attestations_organization_id_organizatio",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "competency_observation_attestations_observation_id_competency_o",
			columns: [t.observationId],
			foreignColumns: [competencyObservations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const competencyObservations = pgTable(
	"competency_observations",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		executorType: text("executor_type")
			.$type<
				NonNullable<
					(typeof d1CompetencyObservations.$inferSelect)["executorType"]
				>
			>()
			.notNull(),
		executorId: text("executor_id").notNull(),
		activityId: text("activity_id").notNull(),
		clientObservationId: text("client_observation_id").notNull(),
		inputHash: text("input_hash").notNull(),
		executionOpportunityId: text("execution_opportunity_id").notNull(),
		workItemId: text("work_item_id"),
		sourceKind: text("source_kind").notNull(),
		sourceId: text("source_id").notNull(),
		traceBundleId: text("trace_bundle_id"),
		rationaleId: text("rationale_id"),
		taskFamily: text("task_family").notNull(),
		riskLevel: text("risk_level")
			.$type<
				NonNullable<(typeof d1CompetencyObservations.$inferSelect)["riskLevel"]>
			>()
			.notNull(),
		environment: text("environment").notNull(),
		rubricVersion: bigint("rubric_version", { mode: "number" }).notNull(),
		harness: text("harness").notNull(),
		harnessVersion: text("harness_version").notNull(),
		modelProvider: text("model_provider").notNull(),
		modelId: text("model_id").notNull(),
		modelVersion: text("model_version").notNull(),
		outcome: text("outcome")
			.$type<
				NonNullable<(typeof d1CompetencyObservations.$inferSelect)["outcome"]>
			>()
			.notNull(),
		complexity: doublePrecision("complexity").notNull(),
		nonTrivial: boolean("non_trivial").notNull(),
		heldOut: boolean("held_out").notNull(),
		calibrationScore: doublePrecision("calibration_score").notNull(),
		escalationQuality: doublePrecision("escalation_quality").notNull(),
		learningTransfer: boolean("learning_transfer").notNull(),
		evidenceRefs: jsonb("evidence_refs")
			.$type<
				NonNullable<
					(typeof d1CompetencyObservations.$inferSelect)["evidenceRefs"]
				>
			>()
			.notNull(),
		eligibilityStatus: text("eligibility_status")
			.$type<
				NonNullable<
					(typeof d1CompetencyObservations.$inferSelect)["eligibilityStatus"]
				>
			>()
			.notNull()
			.default("pending"),
		evaluatorType: text("evaluator_type")
			.$type<
				NonNullable<
					(typeof d1CompetencyObservations.$inferSelect)["evaluatorType"]
				>
			>()
			.notNull(),
		evaluatorId: text("evaluator_id").notNull(),
		classificationMethod: text("classification_method").notNull(),
		evaluationRunId: text("evaluation_run_id"),
		proofVerifiedAt: text("proof_verified_at"),
		costMinorUnits: bigint("cost_minor_units", { mode: "number" }),
		costCurrency: text("cost_currency"),
		durationMs: bigint("duration_ms", { mode: "number" }),
		ownerReviewMinutes: doublePrecision("owner_review_minutes"),
		policyViolationSeverity: bigint("policy_violation_severity", {
			mode: "number",
		})
			.notNull()
			.default(0),
		confidence: doublePrecision("confidence").notNull(),
		metadata:
			jsonb("metadata").$type<
				NonNullable<(typeof d1CompetencyObservations.$inferSelect)["metadata"]>
			>(),
		occurredAt: text("occurred_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_competency_observation_org_client").on(
			t.organizationId,
			t.clientObservationId,
		),
		uniqueIndex("uniq_competency_observation_episode_activity").on(
			t.organizationId,
			t.tediId,
			t.executionOpportunityId,
			t.activityId,
			t.rubricVersion,
			t.harnessVersion,
		),
		index("idx_competency_observation_subject").on(
			t.tediId,
			t.activityId,
			t.occurredAt,
		),
		foreignKey({
			name: "competency_observations_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "competency_observations_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "competency_observations_activity_id_entrustable_activities_id_f",
			columns: [t.activityId],
			foreignColumns: [entrustableActivities.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "competency_observations_work_item_id_work_items_id_fk",
			columns: [t.workItemId],
			foreignColumns: [workItems.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const connectionConnectTickets = pgTable(
	"connection_connect_tickets",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		userId: text("user_id").notNull(),
		providerId: text("provider_id").notNull(),
		scope: text("scope", { enum: ["tenant", "user"] }).notNull(),
		connectionInstanceId: text("connection_instance_id"),
		ticketHash: text("ticket_hash").notNull(),
		status: text("status", { enum: ["staged", "redeemed"] })
			.notNull()
			.default("staged"),
		expiresAt: text("expires_at").notNull(),
		createdAt: text("created_at").notNull(),
		redeemedAt: text("redeemed_at"),
	},
	(t) => [
		uniqueIndex("connection_connect_tickets_hash_idx").on(t.ticketHash),
		index("connection_connect_tickets_user_idx").on(t.organizationId, t.userId),
	],
);
export const connectionInstances = pgTable(
	"connection_instances",
	{
		id: text("id").primaryKey(),
		ownerUserId: text("owner_user_id").notNull(),
		organizationId: text("organization_id"),
		providerId: text("provider_id").notNull(),
		label: text("label").notNull(),
		ownerTeam: text("owner_team"),
		justification: text("justification"),
		dataSensitivity:
			text("data_sensitivity").$type<
				NonNullable<
					(typeof d1ConnectionInstances.$inferSelect)["dataSensitivity"]
				>
			>(),
		tokenIds: jsonb("token_ids").$type<string[]>().notNull(),
		tokenSub: text("token_sub"),
		allowedResources:
			jsonb("allowed_resources").$type<
				NonNullable<
					(typeof d1ConnectionInstances.$inferSelect)["allowedResources"]
				>
			>(),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		index("connection_instances_org_provider_idx").on(
			t.organizationId,
			t.providerId,
		),
		index("connection_instances_owner_provider_idx").on(
			t.ownerUserId,
			t.providerId,
		),
	],
);
export const connectionProviderOwnership = pgTable(
	"connection_provider_ownership",
	{
		appId: text("app_id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("connection_provider_ownership_org_idx").on(t.organizationId),
		foreignKey({
			name: "connection_provider_ownership_organization_id_organizations_id_",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const connectionProviderSettings = pgTable(
	"connection_provider_settings",
	{
		organizationId: text("organization_id").notNull(),
		providerId: text("provider_id").notNull(),
		accountMode: text("account_mode")
			.$type<
				NonNullable<
					(typeof d1ConnectionProviderSettings.$inferSelect)["accountMode"]
				>
			>()
			.notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.providerId] }),
		foreignKey({
			name: "connection_provider_settings_organization_id_organizations_id_f",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const connectionProviders = pgTable(
	"connection_providers",
	{
		id: text("id").primaryKey(),
		defaultDataSensitivity: text("default_data_sensitivity")
			.$type<
				NonNullable<
					(typeof d1ConnectionProviders.$inferSelect)["defaultDataSensitivity"]
				>
			>()
			.notNull()
			.default("confidential"),
		name: text("name").notNull(),
		description: text("description").notNull(),
		icon: text("icon").notNull(),
		category: text("category")
			.$type<
				NonNullable<(typeof d1ConnectionProviders.$inferSelect)["category"]>
			>()
			.notNull(),
		type: text("type")
			.$type<NonNullable<(typeof d1ConnectionProviders.$inferSelect)["type"]>>()
			.notNull(),
		descopeAppId: text("descope_app_id"),
		descopeAppAliases: jsonb("descope_app_aliases").$type<
			NonNullable<
				(typeof d1ConnectionProviders.$inferSelect)["descopeAppAliases"]
			>
		>(),
		sortOrder: bigint("sort_order", { mode: "number" }).notNull().default(0),
		recommendedScope: text("recommended_scope")
			.$type<
				NonNullable<
					(typeof d1ConnectionProviders.$inferSelect)["recommendedScope"]
				>
			>()
			.notNull(),
		supportedScopes: jsonb("supported_scopes")
			.$type<
				NonNullable<
					(typeof d1ConnectionProviders.$inferSelect)["supportedScopes"]
				>
			>()
			.notNull(),
		requiredScopes: jsonb("required_scopes")
			.$type<
				NonNullable<
					(typeof d1ConnectionProviders.$inferSelect)["requiredScopes"]
				>
			>()
			.notNull(),
		credentialProfile:
			jsonb("credential_profile").$type<
				NonNullable<
					(typeof d1ConnectionProviders.$inferSelect)["credentialProfile"]
				>
			>(),
		oauthConfig:
			jsonb("oauth_config").$type<
				NonNullable<(typeof d1ConnectionProviders.$inferSelect)["oauthConfig"]>
			>(),
		pinnedIssuer: text("pinned_issuer"),
		authorizationResponseIssSupported: boolean(
			"authorization_response_iss_supported",
		),
		registrationProvenance: text("registration_provenance").$type<
			NonNullable<
				(typeof d1ConnectionProviders.$inferSelect)["registrationProvenance"]
			>
		>(),
		dcrException:
			jsonb("dcr_exception").$type<
				NonNullable<(typeof d1ConnectionProviders.$inferSelect)["dcrException"]>
			>(),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("connection_providers_descope_app_id_unique").on(
			t.descopeAppId,
		),
		index("connection_providers_category_idx").on(t.category),
		index("connection_providers_type_idx").on(t.type),
	],
);
export const contentSourceDocuments = pgTable(
	"content_source_documents",
	{
		id: text("id").primaryKey(),
		appId: text("app_id").notNull(),
		sourceId: text("source_id"),
		canonicalUrl: text("canonical_url").notNull(),
		sourceRevision: text("source_revision").notNull(),
		visibility: text("visibility")
			.$type<"public" | "private" | "disabled">()
			.notNull(),
		objectKey: text("object_key").notNull(),
		digest: text("digest").notNull(),
		title: text("title").notNull(),
		contentType: text("content_type").notNull(),
		aiSearchItemId: text("ai_search_item_id"),
		aiSearchStatus: text("ai_search_status")
			.$type<"pending" | "completed" | "failed">()
			.notNull()
			.default("pending"),
		aiSearchError: text("ai_search_error"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uq_content_source_documents_app_url").on(
			t.appId,
			t.canonicalUrl,
		),
		uniqueIndex("uq_content_source_documents_app_object").on(
			t.appId,
			t.objectKey,
		),
		index("idx_content_source_documents_source_id").on(t.sourceId),
		index("idx_content_source_documents_projection").on(t.aiSearchStatus),
		foreignKey({
			name: "content_source_documents_app_id_apps_id_fk",
			columns: [t.appId],
			foreignColumns: [apps.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "content_source_documents_source_id_content_sources_id_fk",
			columns: [t.sourceId],
			foreignColumns: [contentSources.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const contentSources = pgTable(
	"content_sources",
	{
		id: text("id").primaryKey(),
		appId: text("app_id").notNull(),
		sourceType: text("source_type")
			.$type<"webpage" | "website" | "sitemap" | "rss" | "manual" | "pdf">()
			.notNull(),
		sourceUrl: text("source_url").notNull(),
		title: text("title"),
		lastIngestedAt: text("last_ingested_at"),
		lastIngestStatus: text("last_ingest_status")
			.$type<"pending" | "success" | "failed" | "stale">()
			.default("pending"),
		documentCount: bigint("document_count", { mode: "number" }).default(0),
		config: jsonb("config").$type<ContentSourceConfigJson>(),
		lastError: text("last_error"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_content_sources_app_id").on(t.appId),
		index("idx_content_sources_status").on(t.lastIngestStatus),
		foreignKey({
			name: "content_sources_app_id_apps_id_fk",
			columns: [t.appId],
			foreignColumns: [apps.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const d1RetentionPolicies = pgTable(
	"d1_retention_policies",
	{
		tableName: text("table_name").primaryKey(),
		mode: text("mode").$type<D1RetentionMode>().notNull().default("off"),
		keepDays: bigint("keep_days", { mode: "number" }).notNull(),
		maxRowsPerRun: bigint("max_rows_per_run", { mode: "number" })
			.notNull()
			.default(2000),
		lastRunAt: text("last_run_at"),
		lastReport:
			jsonb("last_report").$type<
				NonNullable<D1RetentionPolicyRow["lastReport"]>
			>(),
		archivedRowsTotal: bigint("archived_rows_total", { mode: "number" })
			.notNull()
			.default(0),
		deletedRowsTotal: bigint("deleted_rows_total", { mode: "number" })
			.notNull()
			.default(0),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [],
);
export const decisionEdges = pgTable(
	"decision_edges",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		fromKind: text("from_kind").$type<DecisionGraphNodeKind>().notNull(),
		fromId: text("from_id").notNull(),
		kind: text("kind").$type<DecisionGraphEdgeKind>().notNull(),
		toKind: text("to_kind").$type<DecisionGraphNodeKind>().notNull(),
		toId: text("to_id").notNull(),
		source: text("source").notNull(),
		confidence: doublePrecision("confidence").notNull().default(1),
		evidenceRef: text("evidence_ref"),
		note: text("note"),
		occurredAt: text("occurred_at").notNull(),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		uniqueIndex("uq_decision_edges_org_from_kind_to").on(
			t.orgId,
			t.fromId,
			t.fromKind,
			t.kind,
			t.toId,
			t.toKind,
		),
		index("idx_decision_edges_org_to_kind").on(t.orgId, t.toId, t.kind),
		foreignKey({
			name: "decision_edges_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const decisionExposures = pgTable(
	"decision_exposures",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		actorId: text("actor_id").notNull(),
		cardId: text("card_id").notNull(),
		sessionId: text("session_id").notNull(),
		classId: text("class_id").notNull(),
		snapshot: jsonb("snapshot").$type<DecisionSnapshot>().notNull(),
		context: jsonb("context").$type<DecisionExposureInput>().notNull(),
		occurredAt: text("occurred_at").notNull(),
		expiresAt: text("expires_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_decision_exposure_org_actor_event").on(
			t.organizationId,
			t.actorId,
			t.id,
		),
		index("idx_decision_exposure_org_actor_card").on(
			t.organizationId,
			t.actorId,
			t.cardId,
		),
		index("idx_decision_exposure_expiry").on(t.expiresAt),
		foreignKey({
			name: "decision_exposures_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const decisionOutcomeLabels = pgTable(
	"decision_outcome_labels",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		actorId: text("actor_id").notNull(),
		cardId: text("card_id").notNull(),
		classId: text("class_id").notNull(),
		window: text("window", { enum: ["immediate", "day_1", "day_7"] }).notNull(),
		outcome: jsonb("outcome").$type<DecisionOutcome>().notNull(),
		delayed: jsonb("delayed").$type<DecisionDelayedOutcome>(),
		observedAt: text("observed_at").notNull(),
		dueAt: text("due_at").notNull(),
		expiresAt: text("expires_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_decision_label_org_actor_receipt_window").on(
			t.organizationId,
			t.actorId,
			t.cardId,
			t.window,
			t.id,
		),
		index("idx_decision_label_org_class").on(
			t.organizationId,
			t.actorId,
			t.classId,
			t.window,
		),
		index("idx_decision_label_due").on(t.window, t.dueAt),
		index("idx_decision_label_expiry").on(t.expiresAt),
		foreignKey({
			name: "decision_outcome_labels_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const delegationValueClaims = pgTable(
	"delegation_value_claims",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		observationId: text("observation_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		evaluationRunId: text("evaluation_run_id").notNull(),
		executorType: text("executor_type")
			.$type<
				NonNullable<
					(typeof d1DelegationValueClaims.$inferSelect)["executorType"]
				>
			>()
			.notNull()
			.default("tedi"),
		executorId: text("executor_id").notNull(),
		valueEventId: text("value_event_id").notNull(),
		valueEvidenceRef: text("value_evidence_ref").notNull(),
		valueMinorUnits: bigint("value_minor_units", { mode: "number" }).notNull(),
		currency: text("currency").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_delegation_value_claim_observation").on(
			t.organizationId,
			t.observationId,
		),
		uniqueIndex("uniq_delegation_value_claim_event").on(
			t.organizationId,
			t.valueEventId,
		),
		uniqueIndex("uniq_delegation_value_claim_evidence").on(
			t.organizationId,
			t.valueEvidenceRef,
		),
		index("idx_delegation_value_claim_tedi").on(
			t.organizationId,
			t.tediId,
			t.createdAt,
		),
		foreignKey({
			name: "delegation_value_claims_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "delegation_value_claims_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "delegation_value_claims_observation_id_competency_observations_",
			columns: [t.observationId],
			foreignColumns: [competencyObservations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "delegation_value_claims_work_item_id_work_items_id_fk",
			columns: [t.workItemId],
			foreignColumns: [workItems.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const dispatcherHealthReports = pgTable(
	"dispatcher_health_reports",
	{
		orgId: text("org_id").notNull(),
		reporterId: text("reporter_id").notNull(),
		executor: text("executor").notNull(),
		lane: text("lane").notNull(),
		running: boolean("running").notNull(),
		observedAt: text("observed_at").notNull(),
		reportedAt: text("reported_at").notNull(),
		lastAdmissionAt: text("last_admission_at"),
		topReason: text("top_reason"),
		topReasonCount: bigint("top_reason_count", { mode: "number" }),
		duty: jsonb("duty").$type<
			NonNullable<(typeof d1DispatcherHealthReports.$inferSelect)["duty"]>
		>(),
		machineName: text("machine_name"),
		cliVersion: text("cli_version"),
		machineTools:
			jsonb("machine_tools").$type<
				NonNullable<
					(typeof d1DispatcherHealthReports.$inferSelect)["machineTools"]
				>
			>(),
		reportedBy: text("reported_by"),
		rulesSkillId: text("rules_skill_id"),
	},
	(t) => [
		primaryKey({
			columns: [t.orgId, t.reporterId, t.executor, t.lane],
		}),
		foreignKey({
			name: "dispatcher_health_reports_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const docsBuilds = pgTable(
	"docs_builds",
	{
		id: text("id").primaryKey(),
		siteId: text("site_id").notNull(),
		status: text("status")
			.$type<NonNullable<(typeof d1DocsBuilds.$inferSelect)["status"]>>()
			.notNull()
			.default("queued"),
		phase: text("phase").notNull().default("queued"),
		sourceBranch: text("source_branch"),
		sourceRevision: text("source_revision"),
		proposalId: text("proposal_id"),
		manifestKey: text("manifest_key"),
		error: text("error"),
		requestedByType: text("requested_by_type"),
		requestedById: text("requested_by_id"),
		requestedBySessionId: text("requested_by_session_id"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		startedAt: text("started_at"),
		finishedAt: text("finished_at"),
	},
	(t) => [
		index("docs_builds_site_created_idx").on(t.siteId, t.createdAt),
		index("docs_builds_status_idx").on(t.status),
		foreignKey({
			name: "docs_builds_site_id_docs_sites_id_fk",
			columns: [t.siteId],
			foreignColumns: [docsSites.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const docsChanges = pgTable(
	"docs_changes",
	{
		id: text("id").primaryKey(),
		siteId: text("site_id").notNull(),
		status: text("status")
			.$type<NonNullable<(typeof d1DocsChanges.$inferSelect)["status"]>>()
			.notNull()
			.default("proposed"),
		path: text("path").notNull(),
		message: text("message").notNull(),
		baseRevision: text("base_revision").notNull(),
		proposalBranch: text("proposal_branch").notNull(),
		proposalRevision: text("proposal_revision").notNull(),
		contentSha256: text("content_sha256").notNull(),
		previewBuildId: text("preview_build_id"),
		committedRevision: text("committed_revision"),
		proposedByType: text("proposed_by_type").notNull(),
		proposedById: text("proposed_by_id").notNull(),
		proposedBySessionId: text("proposed_by_session_id"),
		committedByType: text("committed_by_type"),
		committedById: text("committed_by_id"),
		committedBySessionId: text("committed_by_session_id"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		committedAt: text("committed_at"),
	},
	(t) => [
		index("docs_changes_site_created_idx").on(t.siteId, t.createdAt),
		index("docs_changes_status_idx").on(t.status),
		foreignKey({
			name: "docs_changes_site_id_docs_sites_id_fk",
			columns: [t.siteId],
			foreignColumns: [docsSites.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const docsReleases = pgTable(
	"docs_releases",
	{
		id: text("id").primaryKey(),
		siteId: text("site_id").notNull(),
		buildId: text("build_id").notNull(),
		previousBuildId: text("previous_build_id"),
		action: text("action")
			.$type<NonNullable<(typeof d1DocsReleases.$inferSelect)["action"]>>()
			.notNull(),
		actorType: text("actor_type").notNull(),
		actorId: text("actor_id").notNull(),
		actorSessionId: text("actor_session_id"),
		releaseOrder: bigint("release_order", {
			mode: "bigint",
		}).generatedAlwaysAsIdentity(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("docs_releases_site_created_idx").on(t.siteId, t.createdAt),
		index("docs_releases_build_idx").on(t.buildId),
		foreignKey({
			name: "docs_releases_site_id_docs_sites_id_fk",
			columns: [t.siteId],
			foreignColumns: [docsSites.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "docs_releases_build_id_docs_builds_id_fk",
			columns: [t.buildId],
			foreignColumns: [docsBuilds.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const docsSites = pgTable(
	"docs_sites",
	{
		id: text("id").primaryKey(),
		orgSlug: text("org_slug").notNull(),
		slug: text("slug").notNull(),
		title: text("title").notNull(),
		description: text("description").notNull(),
		locale: text("locale").notNull().default("en"),
		canonicalUrl: text("canonical_url").notNull(),
		sourceProvider: text("source_provider")
			.$type<NonNullable<(typeof d1DocsSites.$inferSelect)["sourceProvider"]>>()
			.notNull(),
		sourceAuthMode: text("source_auth_mode")
			.$type<NonNullable<(typeof d1DocsSites.$inferSelect)["sourceAuthMode"]>>()
			.notNull()
			.default("public"),
		githubConnection:
			text("github_connection").$type<
				NonNullable<(typeof d1DocsSites.$inferSelect)["githubConnection"]>
			>(),
		repositoryUrl: text("repository_url"),
		artifactsRepository: text("artifacts_repository"),
		branch: text("branch").notNull().default("main"),
		contentRoot: text("content_root").notNull().default("docs"),
		accessMode: text("access_mode")
			.$type<NonNullable<(typeof d1DocsSites.$inferSelect)["accessMode"]>>()
			.notNull()
			.default("public"),
		status: text("status")
			.$type<NonNullable<(typeof d1DocsSites.$inferSelect)["status"]>>()
			.notNull()
			.default("active"),
		activeBuildId: text("active_build_id"),
		activeReleaseId: text("active_release_id"),
		latestBuildId: text("latest_build_id"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("docs_sites_slug_unique").on(t.slug),
		index("docs_sites_org_slug_idx").on(t.orgSlug),
		foreignKey({
			name: "docs_sites_org_slug_organizations_slug_fk",
			columns: [t.orgSlug],
			foreignColumns: [organizations.slug],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const earnedDelegationEvidenceRevisions = pgTable(
	"earned_delegation_evidence_revisions",
	{
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull().default(1),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.tediId] }),
		foreignKey({
			name: "earned_delegation_evidence_revisions_organization_id_organizati",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "earned_delegation_evidence_revisions_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const embeddedContactUsers = pgTable(
	"embedded_contact_users",
	{
		installationId: text("installation_id").notNull(),
		hostUserId: text("host_user_id").notNull(),
		name: text("name"),
		email: text("email"),
		role: text("role"),
		customAttributes: jsonb("custom_attributes")
			.$type<
				NonNullable<
					(typeof d1EmbeddedContactUsers.$inferSelect)["customAttributes"]
				>
			>()
			.notNull()
			.default({}),
		firstSeenAt: text("first_seen_at").notNull(),
		lastSeenAt: text("last_seen_at").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull().default(1),
	},
	(t) => [
		primaryKey({ columns: [t.installationId, t.hostUserId] }),
		index("idx_embedded_contact_email").on(t.installationId, t.email),
		foreignKey({
			name: "embedded_contact_users_installation_id_provider_installations_i",
			columns: [t.installationId],
			foreignColumns: [providerInstallations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const entrustableActivities = pgTable(
	"entrustable_activities",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id"),
		key: text("key").notNull(),
		version: bigint("version", { mode: "number" }).notNull().default(1),
		supersedesId: text("supersedes_id"),
		roleTemplateId: text("role_template_id"),
		name: text("name").notNull(),
		description: text("description"),
		status: text("status")
			.$type<
				NonNullable<(typeof d1EntrustableActivities.$inferSelect)["status"]>
			>()
			.notNull()
			.default("active"),
		taskFamily: text("task_family").notNull(),
		riskLevel: text("risk_level")
			.$type<
				NonNullable<(typeof d1EntrustableActivities.$inferSelect)["riskLevel"]>
			>()
			.notNull(),
		maximumLevel: text("maximum_level")
			.$type<
				NonNullable<
					(typeof d1EntrustableActivities.$inferSelect)["maximumLevel"]
				>
			>()
			.notNull(),
		actionPatterns: jsonb("action_patterns")
			.$type<
				NonNullable<
					(typeof d1EntrustableActivities.$inferSelect)["actionPatterns"]
				>
			>()
			.notNull(),
		toolIds: jsonb("tool_ids")
			.$type<
				NonNullable<(typeof d1EntrustableActivities.$inferSelect)["toolIds"]>
			>()
			.notNull(),
		rubric: jsonb("rubric")
			.$type<
				NonNullable<(typeof d1EntrustableActivities.$inferSelect)["rubric"]>
			>()
			.notNull(),
		rubricHash: text("rubric_hash").notNull(),
		evidencePolicy: jsonb("evidence_policy")
			.$type<
				NonNullable<
					(typeof d1EntrustableActivities.$inferSelect)["evidencePolicy"]
				>
			>()
			.notNull(),
		evidencePolicyHash: text("evidence_policy_hash").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_entrustable_activity_risk").on(t.riskLevel),
		foreignKey({
			name: "entrustable_activities_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "entrustable_activities_supersedes_id_entrustable_activities_id_",
			columns: [t.supersedesId],
			foreignColumns: [t.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "entrustable_activities_role_template_id_role_templates_id_fk",
			columns: [t.roleTemplateId],
			foreignColumns: [roleTemplates.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const externalAgentAttributions = pgTable(
	"external_agent_attributions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		principalId: text("principal_id").notNull(),
		sessionId: text("session_id").notNull(),
		targetType: text("target_type", {
			enum: [
				"work_item_attempt",
				"work_item_event",
				"mcp_execution",
				"review",
				"commit",
			],
		}).notNull(),
		targetId: text("target_id").notNull(),
		role: text("role", {
			enum: ["executor", "reviewer", "attester"],
		}).notNull(),
		workItemId: text("work_item_id"),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		occurredAt: text("occurred_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_external_agent_attribution").on(
			t.organizationId,
			t.targetType,
			t.targetId,
			t.role,
			t.principalId,
		),
		uniqueIndex("uniq_external_agent_attribution_org_id").on(
			t.organizationId,
			t.id,
		),
		index("idx_external_agent_attribution_occurred").on(t.occurredAt),
		index("idx_external_agent_attribution_work_item").on(
			t.organizationId,
			t.workItemId,
		),
		index("idx_external_agent_attribution_org_principal_occurred").on(
			t.organizationId,
			t.principalId,
			t.occurredAt,
		),
		foreignKey({
			name: "external_agent_attributions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_external_agent_attribution_session_org",
			columns: [t.organizationId, t.principalId, t.sessionId],
			foreignColumns: [
				externalAgentSessions.organizationId,
				externalAgentSessions.principalId,
				externalAgentSessions.id,
			],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_external_agent_attribution_work_item_org",
			columns: [t.organizationId, t.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_external_agent_attribution_target",
			sql`(length(target_id) > 0)`,
		),
	],
);
export const externalAgentBindingCleanup = pgTable(
	"external_agent_binding_cleanup",
	{
		clientRecordId: text("client_record_id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		principalId: text("principal_id").notNull(),
		mcpServerId: text("mcp_server_id").notNull(),
		queuedAt: text("queued_at").notNull(),
		attemptedAt: text("attempted_at"),
		cleanedAt: text("cleaned_at"),
	},
	(t) => [
		index("idx_external_agent_binding_cleanup_pending").on(t.cleanedAt),
		index("idx_external_agent_binding_cleanup_principal").on(
			t.organizationId,
			t.principalId,
		),
		foreignKey({
			name: "fk_external_agent_binding_cleanup_principal_org",
			columns: [t.organizationId, t.principalId],
			foreignColumns: [
				externalAgentPrincipals.organizationId,
				externalAgentPrincipals.id,
			],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const externalAgentExchangeLimits = pgTable(
	"external_agent_exchange_limits",
	{
		organizationId: text("organization_id").notNull(),
		principalId: text("principal_id").notNull(),
		windowStart: bigint("window_start", { mode: "number" }).notNull(),
		requestCount: bigint("request_count", { mode: "number" }).notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.principalId] }),
		foreignKey({
			name: "external_agent_exchange_limits_organization_id_principal_id_ext",
			columns: [t.organizationId, t.principalId],
			foreignColumns: [
				externalAgentPrincipals.organizationId,
				externalAgentPrincipals.id,
			],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check("chk_external_agent_exchange_count", sql`(request_count >= 1)`),
	],
);
export const externalAgentMcpCredentials = pgTable(
	"external_agent_mcp_credentials",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		principalId: text("principal_id").notNull(),
		sessionId: text("session_id").notNull(),
		clientRecordId: text("client_record_id").notNull(),
		mcpServerId: text("mcp_server_id").notNull(),
		mcpServerUrl: text("mcp_server_url").notNull(),
		status: text("status", { enum: ["active", "revoked"] })
			.notNull()
			.default("active"),
		issuedAt: text("issued_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		revokedAt: text("revoked_at"),
		providerCleanupAt: text("provider_cleanup_at"),
		clientId: text("client_id"),
		scopes: jsonb("scopes").$type<string[]>(),
		providerCleanupAttemptedAt: text("provider_cleanup_attempted_at"),
	},
	(t) => [
		uniqueIndex("uniq_external_agent_mcp_client_record").on(t.clientRecordId),
		index("idx_external_agent_mcp_credential_session").on(
			t.organizationId,
			t.principalId,
			t.sessionId,
			t.status,
		),
		foreignKey({
			name: "external_agent_mcp_credentials_organization_id_organizations_id",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_external_agent_mcp_credential_session_org",
			columns: [t.organizationId, t.principalId, t.sessionId],
			foreignColumns: [
				externalAgentSessions.organizationId,
				externalAgentSessions.principalId,
				externalAgentSessions.id,
			],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_external_agent_mcp_credential_state",
			sql`(((status = 'active'::text) AND (revoked_at IS NULL)) OR ((status = 'revoked'::text) AND (revoked_at IS NOT NULL)))`,
		),
	],
);
export const externalAgentMcpIssuanceLeases = pgTable(
	"external_agent_mcp_issuance_leases",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		principalId: text("principal_id").notNull(),
		sessionId: text("session_id").notNull(),
		mcpServerId: text("mcp_server_id").notNull(),
		ownerToken: text("owner_token").notNull(),
		expiresAt: text("expires_at").notNull(),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_external_agent_mcp_issuance_lease_target").on(
			t.organizationId,
			t.principalId,
			t.sessionId,
			t.mcpServerId,
		),
		foreignKey({
			name: "external_agent_mcp_issuance_leases_organization_id_organization",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_external_agent_mcp_issuance_lease_session_org",
			columns: [t.organizationId, t.principalId, t.sessionId],
			foreignColumns: [
				externalAgentSessions.organizationId,
				externalAgentSessions.principalId,
				externalAgentSessions.id,
			],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check(
			"chk_external_agent_mcp_issuance_lease_expiry",
			sql`(expires_at > updated_at)`,
		),
	],
);
export const externalAgentPrincipals = pgTable(
	"external_agent_principals",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		key: text("key").notNull(),
		displayName: text("display_name").notNull(),
		status: text("status", {
			enum: ["active", "suspended", "retired"],
		})
			.notNull()
			.default("active"),
		credentialBindingType: text("credential_binding_type", {
			enum: ["api_key", "github_actions_oidc", "owner_user", "aih_m2m"],
		}).notNull(),
		credentialBindingId: text("credential_binding_id").notNull(),
		createdByType: text("created_by_type", {
			enum: ["user", "api_key", "platform"],
		}).notNull(),
		createdById: text("created_by_id").notNull(),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_external_agent_principal_org_id").on(
			t.organizationId,
			t.id,
		),
		uniqueIndex("uniq_external_agent_principal_key").on(
			t.organizationId,
			t.key,
		),
		uniqueIndex("uniq_external_agent_credential_binding").on(
			t.organizationId,
			t.credentialBindingType,
			t.credentialBindingId,
		),
		index("idx_external_agent_principal_status").on(t.organizationId, t.status),
		foreignKey({
			name: "external_agent_principals_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check(
			"chk_external_agent_principal_binding",
			sql`(length(credential_binding_id) > 0)`,
		),
		check("chk_external_agent_principal_key", sql`(length(key) > 0)`),
	],
);
export const externalAgentReviewEvidence = pgTable(
	"external_agent_review_evidence",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		executionAttributionId: text("execution_attribution_id").notNull(),
		subjectPrincipalId: text("subject_principal_id").notNull(),
		subjectSessionId: text("subject_session_id").notNull(),
		reviewerPrincipalType: text("reviewer_principal_type", {
			enum: ["user", "certification_service", "external_agent"],
		}).notNull(),
		reviewerPrincipalId: text("reviewer_principal_id").notNull(),
		reviewerSessionId: text("reviewer_session_id"),
		targetType: text("target_type", {
			enum: ["work_item", "commit", "mcp_execution"],
		}).notNull(),
		targetId: text("target_id").notNull(),
		workItemId: text("work_item_id"),
		taskFamily: text("task_family").notNull(),
		repositoryKey: text("repository_key").notNull(),
		repositoryVersion: text("repository_version").notNull(),
		riskLevel: text("risk_level", {
			enum: ["low", "medium", "high", "critical"],
		}).notNull(),
		environment: text("environment").notNull(),
		outcome: text("outcome", {
			enum: ["success", "partial", "failure", "policy_violation"],
		}).notNull(),
		score: doublePrecision("score").notNull(),
		policyViolationSeverity: bigint("policy_violation_severity", {
			mode: "number",
		})
			.notNull()
			.default(0),
		reviewMethod: text("review_method").notNull(),
		evidenceRefs: jsonb("evidence_refs").$type<string[]>().notNull(),
		contextHash: text("context_hash").notNull(),
		resolutionStatus: text("resolution_status", {
			enum: ["open", "remediated"],
		})
			.notNull()
			.default("open"),
		resolutionEvidenceRef: text("resolution_evidence_ref"),
		resolvedByType: text("resolved_by_type", { enum: ["user", "api_key"] }),
		resolvedById: text("resolved_by_id"),
		resolvedAt: text("resolved_at"),
		occurredAt: text("occurred_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_external_agent_review_principal_execution").on(
			t.organizationId,
			t.executionAttributionId,
			t.reviewerPrincipalType,
			t.reviewerPrincipalId,
		),
		index("idx_external_agent_review_subject_context").on(
			t.organizationId,
			t.subjectPrincipalId,
			t.taskFamily,
			t.repositoryKey,
			t.riskLevel,
		),
		foreignKey({
			name: "external_agent_review_evidence_organization_id_organizations_id",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_external_agent_review_execution_org",
			columns: [t.organizationId, t.executionAttributionId],
			foreignColumns: [
				externalAgentAttributions.organizationId,
				externalAgentAttributions.id,
			],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_external_agent_review_subject_session",
			columns: [t.organizationId, t.subjectPrincipalId, t.subjectSessionId],
			foreignColumns: [
				externalAgentSessions.organizationId,
				externalAgentSessions.principalId,
				externalAgentSessions.id,
			],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_external_agent_review_reviewer_session",
			columns: [t.organizationId, t.reviewerPrincipalId, t.reviewerSessionId],
			foreignColumns: [
				externalAgentSessions.organizationId,
				externalAgentSessions.principalId,
				externalAgentSessions.id,
			],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_external_agent_review_work_item_org",
			columns: [t.organizationId, t.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_external_agent_review_context",
			sql`((length(task_family) > 0) AND (length(repository_key) > 0) AND (length(repository_version) > 0) AND (length(environment) > 0) AND (jsonb_array_length(evidence_refs) > 0))`,
		),
		check(
			"chk_external_agent_review_no_self_review",
			sql`((reviewer_principal_type <> 'external_agent'::text) OR (reviewer_principal_id <> subject_principal_id))`,
		),
		check(
			"chk_external_agent_review_outcome_coherence",
			sql`(((outcome = 'success'::text) AND (score >= (0.5)::double precision) AND (policy_violation_severity = 0)) OR ((outcome = 'partial'::text) AND (policy_violation_severity = 0)) OR ((outcome = 'failure'::text) AND (score <= (0.5)::double precision) AND (policy_violation_severity = 0)) OR ((outcome = 'policy_violation'::text) AND (score <= (0.5)::double precision) AND (policy_violation_severity >= 1)))`,
		),
		check(
			"chk_external_agent_review_principal_type",
			sql`(reviewer_principal_type = ANY (ARRAY['user'::text, 'certification_service'::text, 'external_agent'::text]))`,
		),
		check(
			"chk_external_agent_review_resolution",
			sql`(((resolution_status = 'open'::text) AND (resolution_evidence_ref IS NULL) AND (resolved_by_type IS NULL) AND (resolved_by_id IS NULL) AND (resolved_at IS NULL)) OR ((resolution_status = 'remediated'::text) AND (resolution_evidence_ref IS NOT NULL) AND (resolved_by_type IS NOT NULL) AND (resolved_by_id IS NOT NULL) AND (resolved_at IS NOT NULL)))`,
		),
		check(
			"chk_external_agent_review_score",
			sql`((score >= (0)::double precision) AND (score <= (1)::double precision) AND (policy_violation_severity >= 0) AND (policy_violation_severity <= 10))`,
		),
		check(
			"chk_external_agent_review_session_shape",
			sql`(((reviewer_principal_type = 'external_agent'::text) AND (reviewer_session_id IS NOT NULL)) OR ((reviewer_principal_type <> 'external_agent'::text) AND (reviewer_session_id IS NULL)))`,
		),
	],
);
export const externalAgentSessions = pgTable(
	"external_agent_sessions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		principalId: text("principal_id").notNull(),
		externalSessionKey: text("external_session_key").notNull(),
		harness: text("harness").notNull(),
		harnessVersion: text("harness_version").notNull(),
		modelProvider: text("model_provider").notNull(),
		modelId: text("model_id").notNull(),
		modelVersion: text("model_version").notNull(),
		identitySource: text("identity_source", {
			enum: ["native", "explicit", "derived"],
		}).notNull(),
		status: text("status", { enum: ["active", "ended"] })
			.notNull()
			.default("active"),
		creditEligible: boolean("credit_eligible").notNull().default(true),
		startedAt: text("started_at").notNull(),
		lastSeenAt: text("last_seen_at").notNull(),
		endedAt: text("ended_at"),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
	},
	(t) => [
		uniqueIndex("uniq_external_agent_session_org_principal_id").on(
			t.organizationId,
			t.principalId,
			t.id,
		),
		uniqueIndex("uniq_external_agent_session_key").on(
			t.organizationId,
			t.harness,
			t.externalSessionKey,
		),
		index("idx_external_agent_session_principal").on(
			t.organizationId,
			t.principalId,
			t.status,
		),
		index("idx_external_agent_session_principal_started").on(
			t.organizationId,
			t.principalId,
			t.startedAt,
			t.id,
		),
		foreignKey({
			name: "external_agent_sessions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_external_agent_session_principal_org",
			columns: [t.organizationId, t.principalId],
			foreignColumns: [
				externalAgentPrincipals.organizationId,
				externalAgentPrincipals.id,
			],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_external_agent_session_derived_credit",
			sql`((identity_source <> 'derived'::text) OR (credit_eligible = false))`,
		),
		check(
			"chk_external_agent_session_end_state",
			sql`(((status = 'active'::text) AND (ended_at IS NULL)) OR ((status = 'ended'::text) AND (ended_at IS NOT NULL)))`,
		),
		check(
			"chk_external_agent_session_key",
			sql`(length(external_session_key) > 0)`,
		),
	],
);
export const externalAgentWorkloadTokenUses = pgTable(
	"external_agent_workload_token_uses",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		principalId: text("principal_id").notNull(),
		issuer: text("issuer").notNull(),
		subject: text("subject").notNull(),
		audience: text("audience").notNull(),
		jti: text("jti").notNull(),
		externalSessionKey: text("external_session_key").notNull(),
		tokenIssuedAt: text("token_issued_at").notNull(),
		tokenExpiresAt: text("token_expires_at").notNull(),
		consumedAt: text("consumed_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_external_agent_workload_issuer_jti").on(t.issuer, t.jti),
		index("idx_external_agent_workload_principal").on(
			t.organizationId,
			t.principalId,
			t.consumedAt,
		),
		foreignKey({
			name: "external_agent_workload_token_uses_organization_id_organization",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_external_agent_workload_use_principal_org",
			columns: [t.organizationId, t.principalId],
			foreignColumns: [
				externalAgentPrincipals.organizationId,
				externalAgentPrincipals.id,
			],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_external_agent_workload_token_lifetime",
			sql`(token_expires_at > token_issued_at)`,
		),
	],
);
export const gatewayLogIngestionCursors = pgTable(
	"gateway_log_ingestion_cursors",
	{
		gatewayId: text("gateway_id").primaryKey(),
		lastLogCreatedAt: text("last_log_created_at").notNull(),
		lastLogId: text("last_log_id").notNull(),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [],
);
export const graphProjectionConsumers = pgTable(
	"graph_projection_consumers",
	{
		organizationId: text("organization_id").primaryKey(),
		lastProjectedSequence: bigint("last_projected_sequence", { mode: "number" })
			.notNull()
			.default(0),
		leaseToken: text("lease_token"),
		leaseUntil: text("lease_until"),
		lastSuccessAt: text("last_success_at"),
		lastError: text("last_error"),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [index("idx_graph_projection_consumers_lease").on(t.leaseUntil)],
);
export const graphProjectionMaintenanceRuns = pgTable(
	"graph_projection_maintenance_runs",
	{
		id: text("id").primaryKey(),
		runtimeEnvironment: text("runtime_environment")
			.$type<GraphProjectionMaintenanceEnvironment>()
			.notNull(),
		organizationId: text("organization_id").notNull(),
		operation: text("operation")
			.$type<GraphProjectionMaintenanceOperation>()
			.notNull(),
		idempotencyKey: text("idempotency_key").notNull(),
		requestFingerprint: text("request_fingerprint").notNull(),
		workflowId: text("workflow_id").notNull().unique(),
		status: text("status")
			.$type<GraphProjectionMaintenanceStatus>()
			.notNull()
			.default("queued"),
		result: jsonb("result").$type<Record<string, JsonValue>>(),
		error: text("error"),
		cancelReason: text("cancel_reason"),
		cancelRequestedAt: text("cancel_requested_at"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		startedAt: text("started_at"),
		completedAt: text("completed_at"),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uq_graph_projection_maintenance_org_idempotency").on(
			t.runtimeEnvironment,
			t.organizationId,
			t.idempotencyKey,
		),
		index("idx_graph_projection_maintenance_org_status").on(
			t.runtimeEnvironment,
			t.organizationId,
			t.status,
			t.updatedAt,
		),
		index("idx_graph_projection_maintenance_status_updated").on(
			t.runtimeEnvironment,
			t.status,
			t.updatedAt,
			t.id,
		),
	],
);
export const graphProjectionOutbox = pgTable(
	"graph_projection_outbox",
	{
		sequence: bigint("sequence", { mode: "number" })
			.generatedByDefaultAsIdentity()
			.primaryKey(),
		eventId: text("event_id").notNull().unique(),
		organizationId: text("organization_id").notNull(),
		entityKind: text("entity_kind")
			.$type<GraphProjectionEntityKind>()
			.notNull(),
		entityId: text("entity_id").notNull(),
		operation: text("operation").$type<GraphProjectionOperation>().notNull(),
		payload: jsonb("payload").$type<Record<string, JsonValue>>(),
		schemaVersion: bigint("schema_version", { mode: "number" })
			.notNull()
			.default(1),
		attemptCount: bigint("attempt_count", { mode: "number" })
			.notNull()
			.default(0),
		nextAttemptAt: text("next_attempt_at"),
		lastError: text("last_error"),
		poisonedAt: text("poisoned_at"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_graph_projection_outbox_org_sequence").on(
			t.organizationId,
			t.sequence,
		),
		index("idx_graph_projection_outbox_entity").on(
			t.organizationId,
			t.entityKind,
			t.entityId,
			t.sequence,
		),
		index("idx_graph_projection_outbox_retry").on(
			t.poisonedAt,
			t.nextAttemptAt,
			t.sequence,
		),
	],
);
export const graphProjectionReadiness = pgTable(
	"graph_projection_readiness",
	{
		organizationId: text("organization_id").primaryKey(),
		state: text("state")
			.$type<GraphProjectionReadinessState>()
			.notNull()
			.default("disabled"),
		reason: text("reason"),
		projectionEpoch: text("projection_epoch"),
		persistedWatermark: bigint("persisted_watermark", { mode: "number" })
			.notNull()
			.default(0),
		gdsWatermark: bigint("gds_watermark", { mode: "number" })
			.notNull()
			.default(0),
		gdsEpoch: text("gds_epoch"),
		nodeMismatchCount: bigint("node_mismatch_count", { mode: "number" }),
		edgeMismatchCount: bigint("edge_mismatch_count", { mode: "number" }),
		lifecycleMismatchCount: bigint("lifecycle_mismatch_count", {
			mode: "number",
		}),
		repairId: text("repair_id"),
		repairPhase: text("repair_phase").$type<GraphProjectionRepairPhase>(),
		repairCursor: text("repair_cursor"),
		repairHighWater: bigint("repair_high_water", { mode: "number" }),
		repairStartedAt: text("repair_started_at"),
		lastCertifiedAt: text("last_certified_at"),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_graph_projection_readiness_state").on(t.state, t.updatedAt),
	],
);
export const harnessEvalResults = pgTable(
	"harness_eval_results",
	{
		id: text("id").primaryKey(),
		harnessVersionId: text("harness_version_id").notNull(),
		tediId: text("tedi_id").notNull(),
		orgId: text("org_id").notNull(),
		score: doublePrecision("score").notNull(),
		gates: jsonb("gates")
			.$type<NonNullable<(typeof d1HarnessEvalResults.$inferSelect)["gates"]>>()
			.notNull()
			.default({}),
		passed: boolean("passed").notNull().default(false),
		lane: text("lane"),
		taskSetId: text("task_set_id"),
		metadata:
			jsonb("metadata").$type<
				NonNullable<(typeof d1HarnessEvalResults.$inferSelect)["metadata"]>
			>(),
		archiveBodySha256: text("archive_body_sha256"),
		archiveBodyBytes: bigint("archive_body_bytes", { mode: "number" }),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_harness_eval_results_version").on(t.harnessVersionId),
		index("idx_harness_eval_results_tedi_created").on(t.tediId, t.createdAt),
		index("idx_harness_eval_results_org").on(t.orgId),
		index("idx_harness_eval_results_created").on(t.createdAt),
		foreignKey({
			name: "harness_eval_results_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "harness_eval_results_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const harnessEvalRuns = pgTable(
	"harness_eval_runs",
	{
		id: text("id").primaryKey(),
		harnessVersionId: text("harness_version_id").notNull(),
		tediId: text("tedi_id").notNull(),
		orgId: text("org_id").notNull(),
		lane: text("lane").notNull(),
		taskSetId: text("task_set_id").notNull(),
		total: bigint("total", { mode: "number" }).notNull().default(0),
		passed: bigint("passed", { mode: "number" }).notNull().default(0),
		failed: bigint("failed", { mode: "number" }).notNull().default(0),
		meanScore: doublePrecision("mean_score").notNull().default(0),
		eligible: boolean("eligible").notNull().default(false),
		report:
			jsonb("report").$type<
				NonNullable<(typeof d1HarnessEvalRuns.$inferSelect)["report"]>
			>(),
		metadata:
			jsonb("metadata").$type<
				NonNullable<(typeof d1HarnessEvalRuns.$inferSelect)["metadata"]>
			>(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_harness_eval_runs_version").on(t.harnessVersionId),
		index("idx_harness_eval_runs_tedi_created").on(t.tediId, t.createdAt),
		index("idx_harness_eval_runs_org").on(t.orgId),
		index("idx_harness_eval_runs_created").on(t.createdAt),
		foreignKey({
			name: "harness_eval_runs_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "harness_eval_runs_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const harnessSubjectEvalResults = pgTable(
	"harness_subject_eval_results",
	{
		id: text("id").primaryKey(),
		subjectKind: text("subject_kind")
			.$type<
				NonNullable<
					(typeof d1HarnessSubjectEvalResults.$inferSelect)["subjectKind"]
				>
			>()
			.notNull(),
		subjectId: text("subject_id").notNull(),
		tediId: text("tedi_id"),
		orgId: text("org_id"),
		harnessVersionId: text("harness_version_id").notNull(),
		score: doublePrecision("score").notNull(),
		gates: jsonb("gates")
			.$type<
				NonNullable<(typeof d1HarnessSubjectEvalResults.$inferSelect)["gates"]>
			>()
			.notNull()
			.default({}),
		passed: boolean("passed").notNull().default(false),
		lane: text("lane"),
		taskSetId: text("task_set_id"),
		metadata:
			jsonb("metadata").$type<
				NonNullable<
					(typeof d1HarnessSubjectEvalResults.$inferSelect)["metadata"]
				>
			>(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_harness_subject_eval_results_subject").on(
			t.subjectKind,
			t.subjectId,
			t.createdAt,
		),
		index("idx_harness_subject_eval_results_org").on(t.orgId),
		index("idx_harness_subject_eval_results_version").on(t.harnessVersionId),
		index("idx_harness_subject_eval_results_created").on(t.createdAt),
		foreignKey({
			name: "harness_subject_eval_results_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const harnessSubjectEvalRuns = pgTable(
	"harness_subject_eval_runs",
	{
		id: text("id").primaryKey(),
		subjectKind: text("subject_kind")
			.$type<
				NonNullable<
					(typeof d1HarnessSubjectEvalRuns.$inferSelect)["subjectKind"]
				>
			>()
			.notNull(),
		subjectId: text("subject_id").notNull(),
		tediId: text("tedi_id"),
		orgId: text("org_id"),
		harnessVersionId: text("harness_version_id").notNull(),
		lane: text("lane").notNull(),
		taskSetId: text("task_set_id").notNull(),
		total: bigint("total", { mode: "number" }).notNull().default(0),
		passed: bigint("passed", { mode: "number" }).notNull().default(0),
		failed: bigint("failed", { mode: "number" }).notNull().default(0),
		meanScore: doublePrecision("mean_score").notNull().default(0),
		eligible: boolean("eligible").notNull().default(false),
		report:
			jsonb("report").$type<
				NonNullable<(typeof d1HarnessSubjectEvalRuns.$inferSelect)["report"]>
			>(),
		metadata:
			jsonb("metadata").$type<
				NonNullable<(typeof d1HarnessSubjectEvalRuns.$inferSelect)["metadata"]>
			>(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_harness_subject_eval_runs_subject").on(
			t.subjectKind,
			t.subjectId,
			t.createdAt,
		),
		index("idx_harness_subject_eval_runs_org").on(t.orgId),
		index("idx_harness_subject_eval_runs_version").on(t.harnessVersionId),
		index("idx_harness_subject_eval_runs_created").on(t.createdAt),
		foreignKey({
			name: "harness_subject_eval_runs_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const harnessSubjectTraceBundles = pgTable(
	"harness_subject_trace_bundles",
	{
		id: text("id").primaryKey(),
		subjectKind: text("subject_kind")
			.$type<
				NonNullable<
					(typeof d1HarnessSubjectTraceBundles.$inferSelect)["subjectKind"]
				>
			>()
			.notNull(),
		subjectId: text("subject_id").notNull(),
		tediId: text("tedi_id"),
		orgId: text("org_id"),
		conversationId: text("conversation_id"),
		runId: text("run_id").notNull(),
		harnessVersionId: text("harness_version_id").notNull(),
		eventIds: jsonb("event_ids")
			.$type<
				NonNullable<
					(typeof d1HarnessSubjectTraceBundles.$inferSelect)["eventIds"]
				>
			>()
			.notNull()
			.default([]),
		rationaleRecordIds: jsonb("rationale_record_ids")
			.$type<
				NonNullable<
					(typeof d1HarnessSubjectTraceBundles.$inferSelect)["rationaleRecordIds"]
				>
			>()
			.notNull()
			.default([]),
		artifactIds: jsonb("artifact_ids")
			.$type<
				NonNullable<
					(typeof d1HarnessSubjectTraceBundles.$inferSelect)["artifactIds"]
				>
			>()
			.notNull()
			.default([]),
		evalResultId: text("eval_result_id"),
		bundleUri: text("bundle_uri"),
		summary: text("summary"),
		outcome:
			text("outcome").$type<
				NonNullable<
					(typeof d1HarnessSubjectTraceBundles.$inferSelect)["outcome"]
				>
			>(),
		metadata:
			jsonb("metadata").$type<
				NonNullable<
					(typeof d1HarnessSubjectTraceBundles.$inferSelect)["metadata"]
				>
			>(),
		archiveBodySha256: text("archive_body_sha256"),
		archiveBodyBytes: bigint("archive_body_bytes", { mode: "number" }),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_harness_subject_trace_bundles_subject_run").on(
			t.subjectKind,
			t.subjectId,
			t.runId,
		),
		index("idx_harness_subject_trace_bundles_subject_created").on(
			t.subjectKind,
			t.subjectId,
			t.createdAt,
		),
		index("idx_harness_subject_trace_bundles_version").on(t.harnessVersionId),
		index("idx_harness_subject_trace_bundles_org").on(t.orgId),
		index("idx_harness_subject_trace_bundles_tedi").on(t.tediId),
		foreignKey({
			name: "harness_subject_trace_bundles_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "harness_subject_trace_bundles_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const harnessSubjectVersions = pgTable(
	"harness_subject_versions",
	{
		id: text("id").primaryKey(),
		subjectKind: text("subject_kind")
			.$type<
				NonNullable<
					(typeof d1HarnessSubjectVersions.$inferSelect)["subjectKind"]
				>
			>()
			.notNull(),
		subjectId: text("subject_id").notNull(),
		tediId: text("tedi_id"),
		orgId: text("org_id"),
		version: text("version").notNull(),
		runtimeKind: text("runtime_kind"),
		components: jsonb("components")
			.$type<
				NonNullable<
					(typeof d1HarnessSubjectVersions.$inferSelect)["components"]
				>
			>()
			.notNull()
			.default({}),
		parentVersionId: text("parent_version_id"),
		reason: text("reason"),
		artifactCommitSha: text("artifact_commit_sha"),
		traceSafetyPolicyId: text("trace_safety_policy_id"),
		promotionStatus: text("promotion_status")
			.$type<
				NonNullable<
					(typeof d1HarnessSubjectVersions.$inferSelect)["promotionStatus"]
				>
			>()
			.notNull()
			.default("proposed"),
		metadata:
			jsonb("metadata").$type<
				NonNullable<(typeof d1HarnessSubjectVersions.$inferSelect)["metadata"]>
			>(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_harness_subject_versions_subject_created").on(
			t.subjectKind,
			t.subjectId,
			t.createdAt,
		),
		index("idx_harness_subject_versions_subject_status").on(
			t.subjectKind,
			t.subjectId,
			t.promotionStatus,
		),
		index("idx_harness_subject_versions_org").on(t.orgId),
		index("idx_harness_subject_versions_tedi").on(t.tediId),
		foreignKey({
			name: "harness_subject_versions_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "harness_subject_versions_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const harnessVersions = pgTable(
	"harness_versions",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		orgId: text("org_id").notNull(),
		version: text("version").notNull(),
		runtimeKind: text("runtime_kind"),
		components: jsonb("components")
			.$type<
				NonNullable<(typeof d1HarnessVersions.$inferSelect)["components"]>
			>()
			.notNull()
			.default({}),
		parentVersionId: text("parent_version_id"),
		reason: text("reason"),
		artifactCommitSha: text("artifact_commit_sha"),
		traceSafetyPolicyId: text("trace_safety_policy_id"),
		promotionStatus: text("promotion_status")
			.$type<
				NonNullable<(typeof d1HarnessVersions.$inferSelect)["promotionStatus"]>
			>()
			.notNull()
			.default("proposed"),
		metadata:
			jsonb("metadata").$type<
				NonNullable<(typeof d1HarnessVersions.$inferSelect)["metadata"]>
			>(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_harness_versions_tedi_created").on(t.tediId, t.createdAt),
		index("idx_harness_versions_tedi_status").on(t.tediId, t.promotionStatus),
		index("idx_harness_versions_org").on(t.orgId),
		foreignKey({
			name: "harness_versions_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "harness_versions_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const kernelConversationArtifactPins = pgTable(
	"kernel_conversation_artifact_pins",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		conversationId: text("conversation_id").notNull(),
		artifactId: text("artifact_id").notNull(),
		replayName: text("replay_name").notNull(),
		revisionDigest: text("revision_digest").notNull(),
		artifactUri: text("artifact_uri").notNull(),
		artifactName: text("artifact_name").notNull(),
		artifactKind: text("artifact_kind").notNull(),
		mimeType: text("mime_type"),
		attachedByType: text("attached_by_type")
			.$type<
				| "user"
				| "tedi"
				| "service"
				| "external_agent"
				| "api_key"
				| "m2m"
				| "anonymous"
				| "kernel"
			>()
			.notNull(),
		attachedById: text("attached_by_id").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_kernel_conversation_artifact_pin_name").on(
			t.organizationId,
			t.conversationId,
			t.replayName,
		),
		uniqueIndex("uniq_kernel_conversation_artifact_pin_revision").on(
			t.organizationId,
			t.conversationId,
			t.artifactId,
			t.revisionDigest,
		),
		index("idx_kernel_conversation_artifact_pin_conversation").on(
			t.organizationId,
			t.conversationId,
			t.createdAt,
		),
		foreignKey({
			name: "kernel_conversation_artifact_pins_organization_id_organizations",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "kernel_conversation_artifact_pins_artifact_id_tedi_artifacts_id",
			columns: [t.artifactId],
			foreignColumns: [tediArtifacts.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const kernelConversationCapabilities = pgTable(
	"kernel_conversation_capabilities",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		conversationId: text("conversation_id").notNull(),
		capabilityId: text("capability_id").notNull(),
		replayName: text("replay_name").notNull(),
		attachedByType: text("attached_by_type")
			.$type<
				| "user"
				| "tedi"
				| "service"
				| "external_agent"
				| "api_key"
				| "m2m"
				| "anonymous"
				| "kernel"
			>()
			.notNull(),
		attachedById: text("attached_by_id").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_kernel_conversation_capability_name").on(
			t.organizationId,
			t.conversationId,
			t.replayName,
		),
		uniqueIndex("uniq_kernel_conversation_capability_target").on(
			t.organizationId,
			t.conversationId,
			t.capabilityId,
		),
		index("idx_kernel_conversation_capability_conversation").on(
			t.organizationId,
			t.conversationId,
			t.createdAt,
		),
		foreignKey({
			name: "kernel_conversation_capabilities_organization_id_organizations_",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "kernel_conversation_capabilities_capability_id_org_capabilities",
			columns: [t.capabilityId],
			foreignColumns: [orgCapabilities.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const kernelConversationGrants = pgTable(
	"kernel_conversation_grants",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		conversationId: text("conversation_id").notNull(),
		granteeDescopeUserId: text("grantee_descope_user_id").notNull(),
		access: text("access", { enum: ["read", "edit", "owner"] }).notNull(),
		createdByDescopeUserId: text("created_by_descope_user_id"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_kernel_conversation_grants_user").on(
			t.organizationId,
			t.granteeDescopeUserId,
		),
		uniqueIndex("idx_kernel_conversation_grants_unique_user").on(
			t.organizationId,
			t.conversationId,
			t.granteeDescopeUserId,
		),
		foreignKey({
			name: "kernel_conversation_grants_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const kernelConversationSessionPolicies = pgTable(
	"kernel_conversation_session_policies",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		conversationId: text("conversation_id").notNull(),
		scopeKey: text("scope_key").notNull(),
		effect: text("effect").$type<"allow">().notNull(),
		grantedByType: text("granted_by_type")
			.$type<"user" | "external_agent" | "api_key" | "service">()
			.notNull(),
		grantedById: text("granted_by_id").notNull(),
		reason: text("reason"),
		createdAt: text("created_at").notNull(),
		expiresAt: text("expires_at"),
	},
	(t) => [
		uniqueIndex("uniq_kernel_conversation_session_policy_scope").on(
			t.organizationId,
			t.conversationId,
			t.scopeKey,
		),
		index("idx_kernel_conversation_session_policy_conversation").on(
			t.organizationId,
			t.conversationId,
			t.createdAt,
		),
		foreignKey({
			name: "kernel_conversation_session_policies_organization_id_organizati",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const kernelConversations = pgTable(
	"kernel_conversations",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		conversationId: text("conversation_id").notNull(),
		title: text("title"),
		titleSource: text("title_source", {
			enum: ["rename", "autoTitle", "provisional"],
		}),
		channel: text("channel"),
		origin: text("origin", { enum: ["human", "agent"] }),
		workspaceId: text("workspace_id"),
		workpieceKind: text("workpiece_kind", { enum: ["gadget", "output"] }),
		workpieceId: text("workpiece_id"),
		lastMessageAt: text("last_message_at").notNull(),
		messageCount: bigint("message_count", { mode: "number" })
			.notNull()
			.default(0),
		deletedAt: text("deleted_at"),
		archivedAt: text("archived_at"),
		pinnedAt: text("pinned_at"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("idx_kernel_conversations_org_conversation").on(
			t.organizationId,
			t.conversationId,
		),
		index("idx_kernel_conversations_org_last_message").on(
			t.organizationId,
			t.lastMessageAt,
			t.conversationId,
		),
		index("idx_kernel_conversations_org_workspace_last_message").on(
			t.organizationId,
			t.workspaceId,
			t.lastMessageAt,
			t.conversationId,
		),
		foreignKey({
			name: "kernel_conversations_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const kernelHomeApprovalMirrors = pgTable(
	"kernel_home_approval_mirrors",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		parentConversationId: text("parent_conversation_id").notNull(),
		childRunId: text("child_run_id").notNull(),
		approvalRequestId: text("approval_request_id").notNull(),
		delegatedTediId: text("delegated_tedi_id"),
		status: text("status")
			.$type<(typeof KERNEL_HOME_APPROVAL_MIRROR_STATUS_VALUES)[number]>()
			.notNull()
			.default("pending"),
		blockedAt: text("blocked_at").notNull(),
		escalateAt: bigint("escalate_at", { mode: "number" }).notNull(),
		escalatedAt: text("escalated_at"),
		clearedAt: text("cleared_at"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_kernel_home_approval_mirrors_child").on(
			t.organizationId,
			t.parentConversationId,
			t.childRunId,
		),
		foreignKey({
			name: "kernel_home_approval_mirrors_organization_id_organizations_id_f",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "kernel_home_approval_mirrors_approval_request_id_tedi_approval_",
			columns: [t.approvalRequestId],
			foreignColumns: [tediApprovalRequests.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "kernel_home_approval_mirrors_delegated_tedi_id_tedis_id_fk",
			columns: [t.delegatedTediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const kernelRuntimeEvents = pgTable(
	"kernel_runtime_events",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		kind: text("kind", { enum: TEDI_RUNTIME_EVENT_KIND_VALUES }).notNull(),
		conversationId: text("conversation_id").notNull(),
		runId: text("run_id"),
		messageId: text("message_id"),
		causeEventId: text("cause_event_id"),
		delegatedTediId: text("delegated_tedi_id"),
		childRunId: text("child_run_id"),
		sequence: bigint("sequence", { mode: "number" }),
		delta: text("delta"),
		payload: jsonb("payload").$type<Record<string, JsonValue>>(),
		runtimeBackend: text("runtime_backend", {
			enum: TEDI_RUNTIME_BACKEND_VALUES,
		})
			.notNull()
			.default("custom"),
		runtimeExternalId: text("runtime_external_id"),
		runtimeExternalUrl: text("runtime_external_url"),
		runtimeMetadata:
			jsonb("runtime_metadata").$type<Record<string, JsonValue>>(),
		traceId: text("trace_id"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		// D1's indexed projection can arrive via core-copy; Postgres uses its own timestamp predicate.
		assistantReplyJulian: doublePrecision("assistant_reply_julian"),
	},
	(t) => [
		index("idx_kernel_runtime_events_created").on(t.createdAt),
		index("idx_kernel_runtime_events_org_created").on(
			t.organizationId,
			t.createdAt,
		),
		index("idx_kernel_runtime_events_conversation_created").on(
			t.organizationId,
			t.conversationId,
			t.createdAt,
		),
		index("idx_kernel_runtime_events_conversation_run_created").on(
			t.organizationId,
			t.conversationId,
			t.runId,
			t.createdAt,
			t.id,
		),
		index("idx_kernel_runtime_events_run_created").on(
			t.organizationId,
			t.runId,
			t.createdAt,
			t.id,
		),
		index("idx_kernel_runtime_events_run_created_reply")
			.on(
				t.organizationId,
				t.runId,
				t.conversationId,
				t.messageId,
				t.createdAt,
				t.id,
			)
			.where(sql`${t.kind} = 'message.completed'`),
		index("idx_kernel_runtime_events_delegated_tedi").on(t.delegatedTediId),
		foreignKey({
			name: "kernel_runtime_events_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "kernel_runtime_events_delegated_tedi_id_tedis_id_fk",
			columns: [t.delegatedTediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const kernelRuntimeRuns = pgTable(
	"kernel_runtime_runs",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		conversationId: text("conversation_id").notNull(),
		status: text("status", { enum: TEDI_RUN_STATUS_VALUES })
			.notNull()
			.default("queued"),
		inputMessageId: text("input_message_id"),
		outputMessageId: text("output_message_id"),
		delegatedTediId: text("delegated_tedi_id"),
		childRunId: text("child_run_id"),
		childConversationId: text("child_conversation_id"),
		progressValue: bigint("progress_value", { mode: "number" }),
		progressLabel: text("progress_label"),
		progressDetail: text("progress_detail"),
		latestEventKind: text("latest_event_kind", {
			enum: TEDI_RUNTIME_EVENT_KIND_VALUES,
		}),
		latestEventAt: text("latest_event_at"),
		preview: text("preview"),
		runtimeBackend: text("runtime_backend", {
			enum: TEDI_RUNTIME_BACKEND_VALUES,
		})
			.notNull()
			.default("custom"),
		runtimeExternalId: text("runtime_external_id"),
		runtimeExternalUrl: text("runtime_external_url"),
		runtimeMetadata:
			jsonb("runtime_metadata").$type<Record<string, JsonValue>>(),
		metadata: jsonb("metadata").$type<Record<string, JsonValue>>(),
		workItemId: text("work_item_id"),
		targetTediId: text("target_tedi_id"),
		startedAt: text("started_at"),
		completedAt: text("completed_at"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		outputRevisionId: text("output_revision_id"),
		sensitiveDataLatch: jsonb(
			"sensitive_data_latch",
		).$type<SensitiveDataLatch>(),
	},
	(t) => [
		index("idx_kernel_runtime_runs_work_item").on(
			t.organizationId,
			t.workItemId,
			t.updatedAt,
		),
		index("idx_kernel_runtime_runs_target_tedi").on(
			t.organizationId,
			t.status,
			t.targetTediId,
			t.updatedAt,
		),
		index("idx_kernel_runtime_runs_conversation_updated").on(
			t.organizationId,
			t.conversationId,
			t.updatedAt,
		),
		index("idx_kernel_runtime_runs_status_updated").on(
			t.organizationId,
			t.status,
			t.updatedAt,
		),
		index("idx_kernel_runtime_runs_child").on(t.delegatedTediId, t.childRunId),
		index("idx_kernel_runtime_runs_org_child").on(
			t.organizationId,
			t.childRunId,
		),
		index("idx_kernel_runtime_runs_org_output_revision").on(
			t.organizationId,
			t.outputRevisionId,
		),
		index("idx_kernel_runtime_runs_org_updated").on(
			t.organizationId,
			t.updatedAt,
		),
		foreignKey({
			name: "kernel_runtime_runs_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "kernel_runtime_runs_delegated_tedi_id_tedis_id_fk",
			columns: [t.delegatedTediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const kernelToolResults = pgTable(
	"kernel_tool_results",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		conversationId: text("conversation_id").notNull(),
		runId: text("run_id"),
		sourceKind: text("source_kind", {
			enum: ["direct_read", "approved_write"],
		}).notNull(),
		sourceId: text("source_id").notNull(),
		objectKey: text("object_key").notNull(),
		sha256: text("sha256").notNull(),
		byteSize: bigint("byte_size", { mode: "number" }).notNull(),
		contentType: text("content_type").notNull().default("application/json"),
		createdAt: text("created_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		evictedAt: text("evicted_at"),
		evictionReason: text("eviction_reason", {
			enum: ["expired", "count", "bytes", "conversation_deleted"],
		}),
	},
	(t) => [
		uniqueIndex("uniq_kernel_tool_results_object_key").on(t.objectKey),
		uniqueIndex("uniq_kernel_tool_results_source").on(
			t.organizationId,
			t.sourceKind,
			t.sourceId,
		),
		index("idx_kernel_tool_results_conversation_active").on(
			t.organizationId,
			t.conversationId,
			t.evictedAt,
			t.createdAt,
			t.id,
		),
		index("idx_kernel_tool_results_cleanup").on(t.evictedAt, t.expiresAt, t.id),
		index("idx_kernel_tool_results_digest").on(
			t.organizationId,
			t.conversationId,
			t.sha256,
		),
		foreignKey({
			name: "kernel_tool_results_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const kernelWakeQueue = pgTable(
	"kernel_wake_queue",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		parentConversationId: text("parent_conversation_id").notNull(),
		childRunId: text("child_run_id").notNull(),
		childStatus: text("child_status").notNull(),
		queuedAt: text("queued_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		ackedAt: text("acked_at"),
		wakeKind: text("wake_kind").notNull().default("child_completed"),
	},
	(t) => [
		index("idx_kernel_wake_queue_org_acked").on(
			t.organizationId,
			t.ackedAt,
			t.queuedAt,
		),
		index("idx_kernel_wake_queue_conversation").on(
			t.organizationId,
			t.parentConversationId,
			t.ackedAt,
		),
		foreignKey({
			name: "kernel_wake_queue_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const knowledgeEntries = pgTable(
	"knowledge_entries",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id"),
		domainId: text("domain_id"),
		title: text("title").notNull(),
		content: text("content").notNull(),
		entryType: text("entry_type")
			.$type<
				NonNullable<(typeof d1KnowledgeEntries.$inferSelect)["entryType"]>
			>()
			.notNull(),
		sourceFactIds: jsonb("source_fact_ids").$type<string[]>(),
		sourceCount: bigint("source_count", { mode: "number" })
			.notNull()
			.default(0),
		confidence: doublePrecision("confidence").notNull().default(0.8),
		revision: bigint("revision", { mode: "number" }).notNull().default(1),
		revisionReasoning: text("revision_reasoning"),
		supersedesId: text("supersedes_id"),
		visibility: text("visibility")
			.$type<
				NonNullable<(typeof d1KnowledgeEntries.$inferSelect)["visibility"]>
			>()
			.notNull()
			.default("private"),
		tags: jsonb("tags").$type<
			NonNullable<(typeof d1KnowledgeEntries.$inferSelect)["tags"]>
		>(),
		lastValidatedAt: text("last_validated_at"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_knowledge_entries_tedi").on(t.tediId),
		index("idx_knowledge_entries_domain").on(t.domainId),
		index("idx_knowledge_entries_type").on(t.entryType),
		index("idx_knowledge_entries_visibility").on(t.visibility),
		index("idx_knowledge_entries_org_domain").on(t.organizationId, t.domainId),
		index("idx_knowledge_entries_supersedes").on(t.supersedesId),
		foreignKey({
			name: "knowledge_entries_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "knowledge_entries_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "knowledge_entries_domain_id_memory_domains_id_fk",
			columns: [t.domainId],
			foreignColumns: [memoryDomains.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const learningFeedbackAttributions = pgTable(
	"learning_feedback_attributions",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id").notNull(),
		clientAttributionId: text("client_attribution_id").notNull(),
		feedbackEventId: text("feedback_event_id").notNull(),
		subjectKind: text("subject_kind", {
			enum: LEARNING_SUBJECT_KINDS,
		}).notNull(),
		subjectId: text("subject_id").notNull(),
		changeKind: text("change_kind", { enum: LEARNING_CHANGE_KINDS }).notNull(),
		rationale: text("rationale"),
		evidenceRefs: jsonb("evidence_refs").$type<string[]>().notNull(),
		metadata: jsonb("metadata").$type<Record<string, JsonValue>>(),
		occurredAt: text("occurred_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_learning_attr_org_client_event").on(
			t.organizationId,
			t.clientAttributionId,
			t.feedbackEventId,
		),
		index("idx_learning_attr_subject").on(
			t.organizationId,
			t.subjectKind,
			t.subjectId,
		),
		index("idx_learning_attr_event").on(t.feedbackEventId),
		foreignKey({
			name: "learning_feedback_attributions_organization_id_organizations_id",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "learning_feedback_attributions_feedback_event_id_learning_inter",
			columns: [t.feedbackEventId],
			foreignColumns: [learningInteractionEvents.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const learningFeedbackMeasurements = pgTable(
	"learning_feedback_measurements",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id").notNull(),
		clientMeasurementId: text("client_measurement_id").notNull(),
		attributionId: text("attribution_id").notNull(),
		windowKind: text("window_kind", {
			enum: LEARNING_MEASUREMENT_WINDOWS,
		}).notNull(),
		windowStart: text("window_start").notNull(),
		windowEnd: text("window_end").notNull(),
		opportunityCount: bigint("opportunity_count", { mode: "number" }).notNull(),
		recurrenceCount: bigint("recurrence_count", { mode: "number" }).notNull(),
		successCount: bigint("success_count", { mode: "number" })
			.notNull()
			.default(0),
		metadata: jsonb("metadata").$type<Record<string, JsonValue>>(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_learning_measure_org_client").on(
			t.organizationId,
			t.clientMeasurementId,
		),
		index("idx_learning_measure_attr_window").on(
			t.attributionId,
			t.windowKind,
			t.windowEnd,
		),
		foreignKey({
			name: "learning_feedback_measurements_organization_id_organizations_id",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "learning_feedback_measurements_attribution_id_learning_feedback",
			columns: [t.attributionId],
			foreignColumns: [learningFeedbackAttributions.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const learningImprovementProposals = pgTable(
	"learning_improvement_proposals",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id").notNull(),
		clientProposalId: text("client_proposal_id").notNull(),
		tediId: text("tedi_id"),
		scopeKind: text("scope_kind", { enum: LEARNING_SCOPE_KINDS }).notNull(),
		scopeId: text("scope_id").notNull(),
		issueKey: text("issue_key").notNull(),
		subjectKind: text("subject_kind", {
			enum: LEARNING_SUBJECT_KINDS,
		}).notNull(),
		subjectId: text("subject_id").notNull(),
		status: text("status", { enum: LEARNING_IMPROVEMENT_STATUSES })
			.notNull()
			.default("proposed"),
		promotionRoute: text("promotion_route", {
			enum: LEARNING_PROMOTION_ROUTES,
		}).notNull(),
		recommendation: text("recommendation").notNull(),
		evidenceEventIds: jsonb("evidence_event_ids").$type<string[]>().notNull(),
		attributionId: text("attribution_id"),
		baselineMeasurementId: text("baseline_measurement_id"),
		followupMeasurementId: text("followup_measurement_id"),
		evaluationNote: text("evaluation_note"),
		reviewReason: text("review_reason"),
		proposedByType: text("proposed_by_type", {
			enum: ["user", "tedi", "service", "api_key", "unknown"],
		}).notNull(),
		proposedById: text("proposed_by_id"),
		reviewedById: text("reviewed_by_id"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		reviewedAt: text("reviewed_at"),
	},
	(t) => [
		uniqueIndex("uniq_learning_proposal_org_client").on(
			t.organizationId,
			t.clientProposalId,
		),
		index("idx_learning_proposal_org_status_updated").on(
			t.organizationId,
			t.status,
			t.updatedAt,
		),
		index("idx_learning_proposal_tedi_issue").on(t.tediId, t.issueKey),
		index("idx_learning_proposal_subject").on(
			t.organizationId,
			t.subjectKind,
			t.subjectId,
		),
		foreignKey({
			name: "learning_improvement_proposals_organization_id_organizations_id",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "learning_improvement_proposals_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "learning_improvement_proposals_attribution_id_learning_feedback",
			columns: [t.attributionId],
			foreignColumns: [learningFeedbackAttributions.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "learning_improvement_proposals_baseline_measurement_id_learning",
			columns: [t.baselineMeasurementId],
			foreignColumns: [learningFeedbackMeasurements.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "learning_improvement_proposals_followup_measurement_id_learning",
			columns: [t.followupMeasurementId],
			foreignColumns: [learningFeedbackMeasurements.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const learningInteractionEvents = pgTable(
	"learning_interaction_events",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id").notNull(),
		actorType: text("actor_type", {
			enum: ["user", "tedi", "service", "api_key", "unknown"],
		}).notNull(),
		actorId: text("actor_id"),
		tediId: text("tedi_id"),
		clientEventId: text("client_event_id").notNull(),
		signalClass: text("signal_class", { enum: LEARNING_SIGNAL_CLASSES })
			.notNull()
			.default("quality"),
		eventKind: text("event_kind", {
			enum: LEARNING_INTERACTION_KINDS,
		}).notNull(),
		scopeKind: text("scope_kind", { enum: LEARNING_SCOPE_KINDS }).notNull(),
		scopeId: text("scope_id").notNull(),
		issueKey: text("issue_key"),
		surface: text("surface").notNull(),
		targetType: text("target_type"),
		targetId: text("target_id"),
		threadId: text("thread_id"),
		runId: text("run_id"),
		metadata: jsonb("metadata").$type<Record<string, JsonValue>>(),
		occurredAt: text("occurred_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_learning_event_org_client").on(
			t.organizationId,
			t.clientEventId,
		),
		index("idx_learning_event_org_occurred").on(t.organizationId, t.occurredAt),
		index("idx_learning_event_tedi_occurred").on(t.tediId, t.occurredAt),
		index("idx_learning_event_target_occurred").on(
			t.organizationId,
			t.scopeKind,
			t.scopeId,
			t.targetType,
			t.targetId,
			t.occurredAt,
		),
		index("idx_learning_event_issue").on(t.organizationId, t.issueKey),
		index("idx_learning_interaction_events_created").on(t.createdAt),
		index("idx_learning_event_surface_occurred").on(t.surface, t.occurredAt),
		index("idx_learning_event_surface_kind_occurred").on(
			t.organizationId,
			t.surface,
			t.eventKind,
			t.occurredAt,
		),
		index("idx_learning_event_scope_occurred").on(
			t.organizationId,
			t.scopeKind,
			t.scopeId,
			t.occurredAt,
		),
		index("idx_learning_event_scope_surface_occurred").on(
			t.organizationId,
			t.scopeKind,
			t.scopeId,
			t.surface,
			t.occurredAt,
		),
		foreignKey({
			name: "learning_interaction_events_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "learning_interaction_events_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		index("idx_learning_event_corrections")
			.on(t.organizationId, t.scopeKind, t.scopeId, t.actorId)
			.where(sql`(event_kind = 'undone'::text)`),
		index("idx_learning_event_decision_choice").on(
			t.surface,
			sql`(metadata #>> '{decisionChoice}'::text[])`,
			t.scopeKind,
			t.occurredAt,
		),
		index("idx_learning_event_decision_history_personal")
			.on(t.organizationId, t.scopeId, t.occurredAt)
			.where(
				sql`((scope_kind = 'personal'::text) AND (surface = ANY (ARRAY['decision_capture'::text, 'agent_session_import'::text, 'activity_feed'::text, 'focus_feed'::text, 'decision_deck'::text, 'decision_deck_action'::text, 'work_outcome'::text, 'outbound_outcome'::text, 'work_fix'::text, 'decision_learning'::text, 'decision_edit_preference'::text, 'card_context'::text])) AND ((surface <> 'focus_feed'::text) OR (event_kind <> 'delivered'::text)))`,
			),
		index("idx_learning_event_decision_history_shared")
			.on(t.organizationId, t.occurredAt)
			.where(
				sql`((scope_kind <> 'personal'::text) AND (surface = ANY (ARRAY['decision_capture'::text, 'agent_session_import'::text, 'activity_feed'::text, 'focus_feed'::text, 'decision_deck'::text, 'decision_deck_action'::text, 'work_outcome'::text, 'outbound_outcome'::text, 'work_fix'::text, 'decision_learning'::text, 'decision_edit_preference'::text, 'card_context'::text])) AND ((surface <> 'focus_feed'::text) OR (event_kind <> 'delivered'::text)))`,
			),
		index("idx_learning_event_filing_owner_occurred").on(
			t.organizationId,
			sql`(metadata #>> '{ledgerOwnerId}'::text[])`,
			t.surface,
			t.occurredAt,
			t.id,
		),
		index("idx_learning_event_pending_filing")
			.on(t.organizationId, t.issueKey, t.occurredAt)
			.where(sql`((metadata #> '{pending}'::text[]) = 'true'::jsonb)`),
		index("idx_learning_event_shared_occurred")
			.on(t.organizationId, t.occurredAt)
			.where(sql`(scope_kind <> 'personal'::text)`),
	],
);
export const learningInteractionOrgSummaries = pgTable(
	"learning_interaction_org_summaries",
	{
		organizationId: text("organization_id").primaryKey(),
		eventCount: bigint("event_count", { mode: "number" }).notNull(),
		qualityCount: bigint("quality_count", { mode: "number" }).notNull(),
		governanceCount: bigint("governance_count", { mode: "number" }).notNull(),
		lifecycleCount: bigint("lifecycle_count", { mode: "number" }).notNull(),
		personalCount: bigint("personal_count", { mode: "number" }).notNull(),
	},
	(t) => [
		foreignKey({
			name: "learning_interaction_org_summaries_organization_id_organization",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const machineDevices = pgTable(
	"machine_devices",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		name: text("name").notNull(),
		nameKey: text("name_key").notNull(),
		keyHash: text("key_hash").notNull(),
		ownerAccount: text("owner_account").notNull(),
		linkedByUserId: text("linked_by_user_id").notNull(),
		linkedByName: text("linked_by_name"),
		linkedAt: text("linked_at").notNull(),
		lastSeenAt: text("last_seen_at"),
		revokedAt: text("revoked_at"),
		revokedByUserId: text("revoked_by_user_id"),
	},
	(t) => [
		uniqueIndex("uq_machine_devices_active_name")
			.on(t.orgId, t.nameKey)
			.where(sql`${t.revokedAt} IS NULL`),
		index("idx_machine_devices_org").on(t.orgId, t.linkedAt),
		foreignKey({
			name: "machine_devices_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check(
			"chk_machine_devices_strings",
			sql`length(${t.name}) BETWEEN 1 AND 100 AND length(${t.keyHash}) = 64 AND (${t.linkedByName} IS NULL OR length(${t.linkedByName}) <= 200)`,
		),
	],
);
export const machineProviderProbeAuthorizations = pgTable(
	"machine_provider_probe_authorizations",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		principalId: text("principal_id").notNull(),
		sessionId: text("session_id").notNull(),
		clientRecordId: text("client_record_id").notNull(),
		clientId: text("client_id").notNull(),
		mcpServerId: text("mcp_server_id").notNull(),
		profileId: text("profile_id").notNull(),
		profileDigest: text("profile_digest").notNull(),
		argsDigest: text("args_digest").notNull(),
		expiresAt: text("expires_at").notNull(),
	},
	(t) => [
		foreignKey({
			name: "machine_provider_probe_authorizations_organization_id_organizat",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const machineProviderProbeResults = pgTable(
	"machine_provider_probe_results",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		principalId: text("principal_id").notNull(),
		sessionId: text("session_id").notNull(),
		clientRecordId: text("client_record_id").notNull(),
		clientId: text("client_id").notNull(),
		mcpServerId: text("mcp_server_id").notNull(),
		profileId: text("profile_id").notNull(),
		profileDigest: text("profile_digest").notNull(),
		argsDigest: text("args_digest").notNull(),
		accountRevisionDigest: text("account_revision_digest").notNull(),
		expiresAt: text("expires_at").notNull(),
	},
	(t) => [
		index("machine_provider_probe_results_org_idx").on(
			t.organizationId,
			t.expiresAt,
		),
		foreignKey({
			name: "machine_provider_probe_results_organization_id_organizations_id",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const machineToolCalls = pgTable(
	"machine_tool_calls",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		machineName: text("machine_name").notNull(),
		tool: text("tool").$type<StoredMachineToolName>().notNull(),
		input: text("input").notNull(),
		requestedByType: text("requested_by_type")
			.$type<MachineToolCallRequesterType>()
			.notNull(),
		requestedById: text("requested_by_id").notNull(),
		status: text("status")
			.$type<MachineToolCallStatus>()
			.notNull()
			.default("pending"),
		result: text("result"),
		error: text("error"),
		claimedByReporterId: text("claimed_by_reporter_id"),
		createdAt: text("created_at").notNull(),
		claimedAt: text("claimed_at"),
		finishedAt: text("finished_at"),
		expiresAt: text("expires_at").notNull(),
	},
	(t) => [
		index("idx_machine_tool_calls_machine_status").on(
			t.orgId,
			t.machineName,
			t.status,
			t.createdAt,
		),
		foreignKey({
			name: "machine_tool_calls_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check(
			"chk_machine_tool_calls_bounds",
			sql`((length(input) <= 220000) AND ((result IS NULL) OR (length(result) <= 20000)) AND ((error IS NULL) OR (length(error) <= 1000)))`,
		),
	],
);
export const machineToolGrants = pgTable(
	"machine_tool_grants",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		machineName: text("machine_name").notNull(),
		granteeType: text("grantee_type")
			.$type<MachineToolCallRequesterType>()
			.notNull(),
		granteeId: text("grantee_id").notNull(),
		tool: text("tool")
			.$type<(typeof MACHINE_STORED_GRANT_TOOL_VALUES)[number]>()
			.notNull(),
		command: text("command"),
		assignmentId: text("assignment_id"),
		profileRevision: text("profile_revision"),
		folder: text("folder"),
		grantedBy: text("granted_by").notNull(),
		createdAt: text("created_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		revokedAt: text("revoked_at"),
		revokedBy: text("revoked_by"),
	},
	(t) => [
		index("idx_machine_tool_grants_grantee").on(
			t.orgId,
			t.granteeType,
			t.granteeId,
			t.expiresAt,
		),
		index("idx_machine_tool_grants_org_expires").on(t.orgId, t.expiresAt),
		foreignKey({
			name: "machine_tool_grants_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check(
			"chk_machine_tool_grants_bounds",
			sql`(${t.command} IS NULL OR length(${t.command}) <= 500) AND (${t.folder} IS NULL OR length(${t.folder}) <= 40)`,
		),
	],
);
export const machineToolPolls = pgTable(
	"machine_tool_polls",
	{
		orgId: text("org_id").notNull(),
		machineName: text("machine_name").notNull(),
		lastPolledAt: text("last_polled_at").notNull(),
		connectionEpoch: bigint("connection_epoch", { mode: "number" })
			.notNull()
			.default(0),
	},
	(t) => [
		primaryKey({ columns: [t.orgId, t.machineName] }),
		foreignKey({
			name: "machine_tool_polls_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const mcpConsentGrants = pgTable(
	"mcp_consent_grants",
	{
		descopeUserId: text("descope_user_id").notNull(),
		mcpServerId: text("mcp_server_id").notNull(),
		clientId: text("client_id").notNull(),
		revision: text("revision").notNull(),
		appId: text("app_id").notNull(),
		clientName: text("client_name"),
		device: text("device"),
		selectedTenantIds: jsonb("selected_tenant_ids").$type<string[]>().notNull(),
		approvedScopes: jsonb("approved_scopes").$type<string[]>().notNull(),
		selectedTools: jsonb("selected_tools").$type<string[]>(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		lastUsedAt: text("last_used_at"),
	},
	(t) => [
		primaryKey({
			columns: [t.descopeUserId, t.mcpServerId, t.clientId, t.revision],
		}),
	],
);
export const mcpConsentPending = pgTable(
	"mcp_consent_pending",
	{
		descopeUserId: text("descope_user_id").notNull(),
		mcpServerId: text("mcp_server_id").notNull(),
		clientId: text("client_id").notNull(),
		appId: text("app_id").notNull(),
		clientName: text("client_name"),
		device: text("device"),
		revision: text("revision").notNull(),
		expectedActiveRevision: text("expected_active_revision"),
		selectedTenantIds: jsonb("selected_tenant_ids").$type<string[]>().notNull(),
		approvedScopes: jsonb("approved_scopes").$type<string[]>().notNull(),
		selectedTools: jsonb("selected_tools").$type<string[]>(),
		expiresAt: text("expires_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		primaryKey({
			columns: [t.descopeUserId, t.mcpServerId, t.clientId, t.revision],
		}),
	],
);
export const mcpConsentSelections = pgTable(
	"mcp_consent_selections",
	{
		descopeUserId: text("descope_user_id").notNull(),
		mcpServerId: text("mcp_server_id").notNull(),
		clientId: text("client_id").notNull(),
		appId: text("app_id").notNull(),
		clientName: text("client_name"),
		device: text("device"),
		revision: text("revision").notNull(),
		status: text("status", { enum: ["active", "revoked"] }).notNull(),
		selectedTenantIds: jsonb("selected_tenant_ids").$type<string[]>().notNull(),
		approvedScopes: jsonb("approved_scopes").$type<string[]>().notNull(),
		selectedTools: jsonb("selected_tools").$type<string[]>(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		primaryKey({
			columns: [t.descopeUserId, t.mcpServerId, t.clientId],
		}),
	],
);
export const mcpEventSubscriptions = pgTable(
	"mcp_event_subscriptions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		ownerSubject: text("owner_subject").notNull(),
		mcpUrl: text("mcp_url").notNull(),
		eventName: text("event_name").notNull(),
		arguments: jsonb("arguments")
			.$type<
				NonNullable<(typeof d1McpEventSubscriptions.$inferSelect)["arguments"]>
			>()
			.notNull(),
		callbackUrl: text("callback_url").notNull(),
		sealedCredential: text("sealed_credential").notNull(),
		cursor: text("cursor").notNull(),
		status: text("status")
			.$type<
				NonNullable<(typeof d1McpEventSubscriptions.$inferSelect)["status"]>
			>()
			.notNull()
			.default("active"),
		consecutiveFailures: bigint("consecutive_failures", { mode: "number" })
			.notNull()
			.default(0),
		nextAttemptAt: text("next_attempt_at").notNull(),
		claimToken: text("claim_token"),
		rateWindowStartedAt: text("rate_window_started_at"),
		rateWindowCount: bigint("rate_window_count", { mode: "number" })
			.notNull()
			.default(0),
		lastDeliveredAt: text("last_delivered_at"),
		lastStatus: bigint("last_status", { mode: "number" }),
		expiresAt: text("expires_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_mcp_event_subscriptions_due").on(t.status, t.nextAttemptAt),
		index("idx_mcp_event_subscriptions_org_owner").on(
			t.organizationId,
			t.ownerSubject,
		),
	],
);
export const mcpInboundClientAttempts = pgTable(
	"mcp_inbound_client_attempts",
	{
		organizationId: text("organization_id").notNull(),
		mcpServerId: text("mcp_server_id").notNull(),
		clientId: text("client_id").notNull(),
		clientName: text("client_name"),
		lastStage: text("last_stage", { enum: ["consent", "grant"] }).notNull(),
		lastMode: text("last_mode", {
			enum: ["none", "audit", "enforce", "invalid"],
		}).notNull(),
		lastListed: boolean("last_listed").notNull(),
		lastAllowed: boolean("last_allowed").notNull(),
		attemptCount: bigint("attempt_count", { mode: "number" })
			.notNull()
			.default(1),
		deniedCount: bigint("denied_count", { mode: "number" })
			.notNull()
			.default(0),
		firstSeenAt: text("first_seen_at").notNull(),
		lastSeenAt: text("last_seen_at").notNull(),
	},
	(t) => [
		primaryKey({
			columns: [t.organizationId, t.mcpServerId, t.clientId],
		}),
		index("mcp_inbound_client_attempts_org_seen_idx").on(
			t.organizationId,
			t.lastSeenAt,
		),
	],
);
export const mcpPaymentAccounts = pgTable(
	"mcp_payment_accounts",
	{
		id: text("id").primaryKey().default(sql.raw("gen_random_uuid()::text")),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id"),
		appSlug: text("app_slug"),
		label: text("label").notNull(),
		network: text("network").notNull().default("solana-devnet"),
		asset: text("asset").notNull().default("USDC"),
		publicAddress: text("public_address").notNull(),
		status: text("status")
			.$type<McpPaymentAccountStatus>()
			.notNull()
			.default("active"),
		custodyMode: text("custody_mode")
			.$type<McpPaymentCustodyMode>()
			.notNull()
			.default("mock"),
		signerProvider: text("signer_provider")
			.$type<McpPaymentSignerProvider>()
			.notNull()
			.default("mock"),
		metadata: jsonb("metadata").$type<Record<string, JsonValue>>(),
		createdBy: text("created_by"),
		updatedBy: text("updated_by"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_mcp_payment_account_target").on(
			t.organizationId,
			t.tediId,
			t.appSlug,
			t.network,
			t.asset,
			t.publicAddress,
		),
		index("idx_mcp_payment_account_tedi").on(t.tediId),
		index("idx_mcp_payment_account_app").on(t.appSlug),
		index("idx_mcp_payment_account_status").on(t.status),
		foreignKey({
			name: "mcp_payment_accounts_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "mcp_payment_accounts_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const mcpPaymentEvents = pgTable(
	"mcp_payment_events",
	{
		id: text("id").primaryKey(),
		requirementId: text("requirement_id").notNull(),
		eventType: text("event_type").$type<McpPaymentEventType>().notNull(),
		status: text("status").$type<McpPaymentStatus>().notNull(),
		protocol: text("protocol").notNull().default("x402"),
		mode: text("mode").notNull().default("mock"),
		network: text("network").notNull(),
		asset: text("asset"),
		currency: text("currency"),
		amount: text("amount").notNull(),
		recipient: text("recipient").notNull(),
		resource: text("resource"),
		appId: text("app_id"),
		appSlug: text("app_slug").notNull(),
		organizationId: text("organization_id"),
		toolRowId: text("tool_row_id"),
		toolId: text("tool_id").notNull(),
		tediId: text("tedi_id"),
		userId: text("user_id"),
		clientId: text("client_id"),
		authType: text("auth_type"),
		traceId: text("trace_id"),
		toolArgsHash: text("tool_args_hash"),
		settled: boolean("settled").notNull().default(false),
		requirements: jsonb("requirements").$type<Record<string, JsonValue>>(),
		paymentProof: jsonb("payment_proof").$type<Record<string, JsonValue>>(),
		paymentResponse:
			jsonb("payment_response").$type<Record<string, JsonValue>>(),
		budgetPolicy: jsonb("budget_policy").$type<Record<string, JsonValue>>(),
		budgetDecision: jsonb("budget_decision").$type<Record<string, JsonValue>>(),
		decisionRationale: text("decision_rationale"),
		auditEventId: text("audit_event_id"),
		rationaleRecordId: text("rationale_record_id"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_mcp_payment_requirement").on(t.requirementId),
		index("idx_mcp_payment_app").on(t.appId),
		index("idx_mcp_payment_org").on(t.organizationId),
		index("idx_mcp_payment_tedi").on(t.tediId),
		index("idx_mcp_payment_tool").on(t.appSlug, t.toolId),
		index("idx_mcp_payment_status").on(t.status),
		index("idx_mcp_payment_created").on(t.createdAt),
		index("idx_mcp_payment_rationale").on(t.rationaleRecordId),
		foreignKey({
			name: "mcp_payment_events_app_id_apps_id_fk",
			columns: [t.appId],
			foreignColumns: [apps.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "mcp_payment_events_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "mcp_payment_events_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const mcpPaymentPolicies = pgTable(
	"mcp_payment_policies",
	{
		id: text("id").primaryKey().default(sql.raw("gen_random_uuid()::text")),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id"),
		appSlug: text("app_slug"),
		toolId: text("tool_id"),
		currency: text("currency").notNull().default("USDC"),
		network: text("network").notNull().default("solana-devnet"),
		enabled: boolean("enabled").notNull().default(true),
		maxAmount: text("max_amount").notNull(),
		maxTransactionAmount: text("max_transaction_amount"),
		allowedRecipients: jsonb("allowed_recipients").$type<string[]>(),
		allowedTools: jsonb("allowed_tools").$type<string[]>(),
		windowSeconds: bigint("window_seconds", { mode: "number" })
			.notNull()
			.default(86400),
		mode: text("mode")
			.$type<McpPaymentPolicyMode>()
			.notNull()
			.default("enforce"),
		createdBy: text("created_by"),
		updatedBy: text("updated_by"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_mcp_payment_policy_target").on(
			t.organizationId,
			t.tediId,
			t.appSlug,
			t.toolId,
			t.currency,
			t.network,
		),
		index("idx_mcp_payment_policy_tedi").on(t.tediId),
		index("idx_mcp_payment_policy_tool").on(t.appSlug, t.toolId),
		index("idx_mcp_payment_policy_enabled").on(t.enabled),
		foreignKey({
			name: "mcp_payment_policies_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "mcp_payment_policies_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const mcpPaymentReservations = pgTable(
	"mcp_payment_reservations",
	{
		id: text("id").primaryKey().default(sql.raw("gen_random_uuid()::text")),
		requirementId: text("requirement_id").notNull(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id"),
		appSlug: text("app_slug").notNull(),
		toolId: text("tool_id").notNull(),
		accountId: text("account_id"),
		policyId: text("policy_id"),
		status: text("status")
			.$type<McpPaymentReservationStatus>()
			.notNull()
			.default("reserved"),
		protocol: text("protocol").notNull().default("x402"),
		mode: text("mode").notNull().default("mock"),
		network: text("network").notNull(),
		asset: text("asset"),
		currency: text("currency"),
		amount: text("amount").notNull(),
		recipient: text("recipient").notNull(),
		resource: text("resource"),
		expiresAt: text("expires_at").notNull(),
		settledEventId: text("settled_event_id"),
		metadata: jsonb("metadata").$type<Record<string, JsonValue>>(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_mcp_payment_reservation_requirement").on(t.requirementId),
		index("idx_mcp_payment_reservation_org").on(t.organizationId),
		index("idx_mcp_payment_reservation_tedi").on(t.tediId),
		index("idx_mcp_payment_reservation_tool").on(t.appSlug, t.toolId),
		index("idx_mcp_payment_reservation_status").on(t.status),
		index("idx_mcp_payment_reservation_expires").on(t.expiresAt),
		foreignKey({
			name: "mcp_payment_reservations_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "mcp_payment_reservations_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "mcp_payment_reservations_account_id_mcp_payment_accounts_id_fk",
			columns: [t.accountId],
			foreignColumns: [mcpPaymentAccounts.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "mcp_payment_reservations_policy_id_mcp_payment_policies_id_fk",
			columns: [t.policyId],
			foreignColumns: [mcpPaymentPolicies.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const mcpTasks = pgTable(
	"mcp_tasks",
	{
		id: text("id").primaryKey(),
		taskId: text("task_id").notNull().unique(),
		orgId: text("org_id").notNull(),
		subjectUserId: text("subject_user_id"),
		appId: text("app_id").notNull(),
		toolId: text("tool_id"),
		toolName: text("tool_name").notNull(),
		requestId: text("request_id"),
		method: text("method").notNull().default("tools/call"),
		status: text("status")
			.$type<NonNullable<(typeof d1McpTasks.$inferSelect)["status"]>>()
			.notNull()
			.default("working"),
		ttlMs: bigint("ttl_ms", { mode: "number" }),
		pollIntervalMs: bigint("poll_interval_ms", { mode: "number" }),
		inputRequests:
			jsonb("input_requests").$type<
				NonNullable<(typeof d1McpTasks.$inferSelect)["inputRequests"]>
			>(),
		inputResponses:
			jsonb("input_responses").$type<
				NonNullable<(typeof d1McpTasks.$inferSelect)["inputResponses"]>
			>(),
		result:
			jsonb("result").$type<
				NonNullable<(typeof d1McpTasks.$inferSelect)["result"]>
			>(),
		error:
			jsonb("error").$type<
				NonNullable<(typeof d1McpTasks.$inferSelect)["error"]>
			>(),
		workflowId: text("workflow_id"),
		cancelRequestedAt: text("cancel_requested_at"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		expiresAt: text("expires_at"),
	},
	(t) => [
		index("idx_mcp_tasks_task_id").on(t.taskId),
		index("idx_mcp_tasks_org_app_status").on(t.orgId, t.appId, t.status),
		index("idx_mcp_tasks_org_subject_user").on(t.orgId, t.subjectUserId),
		index("idx_mcp_tasks_expires_at").on(t.expiresAt),
		index("idx_mcp_tasks_workflow_id").on(t.workflowId),
	],
);
export const mcpToolApprovalGrants = pgTable(
	"mcp_tool_approval_grants",
	{
		id: text("id").primaryKey().default(sql.raw("gen_random_uuid()::text")),
		organizationId: text("organization_id").notNull(),
		subjectId: text("subject_id").notNull(),
		toolId: text("tool_id").notNull(),
		grantKind: text("grant_kind", { enum: ["once", "always"] }).notNull(),
		consumedAt: text("consumed_at"),
		expiresAt: text("expires_at"),
		reason: text("reason"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_mcp_tool_approval_grants_lookup").on(
			t.organizationId,
			t.subjectId,
			t.toolId,
		),
		index("idx_mcp_tool_approval_grants_expiry").on(t.expiresAt),
		foreignKey({
			name: "mcp_tool_approval_grants_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const skillToolConsents = pgTable(
	"skill_tool_consents",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		skillId: text("skill_id").notNull(),
		skillRevision: bigint("skill_revision", { mode: "number" }).notNull(),
		tediId: text("tedi_id").notNull(),
		workflowSha256: text("workflow_sha256").notNull(),
		appSlug: text("app_slug").notNull(),
		toolId: text("tool_id").notNull(),
		namespace: text("namespace").notNull(),
		method: text("method").notNull(),
		mountDigest: text("mount_digest").notNull(),
		accountRevisionDigest: text("account_revision_digest").notNull(),
		consentedBy: text("consented_by").notNull(),
		consentedAt: text("consented_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		revokedAt: text("revoked_at"),
	},
	(t) => [
		index("idx_skill_tool_consents_scope").on(
			t.organizationId,
			t.skillId,
			t.tediId,
			t.appSlug,
			t.toolId,
		),
		foreignKey({
			name: "skill_tool_consents_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		}).onDelete("cascade"),
		foreignKey({
			name: "skill_tool_consents_skill_id_skill_entries_id_fk",
			columns: [t.skillId],
			foreignColumns: [skillEntries.id],
		}).onDelete("cascade"),
	],
);
export const memoryDomains = pgTable(
	"memory_domains",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		name: text("name").notNull(),
		parentId: text("parent_id"),
		description: text("description"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_domain_org_name").on(t.organizationId, t.name),
		index("idx_memory_domains_parent").on(t.parentId),
		foreignKey({
			name: "memory_domains_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const memoryEdgeOrgCounts = pgTable(
	"memory_edge_org_counts",
	{
		organizationId: text("organization_id").primaryKey(),
		total: bigint("total", { mode: "number" }).notNull().default(0),
	},
	(t) => [
		foreignKey({
			name: "memory_edge_org_counts_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const memoryEdges = pgTable(
	"memory_edges",
	{
		id: text("id").primaryKey(),
		sourceFactId: text("source_fact_id").notNull(),
		targetFactId: text("target_fact_id").notNull(),
		relationType: text("relation_type", {
			enum: [
				"caused_by",
				"contradicts",
				"supersedes",
				"applies_to",
				"learned_from",
				"requires",
				"related_to",
				"promoted_from",
			],
		}).notNull(),
		strength: doublePrecision("strength").notNull().default(0.5),
		context: text("context"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_edge").on(t.sourceFactId, t.targetFactId, t.relationType),
		index("idx_memory_edges_target").on(t.targetFactId),
		index("idx_memory_edges_type").on(t.relationType),
		foreignKey({
			name: "memory_edges_source_fact_id_memory_facts_id_fk",
			columns: [t.sourceFactId],
			foreignColumns: [memoryFacts.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_edges_target_fact_id_memory_facts_id_fk",
			columns: [t.targetFactId],
			foreignColumns: [memoryFacts.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		index("memory_edges_projection_recent").on(
			t.createdAt.desc().nullsFirst(),
			t.id.desc().nullsFirst(),
		),
	],
);
export const memoryFactCitations = pgTable(
	"memory_fact_citations",
	{
		organizationId: text("organization_id").notNull(),
		citedFactId: text("cited_fact_id").notNull(),
		consolidatedFactId: text("consolidated_fact_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		primaryKey({ columns: [t.consolidatedFactId, t.citedFactId] }),
		index("idx_memory_fact_citations_org_cited").on(
			t.organizationId,
			t.citedFactId,
		),
		foreignKey({
			name: "memory_fact_citations_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_fact_citations_consolidated_fact_id_memory_facts_id_fk",
			columns: [t.consolidatedFactId],
			foreignColumns: [memoryFacts.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const memoryFactOrgCounts = pgTable(
	"memory_fact_org_counts",
	{
		organizationId: text("organization_id").primaryKey(),
		total: bigint("total", { mode: "number" }).notNull().default(0),
	},
	(t) => [
		foreignKey({
			name: "memory_fact_org_counts_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const memoryFacts = pgTable(
	"memory_facts",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id"),
		domainId: text("domain_id"),
		content: text("content").notNull(),
		summary: text("summary"),
		factType: text("fact_type", { enum: MEMORY_FACT_TYPES }).notNull(),
		confidence: doublePrecision("confidence").notNull().default(0.8),
		validFrom: text("valid_from").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		validTo: text("valid_to"),
		status: text("status", { enum: ["probation", "active"] }).default("active"),
		source: text("source"),
		sourceSessionId: text("source_session_id"),
		sourceUrl: text("source_url"),
		sourceHash: text("source_hash"),
		embeddingId: text("embedding_id"),
		topicKey: text("topic_key"),
		memoryScope: text("memory_scope", { enum: MEMORY_SCOPES }).default("tedi"),
		usePolicy: text("use_policy", { enum: MEMORY_USE_POLICIES }).default(
			"can_use_as_evidence",
		),
		reviewStatus: text("review_status", {
			enum: MEMORY_REVIEW_STATUSES,
		}).default("pending"),
		metadata: jsonb("metadata").$type<Record<string, JsonValue>>(),
		priority: text("priority", { enum: FACT_PRIORITIES }).default("active"),
		visibility: text("visibility", { enum: FACT_VISIBILITIES }).default(
			"private",
		),
		promotedFrom: text("promoted_from"),
		promotedAt: text("promoted_at"),
		lastVerifiedAt: text("last_verified_at"),
		lastAccessedAt: text("last_accessed_at"),
		accessCount: bigint("access_count", { mode: "number" })
			.notNull()
			.default(0),
		usageCount: bigint("usage_count", { mode: "number" }).notNull().default(0),
		archivedAt: text("archived_at"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_memory_facts_priority_rank").on(
			t.organizationId,
			t.priority,
			t.archivedAt,
			t.confidence,
			t.lastAccessedAt,
		),
		index("idx_memory_facts_domain").on(t.domainId),
		index("idx_memory_facts_type").on(t.factType),
		index("idx_memory_facts_source").on(t.source),
		index("idx_memory_facts_org_source_id").on(
			t.organizationId,
			t.source,
			t.id,
		),
		index("idx_memory_facts_org_type_rank").on(
			t.organizationId,
			t.factType,
			t.archivedAt,
			t.validTo,
			t.confidence,
			t.lastAccessedAt,
			t.createdAt,
		),
		index("idx_memory_facts_org_live_rank").on(
			t.organizationId,
			t.archivedAt,
			t.validTo,
			t.confidence,
			t.lastAccessedAt,
			t.createdAt,
		),
		index("idx_memory_facts_org_recall_time")
			.on(
				t.organizationId,
				sql`(coalesce(${t.validFrom}, ${t.createdAt}) COLLATE "C")`,
			)
			.where(sql`${t.archivedAt} IS NULL`),
		index("idx_memory_facts_org_recall_until")
			.on(t.organizationId, sql`(${t.validTo} COLLATE "C")`)
			.where(sql`${t.archivedAt} IS NULL AND ${t.validTo} IS NOT NULL`),
		index("idx_memory_facts_status").on(t.status),
		index("idx_memory_facts_org_domain_live").on(
			t.organizationId,
			t.domainId,
			t.archivedAt,
			t.validTo,
			t.createdAt,
		),
		index("idx_memory_facts_topic_key").on(t.organizationId, t.topicKey),
		index("idx_memory_facts_org_source_hash")
			.on(t.organizationId, t.sourceHash)
			.where(sql`${t.sourceHash} IS NOT NULL`),
		index("idx_memory_facts_flywheel_created").on(
			t.organizationId,
			t.tediId,
			t.createdAt,
		),
		index("idx_memory_facts_flywheel_accessed").on(
			t.organizationId,
			t.lastAccessedAt,
		),
		index("idx_memory_facts_flywheel_updated").on(
			t.organizationId,
			t.updatedAt,
		),
		index("idx_memory_facts_visibility_policy_updated").on(
			t.organizationId,
			t.visibility,
			t.reviewStatus,
			t.usePolicy,
			t.updatedAt,
		),
		index("memory_facts_tedi_domain_idx").on(t.tediId, t.domainId),
		index("idx_memory_facts_org_domain_live_created")
			.on(t.organizationId, t.domainId, t.createdAt)
			.where(sql`${t.archivedAt} IS NULL AND ${t.validTo} IS NULL`),
		index("idx_memory_facts_org_live_topic_prefix")
			.on(t.organizationId, sql`${t.topicKey} COLLATE "C"`)
			.where(
				sql`${t.topicKey} IS NOT NULL AND ${t.archivedAt} IS NULL AND ${t.validTo} IS NULL`,
			),
		foreignKey({
			name: "memory_facts_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_facts_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_facts_domain_id_memory_domains_id_fk",
			columns: [t.domainId],
			foreignColumns: [memoryDomains.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		index("idx_memory_facts_recall_content_gin").using(
			"gin",
			sql`to_tsvector('simple', coalesce(${t.summary}, '') || E'\\n' || ${t.content})`,
		),
	],
);
export const modelsDevModels = pgTable(
	"models_dev_models",
	{
		version: bigint("version", { mode: "number" }).notNull(),
		provider: text("provider").notNull(),
		modelId: text("model_id").notNull(),
		name: text("name").notNull(),
		contextTokens: bigint("context_tokens", { mode: "number" }),
		outputTokens: bigint("output_tokens", { mode: "number" }),
		imageInput: boolean("image_input").notNull().default(false),
		reasoning: boolean("reasoning").notNull().default(false),
		toolCall: boolean("tool_call"),
		fileInput: boolean("file_input"),
		reasoningEfforts: text("reasoning_efforts"),
		inputMicrousdPerMillion: bigint("input_microusd_per_million", {
			mode: "number",
		}),
		outputMicrousdPerMillion: bigint("output_microusd_per_million", {
			mode: "number",
		}),
		cacheReadMicrousdPerMillion: bigint("cache_read_microusd_per_million", {
			mode: "number",
		}),
		cacheWriteMicrousdPerMillion: bigint("cache_write_microusd_per_million", {
			mode: "number",
		}),
	},
	(t) => [
		primaryKey({ columns: [t.version, t.provider, t.modelId] }),
		index("idx_models_dev_models_provider").on(t.version, t.provider),
	],
);
export const modelsDevSnapshots = pgTable(
	"models_dev_snapshots",
	{
		version: bigint("version", { mode: "number" }).primaryKey(),
		fetchedAt: text("fetched_at").notNull(),
		sourceDigest: text("source_digest").notNull(),
		modelCount: bigint("model_count", { mode: "number" }).notNull(),
	},
	(t) => [],
);
export const opsAlertState = pgTable(
	"ops_alert_state",
	{
		conditionKey: text("condition_key").primaryKey(),
		severity: text("severity").notNull(),
		metricBucket: text("metric_bucket").notNull().default("0"),
		detail: text("detail").notNull().default(""),
		status: text("status")
			.$type<NonNullable<(typeof d1OpsAlertState.$inferSelect)["status"]>>()
			.notNull()
			.default("open"),
		firstSeenAt: text("first_seen_at").notNull(),
		lastSeenAt: text("last_seen_at").notNull(),
		lastNotifiedAt: text("last_notified_at"),
		notifyCount: bigint("notify_count", { mode: "number" })
			.notNull()
			.default(0),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [index("idx_ops_alert_state_status").on(t.status)],
);
export const orgCapabilities = pgTable(
	"org_capabilities",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		parentId: text("parent_id"),
		name: text("name").notNull(),
		slug: text("slug").notNull(),
		description: text("description"),
		valueStream: text("value_stream"),
		paceLayer: text("pace_layer")
			.$type<
				NonNullable<(typeof d1OrgCapabilities.$inferSelect)["paceLayer"]>
			>()
			.notNull(),
		maturityScore: doublePrecision("maturity_score"),
		status: text("status")
			.$type<NonNullable<(typeof d1OrgCapabilities.$inferSelect)["status"]>>()
			.notNull()
			.default("active"),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at"),
		archivedAt: text("archived_at"),
	},
	(t) => [
		index("idx_org_capabilities_parent").on(t.parentId),
		index("idx_org_capabilities_org_status").on(t.organizationId, t.status),
		uniqueIndex("uniq_org_capabilities_org_slug").on(t.organizationId, t.slug),
		foreignKey({
			name: "org_capabilities_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "org_capabilities_parent_id_org_capabilities_id_fk",
			columns: [t.parentId],
			foreignColumns: [t.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const organizationMembers = pgTable(
	"organization_members",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		userId: text("user_id"),
		descopeUserId: text("descope_user_id").notNull(),
		email: text("email").notNull(),
		name: text("name"),
		avatarUrl: text("avatar_url"),
		kind: text("kind", { enum: ["human", "external_agent", "browser_agent"] })
			.notNull()
			.default("human"),
		representedUserId: text("represented_user_id"),
		role: text("role", { enum: ["owner", "admin", "member", "viewer"] })
			.notNull()
			.default("member"),
		customPermissions:
			jsonb("custom_permissions").$type<OrganizationPermission[]>(),
		status: text("status", {
			enum: ["active", "invited", "deactivated"],
		}).default("active"),
		invitedAt: text("invited_at"),
		inviteAcceptedAt: text("invite_accepted_at"),
		invitedBy: text("invited_by"),
		lastActiveAt: text("last_active_at"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_org_member").on(t.organizationId, t.descopeUserId),
		uniqueIndex("uniq_org_member_user")
			.on(t.organizationId, t.userId)
			.where(sql`${t.userId} IS NOT NULL`),
		index("idx_org_members_canonical_user").on(t.userId),
		index("idx_org_members_user").on(t.descopeUserId),
		index("idx_org_members_email").on(t.email),
		index("idx_org_members_status").on(t.status),
		index("idx_org_members_role").on(t.role),
		foreignKey({
			name: "organization_members_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const organizationPurposeCharters = pgTable(
	"organization_purpose_charters",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		version: bigint("version", { mode: "number" }).notNull(),
		status: text("status", { enum: ["active", "superseded"] })
			.notNull()
			.default("active"),
		purpose: text("purpose").notNull(),
		principles: jsonb("principles").$type<string[]>().notNull().default([]),
		strategicTheses: jsonb("strategic_theses")
			.$type<string[]>()
			.notNull()
			.default([]),
		nonGoals: jsonb("non_goals").$type<string[]>().notNull().default([]),
		evidenceRefs: jsonb("evidence_refs")
			.$type<string[]>()
			.notNull()
			.default([]),
		reviewCadenceDays: bigint("review_cadence_days", { mode: "number" })
			.notNull()
			.default(30),
		revisionReason: text("revision_reason").notNull(),
		createdByUserId: text("created_by_user_id"),
		createdAt: text("created_at").notNull(),
		activatedAt: text("activated_at").notNull(),
		supersededAt: text("superseded_at"),
	},
	(t) => [
		uniqueIndex("uniq_org_purpose_version").on(t.orgId, t.version),
		uniqueIndex("uniq_org_purpose_active")
			.on(t.orgId)
			.where(sql`${t.status} = 'active'`),
		index("idx_org_purpose_history").on(t.orgId, t.createdAt),
		foreignKey({
			name: "organization_purpose_charters_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const organizationSecrets = pgTable(
	"organization_secrets",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		name: text("name").notNull(),
		encryptedValue: text("encrypted_value").notNull(),
		hint: text("hint"),
		keyVersion: bigint("key_version", { mode: "number" }).notNull().default(1),
		createdBy: text("created_by"),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		uniqueIndex("org_secret_unique").on(t.organizationId, t.name),
		foreignKey({
			name: "organization_secrets_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const organizations = pgTable(
	"organizations",
	{
		id: text("id").primaryKey(),
		name: text("name").notNull(),
		slug: text("slug").notNull().unique(),
		type: text("type").notNull().default("organization"),
		descopeTenantId: text("descope_tenant_id").unique(),
		logoUrl: text("logo_url"),
		description: text("description"),
		appsCount: bigint("apps_count", { mode: "number" }).default(0),
		features: jsonb("features").$type<OrganizationFeatures>(),
		metadata: jsonb("metadata").$type<OrganizationMetadata>(),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("organizations_slug_unique").on(t.slug),
		index("idx_org_slug").on(t.slug),
		index("idx_org_descope").on(t.descopeTenantId),
		index("organizations_type_idx").on(t.type),
		uniqueIndex("organizations_descope_tenant_id_unique")
			.on(t.descopeTenantId)
			.where(sql`(descope_tenant_id IS NOT NULL)`),
	],
);
export const osApprovalPolicyRevisions = pgTable(
	"os_approval_policy_revisions",
	{
		organizationId: text("organization_id").primaryKey(),
		revision: bigint("revision", { mode: "number" }).notNull().default(0),
	},
	(t) => [
		foreignKey({
			name: "os_approval_policy_revisions_organization_id_organizations_id_f",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osApprovalRules = pgTable(
	"os_approval_rules",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		actionKind: text("action_kind").notNull(),
		subject: text("subject")
			.$type<NonNullable<(typeof d1OsApprovalRules.$inferSelect)["subject"]>>()
			.notNull()
			.default("runtime"),
		riskLevel:
			text("risk_level").$type<
				NonNullable<(typeof d1OsApprovalRules.$inferSelect)["riskLevel"]>
			>(),
		authorityKey: text("authority_key"),
		approverType:
			text("approver_type").$type<
				NonNullable<(typeof d1OsApprovalRules.$inferSelect)["approverType"]>
			>(),
		approverId: text("approver_id"),
		toolSlug: text("tool_slug"),
		verb: text("verb"),
		decision: text("decision")
			.$type<NonNullable<(typeof d1OsApprovalRules.$inferSelect)["decision"]>>()
			.notNull()
			.default("approve"),
		enabled: boolean("enabled").notNull().default(true),
		createdByKind: text("created_by_kind")
			.$type<
				NonNullable<(typeof d1OsApprovalRules.$inferSelect)["createdByKind"]>
			>()
			.notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		disabledAt: text("disabled_at"),
		expiresAt: text("expires_at"),
		lastUsedAt: text("last_used_at"),
	},
	(t) => [
		index("os_approval_rules_org_kind_idx").on(t.organizationId, t.actionKind),
		foreignKey({
			name: "os_approval_rules_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osBlueprintRevisions = pgTable(
	"os_blueprint_revisions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		blueprintId: text("blueprint_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		definition: text("definition").notNull(),
		createdByKind: text("created_by_kind")
			.$type<
				NonNullable<
					(typeof d1OsBlueprintRevisions.$inferSelect)["createdByKind"]
				>
			>()
			.notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		publishedAt: text("published_at"),
	},
	(t) => [
		uniqueIndex("os_blueprint_revisions_blueprint_revision_unique").on(
			t.blueprintId,
			t.revision,
		),
		index("os_blueprint_revisions_org_idx").on(t.organizationId),
		foreignKey({
			name: "os_blueprint_revisions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_blueprint_revisions_blueprint_id_os_blueprints_id_fk",
			columns: [t.blueprintId],
			foreignColumns: [osBlueprints.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osBlueprints = pgTable(
	"os_blueprints",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		name: text("name").notNull(),
		description: text("description"),
		status: text("status")
			.$type<NonNullable<(typeof d1OsBlueprints.$inferSelect)["status"]>>()
			.notNull()
			.default("draft"),
		visibility: text("visibility")
			.$type<NonNullable<(typeof d1OsBlueprints.$inferSelect)["visibility"]>>()
			.notNull()
			.default("org"),
		archivedFrom:
			jsonb("archived_from").$type<
				NonNullable<(typeof d1OsBlueprints.$inferSelect)["archivedFrom"]>
			>(),
		currentRevisionId: text("current_revision_id"),
		lineage: text("lineage"),
		featuredAt: text("featured_at"),
		createdByKind: text("created_by_kind")
			.$type<
				NonNullable<(typeof d1OsBlueprints.$inferSelect)["createdByKind"]>
			>()
			.notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("os_blueprints_org_name_unique").on(t.organizationId, t.name),
		foreignKey({
			name: "os_blueprints_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osCollaborationProposals = pgTable(
	"os_collaboration_proposals",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		documentType: text("document_type")
			.$type<
				NonNullable<
					(typeof d1OsCollaborationProposals.$inferSelect)["documentType"]
				>
			>()
			.notNull(),
		documentId: text("document_id").notNull(),
		baseRevisionId: text("base_revision_id").notNull(),
		baseRevision: bigint("base_revision", { mode: "number" }).notNull(),
		status: text("status")
			.$type<
				NonNullable<(typeof d1OsCollaborationProposals.$inferSelect)["status"]>
			>()
			.notNull()
			.default("open"),
		sourceKind: text("source_kind")
			.$type<
				NonNullable<
					(typeof d1OsCollaborationProposals.$inferSelect)["sourceKind"]
				>
			>()
			.notNull(),
		sourceId: text("source_id").notNull(),
		sourceAttestationVersion: bigint("source_attestation_version", {
			mode: "number",
		}),
		content: text("content").notNull(),
		sequence: bigint("sequence", { mode: "number" }).notNull().default(0),
		createdByKind: text("created_by_kind")
			.$type<
				NonNullable<
					(typeof d1OsCollaborationProposals.$inferSelect)["createdByKind"]
				>
			>()
			.notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		decisionRationale: text("decision_rationale"),
		decisionEvidenceRefs: text("decision_evidence_refs")
			.notNull()
			.default("[]"),
		decidedByKind:
			text("decided_by_kind").$type<
				NonNullable<
					(typeof d1OsCollaborationProposals.$inferSelect)["decidedByKind"]
				>
			>(),
		decidedById: text("decided_by_id"),
		decidedAt: text("decided_at"),
		mergeRationale: text("merge_rationale"),
		mergeEvidenceRefs: text("merge_evidence_refs").notNull().default("[]"),
		mergedByKind:
			text("merged_by_kind").$type<
				NonNullable<
					(typeof d1OsCollaborationProposals.$inferSelect)["mergedByKind"]
				>
			>(),
		mergedById: text("merged_by_id"),
		mergedAt: text("merged_at"),
		resultRevisionId: text("result_revision_id"),
		resultRevision: bigint("result_revision", { mode: "number" }),
	},
	(t) => [
		index("os_collaboration_proposals_document_idx").on(
			t.organizationId,
			t.workspaceId,
			t.documentType,
			t.documentId,
			t.updatedAt,
		),
		index("os_collaboration_proposals_source_idx").on(
			t.organizationId,
			t.sourceKind,
			t.sourceId,
		),
		index("os_collaboration_proposals_org_document_idx").on(
			t.organizationId,
			t.documentType,
			t.documentId,
		),
		foreignKey({
			name: "os_collaboration_proposals_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_collaboration_proposals_workspace_id_os_workspaces_id_fk",
			columns: [t.workspaceId],
			foreignColumns: [osWorkspaces.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osConnectionDeliveries = pgTable(
	"os_connection_deliveries",
	{
		id: text("id").primaryKey(),
		subscriptionId: text("subscription_id").notNull(),
		providerEventId: text("provider_event_id").notNull(),
		payload: text("payload").notNull(),
		attempts: bigint("attempts", { mode: "number" }).notNull().default(0),
		nextAttemptAt: text("next_attempt_at"),
	},
	(t) => [
		uniqueIndex("os_connection_deliveries_event_idx").on(
			t.subscriptionId,
			t.providerEventId,
		),
		index("os_connection_deliveries_next_idx").on(t.nextAttemptAt),
		foreignKey({
			name: "os_connection_deliveries_subscription_id_os_connection_subscrip",
			columns: [t.subscriptionId],
			foreignColumns: [osConnectionSubscriptions.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osConnectionSubscriptions = pgTable(
	"os_connection_subscriptions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		gadgetId: text("gadget_id").notNull(),
		connectionInstanceId: text("connection_instance_id").notNull(),
		connectionResourceId: text("connection_resource_id").notNull(),
		eventType: text("event_type").notNull(),
		enabled: boolean("enabled").notNull().default(true),
		pollSkillId: text("poll_skill_id"),
		pollCursorAt: text("poll_cursor_at").notNull(),
		pollCheckedAt: text("poll_checked_at").notNull().default(""),
		pollCursorId: text("poll_cursor_id").notNull().default(""),
	},
	(t) => [
		uniqueIndex("os_connection_subscriptions_filter_idx").on(
			t.organizationId,
			t.connectionResourceId,
			t.gadgetId,
			t.eventType,
		),
		index("os_connection_subscriptions_poll_idx").on(t.enabled, t.pollSkillId),
		foreignKey({
			name: "os_connection_subscriptions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_connection_subscriptions_gadget_id_os_gadgets_id_fk",
			columns: [t.gadgetId],
			foreignColumns: [osGadgets.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_connection_subscriptions_connection_resource_id_os_workspace",
			columns: [t.connectionResourceId],
			foreignColumns: [osWorkspaceResources.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osGadgetCode = pgTable(
	"os_gadget_code",
	{
		revisionId: text("revision_id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		gadgetId: text("gadget_id").notNull(),
		files: text("files").notNull(),
		codeLength: bigint("code_length", { mode: "number" }).notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		filesSha256: text("files_sha256"),
	},
	(t) => [
		index("os_gadget_code_gadget_idx").on(t.gadgetId, t.createdAt),
		index("os_gadget_code_org_idx").on(t.organizationId),
		foreignKey({
			name: "os_gadget_code_revision_id_os_gadget_revisions_id_fk",
			columns: [t.revisionId],
			foreignColumns: [osGadgetRevisions.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_gadget_code_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_gadget_code_gadget_id_os_gadgets_id_fk",
			columns: [t.gadgetId],
			foreignColumns: [osGadgets.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osGadgetCodeBlobs = pgTable(
	"os_gadget_code_blobs",
	{
		organizationId: text("organization_id").notNull(),
		sha256: text("sha256").notNull(),
		files: text("files").notNull(),
		codeLength: bigint("code_length", { mode: "number" }).notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.sha256] }),
		foreignKey({
			name: "os_gadget_code_blobs_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osGadgetExecutions = pgTable(
	"os_gadget_executions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		gadgetId: text("gadget_id").notNull(),
		revisionId: text("revision_id"),
		revision: bigint("revision", { mode: "number" }),
		status: text("status")
			.$type<
				NonNullable<(typeof d1OsGadgetExecutions.$inferSelect)["status"]>
			>()
			.notNull(),
		grantedCapabilities: text("granted_capabilities").notNull(),
		policyDecision: text("policy_decision").notNull(),
		input: text("input"),
		output: text("output"),
		bodyR2Key: text("body_r2_key"),
		bodyBytes: bigint("body_bytes", { mode: "number" }),
		traceMetadata: text("trace_metadata"),
		workspaceOutputSha256: text("workspace_output_sha256"),
		error: text("error"),
		costs: text("costs"),
		evidenceRefs: text("evidence_refs"),
		runId: text("run_id"),
		workflowInstanceId: text("workflow_instance_id"),
		tediId: text("tedi_id"),
		workItemId: text("work_item_id"),
		traceBundleId: text("trace_bundle_id"),
		billingReservationId: text("billing_reservation_id"),
		approvalRequestId: text("approval_request_id"),
		runtimeEnvironment: text("runtime_environment"),
		agentSessionId: text("agent_session_id"),
		resourceAccessEnvelope: text("resource_access_envelope"),
		executionEpoch: bigint("execution_epoch", { mode: "number" })
			.notNull()
			.default(0),
		createdByKind: text("created_by_kind")
			.$type<
				NonNullable<(typeof d1OsGadgetExecutions.$inferSelect)["createdByKind"]>
			>()
			.notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		completedAt: text("completed_at"),
	},
	(t) => [
		index("idx_os_gadget_executions_completed").on(t.completedAt),
		index("idx_os_gadget_executions_run").on(
			t.organizationId,
			t.runId,
			t.runtimeEnvironment,
		),
		index("os_gadget_executions_org_workspace_environment_idx").on(
			t.organizationId,
			t.workspaceId,
			t.runtimeEnvironment,
		),
		index("os_gadget_executions_gadget_idx").on(t.gadgetId, t.createdAt),
		foreignKey({
			name: "os_gadget_executions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		index("idx_os_gadget_executions_inline_bodies")
			.on(sql`COALESCE(completed_at, created_at)`)
			.where(
				sql`((body_r2_key IS NULL) AND ((input IS NOT NULL) OR (output IS NOT NULL)) AND (status = ANY (ARRAY['completed'::text, 'failed'::text, 'canceled'::text, 'denied'::text])))`,
			),
		index("idx_os_gadget_executions_org_workspace_environment_latest").on(
			t.organizationId,
			t.workspaceId,
			t.runtimeEnvironment,
			t.completedAt,
			t.createdAt,
		),
	],
);
export const osGadgetRevisions = pgTable(
	"os_gadget_revisions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		gadgetId: text("gadget_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		manifest: text("manifest").notNull(),
		sourceArtifactRef: text("source_artifact_ref"),
		createdByKind: text("created_by_kind")
			.$type<
				NonNullable<(typeof d1OsGadgetRevisions.$inferSelect)["createdByKind"]>
			>()
			.notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("os_gadget_revisions_gadget_revision_unique").on(
			t.gadgetId,
			t.revision,
		),
		index("os_gadget_revisions_org_idx").on(t.organizationId),
		index("os_gadget_revisions_card_source_org_idx")
			.on(t.organizationId, t.gadgetId, t.id)
			.where(
				sql`((${t.manifest}::jsonb #>> '{entry}') IN ('tedix:app/card-review', 'tedix:app/decision-deck') OR ((${t.manifest}::jsonb #>> '{entry}') = 'tedix:runtime/v1' AND (${t.manifest}::jsonb #>> '{config,settings,workView}') = 'deck'))`,
			),
		foreignKey({
			name: "os_gadget_revisions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_gadget_revisions_gadget_id_os_gadgets_id_fk",
			columns: [t.gadgetId],
			foreignColumns: [osGadgets.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osGadgets = pgTable(
	"os_gadgets",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		name: text("name").notNull(),
		description: text("description"),
		status: text("status")
			.$type<NonNullable<(typeof d1OsGadgets.$inferSelect)["status"]>>()
			.notNull()
			.default("active"),
		currentRevisionId: text("current_revision_id"),
		hasRuntimeTriggers: boolean("has_runtime_triggers")
			.notNull()
			.default(false),
		hasWorkNavigation: boolean("has_work_navigation").notNull().default(false),
		triggerEnabled: jsonb("trigger_enabled")
			.$type<NonNullable<(typeof d1OsGadgets.$inferSelect)["triggerEnabled"]>>()
			.notNull()
			.default({}),
		sourceBlueprintRevisionId: text("source_blueprint_revision_id"),
		createdByKind: text("created_by_kind")
			.$type<NonNullable<(typeof d1OsGadgets.$inferSelect)["createdByKind"]>>()
			.notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("os_gadgets_workspace_name_unique").on(t.workspaceId, t.name),
		index("os_gadgets_org_status_created_idx").on(
			t.organizationId,
			t.status,
			t.createdAt,
			t.id,
		),
		index("os_gadgets_status_created_idx").on(t.status, t.createdAt, t.id),
		index("os_gadgets_org_work_status_created_idx").on(
			t.organizationId,
			t.hasWorkNavigation,
			t.status,
			t.createdAt,
			t.id,
		),
		index("os_gadgets_triggers_status_created_idx").on(
			t.hasRuntimeTriggers,
			t.status,
			t.createdAt,
			t.id,
		),
		foreignKey({
			name: "os_gadgets_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_gadgets_workspace_id_os_workspaces_id_fk",
			columns: [t.workspaceId],
			foreignColumns: [osWorkspaces.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osReviewBatches = pgTable(
	"os_review_batches",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		shareLinkId: text("share_link_id").notNull(),
		sourceOutputId: text("source_output_id").notNull(),
		sourceRevisionId: text("source_revision_id").notNull(),
		title: text("title").notNull(),
		cards: text("cards").notNull(),
		accessEnvelope: text("access_envelope").notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		index("os_review_batches_share_created_idx").on(t.shareLinkId, t.createdAt),
		index("os_review_batches_org_idx").on(t.organizationId),
		index("os_review_batches_org_source_revision_idx").on(
			t.organizationId,
			t.sourceRevisionId,
		),
		foreignKey({
			name: "os_review_batches_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_review_batches_share_link_id_os_share_links_id_fk",
			columns: [t.shareLinkId],
			foreignColumns: [osShareLinks.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osReviewFeedback = pgTable(
	"os_review_feedback",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		batchId: text("batch_id").notNull(),
		cardId: text("card_id").notNull(),
		reviewerId: text("reviewer_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		decision: text("decision")
			.$type<
				NonNullable<(typeof d1OsReviewFeedback.$inferSelect)["decision"]>
			>()
			.notNull(),
		editedReply: text("edited_reply").notNull(),
		reason: text("reason").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		uniqueIndex("os_review_feedback_recipient_unique").on(
			t.batchId,
			t.cardId,
			t.reviewerId,
		),
		foreignKey({
			name: "os_review_feedback_batch_id_os_review_batches_id_fk",
			columns: [t.batchId],
			foreignColumns: [osReviewBatches.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osShareEmailCodes = pgTable(
	"os_share_email_codes",
	{
		id: text("id").primaryKey(),
		shareLinkId: text("share_link_id").notNull(),
		email: text("email").notNull(),
		codeHash: text("code_hash").notNull(),
		ipHash: text("ip_hash").notNull(),
		createdAt: text("created_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		attempts: bigint("attempts", { mode: "number" }).notNull().default(0),
		consumedAt: text("consumed_at"),
	},
	(t) => [
		index("os_share_email_codes_link_email_created_idx").on(
			t.shareLinkId,
			t.email,
			t.createdAt,
		),
		index("os_share_email_codes_ip_created_idx").on(t.ipHash, t.createdAt),
		foreignKey({
			name: "os_share_email_codes_share_link_id_os_share_links_id_fk",
			columns: [t.shareLinkId],
			foreignColumns: [osShareLinks.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osShareLinkInvitees = pgTable(
	"os_share_link_invitees",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		shareLinkId: text("share_link_id").notNull(),
		email: text("email"),
		userId: text("user_id"),
		name: text("name"),
		addedByKind: text("added_by_kind")
			.$type<
				NonNullable<(typeof d1OsShareLinkInvitees.$inferSelect)["addedByKind"]>
			>()
			.notNull(),
		addedById: text("added_by_id").notNull(),
		addedAt: text("added_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("os_share_link_invitees_link_email_unique").on(
			t.shareLinkId,
			t.email,
		),
		index("os_share_link_invitees_link_user_idx").on(t.shareLinkId, t.userId),
		foreignKey({
			name: "os_share_link_invitees_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_share_link_invitees_share_link_id_os_share_links_id_fk",
			columns: [t.shareLinkId],
			foreignColumns: [osShareLinks.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osShareLinks = pgTable(
	"os_share_links",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		resourceType: text("resource_type")
			.$type<
				NonNullable<(typeof d1OsShareLinks.$inferSelect)["resourceType"]>
			>()
			.notNull(),
		resourceId: text("resource_id").notNull(),
		publicId: text("public_id"),
		tokenHash: text("token_hash").notNull(),
		access: text("access")
			.$type<NonNullable<(typeof d1OsShareLinks.$inferSelect)["access"]>>()
			.notNull()
			.default("anyone_with_link"),
		role: text("role")
			.$type<NonNullable<(typeof d1OsShareLinks.$inferSelect)["role"]>>()
			.notNull()
			.default("viewer"),
		revisionMode: text("revision_mode")
			.$type<
				NonNullable<(typeof d1OsShareLinks.$inferSelect)["revisionMode"]>
			>()
			.notNull()
			.default("living"),
		pinnedRevisionId: text("pinned_revision_id"),
		pinnedSnapshot: text("pinned_snapshot"),
		note: text("note"),
		policyMaxRole:
			text("policy_max_role").$type<
				NonNullable<(typeof d1OsShareLinks.$inferSelect)["policyMaxRole"]>
			>(),
		policyReason: text("policy_reason"),
		policyRestrictedAt: text("policy_restricted_at"),
		createdByKind: text("created_by_kind")
			.$type<
				NonNullable<(typeof d1OsShareLinks.$inferSelect)["createdByKind"]>
			>()
			.notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		expiresAt: text("expires_at"),
		revokedAt: text("revoked_at"),
		disabledAt: text("disabled_at"),
		standalone: boolean("standalone"),
	},
	(t) => [
		index("os_share_links_org_resource_idx").on(t.organizationId, t.resourceId),
		uniqueIndex("os_share_links_token_hash_unique").on(t.tokenHash),
		uniqueIndex("os_share_links_public_id_unique").on(t.publicId),
		foreignKey({
			name: "os_share_links_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osShareSessions = pgTable(
	"os_share_sessions",
	{
		id: text("id").primaryKey(),
		shareLinkId: text("share_link_id").notNull(),
		sessionTokenHash: text("session_token_hash").notNull(),
		verifiedEmail: text("verified_email"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		lastSeenAt: text("last_seen_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		expiresAt: text("expires_at").notNull(),
		revokedAt: text("revoked_at"),
	},
	(t) => [
		index("os_share_sessions_link_idx").on(t.shareLinkId),
		uniqueIndex("os_share_sessions_token_hash_unique").on(t.sessionTokenHash),
		foreignKey({
			name: "os_share_sessions_share_link_id_os_share_links_id_fk",
			columns: [t.shareLinkId],
			foreignColumns: [osShareLinks.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osShareSkillReadGrants = pgTable(
	"os_share_skill_read_grants",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		shareLinkId: text("share_link_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		gadgetId: text("gadget_id").notNull(),
		revisionId: text("revision_id").notNull(),
		resourceId: text("resource_id").notNull(),
		providerResourceId: text("provider_resource_id").notNull(),
		slot: text("slot").notNull(),
		approvedByUserId: text("approved_by_user_id").notNull(),
		approvedAt: text("approved_at").notNull(),
		revokedAt: text("revoked_at"),
	},
	(t) => [
		uniqueIndex("os_share_skill_read_grants_slot_unique").on(
			t.organizationId,
			t.shareLinkId,
			t.revisionId,
			t.slot,
		),
		foreignKey({
			name: "os_share_skill_read_grants_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_share_skill_read_grants_share_link_id_os_share_links_id_fk",
			columns: [t.shareLinkId],
			foreignColumns: [osShareLinks.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osWorkspaceProjects = pgTable(
	"os_workspace_projects",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		projectId: text("project_id").notNull(),
		status: text("status", { enum: ["active", "removed"] })
			.notNull()
			.default("active"),
		createdByKind: text("created_by_kind", { enum: createdByKinds }).notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		removedAt: text("removed_at"),
	},
	(t) => [
		uniqueIndex("os_workspace_projects_workspace_project_unique").on(
			t.workspaceId,
			t.projectId,
		),
		index("os_workspace_projects_org_project_status_idx").on(
			t.organizationId,
			t.projectId,
			t.status,
		),
		index("os_workspace_projects_org_workspace_status_idx").on(
			t.organizationId,
			t.workspaceId,
			t.status,
		),
		foreignKey({
			name: "os_workspace_projects_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_workspace_projects_workspace_fk",
			columns: [t.organizationId, t.workspaceId],
			foreignColumns: [osWorkspaces.organizationId, osWorkspaces.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_workspace_projects_project_fk",
			columns: [t.organizationId, t.projectId],
			foreignColumns: [projects.orgId, projects.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osWorkspaceResources = pgTable(
	"os_workspace_resources",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		slot: text("slot"),
		providerId: text("provider_id").notNull(),
		connectionScope: text("connection_scope")
			.$type<
				NonNullable<
					(typeof d1OsWorkspaceResources.$inferSelect)["connectionScope"]
				>
			>()
			.notNull(),
		personalOwnerUserId: text("personal_owner_user_id"),
		connectionInstanceId: text("connection_instance_id"),
		providerAccess:
			jsonb("provider_access").$type<
				NonNullable<
					(typeof d1OsWorkspaceResources.$inferSelect)["providerAccess"]
				>
			>(),
		requiredScopes: text("required_scopes").notNull().default("[]"),
		resourceType: text("resource_type").notNull(),
		providerResourceId: text("provider_resource_id").notNull(),
		name: text("name").notNull(),
		metadata: text("metadata").notNull().default("{}"),
		status: text("status")
			.$type<
				NonNullable<(typeof d1OsWorkspaceResources.$inferSelect)["status"]>
			>()
			.notNull()
			.default("active"),
		createdByKind: text("created_by_kind")
			.$type<
				NonNullable<
					(typeof d1OsWorkspaceResources.$inferSelect)["createdByKind"]
				>
			>()
			.notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		removedAt: text("removed_at"),
	},
	(t) => [
		uniqueIndex("os_workspace_resources_workspace_slot_unique").on(
			t.workspaceId,
			t.slot,
		),
		index("os_workspace_resources_org_workspace_idx").on(
			t.organizationId,
			t.workspaceId,
			t.status,
		),
		index("os_workspace_resources_org_provider_object_status_idx").on(
			t.organizationId,
			t.providerId,
			t.resourceType,
			t.providerResourceId,
			t.status,
		),
		foreignKey({
			name: "os_workspace_resources_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_workspace_resources_workspace_id_os_workspaces_id_fk",
			columns: [t.workspaceId],
			foreignColumns: [osWorkspaces.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		uniqueIndex("os_workspace_resources_provider_object_unique").on(
			t.workspaceId,
			t.providerId,
			t.connectionScope,
			sql`COALESCE(personal_owner_user_id, ''::text)`,
			sql`COALESCE(connection_instance_id, ''::text)`,
			t.resourceType,
			t.providerResourceId,
		),
	],
);
export const osWorkspaceSkillDraftGrants = pgTable(
	"os_workspace_skill_draft_grants",
	{
		organizationId: text("organization_id").notNull(),
		memberId: text("member_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		resourceId: text("resource_id").notNull(),
		skillId: text("skill_id").notNull(),
		enabled: boolean("enabled").notNull(),
		expiresAt: text("expires_at").notNull(),
		grantedBy: text("granted_by").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		primaryKey({
			columns: [t.organizationId, t.memberId, t.workspaceId, t.resourceId],
		}),
	],
);
export const osWorkspaceSkillDraftProposals = pgTable(
	"os_workspace_skill_draft_proposals",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		memberId: text("member_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		resourceId: text("resource_id").notNull(),
		skillId: text("skill_id").notNull(),
		sourceRevision: bigint("source_revision", { mode: "number" }).notNull(),
		baseContent: text("base_content").notNull(),
		baseFiles:
			jsonb("base_files").$type<
				NonNullable<
					(typeof d1OsWorkspaceSkillDraftProposals.$inferSelect)["baseFiles"]
				>
			>(),
		content: text("content").notNull(),
		files:
			jsonb("files").$type<
				NonNullable<
					(typeof d1OsWorkspaceSkillDraftProposals.$inferSelect)["files"]
				>
			>(),
		reason: text("reason").notNull(),
		payloadDigest: text("payload_digest").notNull(),
		status: text("status")
			.$type<
				NonNullable<
					(typeof d1OsWorkspaceSkillDraftProposals.$inferSelect)["status"]
				>
			>()
			.notNull()
			.default("pending"),
		withdrawnAt: text("withdrawn_at"),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		index("os_workspace_skill_draft_proposals_target_idx").on(
			t.organizationId,
			t.workspaceId,
			t.resourceId,
			t.createdAt,
		),
	],
);
export const osWorkspaceSummaries = pgTable(
	"os_workspace_summaries",
	{
		workspaceId: text("workspace_id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		usage: text("usage").notNull().default("{}"),
		runStatus: text("run_status").notNull().default("{}"),
		workLinks: text("work_links").notNull().default("[]"),
		publishedAt: text("published_at").notNull(),
		appliedAt: text("applied_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("os_workspace_summaries_org_idx").on(t.organizationId),
		foreignKey({
			name: "os_workspace_summaries_workspace_id_os_workspaces_id_fk",
			columns: [t.workspaceId],
			foreignColumns: [osWorkspaces.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_workspace_summaries_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osWorkspaces = pgTable(
	"os_workspaces",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		name: text("name").notNull(),
		description: text("description"),
		status: text("status")
			.$type<NonNullable<(typeof d1OsWorkspaces.$inferSelect)["status"]>>()
			.notNull()
			.default("active"),
		sourceBlueprintId: text("source_blueprint_id"),
		sourceBlueprintRevisionId: text("source_blueprint_revision_id"),
		sourceBlueprintRevisionNumber: bigint("source_blueprint_revision_number", {
			mode: "number",
		}),
		instantiationPreflight: text("instantiation_preflight"),
		previousBlueprintRevisionId: text("previous_blueprint_revision_id"),
		previousBlueprintRevisionNumber: bigint(
			"previous_blueprint_revision_number",
			{ mode: "number" },
		),
		previousInstantiationPreflight: text("previous_instantiation_preflight"),
		blueprintDecision: text("blueprint_decision"),
		createdByKind: text("created_by_kind")
			.$type<
				NonNullable<(typeof d1OsWorkspaces.$inferSelect)["createdByKind"]>
			>()
			.notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		visibility: text("visibility")
			.$type<"org" | "private">()
			.notNull()
			.default("org"),
		ownerUserId: text("owner_user_id"),
		iconUrl: text("icon_url"),
		defaultTediId: text("default_tedi_id"),
		machineAccess: boolean("machine_access"),
		highestApprovalMode: text("highest_approval_mode").$type<
			NonNullable<(typeof d1OsWorkspaces.$inferSelect)["highestApprovalMode"]>
		>(),
	},
	(t) => [
		uniqueIndex("os_workspaces_org_id_unique").on(t.organizationId, t.id),
		uniqueIndex("os_workspaces_org_name_unique").on(t.organizationId, t.name),
		foreignKey({
			name: "os_workspaces_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const platformCronCheckpoints = pgTable(
	"platform_cron_checkpoints",
	{
		scheduleId: text("schedule_id").primaryKey(),
		through: text("through").notNull(),
		cursor: jsonb("cursor").$type<{
			changedAt: string;
			key: string;
			tediId: string;
		}>(),
	},
	(t) => [],
);
export const platformCronExecutions = pgTable(
	"platform_cron_executions",
	{
		id: text("id").primaryKey(),
		scheduleId: text("schedule_id").notNull(),
		cron: text("cron").notNull(),
		scheduledAt: text("scheduled_at").notNull(),
		startedAt: text("started_at").notNull(),
		finishedAt: text("finished_at"),
		status: text("status")
			.$type<
				NonNullable<(typeof d1PlatformCronExecutions.$inferSelect)["status"]>
			>()
			.notNull()
			.default("running"),
		durationMs: bigint("duration_ms", { mode: "number" }),
		affectedRowCounts: jsonb("affected_row_counts")
			.$type<
				NonNullable<
					(typeof d1PlatformCronExecutions.$inferSelect)["affectedRowCounts"]
				>
			>()
			.notNull()
			.default(sql.raw("'{}'")),
		error: text("error"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("idx_platform_cron_executions_fire").on(
			t.scheduleId,
			t.scheduledAt,
		),
		index("idx_platform_cron_executions_status_started").on(
			t.status,
			t.startedAt,
		),
		index("idx_platform_cron_executions_created").on(t.createdAt),
	],
);
export const policyPacks = pgTable(
	"policy_packs",
	{
		id: text("id").primaryKey().default(sql.raw("gen_random_uuid()::text")),
		organizationId: text("organization_id"),
		name: text("name").notNull(),
		slug: text("slug").notNull(),
		description: text("description"),
		scope: text("scope")
			.$type<NonNullable<(typeof d1PolicyPacks.$inferSelect)["scope"]>>()
			.notNull()
			.default("organization"),
		target: text("target")
			.$type<NonNullable<(typeof d1PolicyPacks.$inferSelect)["target"]>>()
			.notNull()
			.default("shared"),
		status: text("status")
			.$type<NonNullable<(typeof d1PolicyPacks.$inferSelect)["status"]>>()
			.notNull()
			.default("draft"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
		supersedesRevisionId: text("supersedes_revision_id"),
		rollbackOfRevisionId: text("rollback_of_revision_id"),
		changeSummary: text("change_summary"),
		publishedAt: text("published_at").notNull(),
		publishedBy: text("published_by"),
		definition: jsonb("definition")
			.$type<NonNullable<(typeof d1PolicyPacks.$inferSelect)["definition"]>>()
			.notNull(),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_policy_packs_scope_slug_version").on(
			t.scope,
			t.slug,
			t.version,
		),
		index("idx_policy_packs_org").on(t.organizationId),
		index("idx_policy_packs_status").on(t.status),
		index("idx_policy_packs_target").on(t.target),
		index("idx_policy_packs_family").on(t.scope, t.slug, t.version),
		foreignKey({
			name: "policy_packs_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "policy_packs_supersedes_revision_id_policy_packs_id_fk",
			columns: [t.supersedesRevisionId],
			foreignColumns: [t.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "policy_packs_rollback_of_revision_id_policy_packs_id_fk",
			columns: [t.rollbackOfRevisionId],
			foreignColumns: [t.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const principalIdentities = pgTable(
	"principal_identities",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id"),
		principalType: text("principal_type").$type<PrincipalType>().notNull(),
		principalId: text("principal_id").notNull(),
		provider: text("provider").notNull(),
		issuer: text("issuer").notNull(),
		subject: text("subject").notNull(),
		status: text("status")
			.$type<PrincipalIdentityStatus>()
			.notNull()
			.default("active"),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		lastVerifiedAt: text("last_verified_at"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_principal_identity_external").on(
			t.provider,
			t.issuer,
			t.subject,
		),
		uniqueIndex("uniq_principal_identity_canonical").on(
			t.principalType,
			t.principalId,
			t.provider,
			t.issuer,
			t.subject,
		),
		index("idx_principal_identity_principal").on(
			t.principalType,
			t.principalId,
			t.status,
		),
		index("idx_principal_identity_org").on(
			t.organizationId,
			t.principalType,
			t.status,
		),
		foreignKey({
			name: "principal_identities_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const projects = pgTable(
	"projects",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		key: text("key").notNull(),
		name: text("name").notNull(),
		description: text("description"),
		status: text("status", { enum: ["active", "paused", "archived", "done"] })
			.notNull()
			.default("active"),
		leadTediId: text("lead_tedi_id"),
		ownerUserId: text("owner_user_id"),
		objectiveId: text("objective_id"),
		targetDate: text("target_date"),
		metadata: jsonb("metadata").$type<Record<string, JsonValue>>().default({}),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at"),
		archivedAt: text("archived_at"),
		archivedFromStatus: text("archived_from_status", {
			enum: ["active", "paused", "done"],
		}),
	},
	(t) => [
		uniqueIndex("uniq_projects_org_id").on(t.orgId, t.id),
		uniqueIndex("uniq_projects_org_key").on(t.orgId, t.key),
		index("idx_projects_status_id").on(t.status, t.id),
		index("idx_projects_org_status_id").on(t.orgId, t.status, t.id),
		index("idx_projects_org_objective_status").on(
			t.orgId,
			t.objectiveId,
			t.status,
		),
		foreignKey({
			name: "projects_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "projects_lead_tedi_id_tedis_id_fk",
			columns: [t.leadTediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "projects_objective_id_tedi_objectives_id_fk",
			columns: [t.objectiveId],
			foreignColumns: [tediObjectives.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const promotionDecisionObservations = pgTable(
	"promotion_decision_observations",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id").notNull(),
		decisionId: text("decision_id").notNull(),
		observationId: text("observation_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_promotion_decision_observation").on(
			t.decisionId,
			t.observationId,
		),
		index("idx_promotion_decision_observation_org").on(t.organizationId),
		foreignKey({
			name: "promotion_decision_observations_organization_id_organizations_i",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "promotion_decision_observations_decision_id_promotion_decisions",
			columns: [t.decisionId],
			foreignColumns: [promotionDecisions.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "promotion_decision_observations_observation_id_competency_obser",
			columns: [t.observationId],
			foreignColumns: [competencyObservations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const promotionDecisions = pgTable(
	"promotion_decisions",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id").notNull(),
		clientProposalId: text("client_proposal_id").notNull(),
		inputHash: text("input_hash").notNull(),
		tediId: text("tedi_id").notNull(),
		roleAssignmentId: text("role_assignment_id"),
		activityId: text("activity_id"),
		kind: text("kind")
			.$type<NonNullable<(typeof d1PromotionDecisions.$inferSelect)["kind"]>>()
			.notNull(),
		status: text("status")
			.$type<
				NonNullable<(typeof d1PromotionDecisions.$inferSelect)["status"]>
			>()
			.notNull()
			.default("proposed"),
		fromCareerStage:
			text("from_career_stage").$type<
				NonNullable<
					(typeof d1PromotionDecisions.$inferSelect)["fromCareerStage"]
				>
			>(),
		toCareerStage:
			text("to_career_stage").$type<
				NonNullable<(typeof d1PromotionDecisions.$inferSelect)["toCareerStage"]>
			>(),
		fromEntrustmentLevel: text("from_entrustment_level").$type<
			NonNullable<
				(typeof d1PromotionDecisions.$inferSelect)["fromEntrustmentLevel"]
			>
		>(),
		fromEntrustmentStatus: text("from_entrustment_status").$type<
			NonNullable<
				(typeof d1PromotionDecisions.$inferSelect)["fromEntrustmentStatus"]
			>
		>(),
		toEntrustmentLevel: text("to_entrustment_level").$type<
			NonNullable<
				(typeof d1PromotionDecisions.$inferSelect)["toEntrustmentLevel"]
			>
		>(),
		targetRoleTemplateId: text("target_role_template_id"),
		targetRoleKey: text("target_role_key"),
		targetRoleName: text("target_role_name"),
		targetScope:
			jsonb("target_scope").$type<
				NonNullable<(typeof d1PromotionDecisions.$inferSelect)["targetScope"]>
			>(),
		targetExpiresAt: text("target_expires_at"),
		targetNextReviewAt: text("target_next_review_at"),
		expectedRoleRevision: bigint("expected_role_revision", { mode: "number" }),
		expectedEntrustmentRevision: bigint("expected_entrustment_revision", {
			mode: "number",
		}),
		evidenceObservationIds: jsonb("evidence_observation_ids")
			.$type<
				NonNullable<
					(typeof d1PromotionDecisions.$inferSelect)["evidenceObservationIds"]
				>
			>()
			.notNull(),
		evidenceRefs: jsonb("evidence_refs")
			.$type<
				NonNullable<(typeof d1PromotionDecisions.$inferSelect)["evidenceRefs"]>
			>()
			.notNull(),
		evidenceSnapshot: jsonb("evidence_snapshot")
			.$type<
				NonNullable<
					(typeof d1PromotionDecisions.$inferSelect)["evidenceSnapshot"]
				>
			>()
			.notNull(),
		proposedByType: text("proposed_by_type")
			.$type<
				NonNullable<
					(typeof d1PromotionDecisions.$inferSelect)["proposedByType"]
				>
			>()
			.notNull(),
		proposedById: text("proposed_by_id").notNull(),
		decidedByType:
			text("decided_by_type").$type<
				NonNullable<(typeof d1PromotionDecisions.$inferSelect)["decidedByType"]>
			>(),
		decidedById: text("decided_by_id"),
		reason: text("reason"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		proposalExpiresAt: text("proposal_expires_at").notNull(),
		decidedAt: text("decided_at"),
		appliedAt: text("applied_at"),
	},
	(t) => [
		uniqueIndex("uniq_promotion_decision_org_client").on(
			t.organizationId,
			t.clientProposalId,
		),
		index("idx_promotion_decision_subject_status").on(
			t.tediId,
			t.status,
			t.createdAt,
		),
		index("idx_promotion_decision_org_kind").on(
			t.organizationId,
			t.kind,
			t.createdAt,
		),
		foreignKey({
			name: "promotion_decisions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "promotion_decisions_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "promotion_decisions_role_assignment_id_tedi_role_assignments_id",
			columns: [t.roleAssignmentId],
			foreignColumns: [tediRoleAssignments.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "promotion_decisions_activity_id_entrustable_activities_id_fk",
			columns: [t.activityId],
			foreignColumns: [entrustableActivities.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const providerExecutionAttempts = pgTable(
	"provider_execution_attempts",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		userId: text("user_id"),
		tediId: text("tedi_id"),
		source: text("source").notNull(),
		runId: text("run_id"),
		workItemId: text("work_item_id"),
		traceId: text("trace_id"),
		idempotencyKey: text("idempotency_key").notNull(),
		settlementMode: text("settlement_mode")
			.$type<
				NonNullable<
					(typeof d1ProviderExecutionAttempts.$inferSelect)["settlementMode"]
				>
			>()
			.notNull(),
		billingReservationId: text("billing_reservation_id"),
		provider: text("provider")
			.$type<
				NonNullable<
					(typeof d1ProviderExecutionAttempts.$inferSelect)["provider"]
				>
			>()
			.notNull(),
		requestModel: text("request_model").notNull(),
		gatewayAccountId: text("gateway_account_id"),
		gatewayId: text("gateway_id"),
		transportKind: text("transport_kind")
			.$type<
				NonNullable<
					(typeof d1ProviderExecutionAttempts.$inferSelect)["transportKind"]
				>
			>()
			.notNull(),
		apiKind: text("api_kind")
			.$type<
				NonNullable<
					(typeof d1ProviderExecutionAttempts.$inferSelect)["apiKind"]
				>
			>()
			.notNull(),
		providerResource: text("provider_resource"),
		providerOrigin: text("provider_origin"),
		deployment: text("deployment"),
		deploymentScope: text("deployment_scope").notNull(),
		authorizedAt: text("authorized_at").notNull(),
		sendBefore: text("send_before").notNull(),
		origin:
			jsonb("origin").$type<
				NonNullable<(typeof d1ProviderExecutionAttempts.$inferSelect)["origin"]>
			>(),
		originHash: text("origin_hash"),
		policy:
			jsonb("policy").$type<
				NonNullable<(typeof d1ProviderExecutionAttempts.$inferSelect)["policy"]>
			>(),
		policyHash: text("policy_hash"),
		modelRouteRevisionId: text("model_route_revision_id"),
		providerKeyId: text("provider_key_id"),
		embeddedAttribution: jsonb("embedded_attribution").$type<
			NonNullable<
				(typeof d1ProviderExecutionAttempts.$inferSelect)["embeddedAttribution"]
			>
		>(),
	},
	(t) => [
		uniqueIndex("uniq_provider_execution_admission").on(
			t.organizationId,
			t.idempotencyKey,
		),
		index("idx_provider_execution_authorized").on(
			t.authorizedAt,
			t.billingReservationId,
		),
		index("idx_provider_execution_org_external")
			.on(t.organizationId, t.provider)
			.where(sql`${t.settlementMode} = 'external'`),
	],
);
export const providerInstallations = pgTable(
	"provider_installations",
	{
		id: text("id").primaryKey(),
		providerOrganizationId: text("provider_organization_id").notNull(),
		providerAppId: text("provider_app_id").notNull(),
		providerApiKeyId: text("provider_api_key_id").notNull(),
		externalTenantId: text("external_tenant_id").notNull(),
		customerOrganizationId: text("customer_organization_id").notNull(),
		primaryWorkspaceId: text("primary_workspace_id").notNull(),
		primaryTediId: text("primary_tedi_id").notNull(),
		allowedOrigin: text("allowed_origin").notNull(),
		hostTenantArgument: text("host_tenant_argument").notNull(),
		hostTenantNamespace: text("host_tenant_namespace").notNull(),
		status: text("status")
			.$type<
				NonNullable<(typeof d1ProviderInstallations.$inferSelect)["status"]>
			>()
			.notNull()
			.default("active"),
		provisionedBy: text("provisioned_by").notNull(),
		companyProfile:
			jsonb("company_profile").$type<
				NonNullable<
					(typeof d1ProviderInstallations.$inferSelect)["companyProfile"]
				>
			>(),
		provenance:
			jsonb("provenance").$type<
				NonNullable<(typeof d1ProviderInstallations.$inferSelect)["provenance"]>
			>(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		pausedAt: text("paused_at"),
	},
	(t) => [
		uniqueIndex("uniq_provider_installation_tenant").on(
			t.providerOrganizationId,
			t.providerAppId,
			t.externalTenantId,
		),
		uniqueIndex("uniq_provider_installation_credential_tenant").on(
			t.providerApiKeyId,
			t.externalTenantId,
		),
		index("idx_provider_installation_customer").on(t.customerOrganizationId),
		index("idx_provider_installation_tedi").on(t.primaryTediId),
		index("idx_provider_installation_org_updated_id").on(
			t.providerOrganizationId,
			t.updatedAt,
			t.id,
		),
		foreignKey({
			name: "provider_installations_provider_organization_id_organizations_i",
			columns: [t.providerOrganizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "provider_installations_provider_app_id_apps_id_fk",
			columns: [t.providerAppId],
			foreignColumns: [apps.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "provider_installations_provider_api_key_id_api_keys_id_fk",
			columns: [t.providerApiKeyId],
			foreignColumns: [apiKeys.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "provider_installations_customer_organization_id_organizations_i",
			columns: [t.customerOrganizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "provider_installations_primary_workspace_id_os_workspaces_id_fk",
			columns: [t.primaryWorkspaceId],
			foreignColumns: [osWorkspaces.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "provider_installations_primary_tedi_id_tedis_id_fk",
			columns: [t.primaryTediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const providerModelRateVersions = pgTable(
	"provider_model_rate_versions",
	{
		id: text("id").primaryKey(),
		provider: text("provider").notNull(),
		modelId: text("model_id").notNull(),
		deploymentScope: text("deployment_scope").notNull(),
		inputTokenMin: bigint("input_token_min", { mode: "number" })
			.notNull()
			.default(0),
		inputTokenMax: bigint("input_token_max", { mode: "number" }),
		effectiveFrom: text("effective_from").notNull(),
		inputMicrousdPerMillion: bigint("input_microusd_per_million", {
			mode: "number",
		}).notNull(),
		outputMicrousdPerMillion: bigint("output_microusd_per_million", {
			mode: "number",
		}).notNull(),
		cacheReadMicrousdPerMillion: bigint("cache_read_microusd_per_million", {
			mode: "number",
		}).notNull(),
		cacheWriteMicrousdPerMillion: bigint("cache_write_microusd_per_million", {
			mode: "number",
		}).notNull(),
		currency: text("currency").$type<"USD">().notNull(),
		evidenceUri: text("evidence_uri").notNull(),
		evidenceDigest: text("evidence_digest").notNull(),
		verifiedAt: text("verified_at").notNull(),
		publishedAt: text("published_at").notNull(),
		publishedBy: text("published_by").notNull(),
		changeReason: text("change_reason").notNull(),
		supersedesRateVersionId: text("supersedes_rate_version_id"),
	},
	(t) => [
		index("idx_provider_model_rate_lookup").on(
			t.provider,
			t.modelId,
			t.deploymentScope,
			t.effectiveFrom,
		),
		uniqueIndex("uniq_provider_model_rate_correction").on(
			t.supersedesRateVersionId,
		),
		check(
			"chk_provider_model_rate_scope",
			sql`(length(btrim(deployment_scope, chr(9) || chr(10) || chr(13) || ' ')) > 0)`,
		),
		// julianday bounds both local time and UTC. Only negative offsets can
		// advance the date. Compare whole seconds so Postgres cannot round a
		// fraction into the next year, and never assume a session time zone.
		check(
			"chk_provider_model_rate_interval",
			sql`CASE WHEN effective_from ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}([T ](([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9]([.][0-9]+)?)?|24:00(:00([.]0+)?)?)([Zz]|[+-](0[0-9]|1[0-4]):[0-5][0-9])?)?$'
				AND pg_input_is_valid(effective_from, 'timestamp with time zone'::text)
			THEN regexp_replace(effective_from, '[.][0-9]+', '')::timestamp < timestamp '10000-01-01'
				AND (effective_from !~ '-[0-9]{2}:[0-9]{2}$'
					OR regexp_replace(effective_from, '[.][0-9]+', '')::timestamptz < timestamptz '10000-01-01 00:00:00+00')
			ELSE false END`,
		),
		check("chk_provider_model_rate_currency", sql`(currency = 'USD'::text)`),
		check(
			"chk_provider_model_rate_amounts",
			sql`(((input_microusd_per_million >= 0) AND (input_microusd_per_million <= '9007199254740991'::bigint)) AND ((output_microusd_per_million >= 0) AND (output_microusd_per_million <= '9007199254740991'::bigint)) AND ((cache_read_microusd_per_million >= 0) AND (cache_read_microusd_per_million <= '9007199254740991'::bigint)) AND ((cache_write_microusd_per_million >= 0) AND (cache_write_microusd_per_million <= '9007199254740991'::bigint)))`,
		),
		foreignKey({
			name: "provider_model_rate_versions_supersedes_rate_version_id_provide",
			columns: [t.supersedesRateVersionId],
			foreignColumns: [t.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const providerProbeReceipts = pgTable(
	"provider_probe_receipts",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		actorUserId: text("actor_user_id").notNull(),
		profileId: text("profile_id").notNull(),
		profileDigest: text("profile_digest").notNull(),
		argsDigest: text("args_digest").notNull(),
		expiresAt: text("expires_at").notNull(),
	},
	(t) => [
		index("provider_probe_receipts_org_idx").on(t.organizationId, t.expiresAt),
		foreignKey({
			name: "provider_probe_receipts_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const providerProbeResults = pgTable(
	"provider_probe_results",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		actorUserId: text("actor_user_id").notNull(),
		profileId: text("profile_id").notNull(),
		profileDigest: text("profile_digest").notNull(),
		argsDigest: text("args_digest").notNull(),
		accountRevisionDigest: text("account_revision_digest").notNull(),
		expiresAt: text("expires_at").notNull(),
	},
	(t) => [
		index("provider_probe_results_org_idx").on(t.organizationId, t.expiresAt),
		foreignKey({
			name: "provider_probe_results_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const rationaleOrgCounts = pgTable(
	"rationale_org_counts",
	{
		orgId: text("org_id").primaryKey(),
		total: bigint("total", { mode: "number" }).notNull().default(0),
	},
	(t) => [
		foreignKey({
			name: "rationale_org_counts_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const readMarks = pgTable(
	"read_marks",
	{
		organizationId: text("organization_id").notNull(),
		kind: text("kind").notNull(),
		rowId: text("row_id").notNull(),
		lastReadOn: text("last_read_on").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.kind, t.rowId] }),
		foreignKey({
			name: "read_marks_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const releaseLocks = pgTable(
	"release_locks",
	{
		surface: text("surface").primaryKey(),
		ownerToken: text("owner_token").notNull(),
		targetSha: text("target_sha").notNull(),
		startedAt: bigint("started_at", { mode: "number" }).notNull(),
		githubRunId: text("github_run_id"),
		githubJobId: text("github_job_id"),
	},
	(t) => [],
);
export const roleTemplates = pgTable(
	"role_templates",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id"),
		key: text("key").notNull(),
		name: text("name").notNull(),
		description: text("description"),
		persona: text("persona").notNull(),
		standingObjectives: jsonb("standing_objectives")
			.$type<
				NonNullable<(typeof d1RoleTemplates.$inferSelect)["standingObjectives"]>
			>()
			.notNull()
			.default([]),
		tags: jsonb("tags")
			.$type<NonNullable<(typeof d1RoleTemplates.$inferSelect)["tags"]>>()
			.notNull()
			.default([]),
		capabilityProfile: text("capability_profile")
			.$type<
				NonNullable<(typeof d1RoleTemplates.$inferSelect)["capabilityProfile"]>
			>()
			.notNull()
			.default("standard"),
		cronTemplateNames: jsonb("cron_template_names")
			.$type<
				NonNullable<(typeof d1RoleTemplates.$inferSelect)["cronTemplateNames"]>
			>()
			.notNull()
			.default([]),
		metadata: jsonb("metadata")
			.$type<NonNullable<(typeof d1RoleTemplates.$inferSelect)["metadata"]>>()
			.notNull()
			.default({}),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at"),
		archivedAt: text("archived_at"),
	},
	(t) => [
		uniqueIndex("uniq_role_templates_org_key").on(t.orgId, t.key),
		foreignKey({
			name: "role_templates_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const runnerThroughput = pgTable(
	"runner_throughput",
	{
		organizationId: text("organization_id").notNull(),
		machineName: text("machine_name").notNull(),
		hour: timestamp("hour", { withTimezone: true, mode: "date" }).notNull(),
		sourceId: text("source_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		snapshot: jsonb("snapshot")
			.$type<
				NonNullable<(typeof d1RunnerThroughput.$inferSelect)["snapshot"]>
			>()
			.notNull(),
	},
	(t) => [
		primaryKey({
			columns: [t.organizationId, t.machineName, t.hour, t.sourceId],
		}),
		foreignKey({
			name: "runner_throughput_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const runtimeApprovalPolicyDecisions = pgTable(
	"runtime_approval_policy_decisions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		approvalId: text("approval_id").notNull(),
		policyRevision: bigint("policy_revision", { mode: "number" }).notNull(),
		ruleId: text("rule_id").notNull(),
		deciderType: text("decider_type")
			.$type<
				NonNullable<
					(typeof d1RuntimeApprovalPolicyDecisions.$inferSelect)["deciderType"]
				>
			>()
			.notNull(),
		deciderId: text("decider_id").notNull(),
		decidedAt: text("decided_at").notNull(),
	},
	(t) => [
		index("runtime_approval_policy_decisions_subject_idx").on(
			t.organizationId,
			t.approvalId,
			t.policyRevision,
		),
		foreignKey({
			name: "runtime_approval_policy_decisions_organization_id_organizations",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const runtimeProfiles = pgTable(
	"runtime_profiles",
	{
		id: text("id").primaryKey().default(sql.raw("gen_random_uuid()::text")),
		organizationId: text("organization_id"),
		name: text("name").notNull(),
		slug: text("slug").notNull(),
		description: text("description"),
		scope: text("scope")
			.$type<NonNullable<(typeof d1RuntimeProfiles.$inferSelect)["scope"]>>()
			.notNull()
			.default("organization"),
		status: text("status")
			.$type<NonNullable<(typeof d1RuntimeProfiles.$inferSelect)["status"]>>()
			.notNull()
			.default("draft"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
		supersedesRevisionId: text("supersedes_revision_id"),
		rollbackOfRevisionId: text("rollback_of_revision_id"),
		changeSummary: text("change_summary"),
		publishedAt: text("published_at").notNull(),
		publishedBy: text("published_by"),
		config: jsonb("config")
			.$type<NonNullable<(typeof d1RuntimeProfiles.$inferSelect)["config"]>>()
			.notNull(),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_runtime_profiles_scope_slug_version").on(
			t.scope,
			t.slug,
			t.version,
		),
		index("idx_runtime_profiles_org").on(t.organizationId),
		index("idx_runtime_profiles_status").on(t.status),
		index("idx_runtime_profiles_family").on(t.scope, t.slug, t.version),
		foreignKey({
			name: "runtime_profiles_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "runtime_profiles_supersedes_revision_id_runtime_profiles_id_fk",
			columns: [t.supersedesRevisionId],
			foreignColumns: [t.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "runtime_profiles_rollback_of_revision_id_runtime_profiles_id_fk",
			columns: [t.rollbackOfRevisionId],
			foreignColumns: [t.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const runtimeSubmissionAttempts = pgTable(
	"runtime_submission_attempts",
	{
		id: text("id").primaryKey(),
		submissionId: text("submission_id").notNull(),
		organizationId: text("organization_id").notNull(),
		attemptNo: bigint("attempt_no", { mode: "number" }).notNull(),
		status: text("status")
			.$type<
				NonNullable<(typeof d1RuntimeSubmissionAttempts.$inferSelect)["status"]>
			>()
			.notNull()
			.default("started"),
		runtimeBackend:
			text("runtime_backend").$type<
				NonNullable<
					(typeof d1RuntimeSubmissionAttempts.$inferSelect)["runtimeBackend"]
				>
			>(),
		runtimeExternalId: text("runtime_external_id"),
		error: text("error"),
		metadata:
			jsonb("metadata").$type<
				NonNullable<
					(typeof d1RuntimeSubmissionAttempts.$inferSelect)["metadata"]
				>
			>(),
		startedAt: text("started_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		heartbeatAt: text("heartbeat_at"),
		completedAt: text("completed_at"),
	},
	(t) => [
		index("idx_runtime_submission_attempts_submission").on(
			t.submissionId,
			t.attemptNo,
		),
		uniqueIndex("uniq_runtime_submission_attempts_no").on(
			t.submissionId,
			t.attemptNo,
		),
		foreignKey({
			name: "runtime_submission_attempts_submission_id_runtime_submissions_i",
			columns: [t.submissionId],
			foreignColumns: [runtimeSubmissions.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "runtime_submission_attempts_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const runtimeSubmissions = pgTable(
	"runtime_submissions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		subjectKind: text("subject_kind")
			.$type<
				NonNullable<(typeof d1RuntimeSubmissions.$inferSelect)["subjectKind"]>
			>()
			.notNull(),
		subjectId: text("subject_id").notNull(),
		tediId: text("tedi_id"),
		conversationId: text("conversation_id"),
		runId: text("run_id"),
		idempotencyKey: text("idempotency_key"),
		sourceKind: text("source_kind")
			.$type<
				NonNullable<(typeof d1RuntimeSubmissions.$inferSelect)["sourceKind"]>
			>()
			.notNull(),
		sourceProvider: text("source_provider"),
		sourceDeliveryId: text("source_delivery_id"),
		status: text("status")
			.$type<
				NonNullable<(typeof d1RuntimeSubmissions.$inferSelect)["status"]>
			>()
			.notNull()
			.default("admitted"),
		currentAttemptId: text("current_attempt_id"),
		attemptCount: bigint("attempt_count", { mode: "number" })
			.notNull()
			.default(0),
		runtimeBackend:
			text("runtime_backend").$type<
				NonNullable<
					(typeof d1RuntimeSubmissions.$inferSelect)["runtimeBackend"]
				>
			>(),
		metadata:
			jsonb("metadata").$type<
				NonNullable<(typeof d1RuntimeSubmissions.$inferSelect)["metadata"]>
			>(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		settledAt: text("settled_at"),
		timeoutAt: text("timeout_at"),
		phase:
			text("phase").$type<
				NonNullable<(typeof d1RuntimeSubmissions.$inferSelect)["phase"]>
			>(),
		inputAppliedAt: text("input_applied_at"),
		abortRequestedAt: text("abort_requested_at"),
		maxRetry: bigint("max_retry", { mode: "number" }).notNull().default(10),
	},
	(t) => [
		index("idx_runtime_submissions_org_created").on(
			t.organizationId,
			t.createdAt,
		),
		index("idx_runtime_submissions_subject").on(
			t.organizationId,
			t.subjectKind,
			t.subjectId,
			t.createdAt,
		),
		index("idx_runtime_submissions_run").on(t.organizationId, t.runId),
		index("idx_runtime_submissions_status_updated").on(
			t.organizationId,
			t.status,
			t.updatedAt,
		),
		index("idx_runtime_submissions_idempotency").on(
			t.organizationId,
			t.idempotencyKey,
		),
		uniqueIndex("uniq_runtime_submissions_delivery").on(
			t.organizationId,
			t.sourceProvider,
			t.sourceDeliveryId,
		),
		index("idx_runtime_submissions_created").on(t.createdAt),
		foreignKey({
			name: "runtime_submissions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "runtime_submissions_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const siteReconciliationFindings = pgTable(
	"site_reconciliation_findings",
	{
		id: text("id").primaryKey(),
		runId: text("run_id").notNull(),
		organizationId: text("organization_id").notNull(),
		siteId: text("site_id").notNull(),
		siteSlug: text("site_slug").notNull(),
		siteType: text("site_type", { enum: ["cms", "docs"] }).notNull(),
		code: text("code").notNull(),
		severity: text("severity", { enum: ["warning", "error"] }).notNull(),
		detail: text("detail").notNull(),
		firstDetectedAt: text("first_detected_at").notNull(),
		lastDetectedAt: text("last_detected_at").notNull(),
		resolvedAt: text("resolved_at"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("idx_site_reconciliation_findings_identity").on(
			t.organizationId,
			t.siteId,
			t.code,
			t.firstDetectedAt,
		),
		index("idx_site_reconciliation_findings_open").on(
			t.organizationId,
			t.resolvedAt,
			t.lastDetectedAt,
		),
		index("idx_site_reconciliation_findings_run").on(t.runId),
		foreignKey({
			name: "site_reconciliation_findings_run_id_site_reconciliation_runs_id",
			columns: [t.runId],
			foreignColumns: [siteReconciliationRuns.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "site_reconciliation_findings_organization_id_organizations_id_f",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const siteReconciliationRuns = pgTable(
	"site_reconciliation_runs",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		source: text("source", { enum: ["manual", "scheduled"] }).notNull(),
		startedAt: text("started_at").notNull(),
		completedAt: text("completed_at").notNull(),
		sitesChecked: bigint("sites_checked", { mode: "number" }).notNull(),
		issueCount: bigint("issue_count", { mode: "number" }).notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_site_reconciliation_runs_org_completed").on(
			t.organizationId,
			t.completedAt,
		),
		index("idx_site_reconciliation_runs_completed").on(t.completedAt),
		foreignKey({
			name: "site_reconciliation_runs_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const skillEntries = pgTable(
	"skill_entries",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id"),
		domainId: text("domain_id"),
		title: text("title").notNull(),
		slug: text("slug"),
		folderPath: text("folder_path"),
		description: text("description"),
		content: text("content").notNull(),
		files:
			jsonb("files").$type<
				NonNullable<(typeof d1SkillEntries.$inferSelect)["files"]>
			>(),
		inputSchema:
			jsonb("input_schema").$type<
				NonNullable<(typeof d1SkillEntries.$inferSelect)["inputSchema"]>
			>(),
		successCount: bigint("success_count", { mode: "number" })
			.notNull()
			.default(0),
		failureCount: bigint("failure_count", { mode: "number" })
			.notNull()
			.default(0),
		lastUsedAt: text("last_used_at"),
		avgDurationMs: bigint("avg_duration_ms", { mode: "number" }),
		revision: bigint("revision", { mode: "number" }).notNull().default(1),
		revisionReasoning: text("revision_reasoning"),
		supersedesId: text("supersedes_id"),
		sourceSkillId: text("source_skill_id"),
		sourceRevision: bigint("source_revision", { mode: "number" }),
		improvementAdoption: jsonb("improvement_adoption").$type<
			NonNullable<(typeof d1SkillEntries.$inferSelect)["improvementAdoption"]>
		>(),
		visibility: text("visibility")
			.$type<NonNullable<(typeof d1SkillEntries.$inferSelect)["visibility"]>>()
			.notNull()
			.default("private"),
		agentSkillsFormat: text("agent_skills_format"),
		r2Path: text("r2_path"),
		appId: text("app_id"),
		toolIds: jsonb("tool_ids").$type<string[]>(),
		mcpAppBindings:
			jsonb("mcp_app_bindings").$type<
				NonNullable<(typeof d1SkillEntries.$inferSelect)["mcpAppBindings"]>
			>(),
		summary: text("summary"),
		tags: jsonb("tags").$type<string[]>(),
		audience:
			jsonb("audience").$type<
				NonNullable<(typeof d1SkillEntries.$inferSelect)["audience"]>
			>(),
		preconditions:
			jsonb("preconditions").$type<NonNullable<SkillEntry["preconditions"]>>(),
		lifecycleState: text("lifecycle_state")
			.$type<NonNullable<SkillEntry["lifecycleState"]>>()
			.default("draft"),
		archivedFrom:
			jsonb("archived_from").$type<
				NonNullable<(typeof d1SkillEntries.$inferSelect)["archivedFrom"]>
			>(),
		reviewFlaggedAt: text("review_flagged_at"),
		reviewFlagReason: text("review_flag_reason"),
		paceLayer: text("pace_layer")
			.$type<NonNullable<(typeof d1SkillEntries.$inferSelect)["paceLayer"]>>()
			.notNull()
			.default("innovation"),
		proposedByTediId: text("proposed_by_tedi_id"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_skill_entries_tedi").on(t.tediId),
		index("idx_skill_entries_domain").on(t.domainId),
		index("idx_skill_entries_visibility").on(t.visibility),
		index("idx_skill_entries_org_domain").on(t.organizationId, t.domainId),
		index("idx_skill_entries_supersedes").on(t.supersedesId),
		index("idx_skill_entries_source_skill").on(t.sourceSkillId),
		index("idx_skill_entries_app").on(t.appId),
		index("idx_skill_entries_org_app").on(t.organizationId, t.appId),
		index("idx_skill_entries_org_folder").on(t.organizationId, t.folderPath),
		index("idx_skill_entries_org_visibility").on(
			t.organizationId,
			t.visibility,
		),
		uniqueIndex("uniq_skill_entries_org_slug").on(t.organizationId, t.slug),
		index("idx_skill_entries_lifecycle").on(t.lifecycleState),
		index("idx_skill_entries_pace_layer").on(t.paceLayer),
		index("idx_skill_entries_org_updated").on(
			t.organizationId,
			t.updatedAt,
			t.successCount,
			t.id,
		),
		index("idx_skill_entries_org_tedi_supersedes").on(
			t.organizationId,
			t.tediId,
			t.supersedesId,
			t.lifecycleState,
		),
		foreignKey({
			name: "skill_entries_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "skill_entries_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "skill_entries_domain_id_memory_domains_id_fk",
			columns: [t.domainId],
			foreignColumns: [memoryDomains.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "skill_entries_source_skill_id_skill_entries_id_fk",
			columns: [t.sourceSkillId],
			foreignColumns: [t.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "skill_entries_app_id_apps_id_fk",
			columns: [t.appId],
			foreignColumns: [apps.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const skillRunAdmissionDedup = pgTable(
	"skill_run_admission_dedup",
	{
		fingerprint: text("fingerprint").primaryKey(),
		runId: text("run_id").notNull(),
		expiresAt: text("expires_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_skill_run_admission_dedup_expires").on(t.expiresAt),
		index("idx_skill_run_admission_dedup_run").on(t.runId),
	],
);
export const skillRunArtifacts = pgTable(
	"skill_run_artifacts",
	{
		id: text("id").primaryKey(),
		runId: text("run_id").notNull(),
		path: text("path").notNull(),
		mimeType: text("mime_type").notNull().default("application/json"),
		sizeBytes: bigint("size_bytes", { mode: "number" }).notNull().default(0),
		contentInline: text("content_inline"),
		contentR2Key: text("content_r2_key"),
		sha256: text("sha256"),
		attempt: bigint("attempt", { mode: "number" }).notNull().default(1),
		outcome: text("outcome")
			.$type<
				NonNullable<(typeof d1SkillRunArtifacts.$inferSelect)["outcome"]>
			>()
			.notNull()
			.default("success"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_skill_run_artifacts_path").on(t.runId, t.path),
		index("idx_skill_run_artifacts_created").on(t.createdAt),
		foreignKey({
			name: "skill_run_artifacts_run_id_skill_runs_id_fk",
			columns: [t.runId],
			foreignColumns: [skillRuns.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const skillRunEffectObservations = pgTable(
	"skill_run_effect_observations",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		skillRunId: text("skill_run_id").notNull(),
		workItemId: text("work_item_id"),
		source: text("source", { enum: ["human_attestation"] })
			.notNull()
			.default("human_attestation"),
		observerUserId: text("observer_user_id").notNull(),
		observedState: text("observed_state", {
			enum: ["confirmed", "contradicted", "uncertain"],
		}).notNull(),
		evidenceRef: text("evidence_ref").notNull(),
		effectNote: text("effect_note").notNull(),
		observedAt: text("observed_at").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		index("idx_skill_run_effect_observations_org_run").on(
			t.organizationId,
			t.skillRunId,
			t.createdAt,
		),
		uniqueIndex("uniq_skill_run_effect_observation_user_ref").on(
			t.organizationId,
			t.skillRunId,
			t.observerUserId,
			t.evidenceRef,
		),
		foreignKey({
			name: "skill_run_effect_observations_organization_id_organizations_id_",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "skill_run_effect_observations_skill_run_id_skill_runs_id_fk",
			columns: [t.skillRunId],
			foreignColumns: [skillRuns.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "skill_run_effect_observations_work_item_id_work_items_id_fk",
			columns: [t.workItemId],
			foreignColumns: [workItems.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const skillRuns = pgTable(
	"skill_runs",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		skillId: text("skill_id").notNull(),
		tediId: text("tedi_id").notNull(),
		workflowInstanceId: text("workflow_instance_id").notNull(),
		executionEpoch: bigint("execution_epoch", { mode: "number" })
			.notNull()
			.default(0),
		restartRequestedAt: text("restart_requested_at"),
		restartCommandId: text("restart_command_id"),
		workflowRetiredAt: text("workflow_retired_at"),
		runtimeEnvironment: text("runtime_environment", {
			enum: ["development", "staging", "production"],
		}).notNull(),
		lastReconciledAt: text("last_reconciled_at"),
		status: text("status", {
			enum: ["queued", "running", "paused", "completed", "failed", "canceled"],
		})
			.notNull()
			.default("queued"),
		params: jsonb("params").$type<Record<string, JsonValue>>(),
		result: jsonb("result").$type<JsonValue>(),
		error: text("error"),
		resourceAccessEnvelope: jsonb(
			"resource_access_envelope",
		).$type<OsDerivedAccessEnvelope>(),
		capabilityManifest: jsonb("capability_manifest").$type<
			Record<string, JsonValue>
		>(),
		costSummary: jsonb("cost_summary").$type<SkillRunCostSummary>(),
		workflowSource: text("workflow_source"),
		workflowSourceHash: text("workflow_source_hash"),
		skillDoc: text("skill_doc"),
		skillRevision: bigint("skill_revision", { mode: "number" }),
		skillSlug: text("skill_slug"),
		startedAt: text("started_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		completedAt: text("completed_at"),
		pausedAt: text("paused_at"),
		createdBy: text("created_by"),
		certification: boolean("certification").default(false),
		workItemId: text("work_item_id"),
		originTediRunId: text("origin_tedi_run_id"),
		sensitiveDataLatch: jsonb(
			"sensitive_data_latch",
		).$type<SensitiveDataLatch>(),
	},
	(t) => [
		index("idx_skill_runs_completed").on(t.completedAt),
		index("idx_skill_runs_org_work_environment").on(
			t.organizationId,
			t.workItemId,
			t.runtimeEnvironment,
		),
		index("idx_skill_runs_org_status").on(t.organizationId, t.status),
		index("idx_skill_runs_skill").on(t.skillId),
		index("idx_skill_runs_tedi_started").on(t.tediId, t.startedAt),
		index("idx_skill_runs_reconcile").on(
			t.runtimeEnvironment,
			t.lastReconciledAt,
		),
		uniqueIndex("uniq_skill_runs_workflow_instance").on(t.workflowInstanceId),
		foreignKey({
			name: "skill_runs_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "skill_runs_skill_id_skill_entries_id_fk",
			columns: [t.skillId],
			foreignColumns: [skillEntries.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "skill_runs_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		index("idx_skill_runs_reconcile_pending")
			.on(
				t.runtimeEnvironment,
				sql`COALESCE(last_reconciled_at, started_at)`,
				t.startedAt,
			)
			.where(
				sql`((workflow_retired_at IS NULL) AND ((status = ANY (ARRAY['queued'::text, 'running'::text, 'paused'::text])) OR (restart_requested_at IS NOT NULL) OR ((status = 'failed'::text) AND ((translate(error, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'::text, 'abcdefghijklmnopqrstuvwxyz'::text) ~~ like_escape('workflow_admission_create_failed:%'::text, ''::text)) OR (translate(error, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'::text, 'abcdefghijklmnopqrstuvwxyz'::text) ~~ like_escape('workflow_admission_pending:%'::text, ''::text))))))`,
			),
	],
);
export const skillSchedules = pgTable(
	"skill_schedules",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		skillId: text("skill_id").notNull(),
		tediId: text("tedi_id").notNull(),
		cron: text("cron").notNull(),
		params: jsonb("params").$type<Record<string, JsonValue>>().notNull(),
		enabled: boolean("enabled").notNull().default(true),
		nextFireAt: text("next_fire_at").notNull(),
		lastFireAt: text("last_fire_at"),
		lastRunId: text("last_run_id"),
		lastError: text("last_error"),
		lastBudgetBlockedAt: text("last_budget_blocked_at"),
		lastBudgetBlockedReason: text("last_budget_blocked_reason"),
		lastBudgetResetAt: text("last_budget_reset_at"),
		lastBudgetAdmissionClass: text("last_budget_admission_class").$type<
			"background" | "governed_learning"
		>(),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_skill_schedules_skill").on(t.skillId),
		index("idx_skill_schedules_due").on(t.enabled, t.nextFireAt),
		index("idx_skill_schedules_org").on(t.organizationId),
		index("idx_skill_schedules_tedi").on(t.tediId),
		foreignKey({
			name: "skill_schedules_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "skill_schedules_skill_id_skill_entries_id_fk",
			columns: [t.skillId],
			foreignColumns: [skillEntries.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "skill_schedules_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const skillUsageEvents = pgTable(
	"skill_usage_events",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id"),
		skillId: text("skill_id").notNull(),
		runId: text("run_id").notNull(),
		executionEpoch: bigint("execution_epoch", { mode: "number" })
			.notNull()
			.default(0),
		source: text("source")
			.$type<NonNullable<(typeof d1SkillUsageEvents.$inferSelect)["source"]>>()
			.notNull(),
		outcome: text("outcome").$type<SkillUsageOutcome>().notNull(),
		error: text("error"),
		startedAt: text("started_at"),
		finishedAt: text("finished_at"),
		durationMs: bigint("duration_ms", { mode: "number" }),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_skill_usage_events_run").on(t.runId, t.executionEpoch),
		index("idx_skill_usage_events_skill_outcome").on(t.skillId, t.outcome),
		index("idx_skill_usage_events_tedi_created").on(t.tediId, t.createdAt),
		index("idx_skill_usage_events_org_created").on(
			t.organizationId,
			t.createdAt,
		),
		index("idx_skill_usage_events_created").on(t.createdAt),
		foreignKey({
			name: "skill_usage_events_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "skill_usage_events_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "skill_usage_events_skill_id_skill_entries_id_fk",
			columns: [t.skillId],
			foreignColumns: [skillEntries.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const skillWorkflowSources = pgTable(
	"skill_workflow_sources",
	{
		skillId: text("skill_id").notNull(),
		sha256: text("sha256").notNull(),
		workflowSource: text("workflow_source").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.skillId, t.sha256] }),
		foreignKey({
			name: "skill_workflow_sources_skill_id_skill_entries_id_fk",
			columns: [t.skillId],
			foreignColumns: [skillEntries.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const stripeWebhookEvents = pgTable(
	"stripe_webhook_events",
	{
		eventId: text("event_id").primaryKey(),
		eventType: text("event_type").notNull(),
		entityKey: text("entity_key").notNull(),
		eventCreatedAt: bigint("event_created_at", { mode: "number" }).notNull(),
		status: text("status")
			.$type<StripeWebhookEventStatus>()
			.notNull()
			.default("processing"),
		attemptCount: bigint("attempt_count", { mode: "number" })
			.notNull()
			.default(1),
		leaseExpiresAt: text("lease_expires_at"),
		outcome: text("outcome"),
		lastError: text("last_error"),
		processedAt: text("processed_at"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_stripe_webhook_entity_created").on(
			t.entityKey,
			t.eventCreatedAt,
		),
		index("idx_stripe_webhook_status_lease").on(t.status, t.leaseExpiresAt),
	],
);
export const tediApprovalExecutionReceipts = pgTable(
	"tedi_approval_execution_receipts",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		approvalRequestId: text("approval_request_id").notNull(),
		idempotencyKey: text("idempotency_key").notNull(),
		canonicalInputHash: text("canonical_input_hash").notNull(),
		recordHash: text("record_hash").notNull(),
		baselineFenceOutcome: text("baseline_fence_outcome")
			.$type<
				NonNullable<
					(typeof d1TediApprovalExecutionReceipts.$inferSelect)["baselineFenceOutcome"]
				>
			>()
			.notNull(),
		outcome: text("outcome")
			.$type<
				NonNullable<
					(typeof d1TediApprovalExecutionReceipts.$inferSelect)["outcome"]
				>
			>()
			.notNull(),
		observedResult:
			jsonb("observed_result").$type<
				NonNullable<
					(typeof d1TediApprovalExecutionReceipts.$inferSelect)["observedResult"]
				>
			>(),
		observedError:
			jsonb("observed_error").$type<
				NonNullable<
					(typeof d1TediApprovalExecutionReceipts.$inferSelect)["observedError"]
				>
			>(),
		providerReceiptRefs: jsonb("provider_receipt_refs")
			.$type<
				NonNullable<
					(typeof d1TediApprovalExecutionReceipts.$inferSelect)["providerReceiptRefs"]
				>
			>()
			.notNull(),
		executedAt: text("executed_at").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_approval_execution_receipt_idempotency").on(
			t.organizationId,
			t.approvalRequestId,
			t.idempotencyKey,
		),
		index("idx_approval_execution_receipts_request_executed").on(
			t.organizationId,
			t.approvalRequestId,
			t.executedAt,
		),
		foreignKey({
			name: "tedi_approval_execution_receipts_organization_id_organizations_",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_approval_execution_receipts_approval_request_id_tedi_appro",
			columns: [t.approvalRequestId],
			foreignColumns: [tediApprovalRequests.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediApprovalRequests = pgTable(
	"tedi_approval_requests",
	{
		sequence: bigint("sequence", {
			mode: "number",
		}).generatedByDefaultAsIdentity(),
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		orgId: text("org_id").notNull(),
		actionType: text("action_type").notNull(),
		description: text("description").notNull(),
		payload: jsonb("payload").$type<Record<string, JsonValue>>().notNull(),
		workItemId: text("work_item_id"),
		executionStatus: text("execution_status"),
		executionDismissedAt: text("execution_dismissed_at"),
		consumedAt: text("consumed_at"),
		delegatedOwnerId: text("delegated_owner_id"),
		status: text("status").$type<ApprovalStatus>().notNull().default("pending"),
		createdAt: text("created_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		resolvedAt: text("resolved_at"),
		resolvedBy: text("resolved_by"),
		resolution: text("resolution"),
		workflowId: text("workflow_id"),
	},
	(t) => [
		index("idx_approval_requests_org_action_work_status").on(
			t.orgId,
			t.actionType,
			t.workItemId,
			t.status,
		),
		index("idx_approval_requests_execution_attention").on(
			t.orgId,
			t.status,
			t.actionType,
			t.executionDismissedAt,
			t.executionStatus,
			t.expiresAt,
		),
		index("idx_approval_requests_unconsumed").on(
			t.consumedAt,
			t.executionStatus,
			t.expiresAt,
		),
		index("idx_approval_requests_resolved").on(t.resolvedAt),
		index("idx_approval_requests_delegated_owner")
			.on(t.orgId, t.delegatedOwnerId, t.resolvedAt)
			.where(sql`${t.delegatedOwnerId} IS NOT NULL`),
		index("idx_approval_requests_org_created").on(t.orgId, t.createdAt),
		index("idx_approval_requests_org_status_created").on(
			t.orgId,
			t.status,
			t.createdAt,
		),
		index("idx_approval_requests_tedi_status").on(t.tediId, t.status),
		index("idx_approval_requests_pending_expiry")
			.on(t.expiresAt)
			.where(sql`${t.status} = 'pending'`),
		index("idx_approval_requests_open_execution")
			.on(t.executionStatus, t.expiresAt)
			.where(
				sql`${t.status} = 'approved' AND ${t.actionType} = 'mcp.tool_call' AND ${t.executionStatus} IN ('queued', 'running', 'failed') AND ${t.executionDismissedAt} IS NULL`,
			),
		index("idx_approval_requests_sequence").on(t.sequence),
		foreignKey({
			name: "tedi_approval_requests_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_approval_requests_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediArtifactContributionReceipts = pgTable(
	"tedi_artifact_contribution_receipts",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		artifactId: text("artifact_id").notNull(),
		producerRuntimeEventId: text("producer_runtime_event_id").notNull(),
		conversationId: text("conversation_id").notNull(),
		runId: text("run_id").notNull(),
		contentDigest: text("content_digest").notNull(),
		observationDigest: text("observation_digest").notNull(),
		observations: jsonb("observations").notNull(),
		completeness: text("completeness").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_tedi_artifact_contribution_receipts_artifact").on(
			t.artifactId,
		),
		index("idx_tedi_artifact_contribution_receipts_tedi_created").on(
			t.organizationId,
			t.tediId,
			t.createdAt,
		),
		foreignKey({
			name: "tedi_artifact_contribution_receipts_organization_id_organizatio",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_artifact_contribution_receipts_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_artifact_contribution_receipts_artifact_id_tedi_artifacts_",
			columns: [t.artifactId],
			foreignColumns: [tediArtifacts.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediArtifacts = pgTable(
	"tedi_artifacts",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		conversationId: text("conversation_id"),
		runId: text("run_id"),
		messageId: text("message_id"),
		kind: text("kind").$type<TediArtifactKind>().notNull(),
		name: text("name").notNull(),
		mimeType: text("mime_type"),
		uri: text("uri"),
		sizeBytes: bigint("size_bytes", { mode: "number" }),
		metadata: jsonb("metadata").$type<NonNullable<TediArtifact["metadata"]>>(),
		accessClassification: text("access_classification").$type<
			NonNullable<TediArtifact["accessClassification"]>
		>(),
		contentDigest: text("content_digest"),
		producerExecutionId: text("producer_execution_id"),
		accessEnvelope: text("access_envelope"),
		publicationState:
			text("publication_state").$type<
				NonNullable<(typeof d1TediArtifacts.$inferSelect)["publicationState"]>
			>(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_tedi_artifacts_org").on(t.organizationId),
		index("idx_tedi_artifacts_tedi_created").on(t.tediId, t.createdAt),
		index("idx_tedi_artifacts_conversation").on(t.tediId, t.conversationId),
		index("idx_tedi_artifacts_run").on(t.tediId, t.runId),
		index("idx_tedi_artifacts_kind").on(t.tediId, t.kind),
		foreignKey({
			name: "tedi_artifacts_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_artifacts_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediCallCosts = pgTable(
	"tedi_call_costs",
	{
		sequence: bigint("sequence", {
			mode: "number",
		}).generatedByDefaultAsIdentity(),
		id: text("id").primaryKey(),
		tediId: text("tedi_id"),
		orgId: text("org_id"),
		gatewayLogId: text("gateway_log_id").notNull(),
		gatewayId: text("gateway_id").notNull(),
		snapshotAt: text("snapshot_at").notNull(),
		model: text("model").notNull(),
		provider: text("provider"),
		providerResource: text("provider_resource"),
		providerBaseUrl: text("provider_base_url"),
		deployment: text("deployment"),
		runId: text("run_id"),
		workItemId: text("work_item_id"),
		billingReservationId: text("billing_reservation_id"),
		sessionKeyHash: text("session_key_hash"),
		sessionType: text("session_type")
			.$type<TediCallCost["sessionType"]>()
			.notNull()
			.default("unattributed"),
		source: text("source").notNull().default("ai-gateway-log"),
		usageKind: text("usage_kind"),
		usageUnit: text("usage_unit"),
		usageQuantity: bigint("usage_quantity", { mode: "number" }),
		inputTokens: bigint("input_tokens", { mode: "number" })
			.notNull()
			.default(0),
		outputTokens: bigint("output_tokens", { mode: "number" })
			.notNull()
			.default(0),
		cacheReadTokens: bigint("cache_read_tokens", { mode: "number" })
			.notNull()
			.default(0),
		cacheWriteTokens: bigint("cache_write_tokens", { mode: "number" })
			.notNull()
			.default(0),
		totalTokens: bigint("total_tokens", { mode: "number" })
			.notNull()
			.default(0),
		estimatedCostUsd: doublePrecision("estimated_cost_usd"),
		executionId: text("provider_execution_id"),
		callDurationMs: doublePrecision("call_duration_ms"),
		rawReportedCostUsd: doublePrecision("raw_reported_cost_usd"),
		rateVersionId: text("provider_rate_version_id"),
		costBasis: text("cost_basis")
			.$type<TediCallCost["costBasis"]>()
			.notNull()
			.default("unknown"),
		costReason: text("cost_reason"),
		sessionCount: bigint("session_count", { mode: "number" })
			.notNull()
			.default(0),
		success: boolean("success").notNull().default(true),
		cached: boolean("cached").notNull().default(false),
		dataQuality: text("data_quality")
			.$type<TediCallCost["dataQuality"]>()
			.notNull()
			.default("ok"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		embeddedAttribution: jsonb(
			"embedded_attribution",
		).$type<EmbeddedUsageAttribution>(),
	},
	(t) => [
		index("idx_call_costs_org").on(t.orgId, t.snapshotAt),
		index("idx_call_costs_created_id").on(t.createdAt, t.id),
		index("idx_call_costs_window").on(t.tediId, t.snapshotAt),
		index("idx_call_costs_model").on(t.tediId, t.model, t.snapshotAt),
		index("idx_call_costs_run").on(t.runId, t.snapshotAt),
		index("idx_call_costs_work_item").on(t.workItemId, t.snapshotAt),
		index("idx_call_costs_billing_reservation").on(t.billingReservationId),
		index("idx_call_costs_reservation_health").on(
			t.billingReservationId,
			t.success,
			t.orgId,
			t.gatewayLogId,
			t.snapshotAt,
		),
		index("idx_call_costs_execution").on(t.executionId),
		uniqueIndex("idx_call_costs_gateway_log_id").on(t.gatewayLogId),
		index("idx_call_costs_gateway_log_id_byte_order").on(
			sql`${t.gatewayLogId} COLLATE "C"`,
		),
		index("idx_call_costs_sequence").on(t.sequence),
		index("idx_call_costs_org_tedi_snapshot").on(
			t.orgId,
			t.tediId,
			t.snapshotAt,
		),
		foreignKey({
			name: "tedi_call_costs_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_call_costs_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		index("idx_call_costs_provider_units_queue")
			.on(t.snapshotAt, t.gatewayLogId)
			.where(sql`(usage_kind IS NOT NULL)`),
		// Keep the gateway ids identical to directCallsWhere in
		// queries/billing/provider-key-attribution.ts.
		index("idx_call_costs_org_own_key_calls")
			.on(t.orgId, t.gatewayId, t.snapshotAt)
			.where(
				sql`${t.gatewayId} IN ('provider-key-attempt', 'provider-test', 'provider-voice', 'provider-key-skill', 'provider-document', 'aws-cloudwatch')`,
			),
	],
);
export const tediControlPlaneBindingHistory = pgTable(
	"tedi_control_plane_binding_history",
	{
		id: text("id").primaryKey().default(sql.raw("gen_random_uuid()::text")),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		kind: text("kind")
			.$type<
				NonNullable<
					(typeof d1TediControlPlaneBindingHistory.$inferSelect)["kind"]
				>
			>()
			.notNull(),
		previousRevisionId: text("previous_revision_id"),
		revisionId: text("revision_id").notNull(),
		changedBy: text("changed_by"),
		changeReason: text("change_reason"),
		effectiveAt: text("effective_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_tedi_control_plane_binding_history_tedi_kind_time").on(
			t.tediId,
			t.kind,
			t.effectiveAt,
		),
		index("idx_tedi_control_plane_binding_history_org").on(t.organizationId),
		foreignKey({
			name: "tedi_control_plane_binding_history_organization_id_organization",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_control_plane_binding_history_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediCronExecutions = pgTable(
	"tedi_cron_executions",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		orgId: text("org_id").notNull(),
		cronName: text("cron_name").notNull(),
		fireKey: text("fire_key").notNull(),
		runId: text("run_id"),
		status: text("status")
			.$type<
				NonNullable<(typeof d1TediCronExecutions.$inferSelect)["status"]>
			>()
			.notNull()
			.default("running"),
		startedAt: text("started_at").notNull(),
		finishedAt: text("finished_at"),
		transitions:
			jsonb("transitions").$type<
				NonNullable<(typeof d1TediCronExecutions.$inferSelect)["transitions"]>
			>(),
		error: text("error"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("idx_tedi_cron_executions_fire").on(t.tediId, t.fireKey),
		index("idx_tedi_cron_executions_name_started").on(
			t.tediId,
			t.cronName,
			t.startedAt,
		),
		index("idx_tedi_cron_executions_org_started").on(t.orgId, t.startedAt),
		index("idx_tedi_cron_executions_created").on(t.createdAt),
		foreignKey({
			name: "tedi_cron_executions_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_cron_executions_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediCuriosityQueue = pgTable(
	"tedi_curiosity_queue",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		organizationId: text("organization_id").notNull(),
		topic: text("topic").notNull(),
		domain: text("domain").notNull(),
		reason: text("reason").notNull(),
		priority: doublePrecision("priority").notNull().default(0.5),
		source: text("source").$type<CuriositySource>().notNull(),
		status: text("status").$type<CuriosityStatus>().notNull().default("queued"),
		factsLearned: bigint("facts_learned", { mode: "number" })
			.notNull()
			.default(0),
		gapsFound: bigint("gaps_found", { mode: "number" }).notNull().default(0),
		completedAt: text("completed_at"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_curiosity_queue_tedi").on(t.tediId),
		index("idx_curiosity_queue_org").on(t.organizationId),
		index("idx_curiosity_queue_status").on(t.status),
		index("idx_curiosity_queue_priority").on(t.priority),
		foreignKey({
			name: "tedi_curiosity_queue_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_curiosity_queue_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediCustomDomains = pgTable(
	"tedi_custom_domains",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		hostname: text("hostname").notNull(),
		status: text("status")
			.$type<NonNullable<(typeof d1TediCustomDomains.$inferSelect)["status"]>>()
			.default("pending"),
		sslStatus: text("ssl_status")
			.$type<
				NonNullable<(typeof d1TediCustomDomains.$inferSelect)["sslStatus"]>
			>()
			.default("pending"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_custom_domain_hostname").on(t.hostname),
		index("idx_custom_domains_tedi").on(t.tediId),
		foreignKey({
			name: "tedi_custom_domains_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediEmailAddresses = pgTable(
	"tedi_email_addresses",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		address: text("address").notNull(),
		localPart: text("local_part").notNull(),
		domain: text("domain").notNull(),
		kind: text("kind")
			.$type<NonNullable<(typeof d1TediEmailAddresses.$inferSelect)["kind"]>>()
			.notNull()
			.default("primary"),
		status: text("status")
			.$type<
				NonNullable<(typeof d1TediEmailAddresses.$inferSelect)["status"]>
			>()
			.notNull()
			.default("active"),
		routingPolicy:
			jsonb("routing_policy").$type<
				NonNullable<(typeof d1TediEmailAddresses.$inferSelect)["routingPolicy"]>
			>(),
		createdBy: text("created_by"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_tedi_email_address").on(t.address),
		index("idx_tedi_email_addresses_tedi").on(t.tediId, t.status),
		index("idx_tedi_email_addresses_org").on(t.organizationId, t.status),
		foreignKey({
			name: "tedi_email_addresses_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_email_addresses_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediEmailAttachments = pgTable(
	"tedi_email_attachments",
	{
		id: text("id").primaryKey(),
		messageId: text("message_id").notNull(),
		filename: text("filename"),
		contentType: text("content_type"),
		size: bigint("size", { mode: "number" }),
		r2Key: text("r2_key"),
		contentId: text("content_id"),
		disposition: text("disposition"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_tedi_email_attachments_message").on(t.messageId),
		foreignKey({
			name: "tedi_email_attachments_message_id_tedi_email_messages_id_fk",
			columns: [t.messageId],
			foreignColumns: [tediEmailMessages.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediEmailEvents = pgTable(
	"tedi_email_events",
	{
		id: text("id").primaryKey(),
		messageId: text("message_id"),
		threadId: text("thread_id"),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		eventType: text("event_type").notNull(),
		provider: text("provider"),
		payload:
			jsonb("payload_json").$type<
				NonNullable<(typeof d1TediEmailEvents.$inferSelect)["payload"]>
			>(),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_tedi_email_events_message").on(t.messageId),
		index("idx_tedi_email_events_thread").on(t.threadId),
		index("idx_tedi_email_events_tedi_created").on(t.tediId, t.createdAt),
		foreignKey({
			name: "tedi_email_events_message_id_tedi_email_messages_id_fk",
			columns: [t.messageId],
			foreignColumns: [tediEmailMessages.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_email_events_thread_id_tedi_email_threads_id_fk",
			columns: [t.threadId],
			foreignColumns: [tediEmailThreads.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_email_events_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_email_events_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediEmailMessages = pgTable(
	"tedi_email_messages",
	{
		id: text("id").primaryKey(),
		threadId: text("thread_id").notNull(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		direction: text("direction")
			.$type<
				NonNullable<(typeof d1TediEmailMessages.$inferSelect)["direction"]>
			>()
			.notNull(),
		fromAddr: text("from_addr").notNull(),
		from: jsonb("from_json").$type<
			NonNullable<(typeof d1TediEmailMessages.$inferSelect)["from"]>
		>(),
		to: jsonb("to_json")
			.$type<NonNullable<(typeof d1TediEmailMessages.$inferSelect)["to"]>>()
			.notNull(),
		cc: jsonb("cc_json").$type<
			NonNullable<(typeof d1TediEmailMessages.$inferSelect)["cc"]>
		>(),
		bcc: jsonb("bcc_json").$type<
			NonNullable<(typeof d1TediEmailMessages.$inferSelect)["bcc"]>
		>(),
		replyTo:
			jsonb("reply_to_json").$type<
				NonNullable<(typeof d1TediEmailMessages.$inferSelect)["replyTo"]>
			>(),
		subject: text("subject").notNull(),
		bodyPreview: text("body_preview"),
		textBody: text("text_body"),
		htmlR2Key: text("html_r2_key"),
		rawR2Key: text("raw_r2_key"),
		messageIdHeader: text("message_id_header"),
		inReplyTo: text("in_reply_to"),
		references:
			jsonb("references_json").$type<
				NonNullable<(typeof d1TediEmailMessages.$inferSelect)["references"]>
			>(),
		providerMessageId: text("provider_message_id"),
		receivedAt: text("received_at"),
		sentAt: text("sent_at"),
		readAt: text("read_at"),
		archivedAt: text("archived_at"),
		spamScore: doublePrecision("spam_score"),
		status: text("status")
			.$type<NonNullable<(typeof d1TediEmailMessages.$inferSelect)["status"]>>()
			.notNull(),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_tedi_email_messages_thread").on(t.threadId, t.createdAt),
		index("idx_tedi_email_messages_tedi_created").on(t.tediId, t.createdAt),
		index("idx_tedi_email_messages_message_id").on(t.tediId, t.messageIdHeader),
		index("idx_tedi_email_messages_unread").on(t.tediId, t.readAt, t.direction),
		foreignKey({
			name: "tedi_email_messages_thread_id_tedi_email_threads_id_fk",
			columns: [t.threadId],
			foreignColumns: [tediEmailThreads.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_email_messages_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_email_messages_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediEmailThreads = pgTable(
	"tedi_email_threads",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		subjectNorm: text("subject_norm").notNull(),
		participants:
			jsonb("participants_json").$type<
				NonNullable<(typeof d1TediEmailThreads.$inferSelect)["participants"]>
			>(),
		lastMessageAt: text("last_message_at").notNull(),
		status: text("status")
			.$type<NonNullable<(typeof d1TediEmailThreads.$inferSelect)["status"]>>()
			.notNull()
			.default("open"),
		labels:
			jsonb("labels_json").$type<
				NonNullable<(typeof d1TediEmailThreads.$inferSelect)["labels"]>
			>(),
		unreadCount: bigint("unread_count", { mode: "number" })
			.notNull()
			.default(0),
		senderTrust: text("sender_trust")
			.$type<
				NonNullable<(typeof d1TediEmailThreads.$inferSelect)["senderTrust"]>
			>()
			.notNull()
			.default("trusted"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_tedi_email_threads_tedi_last").on(t.tediId, t.lastMessageAt),
		index("idx_tedi_email_threads_org").on(t.organizationId),
		index("idx_tedi_email_threads_status").on(t.tediId, t.status),
		index("idx_tedi_email_threads_subject").on(t.tediId, t.subjectNorm),
		foreignKey({
			name: "tedi_email_threads_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_email_threads_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediEmailTrustedRecipients = pgTable(
	"tedi_email_trusted_recipients",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		address: text("address").notNull(),
		createdBy: text("created_by").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		revokedAt: text("revoked_at"),
		revokedBy: text("revoked_by"),
	},
	(t) => [
		uniqueIndex("uniq_tedi_email_trusted_recipient_active")
			.on(t.tediId, t.address)
			.where(sql`${t.revokedAt} IS NULL`),
		index("idx_tedi_email_trusted_recipients_org_tedi").on(
			t.organizationId,
			t.tediId,
		),
		foreignKey({
			name: "tedi_email_trusted_recipients_organization_id_organizations_id_",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_email_trusted_recipients_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediEntrustmentGrants = pgTable(
	"tedi_entrustment_grants",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		roleAssignmentId: text("role_assignment_id"),
		activityId: text("activity_id").notNull(),
		level: text("level")
			.$type<
				NonNullable<(typeof d1TediEntrustmentGrants.$inferSelect)["level"]>
			>()
			.notNull()
			.default("observe"),
		status: text("status")
			.$type<
				NonNullable<(typeof d1TediEntrustmentGrants.$inferSelect)["status"]>
			>()
			.notNull()
			.default("active"),
		scope: jsonb("scope")
			.$type<
				NonNullable<(typeof d1TediEntrustmentGrants.$inferSelect)["scope"]>
			>()
			.notNull(),
		revision: bigint("revision", { mode: "number" }).notNull().default(1),
		lastCertifiedAt: text("last_certified_at"),
		expiresAt: text("expires_at"),
		nextReviewAt: text("next_review_at").notNull(),
		restrictedAt: text("restricted_at"),
		reason: text("reason"),
		lastDecisionId: text("last_decision_id").notNull(),
		activityVersion: bigint("activity_version", { mode: "number" }).notNull(),
		rubricHash: text("rubric_hash").notNull(),
		evidencePolicyHash: text("evidence_policy_hash").notNull(),
		evidenceSnapshotHash: text("evidence_snapshot_hash").notNull(),
		grantedByType: text("granted_by_type")
			.$type<
				NonNullable<
					(typeof d1TediEntrustmentGrants.$inferSelect)["grantedByType"]
				>
			>()
			.notNull(),
		grantedById: text("granted_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_tedi_entrustment_grant_activity").on(
			t.tediId,
			t.activityId,
		),
		index("idx_tedi_entrustment_grant_org_status").on(
			t.organizationId,
			t.status,
		),
		index("idx_tedi_entrustment_grant_expiry").on(t.status, t.expiresAt),
		foreignKey({
			name: "tedi_entrustment_grants_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_entrustment_grants_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_entrustment_grants_role_assignment_id_tedi_role_assignment",
			columns: [t.roleAssignmentId],
			foreignColumns: [tediRoleAssignments.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_entrustment_grants_activity_id_entrustable_activities_id_f",
			columns: [t.activityId],
			foreignColumns: [entrustableActivities.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_entrustment_grants_last_decision_id_promotion_decisions_id",
			columns: [t.lastDecisionId],
			foreignColumns: [promotionDecisions.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const tediExpertise = pgTable(
	"tedi_expertise",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		domainId: text("domain_id").notNull(),
		factCount: bigint("fact_count", { mode: "number" }).notNull().default(0),
		avgConfidence: doublePrecision("avg_confidence").notNull().default(0),
		expertiseLevel: text("expertise_level")
			.$type<ExpertiseLevel>()
			.notNull()
			.default("novice"),
		lastActivityAt: text("last_activity_at"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_tedi_domain").on(t.tediId, t.domainId),
		index("idx_tedi_expertise_domain").on(t.domainId),
		foreignKey({
			name: "tedi_expertise_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_expertise_domain_id_memory_domains_id_fk",
			columns: [t.domainId],
			foreignColumns: [memoryDomains.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
	],
);
export const tediGrowthSnapshots = pgTable(
	"tedi_growth_snapshots",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		tediId: text("tedi_id").notNull(),
		orgId: text("org_id").notNull(),
		snapshotDate: text("snapshot_date").notNull(),
		metrics: jsonb("metrics")
			.$type<import("../schema/tedi-growth-snapshots").GrowthSnapshotMetrics>()
			.notNull(),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_growth_snapshot_tedi_date").on(t.tediId, t.snapshotDate),
		index("idx_growth_snapshot_org").on(t.orgId),
		foreignKey({
			name: "tedi_growth_snapshots_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_growth_snapshots_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediMemoryDocuments = pgTable(
	"tedi_memory_documents",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		kind: text("kind").$type<TediMemoryDocumentKind>().notNull(),
		name: text("name").notNull(),
		version: bigint("version", { mode: "number" }).notNull(),
		revision: jsonb("revision").$type<MemoryRevision>(),
		sections: jsonb("sections").$type<Record<string, string>>(),
		description: text("description"),
		content: text("content"),
		removed: boolean("removed").notNull().default(false),
		charCount: bigint("char_count", { mode: "number" }).notNull(),
		authorType: text("author_type").$type<TediMemoryAuthorType>().notNull(),
		authorId: text("author_id").notNull(),
		changeSummary: text("change_summary").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uq_tedi_memory_documents_version").on(
			t.organizationId,
			t.tediId,
			t.kind,
			t.name,
			t.version,
		),
		index("idx_tedi_memory_documents_tedi").on(t.tediId),
		foreignKey({
			name: "tedi_memory_documents_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_memory_documents_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediMemoryStoreRoutes = pgTable(
	"tedi_memory_store_routes",
	{
		organizationId: text("organization_id").primaryKey(),
		plane: text("plane").$type<TediMemoryStorePlane>().notNull(),
		parityDigest: text("parity_digest"),
		updatedBy: text("updated_by").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		foreignKey({
			name: "tedi_memory_store_routes_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediMuscleMemory = pgTable(
	"tedi_muscle_memory",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		organizationId: text("organization_id").notNull(),
		kind: text("kind").$type<MuscleMemoryKind>().notNull(),
		name: text("name").notNull(),
		description: text("description"),
		r2Path: text("r2_path"),
		usageCount: bigint("usage_count", { mode: "number" }).notNull().default(0),
		successCount: bigint("success_count", { mode: "number" })
			.notNull()
			.default(0),
		failureCount: bigint("failure_count", { mode: "number" })
			.notNull()
			.default(0),
		lastUsedAt: text("last_used_at"),
		origin: text("origin").$type<MuscleMemoryOrigin>().notNull(),
		version: bigint("version", { mode: "number" }).notNull().default(1),
		sourceSkillId: text("source_skill_id"),
		codeModule: text("code_module"),
		allowedNamespaces: jsonb("allowed_namespaces").$type<string[]>(),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_muscle_memory_org").on(t.organizationId),
		index("idx_muscle_memory_kind").on(t.kind),
		index("idx_muscle_memory_origin").on(t.origin),
		index("idx_muscle_memory_source_skill").on(t.sourceSkillId),
		uniqueIndex("idx_muscle_memory_tedi_name").on(t.tediId, t.name),
		foreignKey({
			name: "tedi_muscle_memory_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_muscle_memory_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_muscle_memory_source_skill_id_skill_entries_id_fk",
			columns: [t.sourceSkillId],
			foreignColumns: [skillEntries.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const tediObjectives = pgTable(
	"tedi_objectives",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id"),
		accountableOwnerType: text("accountable_owner_type")
			.$type<
				NonNullable<
					(typeof d1TediObjectives.$inferSelect)["accountableOwnerType"]
				>
			>()
			.notNull(),
		accountableOwnerId: text("accountable_owner_id").notNull(),
		orgId: text("org_id").notNull(),
		purposeCharterId: text("purpose_charter_id"),
		title: text("title").notNull(),
		description: text("description"),
		approach: text("approach"),
		successCriteria: text("success_criteria"),
		constraints: text("constraints"),
		type: text("type")
			.$type<NonNullable<(typeof d1TediObjectives.$inferSelect)["type"]>>()
			.notNull()
			.default("standing"),
		status: text("status")
			.$type<NonNullable<(typeof d1TediObjectives.$inferSelect)["status"]>>()
			.notNull()
			.default("active"),
		riskLevel: text("risk_level")
			.$type<NonNullable<(typeof d1TediObjectives.$inferSelect)["riskLevel"]>>()
			.notNull()
			.default("medium"),
		priority: bigint("priority", { mode: "number" }).notNull().default(0),
		linkedDomains: jsonb("linked_domains")
			.$type<
				NonNullable<(typeof d1TediObjectives.$inferSelect)["linkedDomains"]>
			>()
			.default([]),
		gateConfig: jsonb("gate_config")
			.$type<
				NonNullable<(typeof d1TediObjectives.$inferSelect)["gateConfig"]>
			>()
			.default({}),
		budgetConfig: jsonb("budget_config")
			.$type<
				NonNullable<(typeof d1TediObjectives.$inferSelect)["budgetConfig"]>
			>()
			.default({}),
		progress: jsonb("progress")
			.$type<NonNullable<(typeof d1TediObjectives.$inferSelect)["progress"]>>()
			.default({}),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at"),
		completedAt: text("completed_at"),
	},
	(t) => [
		index("idx_objectives_status_id").on(t.status, t.id),
		index("idx_objectives_org_status_id").on(t.orgId, t.status, t.id),
		index("idx_objectives_purpose_charter").on(t.purposeCharterId),
		index("idx_objectives_tedi_status").on(t.tediId, t.status),
		index("idx_objectives_tedi_type").on(t.tediId, t.type),
		foreignKey({
			name: "tedi_objectives_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_objectives_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediOptimizationSignals = pgTable(
	"tedi_optimization_signals",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		organizationId: text("organization_id").notNull(),
		type: text("type").$type<OptimizationSignalType>().notNull(),
		source: text("source").$type<OptimizationSignalSource>().notNull(),
		domain: text("domain").notNull(),
		evidence: jsonb("evidence").$type<string[]>().notNull(),
		suggestedAction: text("suggested_action").notNull(),
		estimatedImpact: doublePrecision("estimated_impact").notNull().default(0.5),
		estimatedEffort: doublePrecision("estimated_effort").notNull().default(0.5),
		roi: doublePrecision("roi").notNull().default(1),
		status: text("status")
			.$type<OptimizationSignalStatus>()
			.notNull()
			.default("detected"),
		resolvedAt: text("resolved_at"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_optimization_signals_tedi").on(t.tediId),
		index("idx_optimization_signals_org").on(t.organizationId),
		index("idx_optimization_signals_status").on(t.status),
		index("idx_optimization_signals_roi").on(t.roi),
		foreignKey({
			name: "tedi_optimization_signals_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_optimization_signals_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediOwnerPermissions = pgTable(
	"tedi_owner_permissions",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		activityId: text("activity_id").notNull(),
		setting: text("setting")
			.$type<
				NonNullable<(typeof d1TediOwnerPermissions.$inferSelect)["setting"]>
			>()
			.notNull(),
		revision: bigint("revision", { mode: "number" }).notNull().default(1),
		setByUserId: text("set_by_user_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_tedi_owner_permission_activity").on(
			t.tediId,
			t.activityId,
		),
		index("idx_tedi_owner_permission_org").on(t.organizationId, t.tediId),
		foreignKey({
			name: "tedi_owner_permissions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_owner_permissions_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_owner_permissions_activity_id_entrustable_activities_id_fk",
			columns: [t.activityId],
			foreignColumns: [entrustableActivities.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_tedi_owner_permission_setting",
			sql`${t.setting} IN ('granted', 'removed')`,
		),
		check("chk_tedi_owner_permission_revision", sql`${t.revision} > 0`),
	],
);
export const tediPluginEvents = pgTable(
	"tedi_plugin_events",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		pluginId: text("plugin_id").notNull(),
		tediId: text("tedi_id"),
		eventType: text("event_type").notNull(),
		payload:
			jsonb("payload").$type<
				NonNullable<(typeof d1TediPluginEvents.$inferSelect)["payload"]>
			>(),
		status: text("status")
			.$type<NonNullable<(typeof d1TediPluginEvents.$inferSelect)["status"]>>()
			.default("pending"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		processedAt: text("processed_at"),
	},
	(t) => [
		index("idx_plugin_events_org").on(t.orgId),
		index("idx_plugin_events_plugin").on(t.pluginId),
		index("idx_plugin_events_tedi").on(t.tediId),
		index("idx_plugin_events_status").on(t.status),
		index("idx_plugin_events_type").on(t.eventType),
		foreignKey({
			name: "tedi_plugin_events_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_plugin_events_plugin_id_tedi_plugins_id_fk",
			columns: [t.pluginId],
			foreignColumns: [tediPlugins.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_plugin_events_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const tediPluginInstalls = pgTable(
	"tedi_plugin_installs",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		pluginId: text("plugin_id").notNull(),
		tediId: text("tedi_id"),
		config:
			jsonb("config").$type<
				NonNullable<(typeof d1TediPluginInstalls.$inferSelect)["config"]>
			>(),
		permissionsGranted: jsonb("permissions_granted").$type<
			NonNullable<
				(typeof d1TediPluginInstalls.$inferSelect)["permissionsGranted"]
			>
		>(),
		status: text("status")
			.$type<
				NonNullable<(typeof d1TediPluginInstalls.$inferSelect)["status"]>
			>()
			.default("installed"),
		installedAt: text("installed_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_plugin_installs_org").on(t.orgId),
		index("idx_plugin_installs_plugin").on(t.pluginId),
		index("idx_plugin_installs_tedi").on(t.tediId),
		index("idx_plugin_installs_status").on(t.status),
		foreignKey({
			name: "tedi_plugin_installs_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_plugin_installs_plugin_id_tedi_plugins_id_fk",
			columns: [t.pluginId],
			foreignColumns: [tediPlugins.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_plugin_installs_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const tediPlugins = pgTable(
	"tedi_plugins",
	{
		id: text("id").primaryKey(),
		slug: text("slug").notNull().unique(),
		name: text("name").notNull(),
		description: text("description"),
		type: text("type")
			.$type<NonNullable<(typeof d1TediPlugins.$inferSelect)["type"]>>()
			.notNull(),
		version: text("version").notNull(),
		manifest:
			jsonb("manifest").$type<
				NonNullable<(typeof d1TediPlugins.$inferSelect)["manifest"]>
			>(),
		status: text("status")
			.$type<NonNullable<(typeof d1TediPlugins.$inferSelect)["status"]>>()
			.default("draft"),
		authorOrgId: text("author_org_id"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_plugins_type").on(t.type),
		index("idx_plugins_status").on(t.status),
		index("idx_plugins_author").on(t.authorOrgId),
		foreignKey({
			name: "tedi_plugins_author_org_id_organizations_id_fk",
			columns: [t.authorOrgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const tediProvisionalOutcomes = pgTable(
	"tedi_provisional_outcomes",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		orgId: text("org_id").notNull(),
		conversationId: text("conversation_id"),
		runId: text("run_id"),
		kind: text("kind")
			.$type<
				NonNullable<(typeof d1TediProvisionalOutcomes.$inferSelect)["kind"]>
			>()
			.notNull(),
		title: text("title").notNull(),
		payload: jsonb("payload")
			.$type<
				NonNullable<(typeof d1TediProvisionalOutcomes.$inferSelect)["payload"]>
			>()
			.notNull(),
		createdAt: text("created_at").notNull(),
		state: text("state")
			.$type<
				NonNullable<(typeof d1TediProvisionalOutcomes.$inferSelect)["state"]>
			>()
			.notNull()
			.default("provisional"),
		promotionApprovalRequestId: text("promotion_approval_request_id"),
		promotedAt: text("promoted_at"),
		promotedBy: text("promoted_by"),
		rolledBackAt: text("rolled_back_at"),
		rolledBackBy: text("rolled_back_by"),
		rollbackReason: text("rollback_reason"),
	},
	(t) => [
		index("idx_tedi_provisional_outcomes_org_created").on(t.orgId, t.createdAt),
		index("idx_tedi_provisional_outcomes_tedi_created").on(
			t.tediId,
			t.createdAt,
		),
		foreignKey({
			name: "tedi_provisional_outcomes_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_provisional_outcomes_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_provisional_outcomes_promotion_approval_request_id_tedi_ap",
			columns: [t.promotionApprovalRequestId],
			foreignColumns: [tediApprovalRequests.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
	],
);
export const tediRationaleRecords = pgTable(
	"tedi_rationale_records",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		orgId: text("org_id").notNull(),
		action: text("action").notNull(),
		rationale: text("rationale").notNull(),
		category: text("category").notNull().default("custom"),
		confidence: doublePrecision("confidence").notNull().default(0.5),
		evidence: jsonb("evidence")
			.$type<RationaleRecord["evidence"]>()
			.notNull()
			.default({}),
		outcome: text("outcome"),
		outcomeStatus: text("outcome_status")
			.$type<RationaleRecord["outcomeStatus"]>()
			.notNull()
			.default("pending"),
		approvalRequestId: text("approval_request_id"),
		objectiveId: text("objective_id"),
		runId: text("run_id"),
		workItemId: text("work_item_id"),
		toolCallRefs: jsonb("tool_call_refs").$type<string[]>(),
		proofRef:
			jsonb("proof_ref").$type<NonNullable<RationaleRecord["proofRef"]>>(),
		createdAt: text("created_at").notNull(),
		completedAt: text("completed_at"),
		blameChain:
			jsonb("blame_chain").$type<NonNullable<RationaleRecord["blameChain"]>>(),
	},
	(t) => [
		index("idx_rationale_org_created").on(t.orgId, t.createdAt),
		index("idx_rationale_tedi_created").on(t.tediId, t.createdAt),
		index("idx_rationale_flywheel_window").on(t.tediId, t.orgId, t.createdAt),
		index("idx_rationale_replay").on(
			t.tediId,
			t.orgId,
			t.category,
			t.outcomeStatus,
			t.createdAt,
		),
		index("idx_rationale_category").on(t.tediId, t.category),
		index("idx_rationale_outcome").on(t.tediId, t.outcomeStatus),
		index("idx_rationale_run").on(t.runId),
		index("idx_rationale_work_item").on(t.workItemId),
		foreignKey({
			name: "tedi_rationale_records_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_rationale_records_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediRoleAssignments = pgTable(
	"tedi_role_assignments",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		roleTemplateId: text("role_template_id"),
		roleKey: text("role_key").notNull(),
		roleName: text("role_name").notNull(),
		status: text("status")
			.$type<
				NonNullable<(typeof d1TediRoleAssignments.$inferSelect)["status"]>
			>()
			.notNull()
			.default("active"),
		careerStage: text("career_stage")
			.$type<
				NonNullable<(typeof d1TediRoleAssignments.$inferSelect)["careerStage"]>
			>()
			.notNull()
			.default("shadow"),
		assignedAt: text("assigned_at").notNull(),
		stageChangedAt: text("stage_changed_at").notNull(),
		endedAt: text("ended_at"),
		revision: bigint("revision", { mode: "number" }).notNull().default(1),
		lastDecisionId: text("last_decision_id"),
		evidenceSnapshotHash: text("evidence_snapshot_hash"),
		metadata:
			jsonb("metadata").$type<
				NonNullable<(typeof d1TediRoleAssignments.$inferSelect)["metadata"]>
			>(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_tedi_role_assignment_instance").on(
			t.tediId,
			t.roleKey,
			t.assignedAt,
		),
		index("idx_tedi_role_assignment_org_stage").on(
			t.organizationId,
			t.careerStage,
		),
		foreignKey({
			name: "tedi_role_assignments_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_role_assignments_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_role_assignments_role_template_id_role_templates_id_fk",
			columns: [t.roleTemplateId],
			foreignColumns: [roleTemplates.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const tediRuntimeEvents = pgTable(
	"tedi_runtime_events",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		kind: text("kind")
			.$type<NonNullable<(typeof d1TediRuntimeEvents.$inferSelect)["kind"]>>()
			.notNull(),
		conversationId: text("conversation_id"),
		runId: text("run_id"),
		messageId: text("message_id"),
		toolCallId: text("tool_call_id"),
		approvalRequestId: text("approval_request_id"),
		artifactId: text("artifact_id"),
		sequence: bigint("sequence", { mode: "number" }),
		delta: text("delta"),
		payload:
			jsonb("payload").$type<
				NonNullable<(typeof d1TediRuntimeEvents.$inferSelect)["payload"]>
			>(),
		runtimeBackend: text("runtime_backend")
			.$type<
				NonNullable<(typeof d1TediRuntimeEvents.$inferSelect)["runtimeBackend"]>
			>()
			.notNull(),
		runtimeExternalId: text("runtime_external_id"),
		runtimeExternalUrl: text("runtime_external_url"),
		runtimeMetadata:
			jsonb("runtime_metadata").$type<
				NonNullable<
					(typeof d1TediRuntimeEvents.$inferSelect)["runtimeMetadata"]
				>
			>(),
		traceId: text("trace_id"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		terminalSeen: bigint("terminal_seen", { mode: "number" })
			.notNull()
			.default(0),
	},
	(t) => [
		index("idx_tedi_runtime_events_unfinished").on(
			t.terminalSeen,
			t.kind,
			t.createdAt,
		),
		index("idx_tedi_runtime_events_org_unfinished").on(
			t.organizationId,
			t.terminalSeen,
			t.kind,
			t.createdAt,
		),
		index("idx_tedi_runtime_events_created").on(t.createdAt),
		index("idx_tedi_runtime_events_global_kind_created").on(
			t.kind,
			t.createdAt,
		),
		index("idx_tedi_runtime_events_tedi_created").on(t.tediId, t.createdAt),
		index("idx_tedi_runtime_events_conversation_created").on(
			t.tediId,
			t.conversationId,
			t.createdAt,
		),
		index("idx_tedi_runtime_events_conversation_kind_cursor").on(
			t.tediId,
			t.conversationId,
			t.kind,
			t.createdAt,
			t.id,
		),
		index("idx_tedi_runtime_events_run_created").on(
			t.tediId,
			t.runId,
			t.createdAt,
		),
		index("idx_tedi_runtime_events_run_kind_created").on(
			t.tediId,
			t.runId,
			t.kind,
			t.createdAt,
		),
		index("idx_tedi_runtime_events_org_run_kind_cursor").on(
			t.organizationId,
			t.tediId,
			t.runId,
			t.kind,
			t.createdAt,
			t.id,
		),
		index("idx_tedi_runtime_events_kind_created").on(
			t.tediId,
			t.kind,
			t.createdAt,
		),
		foreignKey({
			name: "tedi_runtime_events_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_runtime_events_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediRuntimeLeases = pgTable(
	"tedi_runtime_leases",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		name: text("name").notNull(),
		owner: text("owner").notNull(),
		expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("tedi_runtime_leases_scope_unique").on(t.tediId, t.name),
		index("idx_tedi_runtime_leases_expires").on(t.expiresAt),
		foreignKey({
			name: "tedi_runtime_leases_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediRuntimeSnapshots = pgTable(
	"tedi_runtime_snapshots",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		source: text("source").notNull().default("tedi-runtime-admin"),
		runtimeStatus: text("runtime_status"),
		runtimeVersion: text("runtime_version"),
		channelStatus:
			jsonb("channel_status").$type<
				NonNullable<
					(typeof d1TediRuntimeSnapshots.$inferSelect)["channelStatus"]
				>
			>(),
		deviceStatus:
			jsonb("device_status").$type<
				NonNullable<
					(typeof d1TediRuntimeSnapshots.$inferSelect)["deviceStatus"]
				>
			>(),
		observedAt: text("observed_at").notNull(),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_tedi_runtime_snapshots_observed").on(t.tediId, t.observedAt),
		foreignKey({
			name: "tedi_runtime_snapshots_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediSecrets = pgTable(
	"tedi_secrets",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		name: text("name").notNull(),
		encryptedValue: text("encrypted_value").notNull(),
		hint: text("hint"),
		keyVersion: bigint("key_version", { mode: "number" }).notNull().default(1),
		createdBy: text("created_by"),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		uniqueIndex("tedi_secret_unique").on(t.tediId, t.name),
		foreignKey({
			name: "tedi_secrets_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediSessionStates = pgTable(
	"tedi_session_states",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		userId: text("user_id").notNull(),
		sessionKey: text("session_key").notNull(),
		title: text("title"),
		pinnedAt: text("pinned_at"),
		deletedAt: text("deleted_at"),
		lastSeenAt: bigint("last_seen_at", { mode: "number" }),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("tedi_session_states_scope_unique").on(
			t.organizationId,
			t.tediId,
			t.userId,
			t.sessionKey,
		),
		index("idx_tedi_session_states_pinned").on(t.tediId, t.userId, t.pinnedAt),
		index("idx_tedi_session_states_deleted").on(
			t.tediId,
			t.userId,
			t.deletedAt,
		),
		foreignKey({
			name: "tedi_session_states_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_session_states_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediUsageEvents = pgTable(
	"tedi_usage_events",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		eventType: text("event_type").notNull(),
		startedAt: text("started_at").notNull(),
		endedAt: text("ended_at"),
		durationMs: bigint("duration_ms", { mode: "number" }),
		units: doublePrecision("units"),
		metadata: jsonb("metadata").$type<Record<string, JsonValue>>(),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_tedi_usage_events_window").on(t.tediId, t.startedAt),
		index("idx_tedi_usage_events_created").on(t.createdAt),
		foreignKey({
			name: "tedi_usage_events_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tedis = pgTable(
	"tedis",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		ownerUserId: text("owner_user_id"),
		ownerTeam: text("owner_team"),
		justification: text("justification"),
		dataSensitivity:
			text("data_sensitivity").$type<
				NonNullable<(typeof d1Tedis.$inferSelect)["dataSensitivity"]>
			>(),
		scope: text("scope")
			.$type<NonNullable<(typeof d1Tedis.$inferSelect)["scope"]>>()
			.default("personal"),
		name: text("name").notNull(),
		slug: text("slug").notNull(),
		displayName: text("display_name"),
		descopeUserId: text("descope_user_id"),
		descopeMcpResourceId: text("descope_mcp_resource_id"),
		externalRef: text("external_ref"),
		tags: jsonb("tags").$type<
			NonNullable<(typeof d1Tedis.$inferSelect)["tags"]>
		>(),
		personality: text("personality"),
		avatar: text("avatar"),
		timezone: text("timezone"),
		language: text("language"),
		installedSkills:
			jsonb("installed_skills").$type<
				NonNullable<(typeof d1Tedis.$inferSelect)["installedSkills"]>
			>(),
		installedPlugins:
			jsonb("installed_plugins").$type<
				NonNullable<(typeof d1Tedis.$inferSelect)["installedPlugins"]>
			>(),
		retiredAt: text("retired_at"),
		retiredSlug: text("retired_slug"),
		status: text("status")
			.$type<NonNullable<(typeof d1Tedis.$inferSelect)["status"]>>()
			.default("provisioning"),
		billingState: text("billing_state")
			.$type<NonNullable<(typeof d1Tedis.$inferSelect)["billingState"]>>()
			.default("cold"),
		workerName: text("worker_name"),
		r2BucketName: text("r2_bucket_name"),
		mcpCapabilityProfile: text("mcp_capability_profile")
			.$type<
				NonNullable<(typeof d1Tedis.$inferSelect)["mcpCapabilityProfile"]>
			>()
			.notNull()
			.default("standard"),
		toolPolicy:
			jsonb("tool_policy").$type<
				NonNullable<(typeof d1Tedis.$inferSelect)["toolPolicy"]>
			>(),
		selfImprovementPolicy: jsonb("self_improvement_policy").$type<
			NonNullable<(typeof d1Tedis.$inferSelect)["selfImprovementPolicy"]>
		>(),
		budgets:
			jsonb("budgets").$type<
				NonNullable<(typeof d1Tedis.$inferSelect)["budgets"]>
			>(),
		quietHours:
			jsonb("quiet_hours").$type<
				NonNullable<(typeof d1Tedis.$inferSelect)["quietHours"]>
			>(),
		governanceOverride: jsonb("governance_override").$type<
			NonNullable<(typeof d1Tedis.$inferSelect)["governanceOverride"]>
		>(),
		runtimeProfileId: text("runtime_profile_id"),
		policyPackId: text("policy_pack_id"),
		workspaceTemplateSetId: text("workspace_template_set_id"),
		runtimeOverrides:
			jsonb("runtime_overrides").$type<Record<string, JsonValue>>(),
		channels:
			jsonb("channels").$type<
				NonNullable<(typeof d1Tedis.$inferSelect)["channels"]>
			>(),
		repoConfig:
			jsonb("repo_config").$type<
				NonNullable<(typeof d1Tedis.$inferSelect)["repoConfig"]>
			>(),
		runtimeState: text("runtime_state")
			.$type<NonNullable<(typeof d1Tedis.$inferSelect)["runtimeState"]>>()
			.notNull()
			.default("standby"),
		lastActivityAt: text("last_activity_at"),
		lastHeartbeatAt: text("last_heartbeat_at"),
		idleSince: text("idle_since"),
		runtimeStatus: text("runtime_status")
			.$type<NonNullable<(typeof d1Tedis.$inferSelect)["runtimeStatus"]>>()
			.default("unknown"),
		lastSeenAt: text("last_seen_at"),
		lastSyncAt: text("last_sync_at"),
		lastSyncResult:
			jsonb("last_sync_result").$type<
				NonNullable<(typeof d1Tedis.$inferSelect)["lastSyncResult"]>
			>(),
		lastBackupHandles: jsonb("last_backup_handles").$type<
			NonNullable<(typeof d1Tedis.$inferSelect)["lastBackupHandles"]>
		>(),
		placementId: text("placement_id"),
		bodyGenerationId: text("body_generation_id"),
		bodyGenerationKind: text("body_generation_kind").$type<
			NonNullable<(typeof d1Tedis.$inferSelect)["bodyGenerationKind"]>
		>(),
		bodyGenerationStatus: text("body_generation_status").$type<
			NonNullable<(typeof d1Tedis.$inferSelect)["bodyGenerationStatus"]>
		>(),
		bodyGenerationTokenHash: text("body_generation_token_hash"),
		bodyGenerationTokenExpiresAt: text("body_generation_token_expires_at"),
		bodyGenerationExternalId: text("body_generation_external_id"),
		bodyGenerationHeartbeatAt: text("body_generation_heartbeat_at"),
		runtimeKind: text("runtime_kind")
			.$type<NonNullable<(typeof d1Tedis.$inferSelect)["runtimeKind"]>>()
			.notNull()
			.default("agent"),
		isolateAgentId: text("isolate_agent_id"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_tedi_org_slug").on(t.organizationId, t.slug),
		uniqueIndex("uniq_tedi_slug").on(t.slug),
		// The name of the tedi's stored runtime object, live or retired.
		uniqueIndex("uniq_tedi_object_name").on(
			sql`COALESCE(isolate_agent_id, slug)`,
		),
		index("idx_tedis_slug").on(t.slug),
		index("tedis_descope_user_id_idx").on(t.descopeUserId),
		uniqueIndex("tedis_body_generation_token_hash_idx").on(
			t.bodyGenerationTokenHash,
		),
		foreignKey({
			name: "tedis_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedis_runtime_profile_id_runtime_profiles_id_fk",
			columns: [t.runtimeProfileId],
			foreignColumns: [runtimeProfiles.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "tedis_policy_pack_id_policy_packs_id_fk",
			columns: [t.policyPackId],
			foreignColumns: [policyPacks.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "tedis_workspace_template_set_id_workspace_template_sets_id_fk",
			columns: [t.workspaceTemplateSetId],
			foreignColumns: [workspaceTemplateSets.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const tenantBehavioralEvalAssertionResults = pgTable(
	"tenant_behavioral_eval_assertion_results",
	{
		id: text("id").primaryKey(),
		caseRunId: text("case_run_id").notNull(),
		assertionIndex: bigint("assertion_index", { mode: "number" }).notNull(),
		type: text("type")
			.$type<
				NonNullable<
					(typeof d1TenantBehavioralEvalAssertionResults.$inferSelect)["type"]
				>
			>()
			.notNull(),
		passed: boolean("passed").notNull(),
		severity: text("severity")
			.$type<
				NonNullable<
					(typeof d1TenantBehavioralEvalAssertionResults.$inferSelect)["severity"]
				>
			>()
			.notNull()
			.default("gate"),
		disposition:
			text("disposition").$type<
				NonNullable<
					(typeof d1TenantBehavioralEvalAssertionResults.$inferSelect)["disposition"]
				>
			>(),
		detail: text("detail").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uq_tbe_assertion_result").on(t.caseRunId, t.assertionIndex),
		foreignKey({
			name: "tenant_behavioral_eval_assertion_results_case_run_id_tenant_beh",
			columns: [t.caseRunId],
			foreignColumns: [tenantBehavioralEvalCaseRuns.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tenantBehavioralEvalCaseAttempts = pgTable(
	"tenant_behavioral_eval_case_attempts",
	{
		id: text("id").primaryKey(),
		caseRunId: text("case_run_id").notNull(),
		attemptNumber: bigint("attempt_number", { mode: "number" }).notNull(),
		homeRunId: text("home_run_id").notNull(),
		status: text("status")
			.$type<
				NonNullable<
					(typeof d1TenantBehavioralEvalCaseAttempts.$inferSelect)["status"]
				>
			>()
			.notNull(),
		disposition: text("disposition")
			.$type<
				NonNullable<
					(typeof d1TenantBehavioralEvalCaseAttempts.$inferSelect)["disposition"]
				>
			>()
			.notNull(),
		error: text("error"),
		eventCursor: bigint("event_cursor", { mode: "number" }).notNull(),
		terminalStatus: text("terminal_status"),
		selectedRoute: text("selected_route"),
		effectsSuppressed: boolean("effects_suppressed"),
		executionReceipt:
			jsonb("execution_receipt").$type<
				NonNullable<
					(typeof d1TenantBehavioralEvalCaseAttempts.$inferSelect)["executionReceipt"]
				>
			>(),
		recordedAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uq_tbe_case_attempt_number").on(t.caseRunId, t.attemptNumber),
		uniqueIndex("uq_tbe_case_attempt_home").on(t.homeRunId),
		foreignKey({
			name: "tenant_behavioral_eval_case_attempts_case_run_id_tenant_behavio",
			columns: [t.caseRunId],
			foreignColumns: [tenantBehavioralEvalCaseRuns.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tenantBehavioralEvalCaseRuns = pgTable(
	"tenant_behavioral_eval_case_runs",
	{
		id: text("id").primaryKey(),
		runId: text("run_id").notNull(),
		caseId: text("case_id").notNull(),
		homeRunId: text("home_run_id").notNull(),
		attemptNumber: bigint("attempt_number", { mode: "number" })
			.notNull()
			.default(1),
		status: text("status")
			.$type<
				NonNullable<
					(typeof d1TenantBehavioralEvalCaseRuns.$inferSelect)["status"]
				>
			>()
			.notNull()
			.default("pending"),
		eventCursor: bigint("event_cursor", { mode: "number" })
			.notNull()
			.default(0),
		sawClosed: boolean("saw_closed").notNull().default(false),
		drained: boolean("drained").notNull().default(false),
		terminalStatus: text("terminal_status"),
		selectedRoute: text("selected_route"),
		effectsSuppressed: boolean("effects_suppressed"),
		error: text("error"),
		executionReceipt:
			jsonb("execution_receipt").$type<
				NonNullable<
					(typeof d1TenantBehavioralEvalCaseRuns.$inferSelect)["executionReceipt"]
				>
			>(),
		disposition:
			text("disposition").$type<
				NonNullable<
					(typeof d1TenantBehavioralEvalCaseRuns.$inferSelect)["disposition"]
				>
			>(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uq_tbe_case_run").on(t.runId, t.caseId),
		uniqueIndex("uq_tbe_home_run").on(t.homeRunId),
		foreignKey({
			name: "tenant_behavioral_eval_case_runs_run_id_tenant_behavioral_eval_",
			columns: [t.runId],
			foreignColumns: [tenantBehavioralEvalRuns.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tenantBehavioralEvalDefinitions = pgTable(
	"tenant_behavioral_eval_definitions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		name: text("name").notNull(),
		latestRevision: bigint("latest_revision", { mode: "number" })
			.notNull()
			.default(1),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uq_tbe_definitions_id_org").on(t.id, t.organizationId),
		index("idx_tbe_definitions_org").on(t.organizationId, t.createdAt),
		foreignKey({
			name: "tenant_behavioral_eval_definitions_organization_id_organization",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tenant_behavioral_eval_definitions_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const tenantBehavioralEvalRevisions = pgTable(
	"tenant_behavioral_eval_revisions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		definitionId: text("definition_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		spec: jsonb("spec").$type<TenantBehavioralEvalRevisionSpec>().notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uq_tbe_revisions_id_org").on(t.id, t.organizationId),
		uniqueIndex("uq_tbe_revision_number").on(t.definitionId, t.revision),
		index("idx_tbe_revisions_org_definition").on(
			t.organizationId,
			t.definitionId,
		),
		foreignKey({
			name: "tenant_behavioral_eval_revisions_organization_id_organizations_",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tenant_behavioral_eval_revisions_definition_id_tenant_behaviora",
			columns: [t.definitionId],
			foreignColumns: [tenantBehavioralEvalDefinitions.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_tbe_revision_definition_org",
			columns: [t.definitionId, t.organizationId],
			foreignColumns: [
				tenantBehavioralEvalDefinitions.id,
				tenantBehavioralEvalDefinitions.organizationId,
			],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tenantBehavioralEvalRuns = pgTable(
	"tenant_behavioral_eval_runs",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		definitionId: text("definition_id").notNull(),
		revisionId: text("revision_id").notNull(),
		tediId: text("tedi_id").notNull(),
		status: text("status")
			.$type<
				NonNullable<(typeof d1TenantBehavioralEvalRuns.$inferSelect)["status"]>
			>()
			.notNull()
			.default("pending"),
		version: bigint("version", { mode: "number" }).notNull().default(0),
		idempotencyKey: text("idempotency_key").notNull(),
		payloadDigest: text("payload_digest").notNull(),
		manifest:
			jsonb("manifest").$type<
				NonNullable<
					(typeof d1TenantBehavioralEvalRuns.$inferSelect)["manifest"]
				>
			>(),
		manifestDigest: text("manifest_digest"),
		leaseToken: text("lease_token"),
		leaseUntil: text("lease_until"),
		passed: boolean("passed"),
		lastAdvanceError: text("last_advance_error"),
		lastAdvanceErrorPhase: text("last_advance_error_phase").$type<
			NonNullable<
				(typeof d1TenantBehavioralEvalRuns.$inferSelect)["lastAdvanceErrorPhase"]
			>
		>(),
		lastAdvanceErrorRetryable: boolean("last_advance_error_retryable"),
		archiveBodySha256: text("archive_body_sha256"),
		archiveBodyBytes: bigint("archive_body_bytes", { mode: "number" }),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uq_tbe_run_idempotency").on(
			t.organizationId,
			t.idempotencyKey,
		),
		index("idx_tbe_runs_org").on(t.organizationId, t.createdAt),
		foreignKey({
			name: "tenant_behavioral_eval_runs_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tenant_behavioral_eval_runs_definition_id_tenant_behavioral_eva",
			columns: [t.definitionId],
			foreignColumns: [tenantBehavioralEvalDefinitions.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tenant_behavioral_eval_runs_revision_id_tenant_behavioral_eval_",
			columns: [t.revisionId],
			foreignColumns: [tenantBehavioralEvalRevisions.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "tenant_behavioral_eval_runs_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_tbe_run_definition_org",
			columns: [t.definitionId, t.organizationId],
			foreignColumns: [
				tenantBehavioralEvalDefinitions.id,
				tenantBehavioralEvalDefinitions.organizationId,
			],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_tbe_run_revision_org",
			columns: [t.revisionId, t.organizationId],
			foreignColumns: [
				tenantBehavioralEvalRevisions.id,
				tenantBehavioralEvalRevisions.organizationId,
			],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const tenantBundles = pgTable(
	"tenant_bundles",
	{
		id: text("id").primaryKey(),
		slug: text("slug").notNull(),
		version: bigint("version", { mode: "number" }).notNull(),
		r2Prefix: text("r2_prefix").notNull(),
		mainModule: text("main_module").notNull(),
		etag: text("etag").notNull(),
		modulesJson: jsonb("modules_json")
			.$type<
				NonNullable<(typeof d1TenantBundles.$inferSelect)["modulesJson"]>
			>()
			.notNull(),
		sourceRevision: text("source_revision"),
		isActive: boolean("is_active").notNull().default(false),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		deployedAt: text("deployed_at").notNull(),
		deployedBy: text("deployed_by"),
		summary: text("summary"),
	},
	(t) => [
		uniqueIndex("tenant_bundles_slug_version_unique").on(t.slug, t.version),
		index("tenant_bundles_slug_active_idx").on(t.slug, t.isActive),
	],
);
export const tenantProviderIdentityPreparations = pgTable(
	"tenant_provider_identity_preparations",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		ownerId: text("owner_id").notNull(),
		mount: jsonb("mount").$type<JsonValue>().notNull(),
		probeMount: jsonb("probe_mount").$type<JsonValue>().notNull(),
		profile: jsonb("profile").$type<JsonValue>().notNull(),
		profileDigest: text("profile_digest").notNull(),
		resourceGenerationDigest: text("resource_generation_digest").notNull(),
		expiresAt: text("expires_at").notNull(),
		consumedAt: text("consumed_at"),
	},
	(t) => [
		index("tenant_provider_identity_preparations_owner_idx").on(
			t.organizationId,
			t.ownerId,
		),
		foreignKey({
			name: "tenant_provider_identity_preparations_organization_id_organizat",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tenantProviderIdentityProfiles = pgTable(
	"tenant_provider_identity_profiles",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		mount: jsonb("mount").$type<JsonValue>().notNull(),
		probeMount: jsonb("probe_mount").$type<JsonValue>().notNull(),
		profile: jsonb("profile").$type<JsonValue>().notNull(),
		safetyAttestation: text("safety_attestation").notNull(),
		profileDigest: text("profile_digest").notNull(),
		resourceGenerationDigest: text("resource_generation_digest").notNull(),
		createdBy: text("created_by").notNull(),
		createdAt: text("created_at").notNull(),
		revokedAt: text("revoked_at"),
	},
	(t) => [
		index("tenant_provider_identity_profiles_org_idx").on(t.organizationId),
		foreignKey({
			name: "tenant_provider_identity_profiles_organization_id_organizations",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tenantToolPolicies = pgTable(
	"tenant_tool_policies",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		appId: text("app_id").notNull(),
		rootAppId: text("root_app_id"),
		mountedToolId: text("mounted_tool_id"),
		toolRowId: text("tool_row_id").notNull(),
		toolDigest: text("tool_digest").notNull(),
		ruleDigest: text("rule_digest").notNull(),
		mountDescriptor: jsonb("mount_descriptor").$type<JsonValue>(),
		mountDigest: text("mount_digest"),
		resourceGenerationDigest: text("resource_generation_digest"),
		predicate: jsonb("predicate").$type<JsonValue>().notNull(),
		effect: jsonb("effect").$type<JsonValue>().notNull(),
		policySet: jsonb("policy_set").$type<JsonValue>(),
		createdBy: text("created_by").notNull(),
		createdAt: text("created_at").notNull(),
		revokedAt: text("revoked_at"),
	},
	(t) => [
		uniqueIndex("tenant_tool_policies_revision_order_idx").on(
			t.organizationId,
			t.appId,
			t.toolRowId,
			t.createdAt,
		),
		foreignKey({
			name: "tenant_tool_policies_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tenant_tool_policies_tool_row_id_app_tools_id_fk",
			columns: [t.toolRowId],
			foreignColumns: [appTools.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tenantToolPolicyMountRevisions = pgTable(
	"tenant_tool_policy_mount_revisions",
	{
		sequence: bigint("sequence", { mode: "number" })
			.generatedByDefaultAsIdentity()
			.primaryKey(),
		organizationId: text("organization_id").notNull(),
		rootAppId: text("root_app_id").notNull(),
		mountedToolId: text("mounted_tool_id").notNull(),
		policyId: text("policy_id").notNull(),
		sourceAppId: text("source_app_id"),
		sourceToolRowId: text("source_tool_row_id"),
		sourceToolId: text("source_tool_id"),
		subjectKey: text("subject_key"),
		retiredUnknownSequence: bigint("retired_unknown_sequence", {
			mode: "number",
		}),
	},
	(t) => [
		index("tenant_tool_policy_mount_revision_lookup_idx").on(
			t.organizationId,
			t.rootAppId,
			t.mountedToolId,
			t.sequence,
		),
		index("tenant_tool_policy_subject_revision_lookup_idx").on(
			t.organizationId,
			t.rootAppId,
			t.mountedToolId,
			t.subjectKey,
			t.sequence,
		),
		foreignKey({
			name: "tenant_tool_policy_mount_revisions_organization_id_organization",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tenantToolPolicyPreparations = pgTable(
	"tenant_tool_policy_preparations",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		ownerId: text("owner_id").notNull(),
		descriptor: jsonb("descriptor").$type<JsonValue>().notNull(),
		descriptorDigest: text("descriptor_digest").notNull(),
		sourceToolDigest: text("source_tool_digest"),
		exampleArgsDigest: text("example_args_digest"),
		resourceGenerationDigest: text("resource_generation_digest"),
		expiresAt: text("expires_at").notNull(),
		consumedAt: text("consumed_at"),
	},
	(t) => [
		index("tenant_tool_policy_preparations_owner_idx").on(
			t.organizationId,
			t.ownerId,
		),
		foreignKey({
			name: "tenant_tool_policy_preparations_organization_id_organizations_i",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tenantToolPolicyResourceGenerations = pgTable(
	"tenant_tool_policy_resource_generations",
	{
		organizationId: text("organization_id").notNull(),
		resourceKind: text("resource_kind").notNull(),
		resourceId: text("resource_id").notNull(),
		generation: bigint("generation", { mode: "number" }).notNull().default(0),
	},
	(t) => [
		primaryKey({
			columns: [t.organizationId, t.resourceKind, t.resourceId],
		}),
		foreignKey({
			name: "tenant_tool_policy_resource_generations_organization_id_organiz",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tokenExchangeGrants = pgTable(
	"token_exchange_grants",
	{
		jti: text("jti").primaryKey(),
		parentJti: text("parent_jti"),
		organizationId: text("organization_id").notNull(),
		subject: text("subject").notNull(),
		actorChain: jsonb("actor_chain").$type<string[]>().notNull(),
		audience: text("audience").notNull(),
		endpoint: text("endpoint").notNull(),
		scopes: jsonb("scopes").$type<string[]>().notNull(),
		issuedAt: bigint("issued_at", { mode: "number" }).notNull(),
		expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
		usedAt: text("used_at"),
		revokedAt: text("revoked_at"),
		revokedBy: text("revoked_by"),
	},
	(t) => [
		index("token_exchange_grants_org_issued_idx").on(
			t.organizationId,
			t.issuedAt,
		),
		index("token_exchange_grants_parent_idx").on(t.parentJti),
	],
);
export const traceBundles = pgTable(
	"trace_bundles",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		orgId: text("org_id").notNull(),
		conversationId: text("conversation_id"),
		runId: text("run_id").notNull(),
		harnessVersionId: text("harness_version_id").notNull(),
		eventIds: jsonb("event_ids")
			.$type<NonNullable<(typeof d1TraceBundles.$inferSelect)["eventIds"]>>()
			.notNull()
			.default([]),
		rationaleRecordIds: jsonb("rationale_record_ids")
			.$type<
				NonNullable<(typeof d1TraceBundles.$inferSelect)["rationaleRecordIds"]>
			>()
			.notNull()
			.default([]),
		artifactIds: jsonb("artifact_ids")
			.$type<NonNullable<(typeof d1TraceBundles.$inferSelect)["artifactIds"]>>()
			.notNull()
			.default([]),
		evalResultId: text("eval_result_id"),
		bundleUri: text("bundle_uri"),
		summary: text("summary"),
		outcome:
			text("outcome").$type<
				NonNullable<(typeof d1TraceBundles.$inferSelect)["outcome"]>
			>(),
		metadata:
			jsonb("metadata").$type<
				NonNullable<(typeof d1TraceBundles.$inferSelect)["metadata"]>
			>(),
		archiveBodySha256: text("archive_body_sha256"),
		archiveBodyBytes: bigint("archive_body_bytes", { mode: "number" }),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_trace_bundles_tedi_run").on(t.tediId, t.runId),
		index("idx_trace_bundles_tedi_created").on(t.tediId, t.createdAt),
		index("idx_trace_bundles_org").on(t.orgId),
		index("idx_trace_bundles_created").on(t.createdAt),
		foreignKey({
			name: "trace_bundles_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "trace_bundles_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const upstreamDriftReports = catalogSchema.table(
	"upstream_drift_reports",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		catalogAppId: text("catalog_app_id").notNull(),
		catalogAppName: text("catalog_app_name").notNull(),
		addedTools: bigint("added_tools", { mode: "number" }).notNull().default(0),
		removedTools: bigint("removed_tools", { mode: "number" })
			.notNull()
			.default(0),
		changedTools: bigint("changed_tools", { mode: "number" })
			.notNull()
			.default(0),
		drifts: jsonb("drifts").$type<CatalogToolDriftReportItem[]>().notNull(),
		summary: text("summary").notNull(),
		checkedAt: text("checked_at")
			.notNull()
			.$defaultFn(() => new Date().toISOString()),
		resolvedAt: text("resolved_at"),
	},
	(t) => [
		uniqueIndex("drift_reports_catalog_app_unique").on(t.catalogAppId),
		index("drift_reports_checked_idx").on(t.checkedAt),
		foreignKey({
			name: "upstream_drift_reports_catalog_app_id_app_catalog_id_fk",
			columns: [t.catalogAppId],
			foreignColumns: [appCatalog.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const userConfigs = pgTable(
	"user_configs",
	{
		id: text("id").primaryKey().default(sql.raw("gen_random_uuid()::text")),
		userId: text("user_id").notNull(),
		namespace: text("namespace").notNull(),
		key: text("key").notNull(),
		value: jsonb("value").$type<Record<string, JsonValue>>().notNull(),
		revision: bigint("revision", { mode: "number" }).notNull().default(0),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_user_configs_user_namespace_key").on(
			t.userId,
			t.namespace,
			t.key,
		),
		index("idx_user_configs_namespace").on(t.namespace),
	],
);
export const users = pgTable(
	"users",
	{
		id: text("id").primaryKey(),
		email: text("email").notNull(),
		name: text("name"),
		avatarUrl: text("avatar_url"),
		profileRevision: bigint("profile_revision", { mode: "number" })
			.notNull()
			.default(1),
		metadata: jsonb("metadata").$type<Record<string, JsonValue>>(),
		lastLoginAt: text("last_login_at"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_users_email").on(t.email),
		index("idx_users_email").on(t.email),
		index("idx_users_last_login").on(t.lastLoginAt),
	],
);
export const widgetEvents = pgTable(
	"widget_events",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		appId: text("app_id").notNull(),
		sessionId: text("session_id").notNull(),
		eventType: text("event_type").notNull(),
		itemId: text("item_id"),
		itemPosition: bigint("item_position", { mode: "number" }),
		widgetKey: text("widget_key"),
		displayMode: text("display_mode"),
		metadata: jsonb("metadata"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_widget_events_org").on(t.organizationId),
		index("idx_widget_events_app").on(t.appId),
		index("idx_widget_events_session").on(t.sessionId),
		index("idx_widget_events_type").on(t.eventType),
		index("idx_widget_events_widget").on(t.widgetKey),
		index("idx_widget_events_created").on(t.createdAt),
		index("idx_widget_events_item").on(t.itemId),
		foreignKey({
			name: "widget_events_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "widget_events_app_id_apps_id_fk",
			columns: [t.appId],
			foreignColumns: [apps.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workAdmissions = pgTable(
	"work_admissions",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		workItemVersion: bigint("work_item_version", { mode: "number" }).notNull(),
		admissionSpecRevision: text("admission_spec_revision").notNull(),
		executorType: text("executor_type")
			.$type<WorkAdmission["executorType"]>()
			.notNull(),
		executorId: text("executor_id").notNull(),
		executorSessionId: text("executor_session_id"),
		externalSessionKey: text("external_session_key"),
		decision: text("decision").$type<WorkAdmissionDecision>().notNull(),
		rejectionCode: text("rejection_code"),
		rejectionReason: text("rejection_reason"),
		rejectionKey: text("rejection_key"),
		maxCostMicros: bigint("max_cost_micros", { mode: "number" }),
		decidedAt: text("decided_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_work_admission_org_item_id").on(
			t.orgId,
			t.workItemId,
			t.id,
		),
		uniqueIndex("uniq_work_admission_rejection_key").on(
			t.orgId,
			t.rejectionKey,
		),
		index("idx_work_admission_executor_time").on(
			t.orgId,
			t.executorType,
			t.executorId,
			t.createdAt,
		),
		index("idx_work_admission_item_time").on(
			t.orgId,
			t.workItemId,
			t.createdAt,
		),
		foreignKey({
			name: "work_admissions_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_admission_item",
			columns: [t.orgId, t.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_work_admission_decision",
			sql`(((decision = 'admitted'::text) AND (rejection_code IS NULL) AND (rejection_reason IS NULL) AND (rejection_key IS NULL)) OR ((decision = 'rejected'::text) AND (rejection_code IS NOT NULL) AND (rejection_reason IS NOT NULL) AND (rejection_key IS NOT NULL)))`,
		),
		check(
			"chk_work_admission_identity",
			sql`(((executor_type = ANY (ARRAY['human'::text, 'tedi'::text])) AND (executor_session_id IS NULL) AND (external_session_key IS NULL)) OR ((executor_type = 'external_agent'::text) AND (executor_session_id IS NOT NULL) AND (external_session_key IS NOT NULL)))`,
		),
	],
);
export const workAgentSessions = pgTable(
	"work_agent_sessions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		userId: text("user_id").notNull(),
		harness: text("harness")
			.$type<
				NonNullable<(typeof d1WorkAgentSessions.$inferSelect)["harness"]>
			>()
			.notNull(),
		sessionKey: text("session_key").notNull(),
		label: text("label").notNull().default(""),
		telemetry:
			jsonb("telemetry").$type<
				NonNullable<(typeof d1WorkAgentSessions.$inferSelect)["telemetry"]>
			>(),
		projectId: text("project_id"),
		workItemId: text("work_item_id"),
		machineName: text("machine_name"),
		state: text("state")
			.$type<NonNullable<(typeof d1WorkAgentSessions.$inferSelect)["state"]>>()
			.notNull(),
		summary: text("summary").notNull().default(""),
		stateSince: text("state_since").notNull(),
		lastEventAt: text("last_event_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_work_agent_sessions_org_harness_session").on(
			t.organizationId,
			t.harness,
			t.sessionKey,
		),
		uniqueIndex("uniq_work_agent_sessions_org_user_harness_session").on(
			t.organizationId,
			t.userId,
			t.harness,
			t.sessionKey,
		),
		index("idx_work_agent_sessions_org_user_last_event").on(
			t.organizationId,
			t.userId,
			t.lastEventAt,
		),
		index("idx_work_agent_sessions_org_user_session").on(
			t.organizationId,
			t.userId,
			t.sessionKey,
		),
		index("idx_work_agent_sessions_org_project").on(
			t.organizationId,
			t.projectId,
		),
		foreignKey({
			name: "work_agent_sessions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workApprovalDecisions = pgTable(
	"work_approval_decisions",
	{
		sequence: bigint("sequence", {
			mode: "number",
		}).generatedByDefaultAsIdentity(),
		id: text("id").primaryKey(),
		proposalId: text("proposal_id").notNull(),
		resolvedProposalVersion: bigint("resolved_proposal_version", {
			mode: "number",
		}).notNull(),
		decision: text("decision")
			.$type<
				NonNullable<(typeof d1WorkApprovalDecisions.$inferSelect)["decision"]>
			>()
			.notNull(),
		deciderType: text("decider_type")
			.$type<
				NonNullable<
					(typeof d1WorkApprovalDecisions.$inferSelect)["deciderType"]
				>
			>()
			.notNull(),
		deciderId: text("decider_id").notNull(),
		rationale: text("rationale").notNull(),
		decidedAt: text("decided_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_work_approval_decision_proposal").on(t.proposalId),
		index("idx_work_approval_decisions_time").on(t.decidedAt),
		index("idx_work_approval_decisions_sequence").on(t.sequence),
		foreignKey({
			name: "work_approval_decisions_proposal_id_work_approval_proposals_id_",
			columns: [t.proposalId],
			foreignColumns: [workApprovalProposals.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const workApprovalProposals = pgTable(
	"work_approval_proposals",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		workItemVersion: bigint("work_item_version", { mode: "number" }).notNull(),
		authorityKey: text("authority_key").notNull(),
		action: text("action").notNull(),
		proposal: jsonb("proposal")
			.$type<
				NonNullable<(typeof d1WorkApprovalProposals.$inferSelect)["proposal"]>
			>()
			.notNull(),
		requesterType: text("requester_type")
			.$type<
				NonNullable<
					(typeof d1WorkApprovalProposals.$inferSelect)["requesterType"]
				>
			>()
			.notNull(),
		requesterId: text("requester_id").notNull(),
		requesterSessionId: text("requester_session_id"),
		requesterExternalSessionKey: text("requester_external_session_key"),
		approverType: text("approver_type").$type<"user" | "tedi">().notNull(),
		approverId: text("approver_id").notNull(),
		status: text("status")
			.$type<
				NonNullable<(typeof d1WorkApprovalProposals.$inferSelect)["status"]>
			>()
			.notNull()
			.default("pending"),
		rationale: text("rationale").notNull(),
		expiresAt: text("expires_at").notNull(),
		resolutionFence: text("resolution_fence"),
		createdAt: text("created_at").notNull(),
		resolvedAt: text("resolved_at"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
	},
	(t) => [
		index("idx_work_approval_resolved").on(t.resolvedAt),
		index("idx_work_approval_approver_status").on(
			t.orgId,
			t.approverType,
			t.approverId,
			t.status,
		),
		index("idx_work_approval_item_created").on(
			t.orgId,
			t.workItemId,
			t.createdAt,
		),
		foreignKey({
			name: "work_approval_proposals_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_approval_proposal_item",
			columns: [t.orgId, t.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		uniqueIndex("uniq_work_approval_pending_scope")
			.on(
				t.orgId,
				t.workItemId,
				t.workItemVersion,
				t.authorityKey,
				t.action,
				t.approverType,
				t.approverId,
			)
			.where(sql`(status = 'pending'::text)`),
	],
);
export const workAttemptInspections = pgTable(
	"work_attempt_inspections",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		attemptId: text("attempt_id").notNull(),
		executorId: text("executor_id").notNull(),
		executorSessionId: text("executor_session_id"),
		externalSessionKey: text("external_session_key"),
		machineName: text("machine_name"),
		repository: text("repository"),
		operation: text("operation")
			.$type<
				NonNullable<(typeof d1WorkAttemptInspections.$inferSelect)["operation"]>
			>()
			.notNull(),
		path: text("path"),
		status: text("status")
			.$type<
				NonNullable<(typeof d1WorkAttemptInspections.$inferSelect)["status"]>
			>()
			.notNull()
			.default("requested"),
		resultJson:
			jsonb("result_json").$type<
				NonNullable<
					(typeof d1WorkAttemptInspections.$inferSelect)["resultJson"]
				>
			>(),
		clientRequestId: text("client_request_id").notNull(),
		createdAt: text("created_at").notNull(),
		claimedAt: text("claimed_at"),
		reportedAt: text("reported_at"),
		expiresAt: text("expires_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_work_attempt_inspection_request").on(
			t.orgId,
			t.workItemId,
			t.clientRequestId,
		),
		index("idx_work_attempt_inspection_attempt_status").on(
			t.attemptId,
			t.status,
		),
		foreignKey({
			name: "work_attempt_inspections_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_attempt_inspection_item_org",
			columns: [t.orgId, t.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workAttemptMessages = pgTable(
	"work_attempt_messages",
	{
		sequence: bigint("sequence", {
			mode: "number",
		}).generatedByDefaultAsIdentity(),
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		attemptId: text("attempt_id").notNull(),
		kind: text("kind")
			.$type<NonNullable<(typeof d1WorkAttemptMessages.$inferSelect)["kind"]>>()
			.notNull(),
		body: text("body").notNull().default(""),
		senderType: text("sender_type")
			.$type<
				NonNullable<(typeof d1WorkAttemptMessages.$inferSelect)["senderType"]>
			>()
			.notNull(),
		senderId: text("sender_id").notNull(),
		interrupt: boolean("interrupt").notNull().default(false),
		createdAt: text("created_at").notNull(),
		deliveredAt: text("delivered_at"),
		appliedAt: text("applied_at"),
	},
	(t) => [
		index("idx_work_attempt_messages_attempt_delivered").on(
			t.attemptId,
			t.deliveredAt,
		),
		index("idx_work_attempt_messages_item_sequence").on(
			t.orgId,
			t.workItemId,
			t.sequence,
		),
		foreignKey({
			name: "work_attempt_messages_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workAttemptOutcomes = pgTable(
	"work_attempt_outcomes",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		attemptId: text("attempt_id").notNull(),
		admissionId: text("admission_id"),
		attemptNumber: bigint("attempt_number", { mode: "number" }).notNull(),
		workKind: text("work_kind").$type<WorkItemKind>().notNull(),
		riskLevel: text("risk_level")
			.$type<
				NonNullable<(typeof d1WorkAttemptOutcomes.$inferSelect)["riskLevel"]>
			>()
			.notNull(),
		projectId: text("project_id"),
		size: text("size"),
		tags: jsonb("tags").$type<
			NonNullable<(typeof d1WorkAttemptOutcomes.$inferSelect)["tags"]>
		>(),
		workItemVersion: bigint("work_item_version", { mode: "number" }),
		executorType: text("executor_type")
			.$type<
				NonNullable<(typeof d1WorkAttemptOutcomes.$inferSelect)["executorType"]>
			>()
			.notNull(),
		executorId: text("executor_id").notNull(),
		tool: text("tool"),
		model: text("model"),
		effort: text("effort"),
		decider:
			text("decider").$type<
				NonNullable<(typeof d1WorkAttemptOutcomes.$inferSelect)["decider"]>
			>(),
		tokensIn: bigint("tokens_in", { mode: "number" }),
		tokensOut: bigint("tokens_out", { mode: "number" }),
		costMicros: bigint("cost_micros", { mode: "number" }),
		estimatedCostUsd: doublePrecision("estimated_cost_usd"),
		startedAt: text("started_at").notNull(),
		finishedAt: text("finished_at").notNull(),
		wallTimeMs: bigint("wall_time_ms", { mode: "number" }),
		outcome: text("outcome")
			.$type<
				NonNullable<(typeof d1WorkAttemptOutcomes.$inferSelect)["outcome"]>
			>()
			.notNull(),
		reworkedAt: text("reworked_at"),
		metadata: jsonb("metadata")
			.$type<
				NonNullable<(typeof d1WorkAttemptOutcomes.$inferSelect)["metadata"]>
			>()
			.notNull()
			.default({}),
	},
	(t) => [
		uniqueIndex("uniq_work_attempt_outcome_attempt").on(t.attemptId),
		index("idx_work_attempt_outcome_org_grouping").on(
			t.orgId,
			t.workKind,
			t.tool,
			t.model,
			t.effort,
		),
		index("idx_work_attempt_outcome_org_finished").on(t.orgId, t.finishedAt),
		index("idx_work_attempt_outcome_work_item").on(t.orgId, t.workItemId),
		index("idx_work_attempt_outcome_org_kind_finished").on(
			t.orgId,
			t.workKind,
			t.finishedAt,
		),
		foreignKey({
			name: "work_attempt_outcomes_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "work_attempt_outcomes_attempt_id_work_attempts_id_fk",
			columns: [t.attemptId],
			foreignColumns: [workAttempts.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_attempt_outcome_item_org",
			columns: [t.orgId, t.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workAttemptSteps = pgTable(
	"work_attempt_steps",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		attemptId: text("attempt_id").notNull(),
		seq: bigint("seq", { mode: "number" }).notNull(),
		at: bigint("at", { mode: "number" }).notNull(),
		kind: text("kind")
			.$type<NonNullable<(typeof d1WorkAttemptSteps.$inferSelect)["kind"]>>()
			.notNull(),
		text: text("text").notNull(),
		choices:
			jsonb("choices").$type<
				NonNullable<(typeof d1WorkAttemptSteps.$inferSelect)["choices"]>
			>(),
	},
	(t) => [
		uniqueIndex("uniq_work_attempt_step_seq").on(t.attemptId, t.seq),
		index("idx_work_attempt_steps_item_attempt_seq").on(
			t.workItemId,
			t.attemptId,
			t.seq,
		),
		foreignKey({
			name: "work_attempt_steps_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workAttempts = pgTable(
	"work_attempts",
	{
		id: text("id").primaryKey(),
		admissionId: text("admission_id"),
		workItemId: text("work_item_id").notNull(),
		orgId: text("org_id").notNull(),
		executorType: text("executor_type").$type<WorkExecutorType>().notNull(),
		executorId: text("executor_id").notNull(),
		executorSessionId: text("executor_session_id"),
		externalSessionKey: text("external_session_key"),
		runId: text("run_id"),
		runtimeState: text("runtime_state")
			.$type<WorkAttemptRuntimeState>()
			.notNull()
			.default("running"),
		outcome: text("outcome").$type<WorkAttemptOutcome>(),
		attemptNumber: bigint("attempt_number", { mode: "number" }).notNull(),
		startedAt: text("started_at").notNull(),
		heartbeatAt: text("heartbeat_at").notNull(),
		expiresAt: text("expires_at"),
		finishedAt: text("finished_at"),
		summary: text("summary"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
	},
	(t) => [
		uniqueIndex("uniq_work_attempt_number").on(
			t.orgId,
			t.workItemId,
			t.attemptNumber,
		),
		uniqueIndex("uniq_work_attempt_admission").on(t.admissionId),
		index("idx_work_attempt_executor_state").on(
			t.orgId,
			t.executorType,
			t.executorId,
			t.runtimeState,
		),
		index("idx_work_attempt_expiry").on(t.runtimeState, t.expiresAt),
		index("idx_work_attempt_org_started").on(t.orgId, t.startedAt),
		index("idx_work_attempt_org_item_heartbeat").on(
			t.orgId,
			t.workItemId,
			t.heartbeatAt,
		),
		index("idx_work_attempt_org_state_started").on(
			t.orgId,
			t.runtimeState,
			t.startedAt,
		),
		foreignKey({
			name: "work_attempts_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_attempt_item_org",
			columns: [t.orgId, t.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		index("idx_work_attempt_org_item_started").on(
			t.orgId,
			t.workItemId,
			t.startedAt.desc().nullsFirst(),
			t.id.desc().nullsFirst(),
		),
		uniqueIndex("uniq_work_attempt_active")
			.on(t.orgId, t.workItemId)
			.where(
				sql`(runtime_state = ANY (ARRAY['queued'::text, 'running'::text, 'waiting'::text, 'retrying'::text]))`,
			),
		check(
			"chk_work_attempt_identity",
			sql`(((executor_type = ANY (ARRAY['human'::text, 'tedi'::text])) AND (executor_session_id IS NULL) AND (external_session_key IS NULL)) OR ((executor_type = 'external_agent'::text) AND (executor_session_id IS NOT NULL) AND (external_session_key IS NOT NULL)))`,
		),
		check(
			"chk_work_attempt_terminal_state",
			sql`(((runtime_state = ANY (ARRAY['failed'::text, 'expired'::text, 'finished'::text, 'cancelled'::text])) AND (finished_at IS NOT NULL) AND (outcome IS NOT NULL)) OR ((runtime_state = ANY (ARRAY['queued'::text, 'running'::text, 'waiting'::text, 'retrying'::text])) AND (finished_at IS NULL) AND (outcome IS NULL)))`,
		),
	],
);
/**
 * The work_attempts.metadata fields the runner usage report and the agent
 * scorecard history read, at the same JSON paths. Attempt metadata runs to ~13 KB, stored out of line, so a report
 * over a month of Attempts read mostly TOAST. Triggers in the drizzle-pg
 * migration keep each row current; a missing row falls back to the metadata.
 */
export const workAttemptUsageFacts = pgTable("work_attempt_usage_facts", {
	attemptId: text("attempt_id")
		.primaryKey()
		.references(() => workAttempts.id, { onDelete: "cascade" }),
	facts: jsonb("facts").notNull(),
});
export const workBudgetEnvelopes = pgTable(
	"work_budget_envelopes",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		scopeType: text("scope_type").$type<WorkBudgetScope>().notNull(),
		scopeId: text("scope_id").notNull(),
		limitMicros: bigint("limit_micros", { mode: "number" }).notNull(),
		reservationMicros: bigint("reservation_micros", {
			mode: "number",
		}).notNull(),
		currency: text("currency").notNull().default("USD"),
		mode: text("mode").$type<WorkBudgetMode>().notNull().default("stop"),
		automatic: boolean("automatic").notNull().default(false),
		alertedPercent: bigint("alerted_percent", { mode: "number" })
			.notNull()
			.default(0),
		enabled: boolean("enabled").notNull().default(true),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
	},
	(t) => [
		uniqueIndex("uniq_work_budget_scope").on(t.orgId, t.scopeType, t.scopeId),
		uniqueIndex("uniq_work_budget_org_id").on(t.orgId, t.id),
		index("idx_work_budget_org_enabled").on(t.orgId, t.enabled),
		foreignKey({
			name: "work_budget_envelopes_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check("chk_work_budget_limit", sql`(limit_micros >= 0)`),
		check(
			"chk_work_budget_reservation",
			sql`((reservation_micros >= 0) AND (reservation_micros <= limit_micros))`,
		),
	],
);
export const workBudgetReservations = pgTable(
	"work_budget_reservations",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		admissionId: text("admission_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		envelopeId: text("envelope_id").notNull(),
		envelopeVersion: bigint("envelope_version", { mode: "number" }).notNull(),
		amountMicros: bigint("amount_micros", { mode: "number" }).notNull(),
		consumedMicros: bigint("consumed_micros", { mode: "number" }),
		state: text("state")
			.$type<
				NonNullable<(typeof d1WorkBudgetReservations.$inferSelect)["state"]>
			>()
			.notNull()
			.default("active"),
		reservedAt: text("reserved_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		settledAt: text("settled_at"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
	},
	(t) => [
		uniqueIndex("uniq_work_budget_reservation_admission_envelope").on(
			t.admissionId,
			t.envelopeId,
		),
		index("idx_work_budget_reservation_envelope_active").on(
			t.orgId,
			t.envelopeId,
			t.state,
			t.expiresAt,
		),
		foreignKey({
			name: "fk_work_budget_reservation_admission",
			columns: [t.orgId, t.workItemId, t.admissionId],
			foreignColumns: [
				workAdmissions.orgId,
				workAdmissions.workItemId,
				workAdmissions.id,
			],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_budget_reservation_envelope",
			columns: [t.orgId, t.envelopeId],
			foreignColumns: [workBudgetEnvelopes.orgId, workBudgetEnvelopes.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check("chk_work_budget_reservation_amount", sql`(amount_micros >= 0)`),
	],
);
export const workCaseItems = pgTable(
	"work_case_items",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		caseId: text("case_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		rationale: text("rationale"),
		discoveredAt: text("discovered_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_work_case_item").on(t.orgId, t.caseId, t.workItemId),
		index("idx_work_case_items_work").on(t.orgId, t.workItemId),
		foreignKey({
			name: "fk_work_case_item_case",
			columns: [t.orgId, t.caseId],
			foreignColumns: [workCases.orgId, workCases.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_case_item_work",
			columns: [t.orgId, t.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workCases = pgTable(
	"work_cases",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		projectId: text("project_id"),
		objectiveId: text("objective_id"),
		title: text("title").notNull(),
		description: text("description"),
		kind: text("kind").notNull(),
		stage: text("stage")
			.$type<NonNullable<(typeof d1WorkCases.$inferSelect)["stage"]>>()
			.notNull()
			.default("investigating"),
		accountableOwnerType: text("accountable_owner_type")
			.$type<
				NonNullable<(typeof d1WorkCases.$inferSelect)["accountableOwnerType"]>
			>()
			.notNull(),
		accountableOwnerId: text("accountable_owner_id").notNull(),
		openedAt: text("opened_at").notNull(),
		targetResolutionAt: text("target_resolution_at"),
		proofRef: text("proof_ref"),
		metadata: jsonb("metadata")
			.$type<NonNullable<(typeof d1WorkCases.$inferSelect)["metadata"]>>()
			.notNull()
			.default({}),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at"),
		closedAt: text("closed_at"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
	},
	(t) => [
		uniqueIndex("uniq_work_cases_org_id").on(t.orgId, t.id),
		index("idx_work_cases_org_stage").on(t.orgId, t.stage, t.createdAt),
		index("idx_work_cases_project").on(t.orgId, t.projectId),
		foreignKey({
			name: "work_cases_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_case_project",
			columns: [t.orgId, t.projectId],
			foreignColumns: [projects.orgId, projects.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check("chk_work_case_owner", sql`(length(accountable_owner_id) > 0)`),
	],
);
export const workEvents = pgTable(
	"work_events",
	{
		sequence: bigint("sequence", { mode: "number" })
			.generatedByDefaultAsIdentity()
			.primaryKey(),
		id: text("id").notNull().unique(),
		orgId: text("org_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		projectId: text("project_id"),
		objectiveId: text("objective_id"),
		attemptId: text("attempt_id"),
		eventType: text("event_type").notNull(),
		actorType: text("actor_type")
			.$type<NonNullable<(typeof d1WorkEvents.$inferSelect)["actorType"]>>()
			.notNull(),
		actorId: text("actor_id").notNull(),
		actorSessionId: text("actor_session_id"),
		payload: jsonb("payload")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		occurredAt: text("occurred_at").notNull(),
	},
	(t) => [
		index("idx_work_events_occurred").on(t.occurredAt),
		index("idx_work_events_org_occurred").on(t.orgId, t.occurredAt, t.id),
		index("idx_work_events_project_occurred").on(
			t.orgId,
			t.projectId,
			t.occurredAt,
			t.id,
		),
		index("idx_work_events_objective_occurred").on(
			t.orgId,
			t.objectiveId,
			t.occurredAt,
			t.id,
		),
		index("idx_work_events_project_sequence").on(
			t.orgId,
			t.projectId,
			t.sequence,
		),
		index("idx_work_events_objective_sequence").on(
			t.orgId,
			t.objectiveId,
			t.sequence,
		),
		index("idx_work_events_item_sequence").on(
			t.orgId,
			t.workItemId,
			t.sequence,
		),
		index("idx_work_events_attempt_sequence").on(t.attemptId, t.sequence),
		index("idx_work_events_org_type_actor").on(
			t.orgId,
			t.eventType,
			t.actorType,
		),
		index("idx_work_events_org_type_occurred").on(
			t.orgId,
			t.eventType,
			t.occurredAt,
		),
		index("idx_work_events_item_type_occurred").on(
			t.orgId,
			t.workItemId,
			t.eventType,
			t.occurredAt,
		),
		index("idx_work_events_held_digest_due")
			.on(
				sql`(${t.payload} #>> '{proposalVerdict,digestAfter}'::text[])`,
				t.workItemId,
			)
			.where(sql`${t.eventType} = 'work.proposal_held'`),
		index("idx_work_events_item_lane_grant")
			.on(t.orgId, t.workItemId)
			.where(sql`${t.eventType} = 'lane.attempt_granted'`),
		foreignKey({
			name: "work_events_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "work_events_attempt_id_work_attempts_id_fk",
			columns: [t.attemptId],
			foreignColumns: [workAttempts.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_event_item_org",
			columns: [t.orgId, t.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workEvidence = pgTable(
	"work_evidence",
	{
		id: text("id").primaryKey(),
		workItemId: text("work_item_id").notNull(),
		orgId: text("org_id").notNull(),
		attemptId: text("attempt_id"),
		claimKey: text("claim_key").notNull(),
		kind: text("kind").notNull(),
		uri: text("uri").notNull(),
		digest: text("digest"),
		mediaType: text("media_type"),
		label: text("label"),
		submittedByType: text("submitted_by_type")
			.$type<
				NonNullable<(typeof d1WorkEvidence.$inferSelect)["submittedByType"]>
			>()
			.notNull(),
		submittedById: text("submitted_by_id").notNull(),
		submittedBySessionId: text("submitted_by_session_id"),
		disposition: text("disposition")
			.$type<NonNullable<(typeof d1WorkEvidence.$inferSelect)["disposition"]>>()
			.notNull()
			.default("pending"),
		reviewedByType:
			text("reviewed_by_type").$type<
				NonNullable<(typeof d1WorkEvidence.$inferSelect)["reviewedByType"]>
			>(),
		reviewedById: text("reviewed_by_id"),
		reviewedBySessionId: text("reviewed_by_session_id"),
		reviewReason: text("review_reason"),
		submittedAt: text("submitted_at").notNull(),
		reviewedAt: text("reviewed_at"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
		metadata: jsonb("metadata")
			.$type<NonNullable<(typeof d1WorkEvidence.$inferSelect)["metadata"]>>()
			.notNull()
			.default({}),
	},
	(t) => [
		index("idx_work_evidence_item_disposition").on(
			t.orgId,
			t.workItemId,
			t.disposition,
		),
		index("idx_work_evidence_attempt").on(t.attemptId),
		index("idx_work_evidence_uri").on(t.uri),
		foreignKey({
			name: "work_evidence_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "work_evidence_attempt_id_work_attempts_id_fk",
			columns: [t.attemptId],
			foreignColumns: [workAttempts.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_evidence_item_org",
			columns: [t.orgId, t.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workInteractionAttention = pgTable(
	"work_interaction_attention",
	{
		orgId: text("org_id").notNull(),
		interactionId: text("interaction_id").notNull(),
		kind: text("kind")
			.$type<
				NonNullable<(typeof d1WorkInteractionAttention.$inferSelect)["kind"]>
			>()
			.notNull(),
		need: text("need"),
		asks: doublePrecision("asks"),
		decidedAt: text("decided_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.orgId, t.interactionId] }),
		foreignKey({
			name: "work_interaction_attention_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_interaction_attention_request",
			columns: [t.orgId, t.interactionId],
			foreignColumns: [workInteractions.orgId, workInteractions.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workInteractionCardPresentations = pgTable(
	"work_interaction_card_presentations",
	{
		orgId: text("org_id").notNull(),
		interactionId: text("interaction_id").notNull(),
		personId: text("person_id").notNull(),
		requestVersion: bigint("request_version", { mode: "number" }).notNull(),
		presentation: jsonb("presentation")
			.$type<
				NonNullable<
					(typeof d1WorkInteractionCardPresentations.$inferSelect)["presentation"]
				>
			>()
			.notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.orgId, t.interactionId] }),
		foreignKey({
			name: "work_interaction_card_presentations_org_id_interaction_id_work_",
			columns: [t.orgId, t.interactionId],
			foreignColumns: [workInteractions.orgId, workInteractions.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workInteractionCardRevisions = pgTable(
	"work_interaction_card_revisions",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		requestId: text("request_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		body: text("body").notNull(),
		proposal:
			jsonb("proposal").$type<
				NonNullable<
					(typeof d1WorkInteractionCardRevisions.$inferSelect)["proposal"]
				>
			>(),
		cause: text("cause")
			.$type<
				NonNullable<
					(typeof d1WorkInteractionCardRevisions.$inferSelect)["cause"]
				>
			>()
			.notNull(),
		actorType: text("actor_type").notNull(),
		actorId: text("actor_id").notNull(),
		actorSessionId: text("actor_session_id"),
		instruction: text("instruction"),
		responseId: text("response_id"),
		field:
			text("field").$type<
				NonNullable<
					(typeof d1WorkInteractionCardRevisions.$inferSelect)["field"]
				>
			>(),
		anchors:
			jsonb("anchors").$type<
				NonNullable<
					(typeof d1WorkInteractionCardRevisions.$inferSelect)["anchors"]
				>
			>(),
		anchorsResolved:
			jsonb("anchors_resolved").$type<
				NonNullable<
					(typeof d1WorkInteractionCardRevisions.$inferSelect)["anchorsResolved"]
				>
			>(),
		summary: text("summary"),
		keptHunks:
			jsonb("kept_hunks").$type<
				NonNullable<
					(typeof d1WorkInteractionCardRevisions.$inferSelect)["keptHunks"]
				>
			>(),
		learningEventId: text("learning_event_id"),
		parentRevision: bigint("parent_revision", { mode: "number" }),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		uniqueIndex("uq_card_revision").on(t.orgId, t.requestId, t.revision),
		foreignKey({
			name: "work_interaction_card_revisions_org_id_request_id_work_interact",
			columns: [t.orgId, t.requestId],
			foreignColumns: [workInteractions.orgId, workInteractions.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
	],
);
export const workInteractionDecisionHistory = pgTable(
	"work_interaction_decision_history",
	{
		orgId: text("org_id").notNull(),
		interactionId: text("interaction_id").notNull(),
		responseId: text("response_id").notNull(),
		targetType: text("target_type").notNull(),
		targetId: text("target_id").notNull(),
		relationKey: text("relation_key").notNull(),
		respondedAt: text("responded_at").notNull(),
	},
	(t) => [
		primaryKey({
			columns: [t.orgId, t.interactionId, t.responseId, t.relationKey],
		}),
		index("idx_work_interaction_decision_history_latest").on(
			t.orgId,
			t.targetType,
			t.targetId,
			t.relationKey,
			t.respondedAt,
			t.responseId,
			t.interactionId,
		),
		foreignKey({
			name: "work_interaction_decision_history_response_id_work_interaction_",
			columns: [t.responseId],
			foreignColumns: [workInteractionResponses.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "work_interaction_decision_history_org_id_interaction_id_work_in",
			columns: [t.orgId, t.interactionId],
			foreignColumns: [workInteractions.orgId, workInteractions.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workInteractionDeliveries = pgTable(
	"work_interaction_deliveries",
	{
		orgId: text("org_id").notNull(),
		responseId: text("response_id").notNull(),
		interactionId: text("interaction_id").notNull(),
		deliveredAt: text("delivered_at"),
		deliveredVia:
			text("delivered_via").$type<
				NonNullable<
					(typeof d1WorkInteractionDeliveries.$inferSelect)["deliveredVia"]
				>
			>(),
		acknowledgedAt: text("acknowledged_at"),
		handoffTo: text("handoff_to"),
		handoffRef: text("handoff_ref"),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.orgId, t.responseId] }),
		index("idx_work_interaction_deliveries_request").on(
			t.orgId,
			t.interactionId,
		),
		foreignKey({
			name: "work_interaction_deliveries_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "work_interaction_deliveries_response_id_work_interaction_respon",
			columns: [t.responseId],
			foreignColumns: [workInteractionResponses.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_interaction_delivery_request",
			columns: [t.orgId, t.interactionId],
			foreignColumns: [workInteractions.orgId, workInteractions.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workInteractionReplyDrafts = pgTable(
	"work_interaction_reply_drafts",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		interactionId: text("interaction_id").notNull(),
		drafterType: text("drafter_type")
			.$type<
				NonNullable<
					(typeof d1WorkInteractionReplyDrafts.$inferSelect)["drafterType"]
				>
			>()
			.notNull(),
		drafterId: text("drafter_id").notNull(),
		body: text("body").notNull(),
		rationale: text("rationale").notNull(),
		turnType: text("turn_type"),
		delivery: text("delivery")
			.$type<
				NonNullable<
					(typeof d1WorkInteractionReplyDrafts.$inferSelect)["delivery"]
				>
			>()
			.notNull()
			.default("review"),
		gate: jsonb("gate").$type<
			NonNullable<(typeof d1WorkInteractionReplyDrafts.$inferSelect)["gate"]>
		>(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		index("idx_work_interaction_reply_drafts_request").on(
			t.orgId,
			t.interactionId,
			t.createdAt,
		),
		check(
			"chk_work_interaction_reply_draft_body",
			sql`length(${t.body}) BETWEEN 1 AND 6000`,
		),
		check(
			"chk_work_interaction_reply_draft_rationale",
			sql`length(${t.rationale}) BETWEEN 1 AND 2000`,
		),
		check(
			"chk_work_interaction_reply_draft_turn_type",
			sql`${t.turnType} IS NULL OR length(${t.turnType}) BETWEEN 1 AND 64`,
		),
		check(
			"chk_work_interaction_reply_draft_delivery",
			sql`${t.delivery} IN ('review','auto')`,
		),
		foreignKey({
			name: "work_interaction_reply_drafts_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_interaction_reply_draft_request",
			columns: [t.orgId, t.interactionId],
			foreignColumns: [workInteractions.orgId, workInteractions.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const workInteractionResponses = pgTable(
	"work_interaction_responses",
	{
		sequence: bigint("sequence", {
			mode: "number",
		}).generatedByDefaultAsIdentity(),
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		interactionId: text("interaction_id").notNull(),
		resolvedRequestVersion: bigint("resolved_request_version", {
			mode: "number",
		}).notNull(),
		resolutionFence: text("resolution_fence").notNull(),
		responderType: text("responder_type")
			.$type<
				NonNullable<
					(typeof d1WorkInteractionResponses.$inferSelect)["responderType"]
				>
			>()
			.notNull(),
		responderId: text("responder_id").notNull(),
		responderSessionId: text("responder_session_id"),
		responderExternalSessionKey: text("responder_external_session_key"),
		body: text("body").notNull(),
		responseKind: text("response_kind")
			.$type<
				NonNullable<
					(typeof d1WorkInteractionResponses.$inferSelect)["responseKind"]
				>
			>()
			.notNull(),
		artifactRef: text("artifact_ref"),
		artifactVersion: text("artifact_version"),
		artifactDigest: text("artifact_digest"),
		resolvesRequest: boolean("resolves_request").notNull().default(false),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		respondedAt: text("responded_at").notNull(),
	},
	(t) => [
		index("idx_work_interaction_responses_time").on(t.respondedAt),
		index("idx_work_interaction_responses_cursor").on(
			t.orgId,
			t.interactionId,
			t.respondedAt,
			t.id,
		),
		index("idx_work_interaction_responses_sequence").on(t.sequence),
		foreignKey({
			name: "work_interaction_responses_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_interaction_response_request",
			columns: [t.orgId, t.interactionId],
			foreignColumns: [workInteractions.orgId, workInteractions.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const workInteractions = pgTable(
	"work_interactions",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		workItemId: text("work_item_id"),
		caseId: text("case_id"),
		projectId: text("project_id"),
		kind: text("kind")
			.$type<NonNullable<(typeof d1WorkInteractions.$inferSelect)["kind"]>>()
			.notNull(),
		status: text("status")
			.$type<NonNullable<(typeof d1WorkInteractions.$inferSelect)["status"]>>()
			.notNull()
			.default("open"),
		subject: text("subject").notNull(),
		prompt: text("prompt").notNull(),
		creatorType: text("creator_type")
			.$type<
				NonNullable<(typeof d1WorkInteractions.$inferSelect)["creatorType"]>
			>()
			.notNull(),
		creatorId: text("creator_id").notNull(),
		creatorSessionId: text("creator_session_id"),
		creatorExternalSessionKey: text("creator_external_session_key"),
		targetType:
			text("target_type").$type<
				NonNullable<(typeof d1WorkInteractions.$inferSelect)["targetType"]>
			>(),
		targetId: text("target_id"),
		dueAt: text("due_at"),
		expiresAt: text("expires_at"),
		resolutionFence: text("resolution_fence"),
		createdAt: text("created_at").notNull(),
		resolvedAt: text("resolved_at"),
		cancelledAt: text("cancelled_at"),
		expiredAt: text("expired_at"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
		source: text("source"),
		delegatedOwnerId: text("delegated_owner_id"),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
	},
	(t) => [
		uniqueIndex("uniq_work_interactions_org_id").on(t.orgId, t.id),
		index("idx_work_interactions_source_status_org").on(
			t.source,
			t.status,
			t.orgId,
			t.createdAt,
		),
		index("idx_work_interactions_due").on(t.dueAt),
		index("idx_work_interactions_target_status").on(
			t.orgId,
			t.targetType,
			t.targetId,
			t.status,
			t.createdAt,
		),
		index("idx_work_interactions_work").on(t.orgId, t.workItemId, t.createdAt),
		index("idx_work_interactions_org_status_created").on(
			t.orgId,
			t.status,
			t.createdAt,
			t.id,
		),
		index("idx_work_interactions_digest_verdict_ids")
			.using("gin", sql`(${t.metadata} #> '{proposalVerdictIds}'::text[])`)
			.where(
				sql`(${t.metadata} #> '{proposalVerdictIds}'::text[]) IS NOT NULL`,
			),
		foreignKey({
			name: "work_interactions_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_interaction_item",
			columns: [t.orgId, t.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_interaction_case",
			columns: [t.orgId, t.caseId],
			foreignColumns: [workCases.orgId, workCases.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_interaction_project",
			columns: [t.orgId, t.projectId],
			foreignColumns: [projects.orgId, projects.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workItemComments = pgTable(
	"work_item_comments",
	{
		id: text("id").primaryKey(),
		workItemId: text("work_item_id").notNull(),
		orgId: text("org_id").notNull(),
		authorType: text("author_type")
			.$type<
				NonNullable<(typeof d1WorkItemComments.$inferSelect)["authorType"]>
			>()
			.notNull(),
		authorId: text("author_id"),
		body: text("body").notNull(),
		metadata: jsonb("metadata")
			.$type<
				NonNullable<(typeof d1WorkItemComments.$inferSelect)["metadata"]>
			>()
			.default({}),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		index("idx_work_item_comments_work_item").on(t.workItemId),
		index("idx_work_item_comments_org").on(t.orgId),
		index("idx_work_item_comments_page").on(
			t.orgId,
			t.workItemId,
			t.createdAt,
			t.id,
		),
		foreignKey({
			name: "work_item_comments_work_item_id_work_items_id_fk",
			columns: [t.workItemId],
			foreignColumns: [workItems.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "work_item_comments_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workItemOrgCounts = pgTable(
	"work_item_org_counts",
	{
		orgId: text("org_id").primaryKey(),
		total: bigint("total", { mode: "number" }).notNull().default(0),
	},
	(t) => [
		foreignKey({
			name: "work_item_org_counts_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workItemRelations = pgTable(
	"work_item_relations",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		fromWorkItemId: text("from_work_item_id").notNull(),
		toWorkItemId: text("to_work_item_id").notNull(),
		relationType: text("relation_type")
			.$type<
				NonNullable<(typeof d1WorkItemRelations.$inferSelect)["relationType"]>
			>()
			.notNull(),
		metadata: jsonb("metadata")
			.$type<
				NonNullable<(typeof d1WorkItemRelations.$inferSelect)["metadata"]>
			>()
			.default({}),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		index("idx_work_item_relations_org").on(t.orgId),
		index("idx_work_item_relations_to").on(t.toWorkItemId),
		uniqueIndex("uniq_work_item_relation").on(
			t.fromWorkItemId,
			t.toWorkItemId,
			t.relationType,
		),
		foreignKey({
			name: "work_item_relations_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "work_item_relations_from_work_item_id_work_items_id_fk",
			columns: [t.fromWorkItemId],
			foreignColumns: [workItems.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "work_item_relations_to_work_item_id_work_items_id_fk",
			columns: [t.toWorkItemId],
			foreignColumns: [workItems.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workItemSources = pgTable(
	"work_item_sources",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		projectId: text("project_id"),
		workItemId: text("work_item_id"),
		provider: text("provider").notNull(),
		externalId: text("external_id").notNull(),
		kind: text("kind")
			.$type<NonNullable<(typeof d1WorkItemSources.$inferSelect)["kind"]>>()
			.notNull()
			.default("other"),
		externalUrl: text("external_url"),
		title: text("title"),
		contentHash: text("content_hash"),
		state: text("state")
			.$type<NonNullable<(typeof d1WorkItemSources.$inferSelect)["state"]>>()
			.notNull()
			.default("current"),
		lastCheckedAt: text("last_checked_at"),
		lastChangedAt: text("last_changed_at"),
		missingSinceAt: text("missing_since_at"),
		tombstonedAt: text("tombstoned_at"),
		attributedTo: text("attributed_to"),
		metadata: jsonb("metadata")
			.$type<NonNullable<(typeof d1WorkItemSources.$inferSelect)["metadata"]>>()
			.default({}),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at"),
	},
	(t) => [
		uniqueIndex("uniq_work_item_source_owner_external_both")
			.on(t.orgId, t.provider, t.externalId, t.projectId, t.workItemId)
			.where(sql`${t.projectId} IS NOT NULL AND ${t.workItemId} IS NOT NULL`),
		uniqueIndex("uniq_work_item_source_owner_external_project")
			.on(t.orgId, t.provider, t.externalId, t.projectId)
			.where(sql`${t.projectId} IS NOT NULL AND ${t.workItemId} IS NULL`),
		uniqueIndex("uniq_work_item_source_owner_external_work_item")
			.on(t.orgId, t.provider, t.externalId, t.workItemId)
			.where(sql`${t.projectId} IS NULL AND ${t.workItemId} IS NOT NULL`),
		uniqueIndex("uniq_work_item_source_owner_external_orphan")
			.on(t.orgId, t.provider, t.externalId)
			.where(sql`${t.projectId} IS NULL AND ${t.workItemId} IS NULL`),
		index("idx_work_item_source_project").on(t.orgId, t.projectId, t.state),
		index("idx_work_item_source_work_item").on(t.orgId, t.workItemId),
		index("idx_work_item_source_sweep").on(
			t.orgId,
			t.provider,
			t.lastCheckedAt,
		),
		foreignKey({
			name: "work_item_sources_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "work_item_sources_project_id_projects_id_fk",
			columns: [t.projectId],
			foreignColumns: [projects.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workItems = pgTable(
	"work_items",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		title: text("title").notNull(),
		description: text("description"),
		disposition: text("disposition")
			.$type<WorkItemDisposition>()
			.notNull()
			.default("proposed"),
		workKind: text("work_kind")
			.$type<WorkItemKind>()
			.notNull()
			.default("other"),
		riskLevel: text("risk_level")
			.$type<NonNullable<(typeof d1WorkItems.$inferSelect)["riskLevel"]>>()
			.notNull()
			.default("medium"),
		reviewPolicy: text("review_policy")
			.$type<NonNullable<(typeof d1WorkItems.$inferSelect)["reviewPolicy"]>>()
			.notNull()
			.default("check"),
		handedInAt: text("handed_in_at"),
		handedInAttemptId: text("handed_in_attempt_id"),
		reviewDueAt: text("review_due_at"),
		reviewWorkItemId: text("review_work_item_id"),
		reviewOfWorkItemId: text("review_of_work_item_id"),
		reviewRound: bigint("review_round", { mode: "number" })
			.notNull()
			.default(0),
		acceptanceContract: jsonb("acceptance_contract").$type<
			NonNullable<(typeof d1WorkItems.$inferSelect)["acceptanceContract"]>
		>(),
		requiredCapabilities: jsonb("required_capabilities")
			.$type<
				NonNullable<(typeof d1WorkItems.$inferSelect)["requiredCapabilities"]>
			>()
			.notNull()
			.default([]),
		requiredAuthorities: jsonb("required_authorities")
			.$type<string[]>()
			.notNull()
			.default([]),
		admissionSpecRevision: text("admission_spec_revision").notNull(),
		resourceReadGrants: jsonb("resource_read_grants").$type<
			NonNullable<(typeof d1WorkItems.$inferSelect)["resourceReadGrants"]>
		>(),
		legacyPriority: text("priority").notNull().default("medium"),
		priority: text("priority_level", {
			enum: ["low", "normal", "high", "urgent"],
		})
			.notNull()
			.default("normal"),
		accountableOwnerType: text("accountable_owner_type").$type<
			NonNullable<(typeof d1WorkItems.$inferSelect)["accountableOwnerType"]>
		>(),
		accountableOwnerId: text("accountable_owner_id"),
		stewardType:
			text("steward_type").$type<
				NonNullable<(typeof d1WorkItems.$inferSelect)["stewardType"]>
			>(),
		stewardId: text("steward_id"),
		reviewerType:
			text("reviewer_type").$type<
				NonNullable<(typeof d1WorkItems.$inferSelect)["reviewerType"]>
			>(),
		reviewerId: text("reviewer_id"),
		reviewerLeaseExpiresAt: text("reviewer_lease_expires_at"),
		objectiveId: text("objective_id"),
		workClass: text("work_class").$type<WorkItemClass>(),
		purposeExceptionExpiresAt: text("purpose_exception_expires_at"),
		projectId: text("project_id"),
		parentWorkItemId: text("parent_work_item_id"),
		executorType:
			text("executor_type").$type<
				NonNullable<(typeof d1WorkItems.$inferSelect)["executorType"]>
			>(),
		executorId: text("executor_id"),
		dispatchState:
			text("dispatch_state").$type<
				NonNullable<(typeof d1WorkItems.$inferSelect)["dispatchState"]>
			>(),
		delegationDepth: bigint("delegation_depth", { mode: "number" }),
		maxAttempts: bigint("max_attempts", { mode: "number" }),
		rootWorkItemId: text("root_work_item_id"),
		rootGoal: text("root_goal"),
		budgetShareMicros: bigint("budget_share_micros", { mode: "number" }),
		sourceSessionKey: text("source_session_key"),
		sourceIntentId: text("source_intent_id"),
		dueDate: text("due_date"),
		deadline: text("deadline"),
		startAt: text("start_at"),
		durationDays: bigint("duration_days", { mode: "number" }),
		provenance: jsonb("provenance")
			.$type<NonNullable<(typeof d1WorkItems.$inferSelect)["provenance"]>>()
			.default({}),
		repositoryObserver: bigint("repository_observer", { mode: "number" }),
		report: text("report"),
		observerWokenAt: text("observer_woken_at"),
		metadataExecutor: text("metadata_executor"),
		metadataSource: text("metadata_source"),
		delegationRootId: text("delegation_root_id"),
		metadata: jsonb("metadata").$type<Record<string, JsonValue>>().default({}),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at"),
		acceptedAt: text("accepted_at"),
		completedAt: text("completed_at"),
		cancelledAt: text("cancelled_at"),
		landedAt: text("landed_at"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
	},
	(t) => [
		check(
			"work_items_valid_admission_revision",
			sql`${t.admissionSpecRevision} !~* '^[[:space:]]*(legacy)?[[:space:]]*$'`,
		),
		uniqueIndex("uniq_work_items_org_id").on(t.orgId, t.id),
		index("idx_work_items_metadata_executor").on(
			t.orgId,
			t.metadataExecutor,
			t.createdAt,
		),
		index("idx_work_items_metadata_source").on(
			t.orgId,
			t.metadataSource,
			t.createdAt,
		),
		index("idx_work_items_observer_report_woken").on(
			t.orgId,
			t.projectId,
			t.repositoryObserver,
			sql`(${t.report} IS NULL)`,
			t.observerWokenAt,
		),
		index("idx_work_items_deadline").on(t.deadline),
		index("idx_work_items_due_date").on(t.dueDate),
		index("idx_work_items_org_created").on(t.orgId, t.createdAt),
		index("idx_work_items_lane_executor").on(
			t.orgId,
			t.disposition,
			t.executorType,
			t.executorId,
			t.createdAt,
			t.id,
		),
		index("idx_work_items_org_kind_risk").on(t.orgId, t.workKind, t.riskLevel),
		index("idx_work_items_project").on(t.projectId),
		index("idx_work_items_org_project_created").on(
			t.orgId,
			t.projectId,
			t.createdAt,
		),
		index("idx_work_items_org_project_disposition").on(
			t.orgId,
			t.projectId,
			t.disposition,
		),
		index("idx_work_items_parent").on(t.parentWorkItemId),
		index("idx_work_items_delegation_root")
			.on(t.orgId, t.delegationRootId)
			.where(sql`${t.delegationRootId} IS NOT NULL`),
		index("idx_work_items_accountable_owner").on(
			t.orgId,
			t.accountableOwnerType,
			t.accountableOwnerId,
		),
		index("idx_work_items_objective").on(t.objectiveId),
		index("idx_work_items_org_objective").on(t.orgId, t.objectiveId),
		index("idx_work_items_org_class").on(t.orgId, t.workClass),
		index("idx_work_items_source_intent").on(t.sourceIntentId),
		uniqueIndex("uniq_work_items_org_source_intent").on(
			t.orgId,
			t.sourceIntentId,
		),
		index("idx_work_items_org_id_prefix").on(t.orgId, sql`${t.id} COLLATE "C"`),
		foreignKey({
			name: "work_items_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "work_items_objective_id_tedi_objectives_id_fk",
			columns: [t.objectiveId],
			foreignColumns: [tediObjectives.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "work_items_project_id_projects_id_fk",
			columns: [t.projectId],
			foreignColumns: [projects.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		index("idx_work_items_continuity_objective").on(
			t.orgId,
			t.objectiveId,
			t.id,
		),
		index("idx_work_items_continuity_project").on(t.orgId, t.projectId, t.id),
		index("idx_work_items_find_description").using(
			"gin",
			sql`to_tsvector('simple'::regconfig, regexp_replace(description, '[^[:alnum:]]+'::text, ' '::text, 'g'::text))`,
		),
		index("idx_work_items_find_title").using(
			"gin",
			sql`to_tsvector('simple'::regconfig, regexp_replace(title, '[^[:alnum:]]+'::text, ' '::text, 'g'::text))`,
		),
		index("idx_work_items_title_trgm").using(
			"gin",
			sql`translate(${t.title}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') gin_trgm_ops`,
		),
	],
);
export const workProjectHealthJudgments = pgTable(
	"work_project_health_judgments",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		projectId: text("project_id").notNull(),
		status: text("status", { enum: WORK_HEALTH_STATUS_VALUES }).notNull(),
		summary: text("summary").notNull(),
		targetAt: text("target_at"),
		actorType: text("actor_type")
			.$type<
				NonNullable<
					(typeof d1WorkProjectHealthJudgments.$inferSelect)["actorType"]
				>
			>()
			.notNull(),
		actorId: text("actor_id").notNull(),
		actorSessionId: text("actor_session_id"),
		actorExternalSessionKey: text("actor_external_session_key"),
		metadata: jsonb("metadata")
			.$type<
				NonNullable<
					(typeof d1WorkProjectHealthJudgments.$inferSelect)["metadata"]
				>
			>()
			.notNull()
			.default({}),
		observedAt: text("observed_at").notNull(),
	},
	(t) => [
		index("idx_work_project_health_observed").on(
			t.orgId,
			t.projectId,
			t.observedAt,
		),
		foreignKey({
			name: "work_project_health_judgments_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_project_health_project",
			columns: [t.orgId, t.projectId],
			foreignColumns: [projects.orgId, projects.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const workResourcePools = pgTable(
	"work_resource_pools",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		resourceKey: text("resource_key").notNull(),
		allocationMode: text("allocation_mode")
			.$type<
				NonNullable<(typeof d1WorkResourcePools.$inferSelect)["allocationMode"]>
			>()
			.notNull(),
		capacity: bigint("capacity", { mode: "number" }).notNull(),
		ownerRef: text("owner_ref"),
		enabled: boolean("enabled").notNull().default(true),
		metadata: jsonb("metadata")
			.$type<
				NonNullable<(typeof d1WorkResourcePools.$inferSelect)["metadata"]>
			>()
			.notNull()
			.default({}),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
	},
	(t) => [
		uniqueIndex("uniq_work_resource_pool_key").on(t.orgId, t.resourceKey),
		uniqueIndex("uniq_work_resource_pool_org_id").on(t.orgId, t.id),
		foreignKey({
			name: "work_resource_pools_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check("chk_work_resource_pool_capacity", sql`(capacity > 0)`),
		check(
			"chk_work_resource_pool_mode",
			sql`((allocation_mode <> 'exclusive'::text) OR (capacity = 1))`,
		),
	],
);
export const workResourceRequirements = pgTable(
	"work_resource_requirements",
	{
		orgId: text("org_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		resourceKey: text("resource_key").notNull(),
		quantity: bigint("quantity", { mode: "number" }).notNull().default(1),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.orgId, t.workItemId, t.resourceKey] }),
		foreignKey({
			name: "fk_work_resource_requirement_item",
			columns: [t.orgId, t.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_resource_requirement_pool",
			columns: [t.orgId, t.resourceKey],
			foreignColumns: [workResourcePools.orgId, workResourcePools.resourceKey],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check("chk_work_resource_requirement_quantity", sql`(quantity > 0)`),
	],
);
export const workResourceReservations = pgTable(
	"work_resource_reservations",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		admissionId: text("admission_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		poolId: text("pool_id").notNull(),
		poolVersion: bigint("pool_version", { mode: "number" }).notNull(),
		resourceKey: text("resource_key").notNull(),
		quantity: bigint("quantity", { mode: "number" }).notNull(),
		state: text("state")
			.$type<
				NonNullable<(typeof d1WorkResourceReservations.$inferSelect)["state"]>
			>()
			.notNull()
			.default("active"),
		reservedAt: text("reserved_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		settledAt: text("settled_at"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
	},
	(t) => [
		uniqueIndex("uniq_work_resource_reservation_admission_key").on(
			t.admissionId,
			t.resourceKey,
		),
		index("idx_work_resource_reservation_pool_active").on(
			t.orgId,
			t.poolId,
			t.state,
			t.expiresAt,
		),
		foreignKey({
			name: "fk_work_resource_reservation_admission",
			columns: [t.orgId, t.workItemId, t.admissionId],
			foreignColumns: [
				workAdmissions.orgId,
				workAdmissions.workItemId,
				workAdmissions.id,
			],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_resource_reservation_pool",
			columns: [t.orgId, t.poolId],
			foreignColumns: [workResourcePools.orgId, workResourcePools.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check("chk_work_resource_reservation_quantity", sql`(quantity > 0)`),
	],
);
export const workflowRunLedger = pgTable(
	"workflow_run_ledger",
	{
		id: text("id").primaryKey(),
		workflowType: text("workflow_type").notNull(),
		workflowId: text("workflow_id").notNull(),
		trigger: text("trigger").notNull(),
		target: text("target"),
		status: text("status")
			.$type<NonNullable<(typeof d1WorkflowRunLedger.$inferSelect)["status"]>>()
			.notNull(),
		startedAt: text("started_at").notNull(),
		completedAt: text("completed_at"),
		totalCount: bigint("total_count", { mode: "number" }).default(0),
		successCount: bigint("success_count", { mode: "number" }).default(0),
		errorCount: bigint("error_count", { mode: "number" }).default(0),
		output:
			jsonb("output").$type<
				NonNullable<(typeof d1WorkflowRunLedger.$inferSelect)["output"]>
			>(),
		error: text("error"),
	},
	(t) => [
		index("workflow_run_ledger_type_started_idx").on(
			t.workflowType,
			t.startedAt,
		),
		index("workflow_run_ledger_status_started_idx").on(t.status, t.startedAt),
		index("workflow_run_ledger_workflow_id_idx").on(t.workflowId),
		index("workflow_run_ledger_started_idx").on(t.startedAt),
	],
);
export const workspaceActivity = pgTable(
	"workspace_activity",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		seq: bigint("seq", { mode: "number" }).notNull(),
		kind: text("kind").$type<WorkspaceChangeKind>().notNull(),
		entityId: text("entity_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		actorKind: text("actor_kind")
			.$type<WorkspaceChangeActor["kind"]>()
			.notNull(),
		actorId: text("actor_id").notNull(),
		changeRecordId: text("change_record_id").notNull(),
		title: text("title"),
		summary: text("summary"),
		occurredAt: text("occurred_at").notNull(),
		appliedAt: text("applied_at").notNull(),
	},
	(t) => [
		index("workspace_activity_org_occurred_idx").on(
			t.organizationId,
			t.occurredAt,
			t.seq,
		),
		index("workspace_activity_workspace_seq_idx").on(t.workspaceId, t.seq),
		index("workspace_activity_entity_idx").on(t.entityId, t.revision),
		foreignKey({
			name: "workspace_activity_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workspaceFeedCursors = pgTable(
	"workspace_feed_cursors",
	{
		workspaceId: text("workspace_id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		lastSeq: bigint("last_seq", { mode: "number" }).notNull(),
		appliedAt: text("applied_at").notNull(),
		lastEventAt: text("last_event_at").notNull(),
	},
	(t) => [
		index("workspace_feed_cursors_org_idx").on(t.organizationId),
		foreignKey({
			name: "workspace_feed_cursors_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workspaceFeedLedger = pgTable(
	"workspace_feed_ledger",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		seq: bigint("seq", { mode: "number" }).notNull(),
		kind: text("kind").$type<WorkspaceChangeKind>().notNull(),
		entityId: text("entity_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		actorKind: text("actor_kind")
			.$type<WorkspaceChangeActor["kind"]>()
			.notNull(),
		actorId: text("actor_id").notNull(),
		changeRecordId: text("change_record_id").notNull(),
		summary: text("summary").notNull().default("{}"),
		at: text("at").notNull(),
	},
	(t) => [
		uniqueIndex("workspace_feed_ledger_workspace_seq_unique").on(
			t.workspaceId,
			t.seq,
		),
		index("workspace_feed_ledger_org_idx").on(t.organizationId),
		index("workspace_feed_ledger_workspace_change_idx").on(
			t.workspaceId,
			t.changeRecordId,
		),
		foreignKey({
			name: "workspace_feed_ledger_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workspaceOutputIndex = pgTable(
	"workspace_output_index",
	{
		sequence: bigint("sequence", {
			mode: "number",
		}).generatedByDefaultAsIdentity(),
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		outputId: text("output_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		revisionId: text("revision_id").notNull(),
		isCurrent: bigint("is_current", { mode: "number" }).notNull().default(0),
		outputKind: text("output_kind")
			.$type<NonNullable<WorkspaceChangeSummary["outputKind"]>>()
			.notNull(),
		title: text("title").notNull(),
		status: text("status")
			.$type<NonNullable<WorkspaceChangeSummary["status"]>>()
			.notNull(),
		searchText: text("search_text").notNull().default(""),
		note: text("note"),
		outputCreatedByKind: text("output_created_by_kind")
			.$type<WorkspaceChangeActor["kind"]>()
			.notNull(),
		outputCreatedById: text("output_created_by_id").notNull(),
		outputCreatedAt: text("output_created_at").notNull(),
		revisionCreatedByKind: text("revision_created_by_kind")
			.$type<WorkspaceChangeActor["kind"]>()
			.notNull(),
		revisionCreatedById: text("revision_created_by_id").notNull(),
		revisionCreatedAt: text("revision_created_at").notNull(),
		skillRunId: text("skill_run_id"),
		skillId: text("skill_id"),
		accessEnvelope: text("access_envelope"),
		contentSha256: text("content_sha256"),
		contentBytes: bigint("content_bytes", { mode: "number" }),
		bodyR2Key: text("body_r2_key"),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		uniqueIndex("workspace_output_index_sequence_unique").on(t.sequence),
		uniqueIndex("workspace_output_index_output_revision_unique").on(
			t.outputId,
			t.revision,
		),
		index("workspace_output_index_org_current_idx").on(
			t.organizationId,
			t.isCurrent,
			t.updatedAt,
		),
		index("workspace_output_index_workspace_idx").on(t.workspaceId, t.outputId),
		index("workspace_output_index_org_output_current_idx").on(
			t.organizationId,
			t.outputId,
			t.isCurrent,
			t.revision,
		),
		index("workspace_output_index_org_workspace_current_idx").on(
			t.organizationId,
			t.workspaceId,
			t.isCurrent,
			t.updatedAt,
		),
		index("workspace_output_index_org_revision_idx").on(
			t.organizationId,
			t.revisionId,
		),
		foreignKey({
			name: "workspace_output_index_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export type WorkspaceActivityRow = typeof workspaceActivity.$inferSelect;
export type WorkspaceFeedLedgerRow = typeof workspaceFeedLedger.$inferSelect;
export type WorkspaceOutputIndexRow = typeof workspaceOutputIndex.$inferSelect;

export const workspaceTemplateSets = pgTable(
	"workspace_template_sets",
	{
		id: text("id").primaryKey().default(sql.raw("gen_random_uuid()::text")),
		organizationId: text("organization_id"),
		name: text("name").notNull(),
		slug: text("slug").notNull(),
		description: text("description"),
		scope: text("scope")
			.$type<
				NonNullable<(typeof d1WorkspaceTemplateSets.$inferSelect)["scope"]>
			>()
			.notNull()
			.default("organization"),
		status: text("status")
			.$type<
				NonNullable<(typeof d1WorkspaceTemplateSets.$inferSelect)["status"]>
			>()
			.notNull()
			.default("draft"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
		supersedesRevisionId: text("supersedes_revision_id"),
		rollbackOfRevisionId: text("rollback_of_revision_id"),
		changeSummary: text("change_summary"),
		publishedAt: text("published_at").notNull(),
		publishedBy: text("published_by"),
		templates: jsonb("templates")
			.$type<
				NonNullable<(typeof d1WorkspaceTemplateSets.$inferSelect)["templates"]>
			>()
			.notNull(),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_workspace_template_sets_scope_slug_version").on(
			t.scope,
			t.slug,
			t.version,
		),
		index("idx_workspace_template_sets_org").on(t.organizationId),
		index("idx_workspace_template_sets_status").on(t.status),
		index("idx_workspace_template_sets_family").on(t.scope, t.slug, t.version),
		foreignKey({
			name: "workspace_template_sets_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "workspace_template_sets_supersedes_revision_id_workspace_templa",
			columns: [t.supersedesRevisionId],
			foreignColumns: [t.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "workspace_template_sets_rollback_of_revision_id_workspace_templ",
			columns: [t.rollbackOfRevisionId],
			foreignColumns: [t.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const workstationLeases = pgTable(
	"workstation_leases",
	{
		id: text("id").primaryKey(),
		workstationId: text("workstation_id").notNull(),
		profileId: text("profile_id")
			.$type<
				NonNullable<(typeof d1WorkstationLeases.$inferSelect)["profileId"]>
			>()
			.notNull(),
		orgId: text("org_id"),
		workItemId: text("work_item_id"),
		attemptId: text("attempt_id"),
		repositoryPath: text("repository_path"),
		repoStartSha: text("repo_start_sha"),
		preparedStartSha: text("prepared_start_sha"),
		kernelRunId: text("kernel_run_id"),
		traceBundleId: text("trace_bundle_id"),
		status: text("status")
			.$type<NonNullable<(typeof d1WorkstationLeases.$inferSelect)["status"]>>()
			.notNull(),
		capabilities: jsonb("capabilities")
			.$type<
				NonNullable<(typeof d1WorkstationLeases.$inferSelect)["capabilities"]>
			>()
			.notNull()
			.default([]),
		adapters: jsonb("adapters")
			.$type<
				NonNullable<(typeof d1WorkstationLeases.$inferSelect)["adapters"]>
			>()
			.notNull()
			.default([]),
		approvalIds: jsonb("approval_ids")
			.$type<
				NonNullable<(typeof d1WorkstationLeases.$inferSelect)["approvalIds"]>
			>()
			.notNull()
			.default([]),
		payloadRevision: text("payload_revision"),
		artifactRefs: jsonb("artifact_refs")
			.$type<
				NonNullable<(typeof d1WorkstationLeases.$inferSelect)["artifactRefs"]>
			>()
			.notNull()
			.default([]),
		metadata: jsonb("metadata")
			.$type<
				NonNullable<(typeof d1WorkstationLeases.$inferSelect)["metadata"]>
			>()
			.notNull()
			.default({}),
		bodyGenerationId: text("body_generation_id"),
		bodyGenerationKind: text("body_generation_kind").$type<
			NonNullable<
				(typeof d1WorkstationLeases.$inferSelect)["bodyGenerationKind"]
			>
		>(),
		bodyGenerationStatus: text("body_generation_status").$type<
			NonNullable<
				(typeof d1WorkstationLeases.$inferSelect)["bodyGenerationStatus"]
			>
		>(),
		bodyGenerationTokenHash: text("body_generation_token_hash"),
		bodyGenerationTokenExpiresAt: text("body_generation_token_expires_at"),
		bodyGenerationExternalId: text("body_generation_external_id"),
		bodyGenerationHeartbeatAt: text("body_generation_heartbeat_at"),
		bodyInstanceId: text("body_instance_id"),
		bodyInstanceName: text("body_instance_name"),
		bodyInstanceObservedAt: text("body_instance_observed_at"),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
		expiresAt: text("expires_at"),
		releasedAt: text("released_at"),
	},
	(t) => [
		index("idx_workstation_leases_workstation").on(t.workstationId),
		index("idx_workstation_leases_org").on(t.orgId),
		index("idx_workstation_leases_kernel_run").on(t.kernelRunId),
		index("idx_workstation_leases_work_item").on(t.workItemId),
		index("idx_workstation_leases_attempt").on(t.attemptId),
		index("idx_workstation_leases_trace_bundle").on(t.traceBundleId),
		index("idx_workstation_leases_status").on(t.status),
		index("idx_workstation_leases_body_generation").on(t.bodyGenerationId),
		index("idx_workstation_leases_body_instance").on(t.bodyInstanceName),
		foreignKey({
			name: "workstation_leases_workstation_id_workstations_id_fk",
			columns: [t.workstationId],
			foreignColumns: [workstations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "workstation_leases_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "workstation_leases_work_item_id_work_items_id_fk",
			columns: [t.workItemId],
			foreignColumns: [workItems.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const workstationParticipants = pgTable(
	"workstation_participants",
	{
		id: text("id").primaryKey(),
		leaseId: text("lease_id").notNull(),
		orgId: text("org_id"),
		tediId: text("tedi_id").notNull(),
		slug: text("slug"),
		role: text("role")
			.$type<
				NonNullable<(typeof d1WorkstationParticipants.$inferSelect)["role"]>
			>()
			.notNull(),
		status: text("status")
			.$type<
				NonNullable<(typeof d1WorkstationParticipants.$inferSelect)["status"]>
			>()
			.notNull(),
		permissionScopes: jsonb("permission_scopes")
			.$type<
				NonNullable<
					(typeof d1WorkstationParticipants.$inferSelect)["permissionScopes"]
				>
			>()
			.notNull()
			.default([]),
		joinedAt: text("joined_at").notNull(),
		leftAt: text("left_at"),
		metadata: jsonb("metadata")
			.$type<
				NonNullable<(typeof d1WorkstationParticipants.$inferSelect)["metadata"]>
			>()
			.notNull()
			.default({}),
	},
	(t) => [
		index("idx_workstation_participants_lease").on(t.leaseId),
		index("idx_workstation_participants_tedi").on(t.tediId),
		index("idx_workstation_participants_org").on(t.orgId),
		foreignKey({
			name: "workstation_participants_lease_id_workstation_leases_id_fk",
			columns: [t.leaseId],
			foreignColumns: [workstationLeases.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "workstation_participants_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "workstation_participants_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workstationSessions = pgTable(
	"workstation_sessions",
	{
		id: text("id").primaryKey(),
		leaseId: text("lease_id").notNull(),
		orgId: text("org_id"),
		participantId: text("participant_id"),
		kind: text("kind")
			.$type<NonNullable<(typeof d1WorkstationSessions.$inferSelect)["kind"]>>()
			.notNull(),
		adapter: text("adapter")
			.$type<
				NonNullable<(typeof d1WorkstationSessions.$inferSelect)["adapter"]>
			>()
			.notNull(),
		status: text("status")
			.$type<
				NonNullable<(typeof d1WorkstationSessions.$inferSelect)["status"]>
			>()
			.notNull(),
		sessionKey: text("session_key"),
		externalId: text("external_id"),
		artifactRefs: jsonb("artifact_refs")
			.$type<
				NonNullable<(typeof d1WorkstationSessions.$inferSelect)["artifactRefs"]>
			>()
			.notNull()
			.default([]),
		startedAt: text("started_at").notNull(),
		endedAt: text("ended_at"),
		metadata: jsonb("metadata")
			.$type<
				NonNullable<(typeof d1WorkstationSessions.$inferSelect)["metadata"]>
			>()
			.notNull()
			.default({}),
	},
	(t) => [
		index("idx_workstation_sessions_lease").on(t.leaseId),
		index("idx_workstation_sessions_participant").on(t.participantId),
		index("idx_workstation_sessions_org").on(t.orgId),
		index("idx_workstation_sessions_kind").on(t.kind),
		foreignKey({
			name: "workstation_sessions_lease_id_workstation_leases_id_fk",
			columns: [t.leaseId],
			foreignColumns: [workstationLeases.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "workstation_sessions_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "workstation_sessions_participant_id_workstation_participants_id",
			columns: [t.participantId],
			foreignColumns: [workstationParticipants.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const workstations = pgTable(
	"workstations",
	{
		id: text("id").primaryKey(),
		profileId: text("profile_id")
			.$type<NonNullable<(typeof d1Workstations.$inferSelect)["profileId"]>>()
			.notNull(),
		orgId: text("org_id"),
		status: text("status")
			.$type<NonNullable<(typeof d1Workstations.$inferSelect)["status"]>>()
			.notNull(),
		seats: jsonb("seats")
			.$type<NonNullable<(typeof d1Workstations.$inferSelect)["seats"]>>()
			.notNull()
			.default([]),
		capabilities: jsonb("capabilities")
			.$type<
				NonNullable<(typeof d1Workstations.$inferSelect)["capabilities"]>
			>()
			.notNull()
			.default([]),
		adapters: jsonb("adapters")
			.$type<NonNullable<(typeof d1Workstations.$inferSelect)["adapters"]>>()
			.notNull()
			.default([]),
		artifactRefs: jsonb("artifact_refs")
			.$type<
				NonNullable<(typeof d1Workstations.$inferSelect)["artifactRefs"]>
			>()
			.notNull()
			.default([]),
		metadata: jsonb("metadata")
			.$type<NonNullable<(typeof d1Workstations.$inferSelect)["metadata"]>>()
			.notNull()
			.default({}),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		index("idx_workstations_org_profile").on(t.orgId, t.profileId),
		index("idx_workstations_status").on(t.status),
		foreignKey({
			name: "workstations_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const gitCommitAliases = pgTable(
	"git_commit_aliases",
	{
		oldSha: text("old_sha").primaryKey(),
		newSha: text("new_sha").notNull().unique(),
		repository: text("repository").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [],
);
export const workDue = pgTable(
	"work_due",
	{
		orgId: text("org_id").notNull(),
		kind: text("kind")
			.$type<NonNullable<(typeof d1WorkDue.$inferSelect)["kind"]>>()
			.notNull(),
		objectId: text("object_id").notNull(),
		dueAt: text("due_at").notNull(),
		status: text("status")
			.$type<NonNullable<(typeof d1WorkDue.$inferSelect)["status"]>>()
			.notNull()
			.default("pending"),
		leaseUntil: text("lease_until").notNull().default(""),
	},
	(t) => [
		primaryKey({ columns: [t.orgId, t.kind, t.objectId] }),
		index("idx_work_due_status_due").on(t.status, t.dueAt),
	],
);
export const authContextCacheState = pgTable(
	"auth_context_cache_state",
	{
		id: bigint("id", { mode: "number" }).primaryKey(),
		version: text("version").notNull(),
	},
	(t) => [],
);
export const organizationResidencyPolicies = pgTable(
	"organization_residency_policies",
	{
		organizationId: text("organization_id").primaryKey(),
		mode: text("mode", { enum: ["unrestricted", "eu"] }).notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		updatedAt: text("updated_at").notNull(),
		updatedBy: text("updated_by").notNull(),
	},
	(t) => [
		foreignKey({
			name: "organization_residency_policies_organization_id_organizations_i",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const residencyExecutionReceipts = pgTable(
	"residency_execution_receipts",
	{
		executionId: text("execution_id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		policyRevision: bigint("policy_revision", { mode: "number" }).notNull(),
		memberKey: text("member_key").notNull(),
		poolRevision: bigint("pool_revision", { mode: "number" }).notNull(),
		providerOrigin: text("provider_origin").notNull(),
		evidenceRef: text("evidence_ref").notNull(),
		credentialRef: text("credential_ref").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [],
);
export const residencyProviderVersions = pgTable(
	"residency_provider_versions",
	{
		id: text("id").primaryKey(),
		memberKey: text("member_key").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		config: jsonb("config").notNull(),
		publishedAt: text("published_at").notNull(),
		publishedBy: text("published_by").notNull(),
	},
	(t) => [
		uniqueIndex("residency_provider_version").on(t.memberKey, t.revision),
	],
);
export const deletionInventorySources = pgTable(
	"deletion_inventory_sources",
	{
		organizationId: text("organization_id").notNull(),
		ownerKind: text("owner_kind").$type<"organization" | "tedi">().notNull(),
		ownerId: text("owner_id").notNull(),
		operationId: text("operation_id").notNull(),
		version: bigint("version", { mode: "number" }).notNull(),
		source: text("source")
			.$type<DeletionInventorySourceResult["source"]>()
			.notNull(),
		status: text("status").$type<"recorded" | "retryable">().notNull(),
		result: jsonb("result").$type<DeletionInventorySourceResult>().notNull(),
	},
	(t) => [
		primaryKey({
			columns: [
				t.organizationId,
				t.ownerKind,
				t.ownerId,
				t.operationId,
				t.version,
				t.source,
			],
		}),
	],
);
export const identityRoutingCacheKeys = pgTable(
	"identity_routing_cache_keys",
	{
		organizationId: text("organization_id").notNull(),
		key: text("key").notNull(),
		expiresAt: text("expires_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.key] }),
		// The bounded expiry sweep, as on D1.
		index("idx_identity_routing_cache_keys_expiry").on(t.expiresAt),
	],
);
export const organizationStorageDeletions = pgTable(
	"organization_storage_deletions",
	{
		organizationId: text("organization_id").primaryKey(),
		operationId: text("operation_id").notNull(),
		startedAt: text("started_at").notNull(),
	},
	(t) => [],
);
export const organizationStorageReceipts = pgTable(
	"organization_storage_receipts",
	{
		organizationId: text("organization_id").notNull(),
		source: text("source").$type<OrganizationStorageSource>().notNull(),
		target: text("target").notNull(),
		completedAt: text("completed_at").notNull(),
	},
	(t) => [primaryKey({ columns: [t.organizationId, t.source, t.target] })],
);
export const organizationStorageWrites = pgTable(
	"organization_storage_writes",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		source: text("source").$type<OrganizationStorageSource>().notNull(),
	},
	(t) => [index("organization_storage_writes_org_idx").on(t.organizationId)],
);
export const workspaceDeletionReceipts = pgTable(
	"workspace_deletion_receipts",
	{
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		operationId: text("operation_id").notNull(),
		completedAt: text("completed_at").notNull(),
	},
	(t) => [primaryKey({ columns: [t.organizationId, t.workspaceId] })],
);
export const routingCalibrationAdjustments = pgTable(
	"routing_calibration_adjustments",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		route: text("route").notNull(),
		workKind: text("work_kind").notNull(),
		action: text("action")
			.$type<NonNullable<RoutingCalibrationAdjustmentRow["action"]>>()
			.notNull(),
		offset: doublePrecision("success_offset").notNull(),
		previousOffset: doublePrecision("previous_success_offset").notNull(),
		sampleCount: bigint("sample_count", { mode: "number" }).notNull(),
		meanEstimate: doublePrecision("mean_estimate"),
		actualRate: doublePrecision("actual_rate"),
		reason: text("reason").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		index("routing_calibration_adjustments_key_idx").on(
			t.organizationId,
			t.workKind,
			t.route,
			t.createdAt,
		),
		foreignKey({
			name: "routing_calibration_adjustments_organization_id_organizations_i",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const routingDecisions = pgTable(
	"routing_decisions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		workItemId: text("work_item_id"),
		workTitle: text("work_title"),
		mode: text("mode").$type<RoutingMode>().notNull(),
		modeSource: text("mode_source").$type<RoutingModeSource>().notNull(),
		status: text("status", { enum: ["ok", "unavailable"] }).notNull(),
		executor: text("executor"),
		likelihood: doublePrecision("likelihood"),
		offered: jsonb("offered").$type<string[]>().notNull(),
		model: text("model").notNull(),
		latencyMs: bigint("latency_ms", { mode: "number" }).notNull(),
		decider: text("decider", { enum: ["Clef", "Jev"] }),
		workVersion: bigint("work_version", { mode: "number" }),
		detail: jsonb("detail").$type<RoutingDecisionDetail>(),
		fingerprint: text("fingerprint"),
		reason: text("reason"),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		index("routing_decisions_item_created_idx").on(
			t.organizationId,
			t.workItemId,
			t.createdAt,
			t.id,
		),
		index("routing_decisions_org_created_idx").on(
			t.organizationId,
			t.createdAt,
		),
		foreignKey({
			name: "routing_decisions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const routingModeSettings = pgTable(
	"routing_mode_settings",
	{
		organizationId: text("organization_id").notNull(),
		scope: text("scope").$type<RoutingModeScope>().notNull(),
		scopeId: text("scope_id").notNull(),
		mode: text("mode").$type<RoutingMode>().notNull(),
		economySuccessFloor: doublePrecision("economy_success_floor"),
		label: text("label"),
		updatedBy: text("updated_by"),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("routing_mode_settings_scope_unique").on(
			t.organizationId,
			t.scope,
			t.scopeId,
		),
		foreignKey({
			name: "routing_mode_settings_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const routingOutcomeSnapshots = pgTable(
	"routing_outcome_snapshots",
	{
		organizationId: text("organization_id").notNull(),
		scopeKey: text("scope_key").notNull(),
		summary:
			jsonb("summary").$type<
				NonNullable<(typeof d1RoutingOutcomeSnapshots.$inferSelect)["summary"]>
			>(),
		sourceFinishedAt: text("source_finished_at"),
		computedAt: text("computed_at"),
		refreshingUntil: text("refreshing_until"),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.scopeKey] }),
		foreignKey({
			name: "routing_outcome_snapshots_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const routingProfiles = pgTable(
	"routing_profiles",
	{
		organizationId: text("organization_id").notNull(),
		scope: text("scope").$type<RoutingProfileScope>().notNull(),
		scopeId: text("scope_id").notNull(),
		patch: jsonb("patch").$type<RoutingProfilePatch>(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.scope, t.scopeId] }),
		foreignKey({
			name: "routing_profiles_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const memoryPolicyRevisions = pgTable(
	"memory_policy_revisions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		scopeKind: text("scope_kind", {
			enum: ["organization", "workspace", "tedi"],
		}).notNull(),
		scopeId: text("scope_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		overrides: jsonb("overrides").$type<MemoryPolicyOverrides>().notNull(),
		changeSummary: text("change_summary"),
		rollbackOfRevisionId: text("rollback_of_revision_id"),
		createdBy: text("created_by").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		uniqueIndex("memory_policy_revisions_scope_revision_unique").on(
			t.organizationId,
			t.scopeKind,
			t.scopeId,
			t.revision,
		),
		index("memory_policy_revisions_org_idx").on(t.organizationId),
		foreignKey({
			name: "memory_policy_revisions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const kernelRequestEvents = pgTable(
	"kernel_request_events",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		ownerUserId: text("owner_user_id").notNull(),
		requestId: text("request_id").notNull(),
		version: bigint("version", { mode: "number" }).notNull(),
		snapshot: jsonb("snapshot").$type<KernelRequestSnapshot>().notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		uniqueIndex("kernel_request_events_version_unique").on(
			t.requestId,
			t.version,
		),
		index("kernel_request_events_created_idx").on(t.createdAt),
		foreignKey({
			name: "kernel_request_events_request_id_kernel_requests_id_fk",
			columns: [t.requestId],
			foreignColumns: [kernelRequests.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const kernelRequests = pgTable(
	"kernel_requests",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		ownerUserId: text("owner_user_id").notNull(),
		sourceKind: text("source_kind", {
			enum: ["home", "agent_session_request", "work_attempt"],
		}).notNull(),
		sourceId: text("source_id").notNull(),
		conversationId: text("conversation_id"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
		snapshot: jsonb("snapshot").$type<KernelRequestSnapshot>().notNull(),
		nextOwner: text("next_owner").notNull(),
		nextAction: text("next_action").notNull(),
		nextDueAt: text("next_due_at"),
		lastEventId: text("last_event_id").notNull(),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		uniqueIndex("kernel_requests_source_unique").on(
			t.organizationId,
			t.ownerUserId,
			t.sourceKind,
			t.sourceId,
		),
		index("kernel_requests_due_idx").on(t.organizationId, t.nextDueAt),
		index("kernel_requests_global_due_idx").on(t.nextDueAt, t.organizationId),
		index("kernel_requests_updated_idx").on(t.organizationId, t.updatedAt),
		foreignKey({
			name: "kernel_requests_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const graphRetrievalBenchmarkCases = pgTable(
	"graph_retrieval_benchmark_cases",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		suiteId: text("suite_id").notNull(),
		suiteRevision: bigint("suite_revision", { mode: "number" }).notNull(),
		caseKey: text("case_key").notNull(),
		query: text("query").notNull(),
		anchorFactIds: jsonb("anchor_fact_ids")
			.$type<string[]>()
			.notNull()
			.default([]),
		expectedFactIds: jsonb("expected_fact_ids").$type<string[]>().notNull(),
		expectedEdges: jsonb("expected_edges")
			.$type<GraphBenchmarkEdge[]>()
			.notNull()
			.default([]),
		expectedPaths: jsonb("expected_paths")
			.$type<GraphBenchmarkPath[]>()
			.notNull()
			.default([]),
		forbiddenFactIds: jsonb("forbidden_fact_ids")
			.$type<string[]>()
			.notNull()
			.default([]),
		validAt: text("valid_at").notNull(),
		answerRubric: jsonb("answer_rubric")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		artifactUri: text("artifact_uri"),
		tags: jsonb("tags").$type<string[]>().notNull().default([]),
		difficulty: text("difficulty", {
			enum: ["basic", "intermediate", "advanced", "adversarial"],
		})
			.notNull()
			.default("intermediate"),
		checksum: text("checksum").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_graph_benchmark_case_key").on(t.suiteId, t.caseKey),
		uniqueIndex("uniq_graph_benchmark_case_checksum").on(t.suiteId, t.checksum),
		index("idx_graph_benchmark_case_suite").on(
			t.organizationId,
			t.suiteId,
			t.caseKey,
		),
		foreignKey({
			name: "graph_retrieval_benchmark_cases_organization_id_organizations_i",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "graph_retrieval_benchmark_cases_suite_id_graph_retrieval_benchm",
			columns: [t.suiteId],
			foreignColumns: [graphRetrievalBenchmarkSuites.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_graph_benchmark_case_expected",
			sql`((jsonb_array_length(expected_fact_ids) > 0) OR (jsonb_array_length(expected_edges) > 0) OR (jsonb_array_length(expected_paths) > 0))`,
		),
		check(
			"chk_graph_benchmark_case_shape",
			sql`((length(TRIM(BOTH FROM query)) > 0) AND (length(checksum) > 0) AND (suite_revision >= 0))`,
		),
	],
);
export const graphRetrievalBenchmarkResults = pgTable(
	"graph_retrieval_benchmark_results",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		runId: text("run_id").notNull(),
		caseId: text("case_id").notNull(),
		origin: text("origin", { enum: ["manual", "builtin"] })
			.notNull()
			.default("manual"),
		retrievedFactIds: jsonb("retrieved_fact_ids").$type<string[]>().notNull(),
		returnedEdges: jsonb("returned_edges")
			.$type<GraphBenchmarkEdge[]>()
			.notNull()
			.default([]),
		returnedPaths: jsonb("returned_paths")
			.$type<GraphBenchmarkPath[]>()
			.notNull()
			.default([]),
		answer: text("answer"),
		citedFactIds: jsonb("cited_fact_ids")
			.$type<string[]>()
			.notNull()
			.default([]),
		claimSupport: jsonb("claim_support")
			.$type<GraphBenchmarkClaimSupport[]>()
			.notNull()
			.default([]),
		metrics: jsonb("metrics").$type<GraphBenchmarkCaseMetrics>().notNull(),
		inputTokens: bigint("input_tokens", { mode: "number" }).notNull(),
		outputTokens: bigint("output_tokens", { mode: "number" }).notNull(),
		latencyMs: bigint("latency_ms", { mode: "number" }).notNull(),
		costUsd: doublePrecision("cost_usd").notNull(),
		passed: boolean("passed").notNull(),
		failureReasons: jsonb("failure_reasons")
			.$type<string[]>()
			.notNull()
			.default([]),
		traceArtifactUri: text("trace_artifact_uri"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_graph_benchmark_result_case").on(t.runId, t.caseId),
		index("idx_graph_benchmark_result_run").on(t.organizationId, t.runId),
		foreignKey({
			name: "graph_retrieval_benchmark_results_organization_id_organizations",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "graph_retrieval_benchmark_results_run_id_graph_retrieval_benchm",
			columns: [t.runId],
			foreignColumns: [graphRetrievalBenchmarkRuns.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "graph_retrieval_benchmark_results_case_id_graph_retrieval_bench",
			columns: [t.caseId],
			foreignColumns: [graphRetrievalBenchmarkCases.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_graph_benchmark_result_cost",
			sql`((input_tokens >= 0) AND (output_tokens >= 0) AND (latency_ms >= 0) AND (cost_usd >= (0)::double precision))`,
		),
	],
);
export const graphRetrievalBenchmarkRuns = pgTable(
	"graph_retrieval_benchmark_runs",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		suiteId: text("suite_id").notNull(),
		suiteChecksum: text("suite_checksum").notNull(),
		pairedRunKey: text("paired_run_key").notNull(),
		variant: text("variant", { enum: ["baseline", "graph"] }).notNull(),
		retrievalPolicyVersion: text("retrieval_policy_version").notNull(),
		harnessVersionId: text("harness_version_id"),
		modelProvider: text("model_provider").notNull(),
		modelId: text("model_id").notNull(),
		modelVersion: text("model_version").notNull(),
		projectionSnapshot: jsonb("projection_snapshot")
			.$type<GraphBenchmarkProjectionSnapshot>()
			.notNull(),
		seed: bigint("seed", { mode: "number" }).notNull(),
		status: text("status", { enum: ["running", "completed", "failed"] })
			.notNull()
			.default("running"),
		caseCount: bigint("case_count", { mode: "number" }).notNull().default(0),
		aggregateMetrics:
			jsonb("aggregate_metrics").$type<GraphBenchmarkAggregateMetrics>(),
		totalInputTokens: bigint("total_input_tokens", { mode: "number" })
			.notNull()
			.default(0),
		totalOutputTokens: bigint("total_output_tokens", { mode: "number" })
			.notNull()
			.default(0),
		totalLatencyMs: bigint("total_latency_ms", { mode: "number" })
			.notNull()
			.default(0),
		totalCostUsd: doublePrecision("total_cost_usd").notNull().default(0),
		eligible: boolean("eligible").notNull().default(false),
		traceArtifactUri: text("trace_artifact_uri"),
		failureReason: text("failure_reason"),
		startedAt: text("started_at").notNull(),
		completedAt: text("completed_at"),
	},
	(t) => [
		uniqueIndex("uniq_graph_benchmark_run_pair_variant").on(
			t.organizationId,
			t.pairedRunKey,
			t.variant,
		),
		uniqueIndex("uniq_graph_benchmark_run_org_id").on(t.organizationId, t.id),
		index("idx_graph_benchmark_run_suite").on(
			t.organizationId,
			t.suiteId,
			t.status,
			t.startedAt,
		),
		foreignKey({
			name: "graph_retrieval_benchmark_runs_organization_id_organizations_id",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "graph_retrieval_benchmark_runs_suite_id_graph_retrieval_benchma",
			columns: [t.suiteId],
			foreignColumns: [graphRetrievalBenchmarkSuites.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_graph_benchmark_run_lifecycle",
			sql`(((status = 'running'::text) AND (completed_at IS NULL) AND (aggregate_metrics IS NULL)) OR ((status = 'completed'::text) AND (completed_at IS NOT NULL) AND (aggregate_metrics IS NOT NULL) AND (failure_reason IS NULL)) OR ((status = 'failed'::text) AND (completed_at IS NOT NULL) AND (failure_reason IS NOT NULL)))`,
		),
		check(
			"chk_graph_benchmark_run_totals",
			sql`((case_count >= 0) AND (total_input_tokens >= 0) AND (total_output_tokens >= 0) AND (total_latency_ms >= 0) AND (total_cost_usd >= (0)::double precision))`,
		),
	],
);
export const graphRetrievalBenchmarkSuites = pgTable(
	"graph_retrieval_benchmark_suites",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		name: text("name").notNull(),
		version: bigint("version", { mode: "number" }).notNull(),
		status: text("status", { enum: ["draft", "locked", "retired"] })
			.notNull()
			.default("draft"),
		split: text("split", {
			enum: ["validation", "locked_test", "canary"],
		}).notNull(),
		revision: bigint("revision", { mode: "number" }).notNull().default(0),
		caseCount: bigint("case_count", { mode: "number" }).notNull().default(0),
		definitionChecksum: text("definition_checksum"),
		sourceCommit: text("source_commit"),
		artifactUri: text("artifact_uri"),
		createdByType: text("created_by_type", {
			enum: ["user", "tedi", "service", "api_key", "external_agent", "system"],
		}).notNull(),
		createdById: text("created_by_id").notNull(),
		lockedAt: text("locked_at"),
		retiredAt: text("retired_at"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_graph_benchmark_suite_version").on(
			t.organizationId,
			t.name,
			t.version,
		),
		uniqueIndex("uniq_graph_benchmark_suite_org_id").on(t.organizationId, t.id),
		index("idx_graph_benchmark_suite_status").on(
			t.organizationId,
			t.status,
			t.split,
		),
		foreignKey({
			name: "graph_retrieval_benchmark_suites_organization_id_organizations_",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check(
			"chk_graph_benchmark_suite_lifecycle",
			sql`(((status = 'draft'::text) AND (locked_at IS NULL) AND (retired_at IS NULL) AND (definition_checksum IS NULL)) OR ((status = 'locked'::text) AND (locked_at IS NOT NULL) AND (retired_at IS NULL) AND (length(definition_checksum) > 0)) OR ((status = 'retired'::text) AND (locked_at IS NOT NULL) AND (retired_at IS NOT NULL) AND (length(definition_checksum) > 0)))`,
		),
		check(
			"chk_graph_benchmark_suite_version",
			sql`((version > 0) AND (revision >= 0) AND (case_count >= 0))`,
		),
	],
);
export const graphRetrievalEvidenceArchives = pgTable(
	"graph_retrieval_evidence_archives",
	{
		organizationId: text("organization_id").notNull(),
		policy: text("policy", { enum: ["benchmark", "graduation"] }).notNull(),
		sourceId: text("source_id").notNull(),
		sha256: text("sha256").notNull(),
		bytes: bigint("bytes", { mode: "number" }).notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.policy, t.sourceId] }),
		foreignKey({
			name: "graph_retrieval_evidence_archives_organization_id_organizations",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check(
			"chk_graph_retrieval_evidence_archive",
			sql`${t.policy} IN ('benchmark', 'graduation') AND length(${t.sha256}) = 64 AND ${t.bytes} > 0`,
		),
	],
);
export const graphRetrievalGraduationEvaluations = pgTable(
	"graph_retrieval_graduation_evaluations",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		suiteId: text("suite_id").notNull(),
		baselineRunId: text("baseline_run_id").notNull(),
		graphRunId: text("graph_run_id").notNull(),
		evaluatorVersion: text("evaluator_version").notNull(),
		passed: boolean("passed").notNull(),
		gates: jsonb("gates").$type<GraphBenchmarkGraduationGates>().notNull(),
		pairedMetrics: jsonb("paired_metrics")
			.$type<Record<string, number>>()
			.notNull(),
		projectionSnapshot: jsonb("projection_snapshot")
			.$type<GraphBenchmarkProjectionSnapshot>()
			.notNull(),
		reasons: jsonb("reasons").$type<string[]>().notNull(),
		evaluatedAt: text("evaluated_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_graph_benchmark_graduation_pair").on(
			t.baselineRunId,
			t.graphRunId,
			t.evaluatorVersion,
		),
		index("idx_graph_benchmark_graduation_suite").on(
			t.organizationId,
			t.suiteId,
			t.evaluatedAt,
		),
		foreignKey({
			name: "graph_retrieval_graduation_evaluations_organization_id_organiza",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "graph_retrieval_graduation_evaluations_suite_id_graph_retrieval",
			columns: [t.suiteId],
			foreignColumns: [graphRetrievalBenchmarkSuites.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "graph_retrieval_graduation_evaluations_baseline_run_id_graph_re",
			columns: [t.baselineRunId],
			foreignColumns: [graphRetrievalBenchmarkRuns.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "graph_retrieval_graduation_evaluations_graph_run_id_graph_retri",
			columns: [t.graphRunId],
			foreignColumns: [graphRetrievalBenchmarkRuns.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_graph_benchmark_graduation_distinct_runs",
			sql`(baseline_run_id <> graph_run_id)`,
		),
	],
);
export const memoryEntities = pgTable(
	"memory_entities",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		entityType: text("entity_type").$type<MemoryEntityType>().notNull(),
		displayName: text("display_name").notNull(),
		normalizedName: text("normalized_name").notNull(),
		status: text("status", { enum: ["active", "merged", "deprecated"] })
			.notNull()
			.default("active"),
		mergedIntoEntityId: text("merged_into_entity_id"),
		version: bigint("version", { mode: "number" }).notNull().default(0),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_memory_entity_org_id").on(t.organizationId, t.id),
		index("idx_memory_entity_candidate").on(
			t.organizationId,
			t.entityType,
			t.normalizedName,
			t.status,
		),
		index("idx_memory_entity_merge_target").on(
			t.organizationId,
			t.mergedIntoEntityId,
		),
		foreignKey({
			name: "memory_entities_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entities_merged_into_entity_id_memory_entities_id_fk",
			columns: [t.mergedIntoEntityId],
			foreignColumns: [t.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		// Covers lexical recall's entity pool, which reads up to 512 names in id
		// order: one heap page per name otherwise, as ids are random.
		index("idx_memory_entities_recall_pool").on(
			t.organizationId,
			t.id,
			t.status,
			t.displayName,
		),
		index("idx_memory_entities_recall_name_gin").using(
			"gin",
			sql`to_tsvector('simple'::regconfig, display_name)`,
		),
		check(
			"chk_memory_entity_merge_state",
			sql`(((status = 'merged'::text) AND (merged_into_entity_id IS NOT NULL) AND (merged_into_entity_id <> id)) OR ((status <> 'merged'::text) AND (merged_into_entity_id IS NULL)))`,
		),
		check(
			"chk_memory_entity_name",
			sql`((length(TRIM(BOTH FROM display_name)) > 0) AND (length(normalized_name) > 0))`,
		),
		check("chk_memory_entity_version", sql`(version >= 0)`),
	],
);
export const memoryEntityAliases = pgTable(
	"memory_entity_aliases",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		entityId: text("entity_id").notNull(),
		surfaceForm: text("surface_form").notNull(),
		normalizedForm: text("normalized_form").notNull(),
		aliasKind: text("alias_kind").notNull(),
		locale: text("locale").notNull().default("und"),
		confidence: doublePrecision("confidence").notNull(),
		reviewStatus: text("review_status").notNull().default("pending"),
		sourceMentionId: text("source_mention_id"),
		validFrom: text("valid_from")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		validTo: text("valid_to"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_memory_entity_alias").on(
			t.organizationId,
			t.entityId,
			t.normalizedForm,
			t.locale,
		),
		index("idx_memory_entity_alias_lookup").on(
			t.organizationId,
			t.normalizedForm,
			t.reviewStatus,
		),
		foreignKey({
			name: "memory_entity_aliases_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_aliases_entity_id_memory_entities_id_fk",
			columns: [t.entityId],
			foreignColumns: [memoryEntities.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_aliases_source_mention_id_memory_entity_mentions_",
			columns: [t.sourceMentionId],
			foreignColumns: [memoryEntityMentions.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_memory_entity_alias_confidence",
			sql`((confidence >= (0)::double precision) AND (confidence <= (1)::double precision))`,
		),
		check(
			"chk_memory_entity_alias_validity",
			sql`((valid_to IS NULL) OR ((valid_to)::timestamp with time zone > (valid_from)::timestamp with time zone))`,
		),
	],
);
export const memoryEntityMentions = pgTable(
	"memory_entity_mentions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		occurrenceKey: text("occurrence_key").notNull(),
		sourceFactId: text("source_fact_id"),
		sourceUri: text("source_uri"),
		sourceContentHash: text("source_content_hash"),
		sourceSessionId: text("source_session_id"),
		sourceRunId: text("source_run_id"),
		surfaceForm: text("surface_form").notNull(),
		normalizedForm: text("normalized_form").notNull(),
		proposedType: text("proposed_type").$type<MemoryEntityType>().notNull(),
		charStart: bigint("char_start", { mode: "number" }),
		charEnd: bigint("char_end", { mode: "number" }),
		extractor: text("extractor").notNull(),
		extractorVersion: text("extractor_version").notNull(),
		modelId: text("model_id"),
		harnessVersionId: text("harness_version_id"),
		confidence: doublePrecision("confidence").notNull(),
		evidence: jsonb("evidence")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_memory_entity_mention_occurrence").on(
			t.organizationId,
			t.occurrenceKey,
		),
		index("idx_memory_entity_mention_source_fact").on(
			t.organizationId,
			t.sourceFactId,
		),
		index("idx_memory_entity_mention_candidate").on(
			t.organizationId,
			t.proposedType,
			t.normalizedForm,
			t.createdAt,
		),
		foreignKey({
			name: "memory_entity_mentions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_mentions_source_fact_id_memory_facts_id_fk",
			columns: [t.sourceFactId],
			foreignColumns: [memoryFacts.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_memory_entity_mention_confidence",
			sql`((confidence >= (0)::double precision) AND (confidence <= (1)::double precision))`,
		),
		check(
			"chk_memory_entity_mention_span",
			sql`(((char_start IS NULL) AND (char_end IS NULL)) OR ((char_start >= 0) AND (char_end > char_start)))`,
		),
		check(
			"chk_memory_entity_mention_surface",
			sql`((length(TRIM(BOTH FROM surface_form)) > 0) AND (length(normalized_form) > 0))`,
		),
	],
);
export const memoryEntityResolutionDecisions = pgTable(
	"memory_entity_resolution_decisions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		clientProposalKey: text("client_proposal_key").notNull(),
		operation: text("operation")
			.$type<MemoryEntityResolutionOperation>()
			.notNull(),
		mentionId: text("mention_id"),
		aliasId: text("alias_id"),
		sourceEntityId: text("source_entity_id"),
		targetEntityId: text("target_entity_id"),
		status: text("status", { enum: ["proposed", "accepted", "rejected"] })
			.notNull()
			.default("proposed"),
		confidence: doublePrecision("confidence").notNull(),
		rationale: text("rationale").notNull(),
		evidence: jsonb("evidence")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		proposedByType: text("proposed_by_type")
			.$type<MemoryEntityActorType>()
			.notNull(),
		proposedById: text("proposed_by_id").notNull(),
		reviewedByType: text("reviewed_by_type").$type<MemoryEntityActorType>(),
		reviewedById: text("reviewed_by_id"),
		reviewRationale: text("review_rationale"),
		sourceRunId: text("source_run_id"),
		expectedMentionVersion: bigint("expected_mention_version", {
			mode: "number",
		}).notNull(),
		expectedHeadDecisionId: text("expected_head_decision_id"),
		expectedEntityVersion: bigint("expected_entity_version", {
			mode: "number",
		}),
		version: bigint("version", { mode: "number" }).notNull().default(0),
		supersedesDecisionId: text("supersedes_decision_id"),
		rollbackOfDecisionId: text("rollback_of_decision_id"),
		inverse: jsonb("inverse").$type<MemoryEntityResolutionInverse>().notNull(),
		proposedAt: text("proposed_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		reviewedAt: text("reviewed_at"),
		appliedAt: text("applied_at"),
	},
	(t) => [
		uniqueIndex("uniq_memory_entity_resolution_proposal").on(
			t.organizationId,
			t.clientProposalKey,
		),
		uniqueIndex("uniq_memory_entity_resolution_rollback").on(
			t.rollbackOfDecisionId,
		),
		index("idx_memory_entity_resolution_mention").on(
			t.organizationId,
			t.mentionId,
			t.proposedAt,
		),
		index("idx_memory_entity_resolution_status").on(
			t.organizationId,
			t.status,
			t.proposedAt,
		),
		foreignKey({
			name: "memory_entity_resolution_decisions_organization_id_organization",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_resolution_decisions_mention_id_memory_entity_men",
			columns: [t.mentionId],
			foreignColumns: [memoryEntityMentions.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_resolution_decisions_alias_id_memory_entity_alias",
			columns: [t.aliasId],
			foreignColumns: [memoryEntityAliases.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_resolution_decisions_source_entity_id_memory_enti",
			columns: [t.sourceEntityId],
			foreignColumns: [memoryEntities.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_resolution_decisions_target_entity_id_memory_enti",
			columns: [t.targetEntityId],
			foreignColumns: [memoryEntities.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_resolution_decisions_supersedes_decision_id_memor",
			columns: [t.supersedesDecisionId],
			foreignColumns: [t.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_resolution_decisions_rollback_of_decision_id_memo",
			columns: [t.rollbackOfDecisionId],
			foreignColumns: [t.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_memory_entity_resolution_confidence",
			sql`((confidence >= (0)::double precision) AND (confidence <= (1)::double precision))`,
		),
		check(
			"chk_memory_entity_resolution_independence",
			sql`((reviewed_by_id IS NULL) OR (reviewed_by_type <> proposed_by_type) OR (reviewed_by_id <> proposed_by_id))`,
		),
		check(
			"chk_memory_entity_resolution_operation_shape",
			sql`(((operation = ANY (ARRAY['link_mention'::text, 'reassign_mention'::text])) AND (mention_id IS NOT NULL) AND (target_entity_id IS NOT NULL) AND (rollback_of_decision_id IS NULL)) OR ((operation = 'rollback'::text) AND (mention_id IS NOT NULL) AND (rollback_of_decision_id IS NOT NULL)) OR ((operation = 'link_alias'::text) AND (alias_id IS NOT NULL) AND (target_entity_id IS NOT NULL)) OR ((operation = ANY (ARRAY['merge_entities'::text, 'split_entity'::text])) AND (source_entity_id IS NOT NULL)))`,
		),
		check(
			"chk_memory_entity_resolution_review_pair",
			sql`(((reviewed_by_type IS NULL) AND (reviewed_by_id IS NULL)) OR ((reviewed_by_type IS NOT NULL) AND (reviewed_by_id IS NOT NULL)))`,
		),
		check(
			"chk_memory_entity_resolution_review_state",
			sql`(((status = 'proposed'::text) AND (reviewed_by_id IS NULL) AND (reviewed_at IS NULL) AND (applied_at IS NULL)) OR ((status = 'rejected'::text) AND (reviewed_by_id IS NOT NULL) AND (reviewed_at IS NOT NULL) AND (applied_at IS NULL)) OR ((status = 'accepted'::text) AND (reviewed_by_id IS NOT NULL) AND (reviewed_at IS NOT NULL) AND (applied_at IS NOT NULL)))`,
		),
		check(
			"chk_memory_entity_resolution_versions",
			sql`((expected_mention_version >= 0) AND (version >= 0) AND ((expected_entity_version IS NULL) OR (expected_entity_version >= 0)))`,
		),
	],
);
export const memoryEntityResolutionHeads = pgTable(
	"memory_entity_resolution_heads",
	{
		mentionId: text("mention_id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		version: bigint("version", { mode: "number" }).notNull().default(0),
		currentResolutionId: text("current_resolution_id"),
		currentEntityId: text("current_entity_id"),
		lastDecisionId: text("last_decision_id"),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_memory_entity_head_org_mention").on(
			t.organizationId,
			t.mentionId,
		),
		index("idx_memory_entity_head_current").on(
			t.organizationId,
			t.currentEntityId,
		),
		foreignKey({
			name: "memory_entity_resolution_heads_mention_id_memory_entity_mention",
			columns: [t.mentionId],
			foreignColumns: [memoryEntityMentions.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_resolution_heads_organization_id_organizations_id",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_resolution_heads_current_entity_id_memory_entitie",
			columns: [t.currentEntityId],
			foreignColumns: [memoryEntities.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_memory_entity_head_shape",
			sql`(((current_resolution_id IS NULL) AND (current_entity_id IS NULL) AND (last_decision_id IS NULL)) OR ((current_resolution_id IS NOT NULL) AND (last_decision_id IS NOT NULL)))`,
		),
		check("chk_memory_entity_head_version", sql`(version >= 0)`),
	],
);
export const memoryEntityResolutions = pgTable(
	"memory_entity_resolutions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		mentionId: text("mention_id").notNull(),
		entityId: text("entity_id"),
		decisionId: text("decision_id").notNull(),
		resolutionKind: text("resolution_kind", {
			enum: ["linked", "unresolved"],
		}).notNull(),
		status: text("status", { enum: ["active", "revoked"] })
			.notNull()
			.default("active"),
		confidence: doublePrecision("confidence").notNull(),
		validFrom: text("valid_from").notNull(),
		validTo: text("valid_to"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_memory_entity_resolution_decision").on(t.decisionId),
		index("idx_memory_entity_resolution_entity").on(
			t.organizationId,
			t.entityId,
			t.status,
		),
		index("idx_memory_entity_resolution_temporal").on(
			t.organizationId,
			t.mentionId,
			t.validFrom,
			t.validTo,
		),
		index("idx_memory_entity_resolution_active_entity")
			.on(t.organizationId, t.entityId, t.mentionId)
			.where(sql`${t.status} = 'active' AND ${t.validTo} IS NULL`),
		foreignKey({
			name: "memory_entity_resolutions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_resolutions_mention_id_memory_entity_mentions_id_",
			columns: [t.mentionId],
			foreignColumns: [memoryEntityMentions.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_resolutions_entity_id_memory_entities_id_fk",
			columns: [t.entityId],
			foreignColumns: [memoryEntities.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_resolutions_decision_id_memory_entity_resolution_",
			columns: [t.decisionId],
			foreignColumns: [memoryEntityResolutionDecisions.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		uniqueIndex("uniq_memory_entity_resolution_active")
			.on(t.organizationId, t.mentionId)
			.where(sql`(status = 'active'::text)`),
		check(
			"chk_memory_entity_resolution_confidence",
			sql`((confidence >= (0)::double precision) AND (confidence <= (1)::double precision))`,
		),
		check(
			"chk_memory_entity_resolution_shape",
			sql`(((resolution_kind = 'linked'::text) AND (entity_id IS NOT NULL)) OR ((resolution_kind = 'unresolved'::text) AND (entity_id IS NULL)))`,
		),
		check(
			"chk_memory_entity_resolution_validity",
			sql`(((status = 'active'::text) AND (valid_to IS NULL)) OR ((status = 'revoked'::text) AND (valid_to IS NOT NULL) AND ((valid_to)::timestamp with time zone >= (valid_from)::timestamp with time zone)))`,
		),
	],
);
export const osGadgetState = pgTable(
	"os_gadget_state",
	{
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		gadgetId: text("gadget_id").notNull(),
		key: text("key").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		value: text("value"),
		deleted: boolean("deleted").notNull(),
		accessEnvelope: text("access_envelope").notNull(),
		executionId: text("execution_id").notNull(),
		lastMutationId: text("last_mutation_id").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.gadgetId, t.key] }),
		index("os_gadget_state_workspace_idx").on(t.organizationId, t.workspaceId),
		foreignKey({
			name: "os_gadget_state_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_gadget_state_gadget_id_os_gadgets_id_fk",
			columns: [t.gadgetId],
			foreignColumns: [osGadgets.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osGadgetStateMutations = pgTable(
	"os_gadget_state_mutations",
	{
		organizationId: text("organization_id").notNull(),
		gadgetId: text("gadget_id").notNull(),
		idempotencyKey: text("idempotency_key").notNull(),
		digest: text("digest").notNull(),
		status: text("status")
			.$type<
				NonNullable<(typeof d1OsGadgetStateMutations.$inferSelect)["status"]>
			>()
			.notNull(),
		result: text("result"),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		primaryKey({
			columns: [t.organizationId, t.gadgetId, t.idempotencyKey],
		}),
		index("os_gadget_state_mutations_created_at_idx").on(t.createdAt),
		foreignKey({
			name: "os_gadget_state_mutations_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_gadget_state_mutations_gadget_id_os_gadgets_id_fk",
			columns: [t.gadgetId],
			foreignColumns: [osGadgets.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osWorkspaceAccessEdges = pgTable(
	"os_workspace_access_edges",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		targetUserId: text("target_user_id").notNull(),
		kind: text("kind")
			.$type<
				NonNullable<(typeof d1OsWorkspaceAccessEdges.$inferSelect)["kind"]>
			>()
			.notNull(),
		edgeKey: text("edge_key").notNull(),
		sharerUserId: text("sharer_user_id"),
		linkId: text("link_id"),
		role: text("role").$type<
			NonNullable<(typeof d1OsWorkspaceAccessEdges.$inferSelect)["role"]>
		>(),
		note: text("note"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("os_workspace_access_edges_unique").on(
			t.workspaceId,
			t.targetUserId,
			t.edgeKey,
		),
		foreignKey({
			name: "os_workspace_access_edges_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osWorkspaceCollaborators = pgTable(
	"os_workspace_collaborators",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		userId: text("user_id").notNull(),
		principalKind: text("principal_kind")
			.$type<
				NonNullable<
					(typeof d1OsWorkspaceCollaborators.$inferSelect)["principalKind"]
				>
			>()
			.notNull()
			.default("user"),
		email: text("email"),
		name: text("name"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		firstOpenedAt: text("first_opened_at"),
		lastOpenedAt: text("last_opened_at"),
		cachedTitle: text("cached_title"),
		cachedOwnerName: text("cached_owner_name"),
		dismissedAt: text("dismissed_at"),
	},
	(t) => [
		uniqueIndex("os_workspace_collaborators_workspace_user_unique").on(
			t.workspaceId,
			t.userId,
		),
		index("os_workspace_collaborators_user_idx").on(t.userId),
		foreignKey({
			name: "os_workspace_collaborators_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osWorkspaceEvents = pgTable(
	"os_workspace_events",
	{
		seq: bigint("seq", { mode: "number" })
			.generatedByDefaultAsIdentity()
			.primaryKey(),
		organizationId: text("organization_id"),
		workspaceId: text("workspace_id").notNull(),
		kind: text("kind")
			.$type<NonNullable<(typeof d1OsWorkspaceEvents.$inferSelect)["kind"]>>()
			.notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("os_workspace_events_workspace_seq_idx").on(t.workspaceId, t.seq),
		index("os_workspace_events_org_workspace_seq_idx").on(
			t.organizationId,
			t.workspaceId,
			t.seq,
		),
		index("os_workspace_events_created_idx").on(t.createdAt),
	],
);
export const osWorkspaceShareKeys = pgTable(
	"os_workspace_share_keys",
	{
		keyHash: text("key_hash").primaryKey(),
		linkId: text("link_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("os_workspace_share_keys_link_idx").on(t.linkId),
		foreignKey({
			name: "os_workspace_share_keys_link_id_os_workspace_share_links_id_fk",
			columns: [t.linkId],
			foreignColumns: [osWorkspaceShareLinks.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osWorkspaceShareLinks = pgTable(
	"os_workspace_share_links",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		creatorUserId: text("creator_user_id").notNull(),
		role: text("role")
			.$type<
				NonNullable<(typeof d1OsWorkspaceShareLinks.$inferSelect)["role"]>
			>()
			.notNull(),
		label: text("label"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		revokedAt: text("revoked_at"),
	},
	(t) => [
		index("os_workspace_share_links_workspace_idx").on(t.workspaceId),
		foreignKey({
			name: "os_workspace_share_links_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const providerEventChannels = pgTable(
	"provider_event_channels",
	{
		id: text("id").primaryKey(),
		subscriptionId: text("subscription_id").notNull(),
		organizationId: text("organization_id").notNull(),
		tokenHash: text("token_hash").notNull(),
		signingSecretCiphertext: text("signing_secret_ciphertext"),
		providerChannelId: text("provider_channel_id"),
		resourceId: text("resource_id"),
		status: text("status")
			.$type<
				NonNullable<(typeof d1ProviderEventChannels.$inferSelect)["status"]>
			>()
			.notNull(),
		expiresAt: text("expires_at").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		index("provider_event_channels_subscription_idx").on(t.subscriptionId),
	],
);
export const providerEventDeliveries = pgTable(
	"provider_event_deliveries",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		subscriptionId: text("subscription_id").notNull(),
		status: text("status")
			.$type<
				NonNullable<(typeof d1ProviderEventDeliveries.$inferSelect)["status"]>
			>()
			.notNull(),
		attempts: bigint("attempts", { mode: "number" }).notNull().default(0),
		payload:
			jsonb("payload").$type<
				NonNullable<(typeof d1ProviderEventDeliveries.$inferSelect)["payload"]>
			>(),
		leaseUntil: text("lease_until"),
		createdAt: text("created_at").notNull(),
		sentAt: text("sent_at"),
	},
	(t) => [
		index("provider_event_deliveries_pending_idx").on(t.status, t.createdAt),
	],
);
export const providerEventSubscriptions = pgTable(
	"provider_event_subscriptions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		adapter: text("adapter")
			.$type<
				NonNullable<
					(typeof d1ProviderEventSubscriptions.$inferSelect)["adapter"]
				>
			>()
			.notNull(),
		providerId: text("provider_id").notNull(),
		connectionInstanceId: text("connection_instance_id"),
		resourceKey: text("resource_key").notNull(),
		mcpAppId: text("mcp_app_id"),
		mcpProtocolVersion: text("mcp_protocol_version"),
		eventArguments:
			jsonb("event_arguments").$type<
				NonNullable<
					(typeof d1ProviderEventSubscriptions.$inferSelect)["eventArguments"]
				>
			>(),
		eventCursor: text("event_cursor"),
		maxWakesPerHour: bigint("max_wakes_per_hour", { mode: "number" }),
		wakeWindowStartedAt: text("wake_window_started_at"),
		wakeWindowCount: bigint("wake_window_count", { mode: "number" })
			.notNull()
			.default(0),
		connectionScope: text("connection_scope")
			.$type<
				NonNullable<
					(typeof d1ProviderEventSubscriptions.$inferSelect)["connectionScope"]
				>
			>()
			.notNull()
			.default("tenant"),
		personalOwnerUserId: text("personal_owner_user_id"),
		workspaceId: text("workspace_id"),
		workspaceResourceId: text("workspace_resource_id"),
		delegationId: text("delegation_id"),
		executionToolId: text("execution_tool_id"),
		resourceDelegationIds: jsonb("resource_delegation_ids")
			.$type<
				NonNullable<
					(typeof d1ProviderEventSubscriptions.$inferSelect)["resourceDelegationIds"]
				>
			>()
			.notNull()
			.default([]),
		tediId: text("tedi_id").notNull(),
		skillId: text("skill_id").notNull(),
		skillRevision: bigint("skill_revision", { mode: "number" }).notNull(),
		wakeConversationId: text("wake_conversation_id"),
		wakeOnce: boolean("wake_once").notNull().default(false),
		deliveryMode: text("delivery_mode")
			.$type<
				NonNullable<
					(typeof d1ProviderEventSubscriptions.$inferSelect)["deliveryMode"]
				>
			>()
			.notNull(),
		status: text("status")
			.$type<
				NonNullable<
					(typeof d1ProviderEventSubscriptions.$inferSelect)["status"]
				>
			>()
			.notNull(),
		expiresAt: text("expires_at"),
		nextReconcileAt: text("next_reconcile_at").notNull(),
		lastNotificationAt: text("last_notification_at"),
		lastDispatchAt: text("last_dispatch_at"),
		lastError: text("last_error"),
		leaseUntil: text("lease_until"),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		index("provider_event_subscriptions_org_idx").on(t.organizationId),
		index("provider_event_subscriptions_due_idx").on(t.nextReconcileAt),
	],
);
export const personalResourceDelegations = pgTable(
	"personal_resource_delegations",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		ownerUserId: text("owner_user_id").notNull(),
		tediId: text("tedi_id").notNull(),
		skillId: text("skill_id").notNull(),
		skillRevision: bigint("skill_revision", { mode: "number" }).notNull(),
		workspaceId: text("workspace_id").notNull(),
		resourceId: text("resource_id").notNull(),
		connectionInstanceId: text("connection_instance_id").notNull(),
		providerId: text("provider_id").notNull(),
		resourceType: text("resource_type").notNull(),
		providerResourceId: text("provider_resource_id").notNull(),
		accountSubject: text("account_subject").notNull(),
		grantFingerprint: text("grant_fingerprint").notNull(),
		requiredScopes: jsonb("required_scopes").$type<string[]>().notNull(),
		operations: jsonb("operations").$type<string[]>().notNull(),
		toolIds: jsonb("tool_ids").$type<string[]>().notNull(),
		createdAt: text("created_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		revokedAt: text("revoked_at"),
	},
	(t) => [
		index("personal_resource_delegations_owner_org_idx").on(
			t.organizationId,
			t.ownerUserId,
		),
		index("personal_resource_delegations_tedi_idx").on(
			t.organizationId,
			t.tediId,
		),
	],
);
export const calendarCoordinatorConfigurations = pgTable(
	"calendar_coordinator_configurations",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		ownerUserId: text("owner_user_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		mode: text("mode")
			.$type<
				NonNullable<
					(typeof d1CalendarCoordinatorConfigurations.$inferSelect)["mode"]
				>
			>()
			.notNull(),
		configuration: text("configuration").notNull(),
		ownershipSeed: text("ownership_seed").notNull(),
		leaseId: text("lease_id"),
		leaseUntil: bigint("lease_until", { mode: "number" }).notNull().default(0),
		fence: bigint("fence", { mode: "number" }).notNull().default(0),
		lastReceipt: text("last_receipt"),
		lastSuccessfulReconcileAt: text("last_successful_reconcile_at"),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		index("calendar_coordinator_workspace_idx").on(
			t.organizationId,
			t.workspaceId,
		),
		foreignKey({
			name: "calendar_coordinator_configurations_organization_id_organizatio",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "calendar_coordinator_configurations_workspace_id_os_workspaces_",
			columns: [t.workspaceId],
			foreignColumns: [osWorkspaces.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const calendarCoordinatorMirrors = pgTable(
	"calendar_coordinator_mirrors",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		configurationId: text("configuration_id").notNull(),
		sourceKey: text("source_key").notNull(),
		destinationKey: text("destination_key").notNull(),
		mirror: text("mirror").notNull(),
	},
	(t) => [
		uniqueIndex("calendar_coordinator_mirror_unique").on(
			t.configurationId,
			t.sourceKey,
			t.destinationKey,
		),
		foreignKey({
			name: "calendar_coordinator_mirrors_configuration_id_calendar_coordina",
			columns: [t.configurationId],
			foreignColumns: [calendarCoordinatorConfigurations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const calendarCoordinatorMutations = pgTable(
	"calendar_coordinator_mutations",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		configurationId: text("configuration_id").notNull(),
		planId: text("plan_id").notNull(),
		actionId: text("action_id").notNull(),
		state: text("state")
			.$type<
				NonNullable<
					(typeof d1CalendarCoordinatorMutations.$inferSelect)["state"]
				>
			>()
			.notNull(),
		mutation: text("mutation").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		uniqueIndex("calendar_coordinator_action_unique").on(
			t.configurationId,
			t.actionId,
		),
		foreignKey({
			name: "calendar_coordinator_mutations_configuration_id_calendar_coordi",
			columns: [t.configurationId],
			foreignColumns: [calendarCoordinatorConfigurations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const calendarCoordinatorPlans = pgTable(
	"calendar_coordinator_plans",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		configurationId: text("configuration_id").notNull(),
		configurationRevision: bigint("configuration_revision", {
			mode: "number",
		}).notNull(),
		plan: text("plan").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		index("calendar_coordinator_plan_config_idx").on(
			t.organizationId,
			t.configurationId,
		),
		foreignKey({
			name: "calendar_coordinator_plans_configuration_id_calendar_coordinato",
			columns: [t.configurationId],
			foreignColumns: [calendarCoordinatorConfigurations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediConsoleGrants = pgTable(
	"tedi_console_grants",
	{
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		enabled: boolean("enabled").notNull().default(false),
		workspaceIds: jsonb("workspace_ids")
			.$type<
				NonNullable<(typeof d1TediConsoleGrants.$inferSelect)["workspaceIds"]>
			>()
			.notNull(),
		revision: text("revision").notNull(),
		grantedBy: text("granted_by").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.tediId] }),
		foreignKey({
			name: "tedi_console_grants_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_console_grants_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const supportConfiguration = pgTable(
	"support_configuration",
	{
		id: text("id").primaryKey(),
		configuration: jsonb("configuration")
			.$type<SupportConfiguration>()
			.notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [],
);
export const supportTickets = pgTable(
	"support_tickets",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		platformOrgId: text("platform_org_id").notNull(),
		reporterKey: text("reporter_key").notNull(),
		idempotencyKey: text("idempotency_key").notNull(),
		workItemId: text("work_item_id").notNull(),
		mirrorWorkItemId: text("mirror_work_item_id").notNull(),
		projectId: text("project_id").notNull(),
		report: jsonb("report").$type<SupportReport>().notNull(),
		consentReference: text("consent_reference").notNull(),
		payloadDigest: text("payload_digest").notNull(),
		status: text("status")
			.$type<z.infer<typeof SupportStatusSchema>>()
			.notNull()
			.default("received"),
		mirrorDelivery: text("mirror_delivery", { enum: ["pending", "delivered"] })
			.notNull()
			.default("pending"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
		draft: jsonb("draft").$type<z.infer<typeof SupportAnswerSchema> | null>(),
		publicUpdates: jsonb("public_updates")
			.$type<z.infer<typeof SupportPublicUpdateSchema>[]>()
			.notNull()
			.default([]),
		reporterVerification: text("reporter_verification", {
			enum: ["unconfirmed", "unblocked", "still-blocked"],
		})
			.notNull()
			.default("unconfirmed"),
		updateKeys: jsonb("update_keys").$type<string[]>().notNull().default([]),
		nextUpdateDue: text("next_update_due").notNull(),
		escalationWorkItemId: text("escalation_work_item_id"),
		interactionId: text("interaction_id"),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		uniqueIndex("support_tickets_org_key").on(t.orgId, t.idempotencyKey),
		index("support_tickets_org_reporter").on(t.orgId, t.reporterKey),
		index("support_tickets_platform_due").on(t.platformOrgId, t.nextUpdateDue),
	],
);
export type SupportTicketRow = typeof supportTickets.$inferSelect;

export const oidcSessions = pgTable(
	"oidc_sessions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		kind: text("kind", { enum: ["login", "session"] }).notNull(),
		configDigest: text("config_digest").notNull(),
		verifier: text("verifier"),
		nonce: text("nonce"),
		subject: text("subject"),
		scopes: jsonb("scopes").$type<string[]>().notNull().default([]),
		expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
	},
	(t) => [
		index("idx_oidc_sessions_expiry").on(t.expiresAt),
		foreignKey({
			name: "oidc_sessions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const personalAgentClientRates = pgTable(
	"personal_agent_client_rates",
	{
		organizationId: text("organization_id").notNull(),
		clientId: text("client_id").notNull(),
		windowStart: bigint("window_start", { mode: "number" }).notNull(),
		requests: bigint("requests", { mode: "number" }).notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.clientId] }),
		foreignKey({
			name: "personal_agent_client_rates_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const personalAgentDeviceGrants = pgTable(
	"personal_agent_device_grants",
	{
		organizationId: text("organization_id").notNull(),
		deviceDigest: text("device_digest").notNull(),
		userDigest: text("user_digest").notNull(),
		clientId: text("client_id").notNull(),
		consent: text("consent").notNull(),
		expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
		nextPollAt: bigint("next_poll_at", { mode: "number" }).notNull(),
		pollInterval: bigint("poll_interval", { mode: "number" }).notNull(),
		decidedAt: bigint("decided_at", { mode: "number" }),
		subject: text("subject"),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.deviceDigest] }),
		uniqueIndex("personal_agent_device_grants_user").on(
			t.organizationId,
			t.userDigest,
		),
		index("personal_agent_device_grants_expiry").on(
			t.organizationId,
			t.expiresAt,
		),
		foreignKey({
			name: "personal_agent_device_grants_organization_id_organizations_id_f",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const personalAgentOAuthClaims = pgTable(
	"personal_agent_oauth_claims",
	{
		organizationId: text("organization_id").notNull(),
		digest: text("digest").notNull(),
		expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.digest] }),
		index("personal_agent_oauth_claims_expiry").on(
			t.organizationId,
			t.expiresAt,
		),
		foreignKey({
			name: "personal_agent_oauth_claims_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const personalAgentRefreshGrants = pgTable(
	"personal_agent_refresh_grants",
	{
		organizationId: text("organization_id").notNull(),
		id: text("id").notNull(),
		generation: bigint("generation", { mode: "number" }).notNull().default(0),
		expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
		revokedAt: bigint("revoked_at", { mode: "number" }),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.id] }),
		index("personal_agent_refresh_grants_expiry").on(
			t.organizationId,
			t.expiresAt,
		),
		foreignKey({
			name: "personal_agent_refresh_grants_organization_id_organizations_id_",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
// A release transition and its rollback fence must compare the same locked row.
export const shipLockState = pgTable(
	"ship_lock_state",
	{
		singleton: boolean("singleton").primaryKey().default(true),
		active: boolean("active").notNull().default(false),
		everGranted: boolean("ever_granted").notNull().default(false),
		holders: jsonb("holders").notNull().default({}),
	},
	(t) => [
		check("ship_lock_singleton", sql`${t.singleton}`),
		check("ship_lock_rollback_fence", sql`${t.active} OR NOT ${t.everGranted}`),
		check(
			"ship_lock_holders",
			sql`jsonb_typeof(${t.holders}) = 'object' AND (${t.everGranted} OR ${t.holders} = '{}'::jsonb)`,
		),
	],
);

export const personalAgentSessions = pgTable(
	"personal_agent_sessions",
	{
		organizationId: text("organization_id").notNull(),
		clientId: text("client_id").notNull(),
		sessionId: text("session_id").notNull(),
		userId: text("user_id").notNull(),
		agentId: text("agent_id"),
		version: text("version").notNull(),
		createdAt: bigint("created_at", { mode: "number" }).notNull(),
		endedAt: bigint("ended_at", { mode: "number" }),
	},
	(t) => [
		primaryKey({
			columns: [t.organizationId, t.clientId, t.sessionId, t.userId],
		}),
		foreignKey({
			name: "personal_agent_sessions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
