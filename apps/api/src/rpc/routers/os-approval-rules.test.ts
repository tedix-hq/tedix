import { createRouterClient } from "@orpc/server";
import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { createApprovalRequest } from "@tedix/db/queries/approvals/create";
import {
	createOsApprovalRule,
	getOrganizationApprovalPolicy,
} from "@tedix/db/queries/os-approval-rules";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedCoreTedi,
} from "../../../test/core-postgres";
import { workspaceTestRequest } from "../../../test/workspace-test-core";
import { bindTestContexts } from "../test-context";
import { osApprovalRulesContractRouter } from "./os-approval-rules";

// Keep the real approval resolver and its database writes in the sweep.
vi.mock("./kernel/write-approval-settlement", () => ({
	settleHomeToolWriteApproval: async () => {},
	signalApprovalWorkflow: async () => {},
}));
vi.mock("@tedix/db/queries/audit/write", () => ({
	insertAuditEvent: async () => ({}),
}));
vi.mock(
	"../../services/learning-interaction-recorder",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("../../services/learning-interaction-recorder")
		>()),
		recordObservedLearningInteraction: async () => true,
	}),
);
vi.mock("../../services/lesson-incremental-dispatch", () => ({
	startIncrementalLessons: async () => true,
}));

const { userContext, apiKeyContext } = bindTestContexts({
	url: "https://api.tedix.test/rpc/approvalRules",
	user: { permissions: ["os:read", "os:approve", "os:admin", "tedis:read"] },
});

const TEDI_ID = "9a8b7c6d-5e4f-4a3b-9c8d-7e6f5a4b3c2d";

async function createFixture() {
	const { db, url } = await migratedCoreFixture();
	await seedCoreOrganizations(db, "org-1", "org-2");
	await seedCoreTedi(db, "org-1", TEDI_ID);
	const env = {
		ENVIRONMENT: "test",
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
	} as CloudflareEnv;
	return {
		db,
		approval: (id: string) => getApprovalRequestById(db, id),
		user: (options?: Parameters<typeof userContext>[0]) =>
			createRouterClient(osApprovalRulesContractRouter, {
				context: userContext({ db, env, ...options }),
				interceptors: [workspaceTestRequest],
			}),
		apiKey: (scopes: string[]) =>
			createRouterClient(osApprovalRulesContractRouter, {
				context: apiKeyContext({ db, env, scopes }),
				interceptors: [workspaceTestRequest],
			}),
	};
}

type Fixture = Awaited<ReturnType<typeof createFixture>>;

type ApprovalOverrides = Partial<
	Pick<
		Parameters<typeof createApprovalRequest>[1],
		"orgId" | "actionType" | "payload" | "createdAt" | "expiresAt"
	>
>;

async function seedApproval(
	fixture: Fixture,
	overrides: ApprovalOverrides = {},
) {
	const id = crypto.randomUUID();
	await createApprovalRequest(fixture.db, {
		id,
		tediId: TEDI_ID,
		orgId: "org-1",
		actionType: "cron_job",
		description: "Approve the action",
		payload: { kind: "test" },
		createdAt: "2026-08-15T10:00:00.000Z",
		expiresAt: "2099-01-01T00:00:00.000Z",
		...overrides,
	});
	return id;
}

