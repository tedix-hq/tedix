import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import {
	ApplyRepositoryCandidateInputSchema,
	InitializeRepositoryCandidateInputSchema,
	RepositoryCandidateInputSchema,
	RepositoryCandidatePublicationResultSchema,
	RepositoryCandidateResultSchema,
	SealRepositoryCandidateInputSchema,
	SubmitRepositoryCandidateInputSchema,
} from "../schemas/repository-candidate";
import { ReportWorkAttemptRepositoryInspectionInputSchema } from "../schemas/work-attempt-steps";
import { ReadAttemptRepositoryInputSchema } from "../schemas/work-attempts";
import {
	InspectAttemptRepositoryInputSchema,
	ProbeAttemptChangesInputSchema,
	ProbeAttemptChangesResultSchema,
	RepositoryInspectionResultSchema,
} from "../schemas/workstation-repository-inspection";
import {
	WorkAttemptRepositoryReadResultSchema,
	WorkRepositoryReviewInputSchema,
	WorkRepositoryReviewResultSchema,
} from "@tedix/api-contract/schemas/work-attempts";
import * as z from "zod";

export const workItemAttemptRepositoryProcedures = {
	reviewAttemptRepository: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/repository/review",
			summary: "Review the immutable repository result of a settled Attempt",
		})
		.route({ mcp: { scope: "mcp:work.read" } })
		.input(WorkRepositoryReviewInputSchema)
		.output(WorkRepositoryReviewResultSchema),

	inspectAttemptRepository: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/repository/inspect",
			summary: "Inspect the active governed repository checkout",
		})
		.route({ mcp: { scope: "mcp:work.read" } })
		.input(InspectAttemptRepositoryInputSchema)
		.output(RepositoryInspectionResultSchema),

	probeAttemptChanges: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/changes/probe",
			summary: "Probe live Changes delivery on a lane Attempt",
			description:
				"For an independently admitted external-agent Check holding its own live Attempt. Runs one status claim against the target lane Attempt and returns only counts and timings: no file paths, hashes, diffs or file content. Raw inspection stays owner/admin only.",
		})
		.route({ mcp: { scope: "mcp:work.read" } })
		.input(ProbeAttemptChangesInputSchema)
		.output(ProbeAttemptChangesResultSchema),

	reportAttemptRepositoryInspection: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/repository/inspect/report",
			summary: "Report a bounded live repository inspection",
			description:
				"Called by the runner holding the Attempt to answer one inspection claim it received with its step report. An expired or already-answered claim is refused.",
		})
		.route({
			mcp: {
				tool: "report_attempt_repository_inspection",
				kind: "write",
				scope: "mcp:work.write",
			},
		})
		.input(ReportWorkAttemptRepositoryInspectionInputSchema)
		.output(z.object({ accepted: z.boolean() })),

	initializeRepositoryCandidate: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/repository/candidate/initialize",
			summary:
				"Freeze selected repository text files for shared candidate editing",
		})
		.route({
			mcp: {
				tool: "initialize_repository_candidate",
				kind: "write",
				scope: "mcp:work.write",
			},
		})
		.input(InitializeRepositoryCandidateInputSchema)
		.output(RepositoryCandidateResultSchema),

	readRepositoryCandidate: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/repository/candidate/read",
			summary: "Read the shared repository candidate without writing Git",
		})
		.route({
			mcp: {
				tool: "read_repository_candidate",
				kind: "read",
				scope: "mcp:work.read",
			},
		})
		.input(RepositoryCandidateInputSchema)
		.output(RepositoryCandidateResultSchema),

	submitRepositoryCandidate: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/repository/candidate/submit",
			summary: "Submit an OT edit to a shared repository candidate",
		})
		.route({
			mcp: {
				tool: "submit_repository_candidate",
				kind: "write",
				scope: "mcp:work.write",
			},
		})
		.input(SubmitRepositoryCandidateInputSchema)
		.output(RepositoryCandidateResultSchema),

	sealRepositoryCandidate: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/repository/candidate/seal",
			summary:
				"Seal an exact candidate stream position and digest without writing Git",
		})
		.route({
			mcp: {
				tool: "seal_repository_candidate",
				kind: "write",
				scope: "mcp:work.write",
			},
		})
		.input(SealRepositoryCandidateInputSchema)
		.output(RepositoryCandidateResultSchema),

	applyRepositoryCandidate: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/repository/candidate/apply",
			summary:
				"Apply an exact sealed candidate to its isolated repository using the current executor",
		})
		.route({
			mcp: {
				tool: "apply_repository_candidate",
				kind: "write",
				scope: "mcp:work.write",
			},
		})
		.input(ApplyRepositoryCandidateInputSchema)
		.output(RepositoryCandidatePublicationResultSchema),

	reconcileRepositoryCandidate: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/repository/candidate/reconcile",
			summary:
				"Observe prepared candidate publication without minting credentials or retrying writes",
		})
		.route({
			mcp: {
				tool: "reconcile_repository_candidate",
				kind: "write",
				scope: "mcp:work.write",
			},
		})
		.input(RepositoryCandidateInputSchema)
		.output(RepositoryCandidatePublicationResultSchema),

	readAttemptRepository: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/repository/read",
			summary: "Read the immutable Artifacts repository bound to an Attempt",
		})
		.route({ mcp: { scope: "mcp:work.read" } })
		.input(ReadAttemptRepositoryInputSchema)
		.output(WorkAttemptRepositoryReadResultSchema),
};
