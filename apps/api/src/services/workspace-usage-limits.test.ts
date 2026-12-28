import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { call } from "@orpc/server";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";
import { getAgentUsageContract } from "../rpc/routers/billing/usage";
import { getUsageLimitsContract } from "../rpc/routers/billing/usage-limits";
import { workspaceSenderContext } from "./workspace-sender";
import { readWorkspaceUsageLimits } from "./workspace-usage-limits";

const reading = (usedPercent: number, observedAt: number, label?: string) => ({
	source: "test",
	observedAt,
	...(label ? { label } : {}),
	windows: [{ name: "Weekly", usedPercent, resetAt: Date.parse("2030-01-01") }],
});

it("keeps the figures on the person's own Usage page and tells a chat only whether its sender may open it", async () => {
	const { db, engine, url } = await migratedCoreFixture();
	await seedCoreOrganizations(db, "org-1", "org-2");
	const env = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
		TEDIX_BILLING_SETTLEMENT_MODE: "managed",
		TEDIX_FLEET_AUTHORITY_MODE: "co-located",
	} as CloudflareEnv;
	await engine.exec(`
		INSERT INTO organization_members (id, organization_id, user_id, email, role, status)
		VALUES ('m-admin', 'org-1', 'canonical-admin', 'admin@example.test', 'admin', 'active'),
			('m-robin', 'org-1', 'canonical-robin', 'robin@example.test', 'member', 'active'),
			('m-gone', 'org-1', 'canonical-gone', 'gone@example.test', 'admin', 'suspended'),
			('m-other', 'org-2', 'canonical-other', 'other@example.test', 'admin', 'active');
		${signInIdentities({ "canonical-admin": "admin", "canonical-robin": "robin", "canonical-gone": "gone", "canonical-other": "other" })}
		INSERT INTO os_workspaces (id, organization_id, name, visibility, owner_user_id, created_by_kind, created_by_id, created_at, updated_at)
		VALUES ('ws-private', 'org-1', 'Mine', 'private', 'admin', 'user', 'admin', '2026-11-01', '2026-11-01'),
			('ws-shared', 'org-1', 'Team', 'org', 'robin', 'user', 'robin', '2026-11-01', '2026-11-01'),
			('ws-other', 'org-2', 'Other', 'org', 'other', 'user', 'other', '2026-11-01', '2026-11-01');
	`);
	const now = Date.now();
	const report = (org: string, reporter: string, duty: object) =>
		engine.query(
			`INSERT INTO dispatcher_health_reports (org_id, reporter_id, executor, lane, running, observed_at, reported_at, duty)
			VALUES ($1, $2, 'any-local', 'default', true, '2026-11-01', '2026-11-01', $3)`,
			[org, reporter, JSON.stringify(duty)],
		);
	await report("org-1", "mac-1", {
		planUsage: { "claude-code": reading(20, now - 60_000) },
	});
	await report("org-1", "mac-2", {
		planUsage: { claude: reading(27, now - 1_000) },
		providers: [
			{ id: "team", name: "Team plan", planUsage: reading(61, now - 1_000) },
		],
	});
	await report("org-2", "mac-3", {
		planUsage: { codex: reading(99, now - 1_000) },
	});
	const as = (
		userId: string,
		workspaceId: string,
		organizationId = "org-1",
	) => {
		const input = { organizationId, workspaceId, userId, turnId: "turn-1" };
		// The person's own request, as the Usage page makes it.
		const own = async () => {
			const { context } = await workspaceSenderContext(env, input, "test");
			return { ...context, workspaceAgentTurnId: undefined };
		};
		return {
			limits: () =>
				withCoreStore(env, () => readWorkspaceUsageLimits(env, input)),
			usagePage: () =>
				withCoreStore(env, async () =>
					call(getUsageLimitsContract, undefined, { context: await own() }),
				),
			/** The same reads under the person's authority, made by a chat turn. */
			inChat: (procedure: "limits" | "usage") =>
				withCoreStore(env, async () => {
					const { context } = await workspaceSenderContext(env, input, "test");
					return procedure === "limits"
						? call(getUsageLimitsContract, undefined, { context })
						: call(getAgentUsageContract, { period: "7d" }, { context });
				}),
		};
	};

	const { plans } = await as("admin", "ws-private").usagePage();
	const used = Object.fromEntries(
		plans.map((plan) => [plan.name, plan.windows[0]?.usedPercent]),
	);
	expect(used).toMatchObject({ "Claude Max": 27, "Team plan": 61 });
	expect(used.Codex).toBeUndefined();

	// The same person in a chat, private or shared: no figure leaves the API.
	for (const workspaceId of ["ws-private", "ws-shared"]) {
		expect(await as("admin", workspaceId).limits()).toEqual({
			status: "available",
		});
		for (const procedure of ["limits", "usage"] as const)
			await expect(
				as("admin", workspaceId).inChat(procedure),
			).rejects.toMatchObject({
				code: "FORBIDDEN",
				message: expect.stringContaining("/usage"),
			});
	}

	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	onTestFinished(() => warn.mockRestore());
	const denied = {
		status: "refused",
		message: expect.stringContaining("billing:read"),
	};
	expect(await as("robin", "ws-shared").limits()).toEqual(denied);
	await expect(as("robin", "ws-shared").usagePage()).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	for (const refused of [
		// Another organization's admin, in either direction, and a former admin.
		as("other", "ws-shared"),
		as("admin", "ws-other", "org-2"),
		as("admin", "ws-other"),
		as("gone", "ws-shared"),
	])
		expect(await refused.limits()).toEqual({
			status: "refused",
			message: expect.stringContaining("Nothing was read"),
		});

	// Losing billing access takes effect on the next read, in chat and out.
	await engine.exec(
		"UPDATE organization_members SET role = 'member' WHERE id = 'm-admin'",
	);
	expect(await as("admin", "ws-private").limits()).toEqual(denied);
	await expect(as("admin", "ws-private").usagePage()).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
});
