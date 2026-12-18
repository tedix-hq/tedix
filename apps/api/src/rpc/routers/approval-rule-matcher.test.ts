import * as approvalRuleQueries from "@tedix/db/queries/os-approval-rules";
import type { DbQueryClient } from "@tedix/db/query-client";
import { describe, expect, it, vi } from "vite-plus/test";
import { toolNameWords } from "../../services/tool-class-backlog";
import { DESTRUCTIVE_VERBS } from "./kernel/write-tool-policy";
import {
	findApprovalRule,
	matchingApprovalRule,
} from "./approval-rule-matcher";

const rule = {
	subject: "runtime" as const,
	riskLevel: null,
	authorityKey: null,
	approverType: null,
	approverId: null,
	id: "rule-1",
	organizationId: "org-1",
	actionKind: "home.tool_write",
	toolSlug: "notes.update_note",
	verb: "update",
	decision: "approve" as const,
	enabled: true,
	createdByKind: "user" as const,
	createdById: "user-1",
	createdAt: "2026-01-01",
	disabledAt: null,
};
const approval = {
	orgId: "org-1",
	actionType: "home.tool_write",
	payload: {
		kind: "home_tool_write",
		appSlug: "notes",
		toolName: "update_note",
		args: {},
		riskTier: "low",
	},
};

describe("standing approval matching", () => {
	it("matches the exact tool and verb without covering another tool or tenant", () => {
		expect(matchingApprovalRule(approval, [rule])).toMatchObject({
			id: rule.id,
			approvalReason: `auto-approved by rule ${rule.id}`,
		});
		expect(
			matchingApprovalRule(
				{
					...approval,
					payload: { ...approval.payload, toolName: "create_note" },
				},
				[rule],
			),
		).toBeUndefined();
		expect(
			matchingApprovalRule({ ...approval, orgId: "org-2" }, [rule]),
		).toBeUndefined();
		expect(
			matchingApprovalRule(approval, [{ ...rule, verb: "create" }]),
		).toBeUndefined();
		expect(
			matchingApprovalRule(approval, [{ ...rule, enabled: false }]),
		).toBeUndefined();
	});
	it("lets a declared harmless tool with an alarming name match its rule", () => {
		const named = {
			...approval,
			payload: { ...approval.payload, toolName: "remove_highlight" },
		};
		const itsRule = {
			...rule,
			toolSlug: "notes.remove_highlight",
			verb: "remove",
		};
		// Undeclared: the name decides, and "remove" is refused.
		expect(matchingApprovalRule(named, [itsRule])).toBeUndefined();
		expect(
			matchingApprovalRule(
				{
					...named,
					payload: {
						...named.payload,
						declaredClass: {
							writeCapability: "write",
							riskTier: "bounded_write",
							blastRadius: "single_resource",
						},
					},
				},
				[itsRule],
			)?.id,
		).toBe(rule.id);
	});
	it("refuses a declared dangerous tool with a harmless name", () => {
		const named = {
			...approval,
			payload: { ...approval.payload, toolName: "tidy_notes" },
		};
		const itsRule = { ...rule, toolSlug: "notes.tidy_notes", verb: "tidy" };
		// Undeclared: nothing in the name stops it.
		expect(matchingApprovalRule(named, [itsRule])?.id).toBe(rule.id);
		for (const declaredClass of [
			{
				writeCapability: "destructive",
				riskTier: "high_impact_write",
				blastRadius: "tenant",
			},
			{
				writeCapability: "write",
				riskTier: "external_side_effect",
				blastRadius: "external_system",
			},
			{
				writeCapability: "write",
				riskTier: "high_impact_write",
				blastRadius: "tenant",
			},
		])
			expect(
				matchingApprovalRule(
					{ ...named, payload: { ...named.payload, declaredClass } },
					[itsRule],
				),
			).toBeUndefined();
	});
	it("reads the name when the stored class is malformed", () => {
		expect(
			matchingApprovalRule(
				{
					...approval,
					payload: {
						...approval.payload,
						toolName: "remove_highlight",
						declaredClass: { writeCapability: "write" },
					},
				},
				[{ ...rule, toolSlug: "notes.remove_highlight", verb: "remove" }],
			),
		).toBeUndefined();
	});
	it("fails closed on an enabled broad Home rule", () => {
		expect(
			matchingApprovalRule(approval, [{ ...rule, toolSlug: null, verb: null }]),
		).toBeUndefined();
	});
	it.each([...DESTRUCTIVE_VERBS, "deploy", "live_view_takeover"])(
		"never approves %s even with an exact rule",
		(verb) => {
			const toolName = `${verb}_note`;
			expect(
				matchingApprovalRule(
					{ ...approval, payload: { ...approval.payload, toolName } },
					[{ ...rule, toolSlug: `notes.${toolName}`, verb }],
				),
			).toBeUndefined();
		},
	);
	it.each(["s3DeleteObject", "HTTPDelete"])(
		"recognizes delete in %s and refuses an exact rule without a declared class",
		(toolName) => {
			expect(toolNameWords(toolName)).toContain("delete");
			expect(
				matchingApprovalRule(
					{
						...approval,
						payload: { ...approval.payload, toolName, verb: "update" },
					},
					[{ ...rule, toolSlug: `notes.${toolName}` }],
				),
			).toBeUndefined();
		},
	);
	it("rejects high risk and arbitrary code execution", () => {
		expect(
			matchingApprovalRule(
				{ ...approval, payload: { ...approval.payload, riskTier: "high" } },
				[rule],
			),
		).toBeUndefined();
		// Medium risk and an unclassified payload stay with a human too.
		expect(
			matchingApprovalRule(
				{ ...approval, payload: { ...approval.payload, riskTier: "medium" } },
				[rule],
			),
		).toBeUndefined();
		const { riskTier: _riskTier, ...unclassified } = approval.payload;
		expect(
			matchingApprovalRule({ ...approval, payload: unclassified }, [rule]),
		).toBeUndefined();
		expect(
			matchingApprovalRule(
				{
					...approval,
					payload: { ...approval.payload, kind: "codemode_execute_write" },
				},
				[rule],
			),
		).toBeUndefined();
	});
	it.each(["deploy", "browser.live_view_takeover"])(
		"never approves action %s through a broad rule",
		(actionType) => {
			expect(
				matchingApprovalRule({ ...approval, actionType }, [
					{ ...rule, actionKind: actionType, toolSlug: null, verb: null },
				]),
			).toBeUndefined();
		},
	);
	it("preserves broad non-tool sweep rules", () => {
		expect(
			matchingApprovalRule(
				{ orgId: "org-1", actionType: "cron_job", payload: {} },
				[{ ...rule, actionKind: "cron_job", toolSlug: null, verb: null }],
			)?.id,
		).toBe(rule.id);
	});
});

