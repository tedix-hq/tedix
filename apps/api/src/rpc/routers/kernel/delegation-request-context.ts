import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { findRequestContextProjectId } from "@tedix/db/queries/projects/crud";
import { requestFilingSettings } from "../../../services/request-filing-settings";
import type { BaseContext } from "../../orpc";

/**
 * The project a Home request already points at: its objective's project, the
 * project the delegated tedi leads, the requesting person's default project,
 * or the organization's only project. Null when the request names none; Home
 * then still starts the delegation and marks the task with
 * {@link NEEDS_PROJECT_METADATA} so a person can sort it later.
 */
export async function homeRequestProjectId(
	context: BaseContext,
	input: {
		organizationId: string;
		objectiveId?: string | null;
		tediId: string;
	},
): Promise<string | null> {
	const userId = context.userId ?? context.gatewayEndUserId;
	return findRequestContextProjectId(context.db, {
		orgId: input.organizationId,
		objectiveId: input.objectiveId,
		leadTediId: input.tediId,
		defaultProjectId: userId
			? (
					await requestFilingSettings(context.db, {
						organizationId: input.organizationId,
						userId,
					})
				).intakeProjectId
			: null,
	});
}

/**
 * The active person who sent or approved this Home request, with their role.
 * Absent for tedis, API keys and internal callers that name no person.
 */
export async function homeRequestingPerson(
	context: BaseContext,
	organizationId: string,
): Promise<{ type: "user"; id: string; role: string | null } | undefined> {
	if (
		context.tediId ||
		(context.authType !== "user" && context.authType !== "service-binding")
	)
		return undefined;
	const subject = context.descopeUserId ?? context.user?.sub;
	if (!subject) return undefined;
	const member = await getMemberByUserId(context.db, organizationId, subject);
	return member?.status === "active" && member.kind === "human" && member.userId
		? { type: "user", id: member.userId, role: member.role ?? null }
		: undefined;
}

/** Marks a Home task that started without a project, so it can be sorted later. */
export const NEEDS_PROJECT_METADATA = { needsProject: true } as const;

/** The note Home leaves on a task it started without a project. */
export const NEEDS_PROJECT_NOTE =
	"Home started this in the Inbox area because the request pointed at no project. Move it to a project to sort it.";
