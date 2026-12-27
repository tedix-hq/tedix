/** Cognitive Runtime Protocol enum schemas. */

import * as z from "zod";

// =============================================================================
// ENUM SCHEMAS
// =============================================================================

export const TediRuntimeBackendSchema = z.enum([
	"cloudflare-agents",
	"openai-agents",
	"claude",
	"codex",
	"google-adk",
	"langgraph",
	"custom",
]);
export type TediRuntimeBackend = z.infer<typeof TediRuntimeBackendSchema>;

export const TediRuntimeEventKindSchema = z.enum([
	"conversation.created",
	"conversation.updated",
	"message.received",
	"message.delta",
	"message.completed",
	"message.progress",
	"message.phase",
	"message.reasoning",
	"run.started",
	"run.completed",
	"run.failed",
	"run.canceled",
	"tool.started",
	"tool.completed",
	"tool.failed",
	"step.completed",
	"step.retry",
	"subagent.started",
	"subagent.completed",
	"subagent.failed",
	"approval.requested",
	"approval.resolved",
	"artifact.created",
	"context.injected",
	"context.compacted",
	"memory.observed",
	"memory.bridged",
	"memory.retrieved",
	"decision.recorded",
	"decision.completed",
	"delegation.authority.evaluated",
	"skill.used",
	"skill.failed",
	"skill.crystallized",
	"task.detected",
	"task.synced",
	"runtime.health_changed",
	"runtime.mirror_skipped",
	"submission.admitted",
	"submission.attempt.started",
	"submission.attempt.recovered",
	"submission.settled",
	"repo_commit.drained",
	"workstation.exec.completed",
	"workstation.exec.failed",
	"workstation.egress.allow",
	"workstation.egress.deny",
	"browser.egress.deny",
	"browser.session.opened",
	"browser.session.reused",
	"browser.session.restarted",
	"browser.session.closed",
	"browser.sign_in.used",
	"browser.login.recorded",
	"browser.login.ended",
]);
export type TediRuntimeEventKind = z.infer<typeof TediRuntimeEventKindSchema>;

export const TediCognitiveActivityKindSchema = z.enum([
	"context.injected",
	"context.compacted",
	"context.directives",
	"memory.observed",
	"memory.persisted",
	"memory.bridged",
	"memory.retrieved",
	"decision.retrieved",
	"decision.recorded",
	"decision.completed",
	"skill.used",
	"skill.crystallized",
	"task.detected",
	"task.needs_context",
	"task.external_candidate",
	"task.sync_planned",
	"task.synced",
	"work_item.promoted",
]);
export type TediCognitiveActivityKind = z.infer<
	typeof TediCognitiveActivityKindSchema
>;

export const TediConversationStatusSchema = z.enum([
	"active",
	"archived",
	"deleted",
]);
export type TediConversationStatus = z.infer<
	typeof TediConversationStatusSchema
>;

export const TediMessageRoleSchema = z.enum([
	"system",
	"user",
	"assistant",
	"tool",
	"runtime",
]);
export type TediMessageRole = z.infer<typeof TediMessageRoleSchema>;

export const TediMessageStatusSchema = z.enum([
	"pending",
	"streaming",
	"completed",
	"failed",
	"canceled",
]);
export type TediMessageStatus = z.infer<typeof TediMessageStatusSchema>;

export const TediRunStatusSchema = z.enum([
	"queued",
	"running",
	"completed",
	"failed",
	"canceled",
	"requires_approval",
]);
export type TediRunStatus = z.infer<typeof TediRunStatusSchema>;

export const TediToolCallStatusSchema = z.enum([
	"queued",
	"running",
	"completed",
	"failed",
	"canceled",
	"requires_approval",
]);
export type TediToolCallStatus = z.infer<typeof TediToolCallStatusSchema>;

export const TediApprovalStatusSchema = z.enum([
	"pending",
	"approved",
	"rejected",
	"canceled",
	"expired",
]);
export type TediApprovalStatus = z.infer<typeof TediApprovalStatusSchema>;

export const TediRuntimeHealthSchema = z.enum([
	"healthy",
	"degraded",
	"unreachable",
	"starting",
	"stopped",
]);
export type TediRuntimeHealth = z.infer<typeof TediRuntimeHealthSchema>;

export const TediArtifactKindSchema = z.enum([
	"file",
	"image",
	"document",
	"spreadsheet",
	"presentation",
	"widget",
	"log",
	"link",
	"other",
]);
export type TediArtifactKind = z.infer<typeof TediArtifactKindSchema>;

export const TediRuntimeBackendDiagnosticsKindSchema = z.enum([
	"connection",
	"gateway",
	"lifecycle",
	"adapter",
	"unknown",
]);
export type TediRuntimeBackendDiagnosticsKind = z.infer<
	typeof TediRuntimeBackendDiagnosticsKindSchema
>;

export const TediLivenessVerdictSchema = z.enum([
	"alive",
	"maybe-alive",
	"absent",
]);
export type TediLivenessVerdict = z.infer<typeof TediLivenessVerdictSchema>;
