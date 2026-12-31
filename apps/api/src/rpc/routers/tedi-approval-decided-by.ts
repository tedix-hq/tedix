import type { ApprovalDecidedBy } from "@tedix/api-contract/contracts/tedi-approvals";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { listOsApprovalRules } from "@tedix/db/queries/os-approval-rules";
import type { TediApprovalRequest } from "@tedix/db/schema/approvals";
import { authorNames } from "../../services/author-names";
import type { BaseContext } from "../orpc";

const RULE = /^auto-approved by rule (\S+)/i;

/** A platform policy, not a person or an agent. */
const isPolicy = (principal: string) =>
	/^(?:policy\b|home-dispatch-policy$)/.test(principal);

/** `user:abc`, `tedi:abc` or a bare id, as stored in `resolvedBy`. */
function principal(resolvedBy: string) {
	const match = resolvedBy.match(
		/^(user|tedi|external_agent|apikey|personal_agent):(.+)$/,
	);
	return { type: match?.[1], id: match?.[2] ?? resolvedBy };
}

function delegatedOwnerId(row: TediApprovalRequest) {
	const delegated = row.payload.delegatedApproval;
	return isRecord(delegated) && typeof delegated.ownerId === "string"
		? delegated.ownerId
		: undefined;
}

/** Who or which rule decided each answered request, by request id. */
export async function approvalDecisions(
	context: Pick<BaseContext, "db">,
	organizationId: string,
	rows: readonly TediApprovalRequest[],
): Promise<Map<string, ApprovalDecidedBy>> {
	const decided = rows.filter(
		(row) => row.status !== "pending" && row.status !== "expired",
	);
	const rules = decided.some((row) => RULE.test(row.resolution ?? ""))
		? await listOsApprovalRules(context.db, organizationId, { limit: 500 })
		: [];
	const ids = [
		...decided.flatMap((row) => [
			...(row.resolvedBy && !isPolicy(row.resolvedBy)
				? [principal(row.resolvedBy).id]
				: []),
			delegatedOwnerId(row) ?? [],
		]),
		...rules.map((rule) => rule.createdById),
	].flat();
	// A stored id does not always say what it is, so look it up as each.
	const names = await authorNames(
		context,
		organizationId,
		ids.flatMap((authorId) =>
			(["user", "tedi", "external_agent"] as const).map((authorType) => ({
				authorType,
				authorId,
			})),
		),
	);
	const name = (id: string) => names.get(id) ?? null;

	return new Map(
		decided.flatMap((row): [string, ApprovalDecidedBy][] => {
			const resolvedBy = row.resolvedBy;
			const actor =
				resolvedBy && !isPolicy(resolvedBy) ? principal(resolvedBy) : null;
			const ruleId =
				row.status === "approved" ? row.resolution?.match(RULE)?.[1] : null;
			if (ruleId) {
				const rule = rules.find((candidate) => candidate.id === ruleId);
				return [
					[
						row.id,
						{
							by: "rule",
							name: actor ? name(actor.id) : null,
							...(rule
								? {
										rule: {
											actionType: rule.actionKind,
											toolSlug: rule.toolSlug,
											verb: rule.verb,
											createdByName: name(rule.createdById),
										},
									}
								: {}),
						},
					],
				];
			}
			if (!resolvedBy) return [];
			if (!actor) {
				const reason = row.payload.approvalReason ?? row.resolution;
				return [
					[
						row.id,
						{
							by: "policy",
							name: null,
							...(typeof reason === "string" ? { reason } : {}),
						},
					],
				];
			}
			const ownerId = delegatedOwnerId(row);
			const forName = ownerId ? name(ownerId) : null;
			const by =
				actor.type === "apikey"
					? "api_key"
					: actor.type === "tedi" ||
						  actor.type === "external_agent" ||
						  actor.type === "personal_agent" ||
						  actor.id === row.tediId
						? "agent"
						: "person";
			return [
				[row.id, { by, name: name(actor.id), ...(forName ? { forName } : {}) }],
			];
		}),
	);
}
