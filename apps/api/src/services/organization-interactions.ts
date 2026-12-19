import {
	isCoordinationPilotRequest,
	type OrganizationInteractionRuntime,
} from "@tedix/db/queries/durable-sqlite/organization-interaction-rpc";
import type { WorkInteraction } from "@tedix/db/schema/work-interactions";
import type { OrganizationApprovalRuntime } from "@tedix/db/queries/durable-sqlite/organization-approval-rpc";
import type { OrganizationWorkStateRuntime } from "@tedix/db/queries/durable-sqlite/organization-work-state-rpc";
import type {
	OrganizationAttemptError,
	OrganizationAttemptResult,
	OrganizationAttemptRuntime,
} from "@tedix/db/queries/durable-sqlite/organization-attempt-rpc";
import {
	WorkAdmissionError,
	WorkAdmissionSpecificationError,
	type WorkAdmissionRejectionCode,
} from "@tedix/db/queries/work-items/admissions";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import { WorkControlError } from "@tedix/db/queries/work-items/factory-validation";
import { createError, ErrorCodes } from "../rpc/orpc";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type { TediApprovalRequest } from "@tedix/db/schema/approvals";

export function organizationInteractionPilotEnabled(
	bindings: object,
	orgId: string,
) {
	return (
		(bindings as { ORGANIZATION_INTERACTION_PILOT?: string })
			.ORGANIZATION_INTERACTION_PILOT === orgId
	);
}

export function organizationInteractionPilot(
	bindings: object,
	request: WorkInteraction,
) {
	const env = bindings as {
		ORGANIZATION_INTERACTION_PILOT?: string;
		WORKSPACE_RUNTIME?: OrganizationInteractionRuntime;
	};
	if (
		!organizationInteractionPilotEnabled(bindings, request.orgId) ||
		!isCoordinationPilotRequest(request)
	)
		return undefined;
	if (!env.WORKSPACE_RUNTIME)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Organization interaction runtime is unavailable",
		);
	return env.WORKSPACE_RUNTIME;
}

export function organizationApprovalPilot(bindings: object, orgId: string) {
	if (!organizationInteractionPilotEnabled(bindings, orgId)) return undefined;
	const { WORKSPACE_RUNTIME } = bindings as {
		WORKSPACE_RUNTIME?: OrganizationApprovalRuntime;
	};
	if (!WORKSPACE_RUNTIME)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Organization approval runtime is unavailable",
		);
	return WORKSPACE_RUNTIME;
}

export function organizationAttemptPilot(bindings: object, orgId: string) {
	if (!organizationInteractionPilotEnabled(bindings, orgId)) return undefined;
	const { WORKSPACE_RUNTIME } = bindings as {
		WORKSPACE_RUNTIME?: OrganizationAttemptRuntime;
	};
	if (!WORKSPACE_RUNTIME)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Organization Attempt runtime is unavailable",
		);
	return WORKSPACE_RUNTIME;
}

export function organizationWorkStatePilot(bindings: object, orgId: string) {
	if (!organizationInteractionPilotEnabled(bindings, orgId)) return undefined;
	const { WORKSPACE_RUNTIME } = bindings as {
		WORKSPACE_RUNTIME?: OrganizationWorkStateRuntime;
	};
	if (!WORKSPACE_RUNTIME)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Organization Work state runtime is unavailable",
		);
	return WORKSPACE_RUNTIME;
}

/**
 * Narrow what the shared store's session lookup returned. An ended or revoked
 * record in the organization store refuses entry, and an unreachable store
 * refuses it too: a stale lookup never opens a session on its own.
 */
export async function assertAgentSessionEntry(
	bindings: object,
	identity: { orgId: string; principalId: string; sessionId: string },
) {
	const pilot = organizationWorkStatePilot(bindings, identity.orgId);
	if (!pilot) return;
	let entry: Awaited<
		ReturnType<OrganizationWorkStateRuntime["organizationAgentSessionEntry"]>
	>;
	try {
		entry = await pilot.organizationAgentSessionEntry(identity);
	} catch (error) {
		console.warn({
			component: "api.organization-interactions",
			event: "agent_session_entry_unconfirmed",
			organizationId: identity.orgId,
			exception: safeExceptionTopology(error),
		});
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Agent session state could not be confirmed",
			error,
		);
	}
	if (!entry.allowed)
		throw createError(ErrorCodes.NOT_FOUND, "Active session not found");
}

/**
 * Wake the organization store before a session exchange needs its entry
 * check, so a cold store starts while the exchange verifies its assertion.
 * The result is ignored; the real check still runs at issuance.
 */
export function warmAgentSessionEntry(
	bindings: object,
	identity: { orgId: string; principalId: string },
) {
	let pilot: OrganizationWorkStateRuntime | undefined;
	try {
		pilot = organizationWorkStatePilot(bindings, identity.orgId);
	} catch {
		return undefined;
	}
	return pilot
		?.organizationAgentSessionEntry({ ...identity, sessionId: "" })
		.then(
			() => undefined,
			() => undefined,
		);
}

/** Return the value, or rebuild the typed error the pilot store refused with. */
export function unwrapOrganizationAttempt<T>(
	result: OrganizationAttemptResult<T>,
): T {
	if ("ok" in result) return result.ok;
	throw organizationAttemptError(result.error);
}

function organizationAttemptError(detail: OrganizationAttemptError) {
	const message = detail.message.startsWith(`${detail.code}: `)
		? detail.message.slice(detail.code.length + 2)
		: detail.message;
	if (detail.name === "WorkAdmissionSpecificationError")
		return new WorkAdmissionSpecificationError(
			detail.missingResourceKeys ?? [],
		);
	if (detail.name === "WorkAdmissionError")
		return new WorkAdmissionError(
			detail.rejectionCode as WorkAdmissionRejectionCode,
			message,
		);
	if (detail.name === "WorkControlError")
		return new WorkControlError(
			detail.code as ConstructorParameters<typeof WorkControlError>[0],
			message,
		);
	return new WorkFactoryError(
		detail.code as ConstructorParameters<typeof WorkFactoryError>[0],
		message,
	);
}

type TediApprovalProposal = Pick<
	TediApprovalRequest,
	"id" | "orgId" | "actionType" | "payload"
> &
	Partial<Pick<TediApprovalRequest, "status">>;

export function isPilotTediApprovalProposal(row: TediApprovalProposal) {
	return (
		(row.status === undefined || row.status === "pending") &&
		row.actionType === "home.tool_write" &&
		row.payload.kind === "home_tool_write"
	);
}

/** Call only with proposals already selected by the shared access rules. */
export async function pilotTediApprovalProposals<
	T extends TediApprovalProposal,
>(bindings: object, orgId: string | null, rows: T[]): Promise<T[]> {
	if (!orgId) return rows;
	const proposals = rows.filter(
		(row) => row.orgId === orgId && isPilotTediApprovalProposal(row),
	);
	if (!proposals.length) return rows;
	const pilot = organizationApprovalPilot(bindings, orgId);
	if (!pilot) return rows;
	const stored = await pilot.organizationTediApprovalPayloads(
		orgId,
		proposals.map(({ id, payload }) => ({ id, payload })),
	);
	const payloads = new Map(stored.map(({ id, payload }) => [id, payload]));
	return rows.map((row) => {
		const payload = payloads.get(row.id);
		return payload ? { ...row, payload } : row;
	});
}
