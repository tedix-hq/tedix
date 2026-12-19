import { coreDb } from "@tedix/db/core-store/scope";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { ComputerWorkspaceScope } from "./computer-workspace-scope";
import { delegatedWorkLeaseKey } from "./delegated-work-lease-keys";
import type { McpFacetTurnInput } from "./facet-mcp-turn-input";
import {
	REPOSITORY_FEEDBACK_WAIT_MS,
	REPOSITORY_FEEDBACK_WAIT_TOOL,
} from "./repository-feedback-wait";
import type { RuntimeFacetTurnsHost } from "./runtime-facet-turns";
import type { WorkstationTurnContext } from "./workstation-turn-context";

/**
 * The reviewer-feedback wait for a supervised repository turn without a
 * capability plan. Returns no tool unless the turn has an open computer and
 * an enforced authority envelope, if any, allows the wait.
 */
export function repositoryFeedbackWaitTools(
	host: Pick<
		RuntimeFacetTurnsHost,
		"env" | "state" | "ctx" | "computerEnvironment"
	>,
	input: McpFacetTurnInput,
	context: {
		supervised: boolean;
		hasOpenComputer: boolean;
		computerScope: ComputerWorkspaceScope;
		computerTurnContext: WorkstationTurnContext;
	},
): ToolSet {
	const feedbackWorkId = input.workItemId;
	const feedbackOrgId = host.state.orgId;
	const feedbackTediId = host.state.tediId;
	if (
		!context.supervised ||
		!feedbackWorkId ||
		!feedbackOrgId ||
		!feedbackTediId ||
		!context.hasOpenComputer ||
		input.capabilityPlan ||
		(input.authorityMode === "enforce" &&
			!input.authorityEnvelope?.allowedToolIds.includes(
				REPOSITORY_FEEDBACK_WAIT_TOOL,
			))
	)
		return {};
	return {
		[REPOSITORY_FEEDBACK_WAIT_TOOL]: tool({
			description:
				"Wait once, for at most two minutes, for the reviewer to send inline feedback on this Work Item. Call only when explicitly asked and after preparing the diff on this run's open repository computer. Leave the computer open until this returns. Feedback arrives as a steering message. On timeout, proceed without assuming approval or feedback.",
			inputSchema: z.strictObject({}),
			execute: async () => {
				const environment = await host
					.computerEnvironment(
						context.computerScope,
						context.computerTurnContext,
					)
					.selected();
				const binding = await host.ctx.storage.get<{
					workItemId: string;
					attemptId: string;
				}>(delegatedWorkLeaseKey(input.runId));
				if (
					!environment?.ready ||
					environment.preparation !== "repository" ||
					binding?.workItemId !== feedbackWorkId
				)
					return {
						error:
							"Open this Work Item's repository computer before waiting for feedback.",
					};
				const target = {
					orgId: feedbackOrgId,
					workItemId: feedbackWorkId,
					attemptId: binding.attemptId,
				};
				const db = coreDb(host.env);
				const [
					{ getAuthoritativeWorkItemAttempt },
					{ getWorkstationInspectionAuthority },
					{ WorkFactoryError },
				] = await Promise.all([
					import("@tedix/db/queries/work-items/attempt-authority"),
					import("@tedix/db/queries/workstation-lease-bundle"),
					import("@tedix/db/queries/work-items/factory-state"),
				]);
				const [attempt, authority] = await Promise.all([
					getAuthoritativeWorkItemAttempt(db, {
						...target,
						executor: { type: "tedi", id: feedbackTediId },
					}).catch((error: unknown) => {
						if (
							error instanceof WorkFactoryError &&
							error.code === "STALE_ATTEMPT"
						)
							return undefined;
						throw error;
					}),
					getWorkstationInspectionAuthority(db, {
						...target,
						tediId: feedbackTediId,
					}),
				]);
				if (
					!attempt ||
					attempt.runId !== input.runId ||
					!authority ||
					authority.workstationLease.id !== environment.leaseId
				)
					return {
						error: "This run no longer owns the inspected repository computer.",
					};
				const leaseExpiry = authority.workstationLease.expiresAt;
				return {
					deadlineAt: Math.min(
						Date.now() + REPOSITORY_FEEDBACK_WAIT_MS,
						Date.parse(attempt.expiresAt ?? ""),
						leaseExpiry ? Date.parse(leaseExpiry) : Number.POSITIVE_INFINITY,
						input.authorityEnvelope?.expiresAt
							? Date.parse(input.authorityEnvelope.expiresAt)
							: Number.POSITIVE_INFINITY,
					),
				};
			},
		}),
	};
}
