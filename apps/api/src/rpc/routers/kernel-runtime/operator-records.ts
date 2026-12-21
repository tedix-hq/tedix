import { getTopPlatformFacts } from "@tedix/db/queries/memory-graph/platform-facts";
import { isMemorySearchFactEligible } from "../../../services/memory-search-filter";
import { rankByQueryRelevance } from "../kernel/query-relevance";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { implement } from "@orpc/server";
import { kernelRuntimeContract } from "@tedix/api-contract/contracts/kernel-runtime";
import { hasOperatorRecordPlan } from "@tedix/api-contract/schemas/operator-records";
import { DelegationWorkOrderSchema } from "@tedix/api-contract/schemas/kernel-delegation";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { getPersonalRequestConsent } from "@tedix/db/queries/personal-request-consent";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { insertTediRuntimeEvent } from "@tedix/db/queries/tedi-runtime-event-writes";
import { resolveKernelConversationAccess } from "../../../kernel/conversation-access";
import { requireOrgId, requireTediRequestIdentity } from "../../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../../orpc";
import { withTediAuth } from "../../orpc-forwarded-identity";
import { assembleHomeContext } from "../kernel/context-assembly";
import { fetchConversationHistory } from "../kernel/context-history";
import { renderHomeTurnContext } from "../kernel/context-render";
import { nonNullRecord } from "../kernel/runtime-shared";

const os = implement(kernelRuntimeContract).$context<BaseContext>();

