import "@orpc/openapi/extensions/route";
import { oc } from "@orpc/contract";
import { baseErrors } from "../errors";
import {
	ChangeRuleInputSchema,
	CreateRuleInputSchema,
	GetRuleInputSchema,
	ListPendingRuleApprovalsInputSchema,
	ListPendingRuleApprovalsResultSchema,
	ListRulesInputSchema,
	ListRulesResultSchema,
	RuleSchema,
	UpdateRuleInputSchema,
} from "../schemas/rules";

export const rulesContract = oc
	.route({ tags: ["rules"], prefix: "/rules" })
	.errors(baseErrors)
	.router({
		create: oc
			.route({
				method: "POST",
				path: "" as `/${string}`,
				operationId: "create_rule",
				summary: "Write a team or personal rule",
				description:
					"Save plain text in the existing lesson store. Team rules written by an agent or a member wait for an owner or admin to approve_rule. An authenticated person manages their own personal rules directly. Approved rules use the same session-start and per-turn context as mined lessons.",
			})
			.input(CreateRuleInputSchema)
			.output(RuleSchema),
		list: oc
			.route({
				method: "GET",
				path: "" as `/${string}`,
				operationId: "list_rules",
				summary: "List team rules and your personal rules",
				description:
					"List mined and written rules, including pending and retired rules, with their state, origin and revisions. Personal rules are visible only to their owner. The pending state also returns active team rules whose proposal waits for approval. Rules waiting for approval come first. approval names who last approved a team rule, or is null when that was not recorded. Follow nextOffset to read another page.",
			})
			.input(ListRulesInputSchema)
			.output(ListRulesResultSchema),
		listPendingApprovals: oc
			.route({
				method: "GET",
				path: "/pending-approvals",
				operationId: "list_pending_rule_approvals",
				mcp: { hidden: true },
				summary:
					"List new team rules for an owner or admin to review in Tedix OS",
			})
			.input(ListPendingRuleApprovalsInputSchema)
			.output(ListPendingRuleApprovalsResultSchema),
		get: oc
			.route({
				method: "GET",
				path: "/{ruleId}",
				operationId: "get_rule",
				summary: "Read a rule and its revisions",
			})
			.input(GetRuleInputSchema)
			.output(RuleSchema),
		update: oc
			.route({
				method: "POST",
				path: "/{ruleId}/update",
				operationId: "update_rule",
				summary: "Change a rule, keeping its old text",
				description:
					"Requires the revision read from get_rule. A new text for an active team rule waits as its proposal, and the current text stays in use until an owner or admin approves it in Tedix OS. Sending the current text withdraws the proposal, including proposed triggers. An overwritten or withdrawn proposal stays in replacedProposals. A retired rule must first be restored.",
			})
			.input(UpdateRuleInputSchema)
			.output(RuleSchema),
		retire: oc
			.route({
				method: "POST",
				path: "/{ruleId}/retire",
				operationId: "retire_rule",
				summary: "Stop delivering a rule",
				description:
					"Retain the rule and its evidence so mining cannot recreate it from the same history. A team rule is retired by an owner or admin in Tedix OS; agents cannot. A person or their agent retires that person's own rules.",
			})
			.input(ChangeRuleInputSchema)
			.output(RuleSchema),
		restore: oc
			.route({
				method: "POST",
				path: "/{ruleId}/restore",
				operationId: "restore_rule",
				summary: "Restore a retired rule",
				description:
					"Personal rules return directly. Team rules restored by an agent wait for owner/admin approval again.",
			})
			.input(ChangeRuleInputSchema)
			.output(RuleSchema),
		approve: oc
			.route({
				method: "POST",
				path: "/{ruleId}/approve",
				operationId: "approve_rule",
				summary: "Approve a pending or held team rule, or its proposed change",
				description:
					"Only an active organization owner or admin in Tedix OS may approve the exact revision. Approving a held rule with no proposal confirms its text unchanged, and agents get it again. Agents cannot approve, including agents acting for an owner.",
			})
			.input(ChangeRuleInputSchema)
			.output(RuleSchema),
	});
