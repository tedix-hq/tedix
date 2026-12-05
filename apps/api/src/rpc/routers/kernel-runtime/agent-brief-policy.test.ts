import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const effects = vi.hoisted(() => ({
	enabled: vi.fn(async () => true),
	ownerOrAdmin: vi.fn(async () => true),
	audit: vi.fn(async () => "id"),
}));

vi.mock("@tedix/db/queries/mcp-governance", () => ({
	isOrganizationAgentDelegationEnabled: effects.enabled,
}));
vi.mock("../../org-membership", () => ({
	isActiveOwnerOrAdmin: effects.ownerOrAdmin,
}));
vi.mock("@tedix/db/queries/audit", () => ({
	insertAuditEvent: effects.audit,
}));

import {
	AGENT_BRIEF_AUDIT_ACTION,
	authorizeVerifiedAgentBrief,
	recordAgentBriefAudit,
} from "./agent-brief-policy";

const agent = {
	db: {},
	externalAgentPrincipalId: "principal-1",
	externalAgentSessionId: "session-1",
	descopeUserId: "owner-1",
} as never;
const brief = {
	organizationId: "org_1",
	content: "Plan the next sprint and list the risks.",
	risk: "medium" as const,
};

describe("authorizeVerifiedAgentBrief", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		effects.enabled.mockResolvedValue(true);
		effects.ownerOrAdmin.mockResolvedValue(true);
	});

	it("allows a verified owner agent when the policy is on", async () => {
		expect(await authorizeVerifiedAgentBrief(agent, brief)).toBe("owner-1");
	});

	it("keeps the card when the policy is off", async () => {
		effects.enabled.mockResolvedValue(false);
		expect(await authorizeVerifiedAgentBrief(agent, brief)).toBeNull();
	});

	it("keeps the card without a verified agent session", async () => {
		const noSession = {
			...(agent as object),
			externalAgentSessionId: undefined,
		};
		expect(
			await authorizeVerifiedAgentBrief(noSession as never, brief),
		).toBeNull();
	});

	it("keeps the card when the acting user is not an owner or admin", async () => {
		effects.ownerOrAdmin.mockResolvedValue(false);
		expect(await authorizeVerifiedAgentBrief(agent, brief)).toBeNull();
	});

	it("keeps the card for high risk or a human-reserved brief", async () => {
		expect(
			await authorizeVerifiedAgentBrief(agent, { ...brief, risk: "high" }),
		).toBeNull();
		expect(
			await authorizeVerifiedAgentBrief(agent, {
				...brief,
				content: "Delete the production database.",
			}),
		).toBeNull();
	});

	it("fails closed when the policy cannot be read", async () => {
		effects.enabled.mockRejectedValue(new Error("db down"));
		expect(await authorizeVerifiedAgentBrief(agent, brief)).toBeNull();
	});
});

describe("recordAgentBriefAudit", () => {
	it("writes one idempotent audit row naming the agent session and tedi", async () => {
		await recordAgentBriefAudit(agent, {
			organizationId: "org_1",
			runId: "run-1",
			actingUserId: "owner-1",
			tediId: "tedi-1",
			tediSlug: "cto",
			risk: "medium",
			content: brief.content,
		});
		expect(effects.audit).toHaveBeenCalledWith(
			{},
			expect.objectContaining({
				id: "agent-brief-delegation:run-1",
				action: AGENT_BRIEF_AUDIT_ACTION,
				actorType: "external_agent",
				resourceId: "tedi-1",
				ignoreDuplicates: true,
				metadata: expect.objectContaining({
					externalAgentSessionId: "session-1",
					actingUserId: "owner-1",
				}),
			}),
		);
	});
});
