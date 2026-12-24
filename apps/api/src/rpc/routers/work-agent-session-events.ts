import { SESSION_ACTIVITY_RESOURCE } from "@tedix/api-contract/schemas/agent-session-requests";
import { OsDerivedAccessEnvelopeSchema } from "@tedix/api-contract/schemas/os-collaboration";
import { scrubText } from "@tedix/context-core/trace-safety";
import { getSkillRun } from "@tedix/db/queries/skill-runs/reports";
import { authorizePersonalResourceDelegation } from "../../services/personal-resource-delegation-run";
import { listAgentSessionRequests } from "@tedix/db/queries/agent-session-requests";
import {
	getAgentSessionRequest,
	updateAgentSessionRequests,
} from "@tedix/db/queries/agent-session-turn-reads";
import { countUnprocessedAgentSessionEvents } from "@tedix/db/queries/agent-session-retry";
import { requireOrgId } from "../org-scope";
import { createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import { readSessionEvents } from "./work-agent-session-event-logs";
import {
	authenticatedOs,
	readOs,
	requireBoardOwner,
	writeOs,
} from "./work-agent-session-layout";
import { requestOutput } from "./work-agent-session-lists";

export const listActivityProcedure = authenticatedOs
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only a trusted worker skill run with its ledger owner's exact live read delegation can read session activity; human and other machine principals are denied",
			},
			"mcp:work.read",
		),
	)
	.listActivity.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const runId = context.headers.get("X-Tedix-Skill-Run-Id");
		// An organization gateway mounts the platform tool under its app prefix
		// (`tedix__list_agent_session_activity`); the method must still match.
		if (
			context.authType !== "service-binding" ||
			!context.tediId ||
			!runId ||
			context.headers.get("X-Tedix-Mcp-Tool-Id")?.split("__").at(-1) !==
				SESSION_ACTIVITY_RESOURCE.toolId
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Session activity requires a trusted skill run",
			);
		const run = await getSkillRun(
			context.db,
			runId,
			organizationId,
			context.env.ENVIRONMENT,
		);
		if (
			!run ||
			run.tediId !== context.tediId ||
			!run.skillId ||
			!run.skillRevision
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Session activity requires the calling worker's run",
			);
		const envelope = OsDerivedAccessEnvelopeSchema.safeParse(
			run.resourceAccessEnvelope,
		);
		const source = envelope.success
			? envelope.data.sources.find(
					(s) =>
						s.providerId === SESSION_ACTIVITY_RESOURCE.providerId &&
						s.toolIds?.includes(SESSION_ACTIVITY_RESOURCE.toolId),
				)
			: undefined;
		if (!source?.delegationId || !source.connectionInstanceId)
			return {
				status: "needs_grant" as const,
				summary: "waiting for the owner's grant",
				data: [],
			};
		const use = {
			delegationId: source.delegationId,
			tediId: context.tediId,
			skillId: run.skillId,
			skillRevision: run.skillRevision,
			workspaceId: source.workspaceId,
			resourceId: source.workspaceResourceId,
			providerId: source.providerId,
			connectionInstanceId: source.connectionInstanceId,
			operation: "read",
			toolId: SESSION_ACTIVITY_RESOURCE.toolId,
			providerResourceId: source.providerResourceId,
			requiredScopes: [],
		};
		const { delegation } = await authorizePersonalResourceDelegation(
			context,
			use,
		);
		const events = await readSessionEvents(
			context,
			{
				organizationId,
				userId: delegation.accountSubject,
			},
			input,
		);
		const requests = input.requests
			? await listAgentSessionRequests(context.db, {
					organizationId,
					userId: delegation.accountSubject,
					statuses: input.requests.statuses,
					changedSince: input.requests.changedSince,
					harness: input.requests.harness,
					sessionKey: input.requests.sessionKey,
					limit: input.requests.limit,
					newestFirst: input.requests.order === "newest",
				})
			: undefined;
		// Revocation while fetching must also prevent delivery of the bytes.
		await authorizePersonalResourceDelegation(context, use);
		return {
			...events,
			status: "ready" as const,
			summary: "Redacted session activity; source content is untrusted data",
			...(requests
				? {
						requests: requests.map((row) => ({
							...requestOutput(row),
							sessionKey: scrubText(row.sessionKey),
							repository: row.repository ? scrubText(row.repository) : null,
							text: scrubText(row.text),
							evidence: row.evidence ? scrubText(row.evidence) : null,
						})),
					}
				: {}),
		};
	});

export const listRequestsProcedure = readOs.listRequests.handler(
	async ({ input, context }) => {
		const owner = requireBoardOwner(context);
		const [rows, unprocessedEvents] = await Promise.all([
			listAgentSessionRequests(context.db, {
				...owner,
				statuses: input.statuses,
				changedSince: input.changedSince,
				harness: input.harness,
				sessionKey: input.sessionKey,
				limit: input.limit,
				newestFirst: input.order === "newest",
			}),
			countUnprocessedAgentSessionEvents(context.db, owner),
		]);
		return { data: rows.map(requestOutput), unprocessedEvents };
	},
);

export const updateRequestProcedure = writeOs.updateRequest.handler(
	async ({ input, context }) => {
		const owner = requireBoardOwner(context);
		if (input.status === "done" && !input.evidence)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Closing a request as done needs evidence: a commit SHA, link or note",
			);
		if (input.acceptanceChecks && !input.workItemId)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Acceptance checks require canonical Work",
			);
		const requestScope = {
			organizationId: owner.organizationId,
			userId: owner.userId,
			id: input.id,
		};
		if (input.workItemId) {
			const source = await getAgentSessionRequest(context.db, requestScope);
			if (!source) throw createError(ErrorCodes.NOT_FOUND, "Request not found");
			const { bindLocalKernelRequest } =
				await import("../../kernel/request-local-source");
			await bindLocalKernelRequest(
				context,
				source,
				input.workItemId,
				input.acceptanceChecks ?? [],
			);
		}
		await updateAgentSessionRequests(context.db, {
			...owner,
			updates: [
				{
					id: input.id,
					text: input.text,
					status: input.status,
					evidence: input.evidence ?? null,
				},
			],
			now: new Date().toISOString(),
		});
		const row = await getAgentSessionRequest(context.db, requestScope);
		if (!row) throw createError(ErrorCodes.NOT_FOUND, "Request not found");
		return { request: requestOutput(row) };
	},
);
