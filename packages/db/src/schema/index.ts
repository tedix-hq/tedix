/**
 * Schema Aggregator
 * Export all Drizzle schema tables and types
 *
 * IMPORTANT: For API-level types (LayoutItem, AppCapabilities, Vertical, etc.),
 * import from @tedix/api-contract/schemas, NOT from this package.
 *
 * This package exports:
 * - Drizzle table definitions
 * - Inferred types from Drizzle tables (App, NewApp, User, etc.)
 * - Database query functions
 */

// Core entities
// Re-export adapter types explicitly (Drizzle inferred types need explicit type export)
export type { AppAdapter, NewAppAdapter } from "./adapters";
export * from "./adapters";
export * from "./analytics";
export * from "./artifact-releases";
export * from "./api-keys";
export * from "./app-adapter-secret-bindings";
export * from "./app-config-versions";
export * from "./app-secrets";
// Re-export app types
export type {
	App,
	AppMetadata,
	AppVisibility,
	McpConfig,
	NewApp,
} from "./apps";
export * from "./apps";
// Business capability map (value-stream capabilities + generic entity links)
export type {
	CapabilityLink,
	NewCapabilityLink,
	NewOrgCapability,
	OrgCapability,
} from "./capabilities";
export * from "./capabilities";
export * from "./catalog";
export * from "./catalog-mcp";
export * from "./catalog-sync";
export * from "./cms-sites";
export * from "./cms-domain-claims";
export * from "./cms-deprovision-operations";
export * from "./cms-restore-fences";
export * from "./configuration";
export * from "./connection-providers";
export * from "./connection-instances";
export * from "./connection-connect-tickets";
export * from "./conversation-capabilities";
export * from "./conversation-session-policies";
export * from "./conversation-artifact-pins";
export * from "./docs-sites";
export * from "./os-approval-rules";
export * from "./memory-policy";
export * from "./tenant-tool-policy";
export * from "./provider-probe-receipts";
export * from "./os-shares";
export * from "./os-workspaces";
export * from "./os-gadgets";
export * from "./os-blueprints";
export * from "./os-gadget-executions";
export * from "./os-collaboration-proposals";
export * from "./os-workspace-skill-drafts";
export * from "./workspace-feed";
export * from "./skill-run-effects";
export * from "./external-agent-identity";
export * from "./graph-projection";
export * from "./learning-feedback";
export * from "./organization-members";
export * from "./organization-purpose";
export * from "./organization-secrets";
// Multi-tenant architecture (organizations first due to FK dependencies)
export * from "./organizations";
export type {
	NewTediPlugin,
	NewTediPluginEvent,
	NewTediPluginInstall,
	TediPlugin,
	TediPluginEvent,
	TediPluginInstall,
} from "./plugins";
export * from "./plugins";
export * from "./principal-identities";
export * from "./provider-installations";
// Projects: thin container that groups Work Items
export type { NewProject, Project, ProjectStatus } from "./projects";
export * from "./projects";
// Reusable role primitive — persona + standing objectives + tags + profile
export type {
	NewRoleTemplate,
	RoleTemplate,
	RoleTemplateStandingObjective,
} from "./role-templates";
export * from "./role-templates";
export type {
	NewTediEmailAddress,
	NewTediEmailAttachment,
	NewTediEmailEvent,
	NewTediEmailMessage,
	NewTediEmailThread,
	TediEmailAddress,
	TediEmailAttachment,
	TediEmailEvent,
	TediEmailMessage,
	TediEmailThread,
} from "./tedi-email";
export * from "./tedi-email";
export * from "./tedi-secrets";
export type { NewTediSessionState, TediSessionState } from "./tedi-sessions";
export * from "./tedi-sessions";
export * from "./tedi-config";
export * from "./tedi-custom-domains";
export * from "./tedi-runtime";
export * from "./tedi-status";
export * from "./tedi-usage";
export * from "./tedis";
// Relations v2 — imported directly in client.ts, not re-exported from barrel
export * from "./tenant-behavioral-evals";
export * from "./tools";
export * from "./user-configs";
export * from "./users";
export * from "./work-agent-sessions";
export * from "./agent-session-requests";
export * from "./work-item-sources";
export * from "./work-item-enums";
export * from "./work-items";
export * from "./work-attempts";
export * from "./work-attempt-activity";
export * from "./work-events";
export * from "./work-evidence";
export * from "./commitment-wake-outbox";
export * from "./work-approvals";
export * from "./work-budget";
export * from "./work-case-status";
export * from "./work-cases";
export * from "./work-factory";
export * from "./work-interactions";
export * from "./workstations";

// App eligibility cache

