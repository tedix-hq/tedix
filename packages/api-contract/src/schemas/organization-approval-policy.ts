import * as z from "zod";

export const OrganizationApprovalRuleSchema = z
	.object({
		id: z.string().min(1),
		organizationId: z.string().min(1),
		subject: z.enum(["runtime", "work", "both"]),
		actionKind: z.string().min(1).max(200),
		riskLevel: z.enum(["low", "medium", "high", "critical"]).nullable(),
		toolSlug: z.string().nullable(),
		verb: z.string().nullable(),
		decision: z.enum(["approve", "require_approval"]),
		authorityKey: z.string().min(1).max(200).nullable(),
		approverType: z.enum(["user", "tedi"]).nullable(),
		approverId: z.string().min(1).nullable(),
		enabled: z.boolean(),
		/** A standing approval stops approving at this instant; null never expires. */
		expiresAt: z.iso.datetime().nullable().optional(),
	})
	.superRefine((rule, ctx) => {
		const invalid = (message: string) =>
			ctx.addIssue({ code: "custom", message });
		if (rule.subject !== "runtime" && (rule.toolSlug || rule.verb))
			invalid("Work rules cannot select a tool or verb");
		if (rule.decision === "approve") {
			if (
				rule.enabled &&
				rule.actionKind === "home.tool_write" &&
				!(rule.toolSlug && rule.verb)
			)
				invalid("A standing approval for Home writes needs a tool and verb");
			if (
				rule.subject !== "runtime" ||
				rule.authorityKey ||
				rule.approverId ||
				rule.approverType
			)
				invalid(
					"Standing approval is runtime-only and cannot name an approver",
				);
		} else if (rule.expiresAt) {
			invalid("Only a standing approval can expire");
		} else if (!rule.authorityKey || !rule.approverId || !rule.approverType) {
			invalid("An approval requirement needs an authority and named approver");
		}
	});

export type OrganizationApprovalRule = z.infer<
	typeof OrganizationApprovalRuleSchema
>;
