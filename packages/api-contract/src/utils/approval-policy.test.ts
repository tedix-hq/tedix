import { describe, expect, it } from "vite-plus/test";
import { decideAutoApproval } from "@tedix/api-contract/utils/approval-policy";
import { decideKernelWriteApproval } from "@tedix/api-contract/utils/kernel-write-approval";
import {
	resolveRuntimeApprovalAuthority,
	resolveRuntimeApprovalTimeout,
} from "@tedix/api-contract/utils/runtime-approval-authority";

describe("decideAutoApproval standing rules", () => {
	const decide = (riskTier: unknown) =>
		decideAutoApproval({
			kind: "standing_rule",
			organizationId: "org-1",
			actionType: "mcp.tool_call",
			payloadKind: "mcp_tool_call",
			riskTier,
			declaredClass: null,
			toolSlug: null,
			verb: null,
			forbiddenName: false,
			rules: [
				{
					id: "rule-1",
					organizationId: "org-1",
					actionKind: "mcp.tool_call",
					toolSlug: null,
					verb: null,
					enabled: true,
					decision: "approve",
				},
			],
		});

	it("approves low and medium risk with a matching rule", () => {
		expect(decide("low").autoApprove).toBe(true);
		expect(decide("bounded_write").autoApprove).toBe(true);
	});

	it.each(["high", "high_impact_write", "external_side_effect", "critical"])(
		"never auto-approves %s",
		(riskTier) => {
			expect(decide(riskTier).autoApprove).toBe(false);
		},
	);
});

describe("resolveRuntimeApprovalAuthority", () => {
	it("fails closed for unattributed allow decisions", () => {
		expect(
			resolveRuntimeApprovalAuthority({
				approved: true,
				tediId: "tedi-1",
			}),
		).toMatchObject({
			allowed: false,
			provenance: "unattributed",
		});
	});
});

describe("resolveRuntimeApprovalTimeout", () => {
	const now = Date.parse("2026-06-13T12:00:00.000Z");

	it("default-denies pending approvals once the review window expires", () => {
		expect(
			resolveRuntimeApprovalTimeout({
				status: "pending",
				expiresAt: "2026-06-13T11:59:59.999Z",
				now,
			}),
		).toMatchObject({
			expired: true,
			terminalStatus: "expired",
			defaultDecision: "deny",
		});
	});
});

describe("decideKernelWriteApproval — fail-closed write tier", () => {
	it("requires review for high-risk writes even on trusted tools", () => {
		const decision = decideKernelWriteApproval({
			policy: { writeTier: { trustedTools: ["acme:delete_invoice"] } },
			proposal: {
				appSlug: "acme",
				toolName: "delete_invoice",
				riskTier: "high",
			},
		});
		expect(decision).toMatchObject({ autoResolve: false, source: null });
	});

	it("keeps a stored allowlist entry for a retired namespace trusted", () => {
		const decide = (trustedTools: string[]) =>
			decideKernelWriteApproval({
				policy: { writeTier: { trustedTools } },
				proposal: {
					appSlug: "acme",
					toolName: "organizations.install_tenant_mcp_apps",
					riskTier: "low" as const,
				},
			});
		expect(decide(["*:tenant.install_tenant_mcp_apps"])).toMatchObject({
			autoResolve: true,
			source: "policy",
		});
		expect(decide(["*:work.install_tenant_mcp_apps"])).toMatchObject({
			autoResolve: false,
		});
	});

	it("requires review by default for critical, high-risk and unlisted writes", () => {
		const autoResolves = (toolName: string, riskTier: "low" | "high") =>
			decideKernelWriteApproval({
				proposal: { appSlug: "tedix-unified", toolName, riskTier },
			}).autoResolve;

		expect(autoResolves("gmail.send_message", "low")).toBe(false);
		expect(autoResolves("work.create_work_items", "high")).toBe(false);
		expect(autoResolves("notion.notion_update_page", "low")).toBe(false);
	});
});
