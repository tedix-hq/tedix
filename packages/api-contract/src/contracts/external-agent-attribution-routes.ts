import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { JsonRecordSchema } from "./external-agent-session-schemas";
import {
	ExternalAgentAttributionSchema,
	ExternalAgentContextualReputationSchema,
	ExternalAgentReputationContextSchema,
	ExternalAgentReviewAssessmentSchema,
	ExternalAgentReviewContextSchema,
	ExternalAgentReviewEvidenceSchema,
} from "../schemas/external-agent-identity";

const OrganizationIdSchema = z.uuid().optional();

/** Execution attribution, review evidence and contextual reputation. */
export function createExternalAgentAttributionProcedures() {
	return {
		recordVerifiedMcpExecution: oc
			.route({
				method: "POST",
				path: "/internal/mcp-execution",
				summary: "Record a gateway-verified external-agent MCP execution",
				successStatus: 201,
			})
			.input(
				z
					.object({
						organizationId: z.uuid(),
						principalId: z.uuid(),
						sessionId: z.uuid(),
						clientRecordId: z.string().min(1).max(300),
						targetId: z.string().min(1).max(500),
						occurredAt: z.iso.datetime(),
						requestStartedAt: z.iso.datetime().optional(),
						metadata: JsonRecordSchema.optional(),
					})
					.refine(
						(input) =>
							!input.requestStartedAt ||
							Date.parse(input.requestStartedAt) <=
								Date.parse(input.occurredAt),
						{
							message: "Request start must not follow the execution event",
							path: ["requestStartedAt"],
						},
					),
			)
			.output(ExternalAgentAttributionSchema),

		recordReview: oc
			.route({
				method: "POST",
				path: "/reviews",
				summary: "Record independent external-agent outcome evidence",
				description:
					"Reviewer identity is derived from authentication. External reviewers must supply their active immutable session and cannot review their own principal. Context is exact and never transfers across repository, risk, harness, or model versions.",
				successStatus: 201,
			})
			.input(
				z
					.object({
						organizationId: OrganizationIdSchema,
						executionAttributionId: z.uuid(),
						reviewerSessionId: z.uuid().optional(),
					})
					.extend(ExternalAgentReviewContextSchema.shape)
					.and(ExternalAgentReviewAssessmentSchema),
			)
			.output(ExternalAgentReviewEvidenceSchema),

		remediateReview: oc
			.route({
				method: "POST",
				path: "/reviews/{reviewId}/remediate",
				summary: "Resolve negative external-agent review evidence",
				description:
					"Owner/admin governance action. Critical negatives never decay away; explicit remediation evidence is required to clear the blocker.",
			})
			.input(
				z.object({
					organizationId: OrganizationIdSchema,
					reviewId: z.uuid(),
					evidenceRef: z.string().trim().min(1).max(2_000),
				}),
			)
			.output(ExternalAgentReviewEvidenceSchema),

		getContextualReputation: oc
			.route({
				method: "GET",
				path: "/principals/{subjectPrincipalId}/reputation",
				summary: "Compute exact-context external-agent reputation",
				description:
					"Read-only descriptive evidence with exponential decay, effective sample size, and a conservative reliability lower bound. This result never grants authority.",
			})
			.input(
				z
					.object({
						organizationId: OrganizationIdSchema,
						subjectPrincipalId: z.uuid(),
						halfLifeDays: z.number().positive().max(365).default(90),
					})
					.extend(ExternalAgentReputationContextSchema.shape),
			)
			.output(ExternalAgentContextualReputationSchema),

		listReputationContexts: oc
			.route({
				method: "GET",
				path: "/principals/{subjectPrincipalId}/reputation-contexts",
				summary: "List an external agent's distinct review contexts",
				description:
					"Read-only. Distinct review contexts with evidence for this agent, most recent first, so a caller can ask for each context's reputation.",
			})
			.input(
				z
					.object({
						organizationId: OrganizationIdSchema,
						subjectPrincipalId: z.uuid(),
						limit: z.number().int().min(1).max(50).default(10),
					})
					.strict(),
			)
			.output(z.array(ExternalAgentReputationContextSchema)),
	};
}