/** This API takes a dispatch lookup tuple, never an acting-user identity. */
export const readOperatorRecordsRoute = os.readOperatorRecords
	.use(withTediAuth)
	.handler(async ({ context, input }) => {
		requireTediRequestIdentity(context, input.tediId);
		const organizationId = requireOrgId(context);
		const [home, consent, tedi] = await Promise.all([
			getKernelRuntimeRun(context.db, { id: input.homeRunId, organizationId }),
			getPersonalRequestConsent(context.db, organizationId, input.homeRunId),
			getTediByIdForOrganization(context.db, input.tediId, organizationId),
		]);
		const forbidden = () =>
			createError(
				ErrorCodes.FORBIDDEN,
				"No active read-only member delegation for these operator records",
			);
		if (!home || !tedi) throw forbidden();

		const matchesDispatch =
			home.delegatedTediId === tedi.id && home.childRunId === input.runId;
		const recordAuthority = (
			verdict:
				| { allowed: true; memberId: string }
				| { allowed: false; reason: string },
		) =>
			insertTediRuntimeEvent(context.db, {
				id: crypto.randomUUID(),
				tediId: tedi.id,
				kind: "delegation.authority.evaluated",
				runId: input.runId,
				conversationId: matchesDispatch ? home.conversationId : null,
				sequence: 0,
				payload: {
					source: "delegation-operator-records",
					homeRunId: home.id,
					workItemId: input.workItemId,
					recordSource: input.source,
					mode: "enforce",
					enforced: true,
					...verdict,
				},
				runtimeBackend: "cloudflare-agents",
				organizationId,
				createdAt: new Date().toISOString(),
			});
		const deny = async (reason: string): Promise<never> => {
			try {
				await recordAuthority({ allowed: false, reason });
			} catch {
				console.warn(
					"[kernelRuntime] denied operator records audit write failed",
					{
						organizationId,
						tediId: tedi.id,
						reason,
					},
				);
			}
			throw forbidden();
		};
		if (!matchesDispatch) return deny("dispatch_mismatch");
		if (!["queued", "running", "waiting"].includes(home.status))
			return deny("home_inactive");
		if (home.metadata?.workItemId !== input.workItemId)
			return deny("work_item_mismatch");
		if (!consent) return deny("consent_missing");

		const metadata = home.metadata;
		const order = DelegationWorkOrderSchema.safeParse(
			nonNullRecord(metadata?.homeDelegation)?.workOrder,
		);
		const route = nonNullRecord(metadata?.kernelRoute);
		const grant = consent.metadata;
		const userId = consent.actorId;
		const expiresAt =
			typeof grant?.expiresAt === "string" ? Date.parse(grant.expiresAt) : NaN;
		if (
			!userId ||
			grant?.requesterUserId !== userId ||
			grant.rootRunId !== input.homeRunId ||
			grant.conversationId !== home.conversationId ||
			grant.tediId ||
			!Number.isFinite(expiresAt) ||
			expiresAt - consent.timestamp.getTime() > 15 * 60 * 1000 + 1000
		)
			return deny("consent_invalid");
		if (expiresAt <= Date.now()) return deny("consent_expired");
		if (
			!order.success ||
			!hasOperatorRecordPlan(order.data.capabilityPlan) ||
			route?.risk !== "low" ||
			order.data.executionRequirement.surface !== "native" ||
			order.data.contract.successCriteria.some((value) =>
				/mutating tool call/i.test(value),
			)
		)
			return deny("plan_not_read_only");
		const sourceTool = {
			work: "read_operator_records",
			home: "read_home_messages",
			memory: "memory_search",
			calendar: "read_operator_calendar",
			mail: "read_operator_mail",
		}[input.source];
		if (!order.data.capabilityPlan?.allowedToolIds.includes(sourceTool))
			return deny("source_not_allowed");
		const member = await getMemberByUserId(context.db, organizationId, userId);
		if (
			member?.status !== "active" ||
			(tedi.scope === "personal" && tedi.ownerUserId !== userId)
		)
			return deny("member_not_authorized");
		const attempts = await listWorkItemAttempts(context.db, {
			orgId: organizationId,
			workItemId: input.workItemId,
			limit: 1,
		});
		const active = attempts.data[0];
		if (
			!active ||
			active.executorType !== "tedi" ||
			active.executorId !== tedi.id ||
			active.runId !== input.runId ||
			!["running", "waiting", "retrying"].includes(active.runtimeState) ||
			!active.expiresAt ||
			active.expiresAt <= new Date().toISOString()
		)
			return deny("attempt_inactive");
		const conversationId = input.conversationId ?? home.conversationId;
		if (input.source === "home") {
			const access = await resolveKernelConversationAccess(context.db, {
				organizationId,
				conversationId,
				descopeUserId: userId,
				required: "read",
			});
			if (!access.allowed) return deny("conversation_not_allowed");
		}
		await recordAuthority({ allowed: true, memberId: member.id });
		if (input.source === "calendar" || input.source === "mail")
			return {
				source: input.source,
				text: "Member record read admitted. The provider gateway must still verify this request's account consent and granted connection.",
			};
		if (input.source === "home") {
			const history = await fetchConversationHistory(
				context.db,
				organizationId,
				conversationId,
			);
			return {
				source: input.source,
				text: JSON.stringify({
					conversationId,
					messages: history.messages,
				}).slice(0, 24000),
			};
		}
		if (input.source === "memory") {
			const rows = await getTopPlatformFacts(
				context.db,
				{ organizationId: organizationId },
				{
					tediId: tedi.id,
					limit: 50,
				},
			);
			const visible = rows
				.map((row) => row.fact)
				.filter((fact) =>
					isMemorySearchFactEligible(fact, {
						orgId: organizationId,
						...(tedi.scope === "personal" && tedi.ownerUserId === userId
							? { tediId: tedi.id }
							: {}),
					}),
				);
			const facts = rankByQueryRelevance(
				visible,
				input.query,
				(fact) => fact.content,
			)
				.slice(0, 12)
				.map((fact) => ({
					id: fact.id,
					content: fact.content,
					createdAt: fact.createdAt,
					updatedAt: fact.updatedAt,
				}));
			return {
				source: input.source,
				text: JSON.stringify({ facts, candidateLimit: 50 }).slice(0, 24000),
			};
		}
		const snapshot = await assembleHomeContext(context.db, organizationId, {
			descopeUserId: userId,
			operatorMessage: `What are my commitments, people and follow-ups this week? ${input.query ?? ""}`,
			maxPromptTokens: 6000,
			rankingBudgetMs: 0,
		});
		const text = renderHomeTurnContext({
			...snapshot,
			facts: [],
			rationale: [],
		});
		return { source: input.source, text: text.slice(0, 24000) };
	});
