/**
 * Auto-approval rules router: tenant binding, rule lifecycle, and the apply
 * sweep — proven against a real D1 facade, with the sweep resolving pending
 * approvals through the REAL `tediApprovals.resolve` procedure (only its
 * Home-settlement hook, audit writer, and learning recorder are stubbed).
 */

import { createRouterClient } from "@orpc/server";
import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machines";
import { createDbClient } from "@tedix/db/client";
import { createApprovalRequest } from "@tedix/db/queries/approvals";
import {
	createOsApprovalRule,
	getOrganizationApprovalPolicy,
} from "@tedix/db/queries/os-approval-rules";
import { tediApprovalRequests } from "@tedix/db/schema/approvals";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { bindTestContexts } from "../test-context";

const mocks = vi.hoisted(() => ({
	settleHomeToolWriteApproval: vi.fn(async () => {}),
	signalApprovalWorkflow: vi.fn(async () => {}),
	insertAuditEvent: vi.fn(async () => ({}) as never),
	recordObservedLearningInteraction: vi.fn(async () => true),
	startIncrementalLessons: vi.fn(async () => true),
}));

// The sweep must run the canonical resolve procedure end to end; only its
// side-effect hooks are stubbed, never the pending→resolved write itself.
vi.mock("./kernel/write-approval-settlement", () => ({
	settleHomeToolWriteApproval: mocks.settleHomeToolWriteApproval,
	signalApprovalWorkflow: mocks.signalApprovalWorkflow,
}));
vi.mock("@tedix/db/queries/audit", () => ({
	insertAuditEvent: mocks.insertAuditEvent,
}));
vi.mock(
	"../../services/learning-interaction-recorder",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("../../services/learning-interaction-recorder")
		>()),
		recordObservedLearningInteraction: mocks.recordObservedLearningInteraction,
	}),
);
vi.mock("../../services/lesson-incremental-dispatch", () => ({
	startIncrementalLessons: mocks.startIncrementalLessons,
}));

import { osApprovalRulesContractRouter } from "./os-approval-rules";

const FUTURE = "2030-01-01T00:00:00.000Z";

function createFixture() {
	// The router binds the caller's organization into every predicate; parent
	// rows (organizations, tedis) are not seeded. FKs stay off.
	const facade = createD1Facade(createMigratedSqlite({ foreignKeys: false }));
	const env = { ENVIRONMENT: "test", DB: facade } as CloudflareEnv;
	const db = createDbClient(facade);
	return { env, db };
}

type Fixture = ReturnType<typeof createFixture>;

const { userContext, apiKeyContext } = bindTestContexts({
	url: "https://api.tedix.test/rpc/approvalRules",
	user: { permissions: ["settings:manage", "tedis:read"] },
});

async function seedApproval(
	fixture: Fixture,
	overrides: {
		id: string;
		orgId?: string;
		actionType?: string;
		payload?: Parameters<typeof createApprovalRequest>[1]["payload"];
		createdAt?: string;
		expiresAt?: string;
	},
) {
	await createApprovalRequest(fixture.db, {
		id: overrides.id,
		tediId: "9a8b7c6d-5e4f-4a3b-9c8d-7e6f5a4b3c2d",
		orgId: overrides.orgId ?? "org-1",
		actionType: overrides.actionType ?? "cron_job",
		description: "Approve the action",
		payload: overrides.payload ?? { kind: "test" },
		createdAt: overrides.createdAt ?? "2026-08-15T10:00:00.000Z",
		expiresAt: overrides.expiresAt ?? FUTURE,
	});
}

async function approvalRow(fixture: Fixture, id: string) {
	const [row] = await fixture.db
		.select()
		.from(tediApprovalRequests)
		.where(eq(tediApprovalRequests.id, id));
	return row;
}

function clients(fixture: Fixture) {
	return {
		org1: createRouterClient(osApprovalRulesContractRouter, {
			context: userContext({
				db: fixture.db,
				env: fixture.env,
				organizationId: "org-1",
			}),
		}),
		org2: createRouterClient(osApprovalRulesContractRouter, {
			context: userContext({
				db: fixture.db,
				env: fixture.env,
				organizationId: "org-2",
			}),
		}),
	};
}

