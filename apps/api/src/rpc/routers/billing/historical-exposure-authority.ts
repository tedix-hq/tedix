import { baseErrorConstructors } from "@tedix/api-contract/errors";
/** Human authority, canonical root custody and permission revocations. No provider, allocation, activation or settlement calls. */
import {
	FiniteExecutionAuthorizationSchema,
	FiniteExecutionRevocationInputSchema,
	FiniteExecutionRevocationSchema,
	type FiniteExecutionRevocationInput,
	HistoricalFreshDecisionSchema,
	type HistoricalFreshRevocationInput,
} from "@tedix/api-contract/schemas/billing-historical-exposure";
import {
	recordFiniteExecutionRevocation,
	getFiniteExecutionAuthorization,
	recordHistoricalDecision,
} from "@tedix/db/queries/billing/historical-exposure";
import { getHistoricalBillingMember } from "@tedix/db/queries/billing/historical-billing-readers";
import { historicalExposureSet } from "@tedix/db/queries/billing/historical-exposure-reads";
import { historicalRequestHash } from "@tedix/db/queries/billing/historical-request-hash";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { requireOrgId } from "../../org-scope";
import { userHoldsPermission } from "../../orpc-authorization";
import { type BaseContext } from "../../orpc";

export async function requireHistoricalHuman(context: BaseContext) {
	const user = context.user as BaseContext["user"] & {
		entityType?: unknown;
		tediId?: unknown;
	};
	if (
		context.authType !== "user" ||
		!user?.sub ||
		!context.userId ||
		context.tediId ||
		context.externalAgentPrincipalId ||
		user.entityType === "tedi" ||
		user.tediId
	)
		throw baseErrorConstructors.FORBIDDEN({
			message: "Human organization billing authority required",
		});
	const organizationId = requireOrgId(context);
	const member = await getHistoricalBillingMember(
		context.db,
		organizationId,
		user.sub,
	);
	if (
		!member ||
		member.organizationId !== organizationId ||
		member.descopeUserId !== user.sub ||
		member.status !== "active" ||
		member.userId !== context.userId ||
		!["owner", "admin"].includes(member.role) ||
		!userHoldsPermission(
			{ ...context, userRole: member.role },
			"billing:manage",
		)
	)
		throw baseErrorConstructors.FORBIDDEN({
			message: "Active human owner/admin billing membership required",
		});
	return { organizationId, subject: user.sub, userId: context.userId };
}
export async function canonicalRoot(
	context: BaseContext,
	tediId: string,
	organizationId: string,
) {
	const tedi = await getTediByIdForOrganization(
		context.db,
		tediId,
		organizationId,
	);
	if (!tedi || !tedi.isolateAgentId || tedi.organizationId !== organizationId)
		throw baseErrorConstructors.CONFLICT({
			message: "Canonical historical custody unavailable",
		});
	return tedi;
}
export async function revokeHistoricalFreshDecisionHandler(
	context: BaseContext,
	input: HistoricalFreshRevocationInput,
) {
	const a = await requireHistoricalHuman(context),
		tedi = await canonicalRoot(context, input.tediId, a.organizationId);
	const set = await historicalExposureSet(
		context.db,
		a.organizationId,
		input.tediId,
	);
	const event = HistoricalFreshDecisionSchema.parse({
		id: crypto.randomUUID(),
		organizationId: a.organizationId,
		tediId: input.tediId,
		revision: input.expectedRevision + 1,
		kind: "revocation",
		decisionId: input.decisionId,
		recordedBy: a.subject,
		recordedUserId: a.userId,
		recordedAt: new Date().toISOString(),
		requestHash: await historicalRequestHash([
			a.organizationId,
			a.subject,
			a.userId,
			input,
		]),
		input,
		authority: "records_only",
	});
	const row = await recordHistoricalDecision(
		context.db,
		event,
		tedi.isolateAgentId!,
		set,
	);
	if (!row)
		throw baseErrorConstructors.CONFLICT({
			message: "Historical revocation revision conflict",
		});
	return HistoricalFreshDecisionSchema.parse(row.payload);
}

export async function revokeHistoricalFreshExecutionHandler(
	context: BaseContext,
	input: FiniteExecutionRevocationInput,
) {
	const a = await requireHistoricalHuman(context);
	input = FiniteExecutionRevocationInputSchema.parse(input);
	const tedi = await canonicalRoot(context, input.tediId, a.organizationId);
	const original = await getFiniteExecutionAuthorization(
		context.db,
		a.organizationId,
		input.tediId,
		input.authorizationId,
	);
	const grant = FiniteExecutionAuthorizationSchema.safeParse(original?.payload);
	if (!grant.success || grant.data.input.freshRootName !== tedi.isolateAgentId)
		throw baseErrorConstructors.CONFLICT({
			message: "Finite authorization custody unavailable",
		});
	const event = FiniteExecutionRevocationSchema.parse({
		id: crypto.randomUUID(),
		organizationId: a.organizationId,
		tediId: input.tediId,
		revision: input.expectedRevision + 1,
		kind: "revocation",
		decisionId: input.authorizationId,
		input,
		freshRootName: grant.data.input.freshRootName,
		freshRootId: grant.data.input.freshRootId,
		recordedBy: a.subject,
		recordedUserId: a.userId,
		recordedAt: new Date().toISOString(),
		requestHash: await historicalRequestHash([
			a.organizationId,
			a.subject,
			a.userId,
			input,
		]),
		authority: "finite_execution_permit",
	});
	const current = await canonicalRoot(context, input.tediId, a.organizationId);
	if (current.isolateAgentId !== event.freshRootName)
		throw baseErrorConstructors.CONFLICT({
			message: "Fresh canonical custody changed",
		});
	const row = await recordFiniteExecutionRevocation(context.db, event);
	if (!row)
		throw baseErrorConstructors.CONFLICT({
			message: "Finite revocation membership or revision changed",
		});
	return FiniteExecutionRevocationSchema.parse(row.payload);
}