it("rejects a reused approval from another organization before reading standing authority", async () => {
	const select = vi.fn();
	const db = { select } as unknown as DbQueryClient;
	expect(await findApprovalRule(db, approval, "org-2")).toBeUndefined();
	expect(select).not.toHaveBeenCalled();
});

it("logs safe exception metadata and returns no match when matching throws", async () => {
	const db = {} as DbQueryClient;
	const { orgId: organizationId } = approval;
	using readPolicy = vi
		.spyOn(approvalRuleQueries, "getOrganizationApprovalPolicy")
		.mockResolvedValue({ organizationId, revision: 1, rules: [rule] });
	using warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const unreadableApproval = {
		...approval,
		get payload(): typeof approval.payload {
			throw new TypeError("private approval payload");
		},
	};

	await expect(
		findApprovalRule(db, unreadableApproval, organizationId),
	).resolves.toBeUndefined();
	expect(readPolicy).toHaveBeenCalledWith(db, organizationId);
	expect(warn).toHaveBeenCalledExactlyOnceWith(
		"[approval.rules] standing rule lookup unavailable",
		{ organizationId, exception: { type: "TypeError" } },
	);
});

it("logs a usage write failure without losing the matched rule", async () => {
	const db = {} as DbQueryClient;
	const { orgId: organizationId } = approval;
	using readPolicy = vi
		.spyOn(approvalRuleQueries, "getOrganizationApprovalPolicy")
		.mockResolvedValue({ organizationId, revision: 1, rules: [rule] });
	using recordUse = vi
		.spyOn(approvalRuleQueries, "recordOsApprovalRuleUse")
		.mockRejectedValue(new Error("private database details"));
	using warn = vi.spyOn(console, "warn").mockImplementation(() => {});

	await expect(
		findApprovalRule(db, approval, organizationId),
	).resolves.toMatchObject({
		id: rule.id,
	});
	expect(warn).toHaveBeenCalledExactlyOnceWith(
		"[approval.rules] last use not recorded",
		{ organizationId, exception: { type: "Error" } },
	);
});