beforeEach(() => {
	mocks.settleHomeToolWriteApproval.mockClear();
	mocks.insertAuditEvent.mockClear();
	mocks.recordObservedLearningInteraction.mockClear();
});

describe("rule lifecycle", () => {
	it("is idempotent per kind: a second create returns the standing rule", async () => {
		const fixture = createFixture();
		const c = clients(fixture);

		const first = await c.org1.create({ actionKind: "cron_job" });
		const second = await c.org1.create({ actionKind: "cron_job" });
		expect(second.rule.id).toBe(first.rule.id);
		expect((await c.org1.list()).items).toHaveLength(1);

		// A disabled rule does not satisfy the idempotency check — re-clicking
		// "always approve" after a disable creates a fresh enabled rule.
		await c.org1.setEnabled({ ruleId: first.rule.id, enabled: false });
		const third = await c.org1.create({ actionKind: "cron_job" });
		expect(third.rule.id).not.toBe(first.rule.id);
	});

	it("refuses a new or re-enabled rule at 1000 enabled rules and keeps the policy readable", async () => {
		const fixture = createFixture();
		const c = clients(fixture);
		const { rule: spare } = await c.org1.create({ actionKind: "spare" });
		await c.org1.setEnabled({ ruleId: spare.id, enabled: false });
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
			c.org1.create({ actionKind: "one_too_many" }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			data: { reason: "approval_rule_limit_reached" },
		});
		await expect(
			c.org1.setEnabled({ ruleId: spare.id, enabled: true }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const policy = await getOrganizationApprovalPolicy(fixture.db, "org-1");
		expect(policy.rules).toHaveLength(1000);
		// An existing scope is still returned, not refused.
		await expect(
			c.org1.create({ actionKind: "kind_7" }),
		).resolves.toMatchObject({ rule: { actionKind: "kind_7" } });
	});

	it("lists per organization and toggles enabled with disabledAt", async () => {
		const fixture = createFixture();
		const c = clients(fixture);

		const { rule } = await c.org1.create({ actionKind: "cron_job" });
		expect((await c.org2.list()).items).toHaveLength(0);

		const disabled = await c.org1.setEnabled({
			ruleId: rule.id,
			enabled: false,
		});
		expect(disabled.rule.enabled).toBe(false);
		expect(disabled.rule.disabledAt).toEqual(expect.any(String));

		const enabled = await c.org1.setEnabled({ ruleId: rule.id, enabled: true });
		expect(enabled.rule.enabled).toBe(true);
		expect(enabled.rule.disabledAt).toBeNull();

		// Cross-tenant toggling never resolves the rule.
		await expect(
			c.org2.setEnabled({ ruleId: rule.id, enabled: false }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("requires disable before permanent deletion and remains tenant-bound", async () => {
		const fixture = createFixture();
		const c = clients(fixture);
		const { rule } = await c.org1.create({ actionKind: "cron_job" });

		await expect(c.org1.delete({ ruleId: rule.id })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		await c.org1.setEnabled({ ruleId: rule.id, enabled: false });
		await expect(c.org2.delete({ ruleId: rule.id })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(c.org1.delete({ ruleId: rule.id })).resolves.toEqual({
			deleted: true,
		});
		expect((await c.org1.list()).items).toHaveLength(0);
	});

	it("enforces the machine scope plane", async () => {
		const fixture = createFixture();
		const admin = createRouterClient(osApprovalRulesContractRouter, {
			context: apiKeyContext({
				db: fixture.db,
				env: fixture.env,
				organizationId: "org-1",
				scopes: ["mcp:memory.admin"],
			}),
		});
		const { rule } = await admin.create({ actionKind: "cron_job" });
		expect(rule).toMatchObject({
			createdByKind: "service",
			createdById: "key-1",
		});
		await expect(admin.apply()).resolves.toMatchObject({ resolved: 0 });

		const underScoped = createRouterClient(osApprovalRulesContractRouter, {
			context: apiKeyContext({
				db: fixture.db,
				env: fixture.env,
				organizationId: "org-1",
				scopes: ["apps:write"],
			}),
		});
		await expect(
			underScoped.create({ actionKind: "cron_job" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(underScoped.apply()).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});
});

describe("verb matrix", () => {
	it("os:approve creates, toggles, and applies rules through the canonical resolve path", async () => {
		const fixture = createFixture();
		const approver = createRouterClient(osApprovalRulesContractRouter, {
			context: userContext({
				db: fixture.db,
				env: fixture.env,
				organizationId: "org-1",
				permissions: ["os:approve"],
			}),
		});
		await seedApproval(fixture, { id: "11111111-1111-4111-8111-111111111111" });

		const { rule } = await approver.create({ actionKind: "cron_job" });
		expect(rule).toMatchObject({
			createdByKind: "user",
			createdById: "user-1",
		});
		await approver.setEnabled({ ruleId: rule.id, enabled: true });
		// The sweep runs the REAL tediApprovals.resolve per match, so this proves
		// resolve itself accepts os:approve (the shared AUTHZ.osApprove guard).
		await expect(approver.apply()).resolves.toMatchObject({ resolved: 1 });
		expect(mocks.startIncrementalLessons).toHaveBeenCalledWith(
			fixture.env,
			"org-1",
			"user-1",
		);
		expect(
			(await approvalRow(fixture, "11111111-1111-4111-8111-111111111111"))
				?.status,
		).toBe("approved");

		// os:approve alone carries no read verb.
		await expect(approver.list()).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("os:read lists rules but cannot manage or sweep them", async () => {
		const fixture = createFixture();
		const reader = createRouterClient(osApprovalRulesContractRouter, {
			context: userContext({
				db: fixture.db,
				env: fixture.env,
				organizationId: "org-1",
				permissions: ["os:read"],
			}),
		});

		await expect(reader.list()).resolves.toEqual({ items: [] });
		await expect(
			reader.create({ actionKind: "cron_job" }),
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
			const fixture = createFixture();
			const { org1 } = clients(fixture);
			const skippedId = "11111111-1111-4111-8111-111111111111";
			const eligibleId = "22222222-2222-4222-8222-222222222222";
			await seedApproval(fixture, { id: eligibleId });
			await seedApproval(fixture, {
				id: skippedId,
				actionType,
				payload,
				createdAt: "2026-08-16T10:00:00.000Z", // Sweeps process newest first.
			});
			const { rule: skippedRule } = await org1.create({
				actionKind: actionType,
			});
			const { rule: eligibleRule } = await org1.create({
				actionKind: "cron_job",
			});

			await expect(org1.apply()).resolves.toEqual({
				resolved: 1,
				skipped: 1,
				ruleMatches: [{ approvalId: eligibleId, ruleId: eligibleRule.id }],
			});
			expect((await approvalRow(fixture, skippedId))?.status).toBe("pending");
			expect((await approvalRow(fixture, eligibleId))?.status).toBe("approved");
			expect(
				(await org1.list()).items.find((rule) => rule.id === skippedRule.id)
					?.lastUsedAt,
			).toBeNull();
		},
	);

	it("resolves matching pending approvals through the canonical path, org-scoped", async () => {
		const fixture = createFixture();
		const c = clients(fixture);
		await seedApproval(fixture, { id: "11111111-1111-4111-8111-111111111111" });
		await seedApproval(fixture, { id: "22222222-2222-4222-8222-222222222222" });
		await seedApproval(fixture, {
			id: "33333333-3333-4333-8333-333333333333",
			actionType: "other_action", // no rule for this kind
		});
		await seedApproval(fixture, {
			id: "44444444-4444-4444-8444-444444444444",
			orgId: "org-2", // same kind, different tenant
		});

		const { rule } = await c.org1.create({ actionKind: "cron_job" });
		const swept = await c.org1.apply();
		expect(swept.resolved).toBe(2);
		expect(swept.ruleMatches).toHaveLength(2);
		for (const match of swept.ruleMatches) {
			expect(match.ruleId).toBe(rule.id);
		}

		const resolved = await approvalRow(
			fixture,
			"11111111-1111-4111-8111-111111111111",
		);
		expect(resolved).toMatchObject({
			status: "approved",
			resolvedBy: "user-1",
			resolution: `auto-approved by rule ${rule.id}`,
		});
		expect(resolved?.resolvedAt).toEqual(expect.any(String));

		// The unmatched kind and the other tenant stayed pending.
		expect(
			(await approvalRow(fixture, "33333333-3333-4333-8333-333333333333"))
				?.status,
		).toBe("pending");
		expect(
			(await approvalRow(fixture, "44444444-4444-4444-8444-444444444444"))
				?.status,
		).toBe("pending");

		// Canonical-path side effects ran once per resolution.
		expect(mocks.settleHomeToolWriteApproval).toHaveBeenCalledTimes(2);
		expect(mocks.recordObservedLearningInteraction).toHaveBeenCalledTimes(2);
		const auditActions = mocks.insertAuditEvent.mock.calls.map(
			(call) => (call[1] as unknown as { action: string }).action,
		);
		expect(
			auditActions.filter((action) => action === "approval.approved"),
		).toHaveLength(2);
		// Plus the OS governance trail: creating the rule, and ONE sweep row for
		// the rule that fired (deduped per rule, not per resolved approval).
		expect(auditActions.filter((action) => action.startsWith("os."))).toEqual([
			"os.approval_rule.created",
			"os.approval_rule.applied",
		]);

		// Idempotent: a second sweep finds nothing left to resolve.
		await expect(c.org1.apply()).resolves.toEqual({
			resolved: 0,
			skipped: 0,
			ruleMatches: [],
		});
	});

	it("ignores disabled rules and resumes when re-enabled", async () => {
		const fixture = createFixture();
		const c = clients(fixture);
		await seedApproval(fixture, { id: "11111111-1111-4111-8111-111111111111" });

		const { rule } = await c.org1.create({ actionKind: "cron_job" });
		await c.org1.setEnabled({ ruleId: rule.id, enabled: false });
		await expect(c.org1.apply()).resolves.toMatchObject({ resolved: 0 });
		expect(
			(await approvalRow(fixture, "11111111-1111-4111-8111-111111111111"))
				?.status,
		).toBe("pending");

		await c.org1.setEnabled({ ruleId: rule.id, enabled: true });
		await expect(c.org1.apply()).resolves.toMatchObject({ resolved: 1 });
	});

	it("stops approving at the rule's expiry, records last use, and resumes when renewed", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const fixture = createFixture();
			const c = clients(fixture);
			vi.setSystemTime(new Date("2026-12-10T12:00:00.000Z"));
			const { rule } = await c.org1.create({
				actionKind: "cron_job",
				expiresInDays: 1,
			});
			expect(rule).toMatchObject({
				expiresAt: "2026-12-11T12:00:00.000Z",
				lastUsedAt: null,
			});

			await seedApproval(fixture, {
				id: "11111111-1111-4111-8111-111111111111",
			});
			vi.setSystemTime(new Date("2026-12-11T11:59:59.999Z"));
			await expect(c.org1.apply()).resolves.toMatchObject({ resolved: 1 });
			expect((await c.org1.list()).items[0]?.lastUsedAt).toBe(
				"2026-12-11T11:59:59.999Z",
			);

			// At the expiry instant the rule no longer approves; a person decides.
			await seedApproval(fixture, {
				id: "22222222-2222-4222-8222-222222222222",
			});
			vi.setSystemTime(new Date("2026-12-11T12:00:00.000Z"));
			await expect(c.org1.apply()).resolves.toMatchObject({ resolved: 0 });
			expect(
				(await approvalRow(fixture, "22222222-2222-4222-8222-222222222222"))
					?.status,
			).toBe("pending");

			// Saving the same scope again renews it instead of adding a duplicate.
			const again = await c.org1.create({ actionKind: "cron_job" });
			expect(again.rule).toMatchObject({ id: rule.id, expiresAt: null });
			await c.org1.setEnabled({
				ruleId: rule.id,
				enabled: true,
				expiresInDays: 7,
			});
			expect((await c.org1.list()).items).toEqual([
				expect.objectContaining({
					id: rule.id,
					expiresAt: "2026-12-18T12:00:00.000Z",
				}),
			]);
			await expect(c.org1.apply()).resolves.toMatchObject({ resolved: 1 });
		} finally {
			vi.useRealTimers();
		}
	});

	it("skips expired-but-still-pending approvals cleanly", async () => {
		const fixture = createFixture();
		const c = clients(fixture);
		await seedApproval(fixture, {
			id: "11111111-1111-4111-8111-111111111111",
			expiresAt: "2020-01-01T00:00:00.000Z", // TTL elapsed → deny-by-default
		});
		await seedApproval(fixture, { id: "22222222-2222-4222-8222-222222222222" });

		await c.org1.create({ actionKind: "cron_job" });
		const swept = await c.org1.apply();
		// The live approval resolved; the expired one was skipped, not failed.
		expect(swept.resolved).toBe(1);
		expect(swept.ruleMatches).toEqual([
			{
				approvalId: "22222222-2222-4222-8222-222222222222",
				ruleId: expect.any(String),
			},
		]);
		expect(
			(await approvalRow(fixture, "11111111-1111-4111-8111-111111111111"))
				?.status,
		).toBe("pending");
	});
});

describe("exact standing tool rules", () => {
	it("does not reuse a broad Home rule and sweeps only the exact safe tool", async () => {
		const fixture = createFixture();
		const c = clients(fixture);
		const broad = await c.org1.create({ actionKind: "home.tool_write" });
		const input = {
			actionKind: "home.tool_write",
			toolSlug: "notes.update_note",
			verb: "update",
		};
		const scoped = await c.org1.create(input);
		expect(scoped.rule.id).not.toBe(broad.rule.id);
		expect((await c.org1.create(input)).rule.id).toBe(scoped.rule.id);
		for (const [id, toolName, actionType] of [
			[
				"11111111-1111-4111-8111-111111111111",
				"update_note",
				"home.tool_write",
			],
			[
				"22222222-2222-4222-8222-222222222222",
				"create_note",
				"home.tool_write",
			],
			[
				"33333333-3333-4333-8333-333333333333",
				"delete_note",
				"home.tool_write",
			],
			["44444444-4444-4444-8444-444444444444", "update_note", "deploy"],
		]) {
			await createApprovalRequest(fixture.db, {
				id: id!,
				tediId: "tedi-1",
				orgId: "org-1",
				actionType: actionType!,
				description: "Review write",
				payload: {
					kind: "home_tool_write",
					appSlug: "notes",
					toolName: toolName!,
					args: {},
					riskTier: "low",
				},
				createdAt: "2026-10-21T00:00:00.000Z",
				expiresAt: FUTURE,
			});
		}
		await c.org1.create({
			actionKind: "home.tool_write",
			toolSlug: "notes.delete_note",
			verb: "delete",
		});
		await c.org1.create({ actionKind: "deploy" });
		expect(await c.org1.apply()).toEqual({
			resolved: 1,
			skipped: 0,
			ruleMatches: [
				{
					approvalId: "11111111-1111-4111-8111-111111111111",
					ruleId: scoped.rule.id,
				},
			],
		});
		expect(
			(await approvalRow(fixture, "11111111-1111-4111-8111-111111111111"))
				?.resolution,
		).toBe(`auto-approved by rule ${scoped.rule.id}`);
		for (const id of [
			"22222222-2222-4222-8222-222222222222",
			"33333333-3333-4333-8333-333333333333",
			"44444444-4444-4444-8444-444444444444",
		])
			expect((await approvalRow(fixture, id))?.status).toBe("pending");
	});
});
