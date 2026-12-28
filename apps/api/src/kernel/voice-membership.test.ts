import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { sql } from "drizzle-orm";
import {
	organizationMembers,
	organizations,
} from "@tedix/db/schema-pg/tables/access";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { suspendBrowserAgentSeat } from "@tedix/db/queries/member-seats";
import { migratedCoreFixture } from "../../test/core-postgres";
import {
	hasActiveVoiceMembership,
	watchVoiceMembership,
	VOICE_MEMBERSHIP_CHECK_MS,
} from "./voice-membership";

async function fixture() {
	const { db, engine, url } = await migratedCoreFixture();
	const env = { CORE_STORE: "postgres", CORE_DATABASE_URL: url } as Pick<
		CloudflareEnv,
		"CORE_STORE" | "CORE_DATABASE_URL"
	>;
	await db
		.insert(organizations)
		.values({ id: "org", name: "Fictional team", slug: "fictional-team" });
	await db.insert(organizationMembers).values([
		{
			id: "seat",
			organizationId: "org",
			userId: "juniper",
			email: "juniper@example.test",
			kind: "browser_agent",
			representedUserId: "river",
			role: "member",
			status: "active",
		},
		{
			id: "owner",
			organizationId: "org",
			userId: "river",
			email: "river@example.test",
			kind: "human",
			role: "owner",
			status: "active",
		},
	]);
	await db.run(
		sql.raw(
			signInIdentities({
				juniper: "juniper-provider",
				river: "river-provider",
			}),
		),
	);
	const request = new Request("https://api.example.test/kernel/voice/input", {
		headers: {
			"X-Kernel-Organization-Id": "org",
			"X-Kernel-Descope-User-Id": "juniper-provider",
		},
	});
	return { engine, db, env, request };
}

// Only the watch interval is faked: the Postgres client needs real timeouts.
function fakeWatchInterval() {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
}

/** A membership check is real I/O now, so wait for it instead of microtasks. */
async function until(done: () => boolean) {
	const deadline = Date.now() + 10_000;
	while (!done()) {
		if (Date.now() > deadline) throw new Error("membership check did not run");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

afterEach(() => vi.useRealTimers());

describe("live voice membership", () => {
	it("checks the provider subject in the exact organization", async () => {
		const { env } = await fixture();
		expect(await hasActiveVoiceMembership(env, "org", "juniper-provider")).toBe(
			true,
		);
		expect(await hasActiveVoiceMembership(env, "org", "juniper")).toBe(false);
		expect(
			await hasActiveVoiceMembership(env, "other", "juniper-provider"),
		).toBe(false);
	});

	it.each([
		"UPDATE organization_members SET status = 'deactivated' WHERE id = 'seat'",
		"UPDATE organization_members SET status = 'deactivated' WHERE id = 'owner'",
		"UPDATE organization_members SET represented_user_id = 'juniper' WHERE id = 'seat'",
		"DELETE FROM organization_members WHERE id = 'seat'",
	])("denies invalid seat authority: %s", async (change) => {
		const { env, engine } = await fixture();
		await engine.exec(change);
		expect(await hasActiveVoiceMembership(env, "org", "juniper-provider")).toBe(
			false,
		);
	});

	it("closes all idle voice sockets after suspension and stops their watches", async () => {
		const { env, db, request } = await fixture();
		fakeWatchInterval();
		const connections = [{ close: vi.fn() }, { close: vi.fn() }];
		const stops = await Promise.all(
			connections.map((connection) =>
				watchVoiceMembership(connection, request, env),
			),
		);
		await suspendBrowserAgentSeat(db, {
			organizationId: "org",
			memberId: "seat",
			actorUserId: "river",
		});
		await vi.advanceTimersByTimeAsync(VOICE_MEMBERSHIP_CHECK_MS);
		await until(() =>
			connections.every((connection) => connection.close.mock.calls.length),
		);
		for (const connection of connections)
			expect(connection.close).toHaveBeenCalledExactlyOnceWith(
				4003,
				"Organization access changed; reconnect.",
			);
		expect(vi.getTimerCount()).toBe(0);
		for (const stop of stops) stop?.();
	});

	it("keeps an open socket when the membership store becomes unavailable", async () => {
		const { env, request, engine } = await fixture();
		fakeWatchInterval();
		const failed = vi.spyOn(console, "error").mockImplementation(() => {});
		const connection = { close: vi.fn() };
		const stop = await watchVoiceMembership(connection, request, env);
		await engine.exec(
			"ALTER TABLE organization_members RENAME TO unavailable_members",
		);
		expect(await hasActiveVoiceMembership(env, "org", "juniper-provider")).toBe(
			null,
		);
		// Each interval check logs one failure; wait for both to finish.
		const failures = () =>
			failed.mock.calls.filter(
				([entry]) => entry?.event === "membership_check_failed",
			).length;
		for (const checks of [2, 3]) {
			await vi.advanceTimersByTimeAsync(VOICE_MEMBERSHIP_CHECK_MS);
			await until(() => failures() >= checks);
		}
		expect(failures()).toBe(3);
		expect(connection.close).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(1);
		stop?.();
	});
});
