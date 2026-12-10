import { LEGACY_T3_EXECUTOR } from "../utils/legacy-executor-name";
import * as z from "zod";
import policy from "../config/work-specification-policy.v1.json";

export const memberEditableWorkFields: readonly string[] =
	policy.memberEditableFields;

/** Stored in project metadata; only an active owner/admin may change grants. */
export const WorkSpecificationContributorsSchema = z.strictObject({
	version: z.literal(1),
	userIds: z.array(z.string().min(1).max(300)).max(100),
});

/** Project-scoped lifecycle authority, delegated only by an organization owner. */
export const WorkOperatorsSchema = z.strictObject({
	version: z.literal(1),
	userIds: z.array(z.string().min(1).max(300)).max(100),
	actions: z
		.array(z.enum(["acceptance", "completion", "cancellation"]))
		.min(1)
		.max(3),
});

export function canOperateProjectWork(
	member:
		| { status: string | null; role: string; userId: string | null }
		| undefined,
	project: { status: string; metadata: { workOperators?: unknown } | null },
	action: z.infer<typeof WorkOperatorsSchema>["actions"][number],
): boolean {
	if (member?.status !== "active") return false;
	if (member.role === "owner" || member.role === "admin") return true;
	if (member.role !== "member" || project.status !== "active" || !member.userId)
		return false;
	const grant = WorkOperatorsSchema.safeParse(project.metadata?.workOperators);
	return (
		grant.success &&
		grant.data.userIds.includes(member.userId) &&
		grant.data.actions.includes(action)
	);
}

/** An owner delegates ordinary proposed Work routing for one destination. */
export const WorkTriageGrantSchema = z.strictObject({
	version: z.literal(1),
	tediId: z.uuid(),
	executors: z
		.array(
			z.enum([
				"any-local",
				"codex",
				"claude-code",
				"cursor",
				"antigravity",
				"opencode",
				"devin",
				"t3",
				LEGACY_T3_EXECUTOR,
			]),
		)
		.min(1)
		.max(7),
});