describe("rule lifecycle", () => {
	it("reuses an enabled rule but creates a new rule after disable", async () => {
		const rules = (await createFixture()).user();
		const input = { actionKind: "cron_job" };
		const { rule } = await rules.create(input);
		await expect(rules.create(input)).resolves.toMatchObject({
			rule: { id: rule.id },
		});
		expect((await rules.list()).items).toHaveLength(1);

		await rules.setEnabled({ ruleId: rule.id, enabled: false });
		expect((await rules.create(input)).rule.id).not.toBe(rule.id);
	});

	it("refuses a new or re-enabled rule at 1000 enabled rules and keeps the policy readable", async () => {
		const fixture = await createFixture();
		const rules = fixture.user();
		const { rule: spare } = await rules.create({ actionKind: "spare" });
		await rules.setEnabled({ ruleId: spare.id, enabled: false });
		for (let i = 0; i < 1000; i++)
			await createOsApprovalRule(fixture.db, {
				id: crypto.randomUUID(),
				organizationId: "org-1",
				actionKind: `kind_${i}`,
				enabled: true,
				createdByKind: "user",
				createdById: "user-1",
				createdAt: "2026-08-15T10:00:00.000Z",
			});

		await expect(
			rules.create({ actionKind: "one_too_many" }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			data: { reason: "approval_rule_limit_reached" },
		});
		await expect(
			rules.setEnabled({ ruleId: spare.id, enabled: true }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const policy = await getOrganizationApprovalPolicy(fixture.db, "org-1");
		expect(policy.rules).toHaveLength(1000);
		// An existing scope is still returned, not refused.
		await expect(rules.create({ actionKind: "kind_7" })).resolves.toMatchObject(
			{ rule: { actionKind: "kind_7" } },
		);
	});

	it("keeps rules tenant-bound and requires disable before deletion", async () => {
		const fixture = await createFixture();
		const rules = fixture.user();
		const otherTenant = fixture.user({ organizationId: "org-2" });
		const {
			rule: { id: ruleId },
		} = await rules.create({ actionKind: "cron_job" });

		expect((await otherTenant.list()).items).toHaveLength(0);
		await expect(
			otherTenant.setEnabled({ ruleId, enabled: false }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(rules.delete({ ruleId })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});

		await expect(
			rules.setEnabled({ ruleId, enabled: false }),
		).resolves.toMatchObject({
			rule: { enabled: false, disabledAt: expect.any(String) },
		});
		await expect(otherTenant.delete({ ruleId })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await rules.delete({ ruleId });
		expect((await rules.list()).items).toHaveLength(0);
	});
});

describe("authorization", () => {
	it("enforces the machine scope plane", async () => {
		const fixture = await createFixture();
		const admin = fixture.apiKey(["mcp:memory.admin"]);
		const { rule } = await admin.create({ actionKind: "cron_job" });
		expect(rule).toMatchObject({
			createdByKind: "service",
			createdById: "key-1",
		});
		await expect(admin.apply()).resolves.toMatchObject({ resolved: 0 });

		const underScoped = fixture.apiKey(["apps:write"]);
		await expect(
			underScoped.create({ actionKind: "cron_job" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(underScoped.apply()).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});
	it("os:read lists rules but cannot manage or sweep them", async () => {
		const fixture = await createFixture();
		const reader = fixture.user({ permissions: ["os:read"] });
		const approver = fixture.user({ permissions: ["os:approve"] });
		const { rule } = await approver.create({ actionKind: "cron_job" });
		await expect(approver.list()).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(reader.list()).resolves.toMatchObject({
			items: [{ id: rule.id }],
		});
		await expect(
			reader.create({ actionKind: "other_action" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(reader.apply()).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});

describe("apply sweep", () => {
	it.each<{
		card: string;
		actionType: string;
		payload: Parameters<typeof createApprovalRequest>[1]["payload"];
	}>([
		{
			card: "stale tool catalog",
			actionType: "mcp.tool_catalog_change",
			payload: {
				appId: "removed-app",
				reviewBatchId: "old-batch",
				expectedCount: 1,
			},
		},
		{
			card: "another owner's machine write",
			actionType: HOME_MACHINE_WRITE_ACTION,
			payload: { approverUserId: "other-user" },
		},
	])(
		"skips a matching $card card and resolves the next one",
		async ({ actionType, payload }) => {
			const fixture = await createFixture();
			const rules = fixture.user();
			const eligibleId = await seedApproval(fixture);
			const skippedId = await seedApproval(fixture, {
				actionType,
				payload,
				createdAt: "2026-08-16T10:00:00.000Z", // Sweeps process newest first.
			});
			const { rule: skippedRule } = await rules.create({
				actionKind: actionType,
			});
			const { rule: eligibleRule } = await rules.create({
				actionKind: "cron_job",
			});

			await expect(rules.apply()).resolves.toMatchObject({
				skipped: 1,
				ruleMatches: [{ approvalId: eligibleId, ruleId: eligibleRule.id }],
			});
			expect((await fixture.approval(skippedId))?.status).toBe("pending");
			expect(
				(await rules.list()).items.find((rule) => rule.id === skippedRule.id)
					?.lastUsedAt,
			).toBeNull();
		},
	);

	it("lets os:approve sweep only live matches for its tenant after re-enabling a rule", async () => {
		const fixture = await createFixture();
		const approver = fixture.user({ permissions: ["os:approve"] });
		const eligibleId = await seedApproval(fixture);
		const newerId = await seedApproval(fixture, {
			createdAt: "2026-08-16T10:00:00.000Z",
		});
		const unmatchedId = await seedApproval(fixture, {
			actionType: "other_action",
		});
		const otherTenantId = await seedApproval(fixture, { orgId: "org-2" });
		const expiredId = await seedApproval(fixture, {
			expiresAt: "2026-08-16T10:00:00.000Z",
		});

		const { rule } = await approver.create({ actionKind: "cron_job" });
		await approver.setEnabled({ ruleId: rule.id, enabled: false });
		await expect(approver.apply()).resolves.toMatchObject({ resolved: 0 });
		expect((await fixture.approval(eligibleId))?.status).toBe("pending");

		await expect(
			approver.setEnabled({ ruleId: rule.id, enabled: true }),
		).resolves.toMatchObject({
			rule: { enabled: true, disabledAt: null },
		});
		await expect(approver.apply()).resolves.toMatchObject({
			ruleMatches: [newerId, eligibleId].map((approvalId) => ({
				approvalId,
				ruleId: rule.id,
			})),
		});
		for (const id of [eligibleId, newerId]) {
			expect(await fixture.approval(id)).toMatchObject({
				status: "approved",
				resolvedBy: "user-1",
				resolution: `auto-approved by rule ${rule.id}`,
			});
		}
		for (const id of [unmatchedId, otherTenantId, expiredId]) {
			expect((await fixture.approval(id))?.status).toBe("pending");
		}
		await expect(approver.apply()).resolves.toEqual({
			resolved: 0,
			skipped: 0,
			ruleMatches: [],
		});
	});

	it("stops approving at the rule's expiry, records last use, and resumes when renewed", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const fixture = await createFixture();
			const rules = fixture.user();
			vi.setSystemTime(new Date("2026-12-10T12:00:00.000Z"));
			const { rule } = await rules.create({
				actionKind: "cron_job",
				expiresInDays: 1,
			});
			expect(rule.expiresAt).toBe("2026-12-11T12:00:00.000Z");

			await seedApproval(fixture);
			vi.setSystemTime(new Date("2026-12-11T11:59:59.999Z"));
			await expect(rules.apply()).resolves.toMatchObject({ resolved: 1 });
			expect((await rules.list()).items[0]?.lastUsedAt).toBe(
				"2026-12-11T11:59:59.999Z",
			);

			const pendingId = await seedApproval(fixture);
			vi.setSystemTime(new Date("2026-12-11T12:00:00.000Z"));
			await rules.apply();
			expect((await fixture.approval(pendingId))?.status).toBe("pending");

			const again = await rules.create({ actionKind: "cron_job" });
			expect(again.rule).toMatchObject({ id: rule.id, expiresAt: null });
			await rules.setEnabled({
				ruleId: rule.id,
				enabled: true,
				expiresInDays: 7,
			});
			expect((await rules.list()).items).toEqual([
				expect.objectContaining({
					id: rule.id,
					expiresAt: "2026-12-18T12:00:00.000Z",
				}),
			]);
			await rules.apply();
			expect((await fixture.approval(pendingId))?.status).toBe("approved");
		} finally {
			vi.useRealTimers();
		}
	});

	it("refuses a broad Home rule and sweeps only the exact safe tool", async () => {
		const fixture = await createFixture();
		const rules = fixture.user();
		await expect(
			rules.create({ actionKind: "home.tool_write" }),
		).rejects.toThrow();
		const { rule } = await rules.create({
			actionKind: "home.tool_write",
			toolSlug: "notes.update_note",
			verb: "update",
		});
		const cards = [
			{ toolName: "update_note", actionType: "home.tool_write" },
			{ toolName: "update_folder", actionType: "home.tool_write" },
			{ toolName: "delete_note", actionType: "home.tool_write" },
			{ toolName: "update_note", actionType: "deploy" },
		];
		const [eligibleId, ...blockedIds] = await Promise.all(
			cards.map(({ toolName, actionType }) =>
				seedApproval(fixture, {
					actionType,
					payload: {
						kind: "home_tool_write",
						appSlug: "notes",
						toolName,
						args: {},
						riskTier: "low",
					},
				}),
			),
		);
		await rules.create({
			actionKind: "home.tool_write",
			toolSlug: "notes.delete_note",
			verb: "delete",
		});
		await rules.create({ actionKind: "deploy" });
		await expect(rules.apply()).resolves.toMatchObject({
			ruleMatches: [{ approvalId: eligibleId, ruleId: rule.id }],
		});
		for (const id of blockedIds) {
			expect((await fixture.approval(id))?.status).toBe("pending");
		}
	});
});
