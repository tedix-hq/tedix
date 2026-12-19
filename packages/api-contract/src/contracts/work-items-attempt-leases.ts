import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import {
	issueAttemptProviderCredentialInputSchema,
	issueAttemptProviderCredentialResultSchema,
} from "../schemas/runner-provider-io";
import { HeartbeatWorkAttemptInputSchema } from "../schemas/work-agent-sessions";
import {
	OpenAttemptWorkstationPreviewInputSchema,
	OpenAttemptWorkstationPreviewResultSchema,
	RevokeAttemptWorkstationPreviewInputSchema,
	RevokeAttemptWorkstationPreviewResultSchema,
} from "../schemas/workstation-preview";
import {
	PauseWorkAttemptInputSchema,
	ResumeWorkAttemptInputSchema,
	WorkAttemptPauseResultSchema,
	WorkAttemptSchema,
} from "@tedix/api-contract/schemas/work-attempts";

export const workItemAttemptLeaseProcedures = {
	heartbeatAttempt: oc
		.route({
			mcp: {
				tool: "heartbeat_work_attempt",
				kind: "write",
				renameFrom: "heartbeat_work_item_attempt",
				nameScopes: { heartbeat_work_attempt: "mcp:work" },
			},
			method: "POST",
			path: "/{id}/attempts/{attemptId}/heartbeat",
			summary: "Heartbeat Work Item attempt",
		})
		.input(HeartbeatWorkAttemptInputSchema)
		.output(WorkAttemptSchema),

	pauseAttempt: oc
		.route({
			mcp: {
				tool: "pause_work_attempt",
				kind: "write",
				nameScopes: { pause_work_attempt: "mcp:work" },
			},
			method: "POST",
			path: "/{id}/attempts/pause",
			summary: "Pause a running Attempt",
			description:
				"Pause the running Attempt on a Work Item. It keeps its identity, executor and session, so its runner can keep the checkout and agent session; the Work stays held for it until it resumes or its pause hold ends. Heartbeats are refused while it is paused. A pause is not a failed run and does not count against the failure limit. The Attempt's own agent (any of its runner sessions) or the Work Item's owner or steward may pause it.",
		})
		.input(PauseWorkAttemptInputSchema)
		.output(WorkAttemptPauseResultSchema),

	resumeAttempt: oc
		.route({
			mcp: {
				tool: "resume_work_attempt",
				kind: "write",
				nameScopes: { resume_work_attempt: "mcp:work" },
			},
			method: "POST",
			path: "/{id}/attempts/resume",
			summary: "Resume a paused Attempt",
			description:
				"Resume a paused Attempt under its own executor and session fence and renew its lease. Refused when the Work changed version since the pause: settle the Attempt and start a new one instead.",
		})
		.input(ResumeWorkAttemptInputSchema)
		.output(WorkAttemptPauseResultSchema),

	issueAttemptProviderCredential: oc
		.route({
			mcp: { tool: "issue_work_attempt_provider_credential", kind: "write" },
			method: "POST",
			path: "/{id}/attempts/{attemptId}/provider-credential",
			summary: "Issue an Attempt's own-key or gateway provider credential",
			description:
				"Called by the runner holding the Attempt when its route runs on one of the organization's own keys or gateways. Returns a credential for this Attempt that expires on its own: an Attempt-scoped relay key for Anthropic, OpenAI, the Gemini API, Azure OpenAI, a gateway or a Bedrock key's Anthropic models (with transport relay), or temporary AWS credentials for a Bedrock key without a monthly spend limit. The relay checks the spend limit on every call. The key itself is never returned. Refused for an Attempt routed elsewhere, a key or gateway that is off, one over its monthly spend limit, or direct AWS credentials for a key with a spend limit.",
		})
		.input(issueAttemptProviderCredentialInputSchema)
		.output(issueAttemptProviderCredentialResultSchema),

	openAttemptWorkstationPreview: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/workstation/preview/open",
			summary: "Open a declared Attempt-bound workstation preview",
			description:
				"Fetches one bounded capture of a preview declared on the active workstation lease for this Attempt. With `annotation`, the capture is attached as explicit Work evidence. Expired, revoked, undeclared, or foreign-workstation previews are refused.",
		})
		.route({ mcp: { scope: "mcp:work.read" } })
		.input(OpenAttemptWorkstationPreviewInputSchema)
		.output(OpenAttemptWorkstationPreviewResultSchema),

	revokeAttemptWorkstationPreview: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/workstation/preview/revoke",
			summary: "Revoke a declared Attempt-bound workstation preview",
			description:
				"Marks the declared preview revoked on the workstation lease; later opens refuse.",
		})
		.route({ mcp: { scope: "mcp:work.write" } })
		.input(RevokeAttemptWorkstationPreviewInputSchema)
		.output(RevokeAttemptWorkstationPreviewResultSchema),
};