// Tedi approval requests (human-in-the-loop governance queue)
export type { NewTediApprovalRequest, TediApprovalRequest } from "./approvals";
export * from "./approvals";
export * from "./approval-simulations";
// Audit trail events
export type { AuditEvent, NewAuditEvent } from "./audit-events";
export * from "./audit-events";
export * from "./audit-metadata-refs";
// Canonical billing entitlements, credits, reservations, usage, and metering
export * from "./billing";
export * from "./billing-credits";
export * from "./billing-provider-costs";
export * from "./billing-service-credits";
export * from "./billing-usage";
export * from "./billing-cost-rollups";
export * from "./billing-gateway-reconciliations";
// Cognitive stack (knowledge entries, skill entries, muscle memory)
export * from "./cognitive";
// Cognitive runtime tables (also discovered by Drizzle Kit from this input)
export * from "./chat-dispatch-idempotency";
export * from "./cognitive-runtime-enums";
export * from "./kernel-child-run-coordination";
export * from "./kernel-conversations";
export * from "./kernel-runtime-runs";
export * from "./kernel-tool-results";
export * from "./runtime-event-ledgers";
export * from "./tedi-artifacts";
// Content sources
export * from "./content-sources";
// Control plane (runtime profiles, policy packs, workspace template sets)
export * from "./control-plane";
export * from "./control-plane-history";
// Cognitive cron execution ledger (flywheel cron health source of truth)
export * from "./cron-executions";
export * from "./platform-cron-executions";
export * from "./d1-retention";
export * from "./dispatcher-health";
export * from "./runner-throughput";
export * from "./machines";
// Earned Delegation tables (also discovered by Drizzle Kit from this input)
export * from "./competency-observations";
export * from "./delegation-value-claims";
export * from "./earned-delegation-authority";
export * from "./earned-delegation-roles";
// Harness versioning + trace bundles + eval ledger (harness-evolution substrate)
export type {
	HarnessEvalResultRow,
	HarnessEvalRunRow,
	HarnessSubjectEvalResultRow,
	HarnessSubjectEvalRunRow,
	HarnessSubjectTraceBundleRow,
	HarnessSubjectVersionRow,
	HarnessVersionRow,
	NewHarnessEvalResultRow,
	NewHarnessEvalRunRow,
	NewHarnessSubjectEvalResultRow,
	NewHarnessSubjectEvalRunRow,
	NewHarnessSubjectTraceBundleRow,
	NewHarnessSubjectVersionRow,
	NewHarnessVersionRow,
	NewTraceBundleRow,
	TraceBundleRow,
} from "./harness-versions";
export * from "./harness-versions";
// MCP tool-approval grants (isolated MCP-gateway grant layer — NOT the kernel
// write-proposal approval system; see schema file header for the boundary).
export * from "./mcp-consent";
// Internal RFC 8693 token exchange lineage (pilot)
export * from "./token-exchange";
// SEP-3415 webhook subscriptions for ledger-backed MCP events
export * from "./mcp-event-subscriptions";
export type {
	McpToolApprovalGrant,
	NewMcpToolApprovalGrant,
} from "./mcp-governance";
export * from "./mcp-governance";
// MCP payment event ledger (x402 requests and settlements)
export type {
	McpPaymentAccount,
	McpPaymentEvent,
	McpPaymentPolicy,
	McpPaymentReservation,
	NewMcpPaymentAccount,
	NewMcpPaymentEvent,
	NewMcpPaymentPolicy,
	NewMcpPaymentReservation,
} from "./mcp-payments";
export * from "./mcp-payments";
// Generic server-side MCP Tasks (config-driven async tools)
export * from "./mcp-tasks";
// MCP telemetry events (from tedi container MCP plugins)
// Long-term memory and tedi learning
export * from "./memory-facts";
export * from "./memory-edges";
export * from "./memory-fact-citations";
export * from "./tedi-expertise";
export * from "./tedi-curiosity-queue";
export * from "./tedi-optimization-signals";
// Ops alerting memory — the platform-health digest's NEW/ESCALATED/RESOLVED
// dedup state (distinct from the cron-darkness work-item dedup).
export * from "./ops-alert-state";
// Daily last-read dates for rows that are only read (skills, Outputs,
// policy packs, lessons) — the cheap store the unused judges consult.
export * from "./read-marks";
export * from "./site-reconciliation";
// Decision graph edges (Deck card ↔ decisions, Work, people, systems)
export * from "./decision-graph";
// Tedi rationale records (decision journal for Tedix OS timeline)
export type {
	NewTediRationaleRecord,
	TediRationaleRecord,
} from "./rationale-records";
export * from "./rationale-records";
// Runtime submissions ledger (durable submission/attempt lifecycle)
export type {
	NewRuntimeSubmission,
	NewRuntimeSubmissionAttempt,
	RuntimeSubmission,
	RuntimeSubmissionAttempt,
} from "./runtime-submissions";
export * from "./runtime-submissions";
// Tedi growth snapshots (weekly cognitive metrics for Growth Timeline)
export type {
	NewTediGrowthSnapshot,
	TediGrowthSnapshot,
} from "./tedi-growth-snapshots";
export * from "./tedi-growth-snapshots";
// Tedi objectives and tasks (mission directives + execution log)
export type { NewTediObjective, TediObjective } from "./tedi-objectives";
export * from "./tedi-objectives";
// What a tedi keeps for itself: core memory and named notes, versioned
export type {
	NewTediMemoryDocumentRow,
	TediMemoryDocumentRow,
} from "./tedi-memory";
export * from "./tedi-memory";
// Per-app CMS bundles (apps/cms-runtime serves these via Worker Loader)
export type { NewTenantBundle, TenantBundle } from "./tenant-bundles";
export * from "./tenant-bundles";
// Platform workflow run ledger
export * from "./workflow-runs";

export * from "./provider-model-rates";
export * from "./models-dev";

export * from "./provider-executions";

export * from "./release-locks";
