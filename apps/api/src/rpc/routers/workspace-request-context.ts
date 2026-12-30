import { ORPCError } from "@orpc/server";
import type { OsCreatedByKind } from "@tedix/api-contract/schemas/os-collaboration";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import {
	findHomeTurnForKernelRun,
	getOsWorkspace,
} from "@tedix/db/queries/os-workspaces/workspaces";
import type { OsWorkspaceRow } from "@tedix/db/schema/os-workspaces";
import { isServiceBinding } from "@tedix/worker-kit/request-auth";
import { assertOsWorkspaceVisible } from "../../services/os-workspace-visibility";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";

/**
 * The accountable principal recorded on `created_by_kind` / `created_by_id`.
 * The domain persists four kinds; API-key and M2M principals are machine
 * automation and are recorded as `service` with their credential id.
 */
function accountablePrincipal(context: BaseContext):
	| {
			kind: OsCreatedByKind;
			id: string;
	  }
	| undefined {
	if (context.browserAgentSeat) {
		return { kind: "external_agent", id: context.browserAgentSeat.userId };
	}
	if (context.externalAgentPrincipalId) {
		return { kind: "external_agent", id: context.externalAgentPrincipalId };
	}
	if (context.tediId) return { kind: "tedi", id: context.tediId };
	if (context.authType === "user" && context.user?.sub) {
		return { kind: "user", id: context.user.sub };
	}
	if (context.authType === "apikey" && context.apiKey?.id) {
		return { kind: "service", id: context.apiKey.id };
	}
	if (context.serviceAccount?.clientId) {
		return { kind: "service", id: context.serviceAccount.clientId };
	}
	// Receipt-verified Home replay carries creator provenance, not an agent
	// session or its authority. Only the internal MCP hop can supply it.
	const homeAgent = context.headers?.get("X-Tedix-Actor-Id");
	if (
		isServiceBinding(context.headers) &&
		context.headers?.get("X-Tedix-Kernel") === "true" &&
		context.headers.get("X-Tedix-Actor-Type") === "external_agent" &&
		homeAgent &&
		/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
			homeAgent,
		)
	) {
		return { kind: "external_agent", id: homeAgent };
	}
}

export function resolveCreator(context: BaseContext) {
	const actor = accountablePrincipal(context);
	if (actor) return actor;
	throw createError(
		ErrorCodes.FORBIDDEN,
		"No accountable principal for a Tedix OS workspace write",
	);
}

export function outputMetadataActivity(context: BaseContext) {
	return {
		actor: accountablePrincipal(context) ?? {
			kind: "service" as const,
			id: "workspace_object",
		},
		...(context.workspaceAgentTurnId
			? { traceId: context.workspaceAgentTurnId }
			: {}),
	};
}

/** A skill run id is a UUID; a skill id is a UUID or a slug. */
const SKILL_RUN_ID_PATTERN =
	/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const SKILL_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

function forwardedHeader(
	context: BaseContext,
	name: string,
	pattern: RegExp,
): string | null {
	const value = context.headers?.get(name)?.trim();
	return value && pattern.test(value) ? value : null;
}

/**
 * Producer lineage for an output revision, read from the headers the workflow
 * bridge already forwards through the MCP edge. This is provenance, not
 * authority: it never grants access and is never inferred from the caller
 * principal, so a missing or malformed header records no producer rather than
 * failing the write or attributing the revision to whoever happened to call.
 */
export function resolveProducer(context: BaseContext): {
	skillRunId: string | null;
	skillId: string | null;
} {
	const claimedRun = context.headers?.get("X-Tedix-Skill-Run-Id")?.trim();
	const claimedSkill = context.headers?.get("X-Tedix-Skill-Id")?.trim();
	if ((claimedRun || claimedSkill) && !isServiceBinding(context.headers)) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Producer lineage headers require a trusted service-binding hop",
		);
	}
	const skillRunId = forwardedHeader(
		context,
		"X-Tedix-Skill-Run-Id",
		SKILL_RUN_ID_PATTERN,
	);
	// A skill id without a run identifies no concrete authoring event, so it is
	// dropped rather than persisted as half a receipt.
	if (!skillRunId) return { skillRunId: null, skillId: null };
	return {
		skillRunId,
		skillId: forwardedHeader(context, "X-Tedix-Skill-Id", SKILL_ID_PATTERN),
	};
}

export function resolveCollaborationSource(context: BaseContext): {
	sourceKind: "run" | "agent_session";
	sourceId: string;
} {
	const producer = resolveProducer(context);
	if (producer.skillRunId) {
		return { sourceKind: "run", sourceId: producer.skillRunId };
	}
	// withAuth validates owner-host sessions against the exact user and organization.
	// This names the producer without changing the user's authority or accountability.
	const sessionId =
		context.externalAgentSessionId ?? context.ownerHostSessionId;
	if (sessionId) {
		return {
			sourceKind: "agent_session",
			sourceId: sessionId,
		};
	}
	throw createError(
		ErrorCodes.FORBIDDEN,
		"Collaboration proposals require an attested workflow run or external-agent session",
	);
}

export function queryDb(context: BaseContext) {
	return coreQueryDb(context.env);
}

/**
 * The Home turn making this call. The MCP edge forwards the turn's kernel run
 * id only on its trusted Worker-to-Worker hop: a Home run id, or the
 * `<tediId>:<origin>:<requestId>` id of a tedi turn Home delegated. Null for
 * a direct call or a run this organization does not have.
 */
export async function callerHomeTurn(
	context: BaseContext,
): Promise<{ conversationId: string; workspaceId: string | null } | null> {
	const runId = context.headers?.get("X-Tedix-Kernel-Run-Id");
	if (
		!runId ||
		!isServiceBinding(context.headers) ||
		!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?::[a-z_-]{1,40}:[\w:.-]{1,400})?$/i.test(
			runId,
		)
	)
		return null;
	return findHomeTurnForKernelRun(queryDb(context), {
		organizationId: requireOrgId(context),
		runId,
	});
}

/**
 * The Workspace of the Home turn making this call, only when that chat was
 * opened from inside the Workspace. A Home chat that saved a document to a
 * Workspace stays a Home chat, so anything made later names its Workspace
 * itself. Null as well for a Workspace the caller cannot see (NOT_FOUND);
 * any other failure propagates.
 */
export async function callerTurn(
	context: BaseContext,
): Promise<{ workspace: OsWorkspaceRow; conversationId: string } | null> {
	const turn = await callerHomeTurn(context);
	if (!turn?.workspaceId) return null;
	const db = queryDb(context);
	const workspace = await getOsWorkspace(db, {
		organizationId: requireOrgId(context),
		workspaceId: turn.workspaceId,
	});
	if (!workspace || workspace.status !== "active") return null;
	try {
		await assertOsWorkspaceVisible(context, workspace);
	} catch (error) {
		if (error instanceof ORPCError && error.code === ErrorCodes.NOT_FOUND)
			return null;
		throw error;
	}
	return { workspace, conversationId: turn.conversationId };
}

export async function callerTurnWorkspace(
	context: BaseContext,
): Promise<OsWorkspaceRow | null> {
	return (await callerTurn(context))?.workspace ?? null;
}
