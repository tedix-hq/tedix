import { withSignIn } from "@tedix/db/test/sign-in-identity";
import { createRouterClient } from "@orpc/server";
import { describe, expect, it } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedUnchecked,
} from "../../../../test/core-postgres";
import type { BaseContext } from "../../orpc";
import { userContext } from "../../test-context";
import { skillsContractRouter } from "../cognitive";
import { SENSITIVE_DATA_LATCH_CLEARED_ACTION } from "./sensitive-data-latch";

const ORG = "org-1";
const LATCH = JSON.stringify({
	version: 1,
	latchedAt: "2026-10-27T10:00:00.000Z",
	source: {
		appSlug: "hr",
		toolId: "list_salaries",
		connectionProviderId: "hr-system",
		reason: "connection_restricted",
	},
});

async function harness() {
	const { db, engine } = await migratedCoreFixture();
	await seedCoreOrganizations(db, ORG);
	// The run's skill and tedi are not under test.
	await seedUnchecked(
		engine,
		`INSERT INTO skill_runs (skill_revision, id, organization_id, skill_id, tedi_id, workflow_instance_id, runtime_environment, status, sensitive_data_latch) VALUES (1, 'run-1', '${ORG}', 'skill-1', 'tedi-1', 'wf-1', 'production', 'running', '${LATCH}')`,
	);
	await engine.query(
		"INSERT INTO kernel_runtime_runs (id, organization_id, conversation_id, status, created_at, updated_at) VALUES ('home-1', $1, 'conv-1', 'completed', 'now', 'now')",
		[ORG],
	);
	const member = (...values: string[]) =>
		engine.query(
			`${withSignIn("$3", "$4")}
			INSERT INTO organization_members (id, organization_id, user_id, email, role, status) VALUES ($1, $2, $3, $5, $6, 'active')`,
			values,
		);
	await member(
		"m-admin",
		ORG,
		"user-admin",
		"admin",
		"admin@example.test",
		"admin",
	);
	await member(
		"m-member",
		ORG,
		"user-member",
		"member",
		"member@example.test",
		"member",
	);
	await member(
		"m-owner",
		ORG,
		"user-owner",
		"owner",
		"owner@example.test",
		"owner",
	);
	const env = { ENVIRONMENT: "test" } as unknown as CloudflareEnv;
	const client = (sub: string, extraContext?: Partial<BaseContext>) =>
		createRouterClient(skillsContractRouter, {
			context: {
				...userContext({
					env,
					db,
					organizationId: ORG,
					sub,
					permissions: ["tedis:read", "tedis:update"],
				}),
				...extraContext,
			},
		});
	return { engine, client, admin: client("admin"), member: client("member") };
}

describe("run sensitive-data lock", () => {
	it("shows the lock to any reader and reports unknown runs", async () => {
		const h = await harness();
		await expect(
			h.member.getRunSensitiveDataLatch({
				runRef: { kind: "skill_run", id: "run-1" },
			}),
		).resolves.toMatchObject({
			known: true,
			latch: { source: { toolId: "list_salaries" } },
		});
		await expect(
			h.member.getRunSensitiveDataLatch({
				runRef: { kind: "kernel_run", id: "home-1" },
			}),
		).resolves.toEqual({ known: true, latch: null });
		await expect(
			h.member.getRunSensitiveDataLatch({
				runRef: { kind: "kernel_run", id: "nope" },
			}),
		).resolves.toEqual({ known: false, latch: null });
	});

	it("keeps the lock set for agent sessions and lets a signed-in owner clear it", async () => {
		const h = await harness();
		const owner = h.client("owner", { userRole: "owner" });
		const runRef = { kind: "skill_run" as const, id: "run-1" };
		const input = { runRef, reason: "Reviewed the run" };

		for (const agentContext of [
			{ externalAgentPrincipalId: "external-agent-1" },
			{ ownerHostSessionId: "host-session-1" },
			{ tediId: "tedi-1" },
			{
				browserAgentSeat: {
					userId: "browser-agent-1",
					memberId: "seat-1",
					displayName: "Agent",
					representedUserId: "user-owner",
					representedUserName: "Owner",
				},
			},
		]) {
			const agent = h.client("owner", { userRole: "owner", ...agentContext });
			await expect(
				agent.clearRunSensitiveDataLatch(input),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(owner.getRunSensitiveDataLatch({ runRef })).resolves.toEqual(
				{ known: true, latch: JSON.parse(LATCH) },
			);
		}

		await expect(owner.clearRunSensitiveDataLatch(input)).resolves.toEqual({
			cleared: true,
			latch: JSON.parse(LATCH),
		});
		await expect(owner.getRunSensitiveDataLatch({ runRef })).resolves.toEqual({
			known: true,
			latch: null,
		});
	});

	it("lets an admin clear the lock once, with an audit event naming the reviewer", async () => {
		const h = await harness();
		const runRef = { kind: "skill_run" as const, id: "run-1" };
		await expect(
			h.member.clearRunSensitiveDataLatch({
				runRef,
				reason: "looked fine",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		await expect(
			h.admin.clearRunSensitiveDataLatch({
				runRef,
				reason: "Reviewed the salary export; nothing leaves the org",
			}),
		).resolves.toMatchObject({
			cleared: true,
			latch: { source: { toolId: "list_salaries" } },
		});
		await expect(h.admin.getRunSensitiveDataLatch({ runRef })).resolves.toEqual(
			{ known: true, latch: null },
		);
		await expect(
			h.admin.clearRunSensitiveDataLatch({ runRef, reason: "again" }),
		).resolves.toEqual({ cleared: false, latch: null });

		const { rows } = await h.engine.query(
			"SELECT actor_id, actor_type, action, resource_type, resource_id, metadata FROM audit_events",
		);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			actor_id: "user-admin",
			actor_type: "user",
			action: SENSITIVE_DATA_LATCH_CLEARED_ACTION,
			resource_type: "skill_run",
			resource_id: "run-1",
		});
		expect(rows[0]!.metadata).toMatchObject({
			reason: "Reviewed the salary export; nothing leaves the org",
			reviewerRole: "admin",
			latch: { source: { toolId: "list_salaries" } },
		});

		await expect(
			h.admin.clearRunSensitiveDataLatch({
				runRef: { kind: "kernel_run", id: "nope" },
				reason: "x",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});
