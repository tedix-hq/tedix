import { DatabaseSync } from "node:sqlite";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { organizations } from "@tedix/db/schema/organizations";
import { principalIdentities } from "@tedix/db/schema/principal-identities";
import { projects } from "@tedix/db/schema/projects";
import { tediObjectives } from "@tedix/db/schema/tedi-objectives";
import { tedis } from "@tedix/db/schema/tedis";
import { users } from "@tedix/db/schema/users";
import { withTransientD1ReadRetry } from "@tedix/db/utils/d1-retry";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { createContext } from "./context";
import {
	hedgeIdentityRead,
	IDENTITY_READ_BUDGET,
	LAST_IDENTITY_MAX_AGE_MS,
	PRIMARY_IDENTITY_HEDGE_MS,
	recallIdentity,
	rememberIdentity,
	resolvePrimaryUserIdentity,
} from "./primary-user-identity";

const databases: DatabaseSync[] = [];
afterEach(() => {
	for (const db of databases.splice(0)) db.close();
});

it("reads current membership and review policy in one primary batch despite replica routing and caller bookmarks", async () => {
	const sqlite = new DatabaseSync(":memory:");
	databases.push(sqlite);
	sqlite.exec(
		schemaDdl(
			organizations,
			organizationMembers,
			principalIdentities,
			projects,
			tediObjectives,
			tedis,
			users,
		),
	);
	sqlite.exec(
		"INSERT INTO organizations (id, name, slug, descope_tenant_id) VALUES ('org-one', 'One', 'one', 'tenant-one')",
	);
	sqlite.exec(
		"INSERT INTO organization_members (id, organization_id, descope_user_id, email, role) VALUES ('member-one', 'org-one', 'subject-one', 'one@example.test', 'owner')",
	);
	sqlite.exec(
		"INSERT INTO projects (id, org_id, name, key, metadata, created_at) VALUES ('review-one', 'org-one', 'Reviews', 'REV', '{}', '2026-11-20T00:00:00Z')",
	);
	const d1 = createD1Facade({
		prepare: (sql) => sqlite.prepare(sql),
		exec: (sql) => sqlite.exec(sql),
	});
	const batch = vi.fn();
	const withSession = d1.withSession.bind(d1);
	const session = vi
		.spyOn(d1, "withSession")
		.mockImplementation((constraint) => {
			const primary = withSession(constraint);
			const runBatch = primary.batch.bind(primary);
			vi.spyOn(primary, "batch").mockImplementation((statements) => {
				batch();
				return runBatch(statements);
			});
			return primary;
		});
	const env = { DB: d1, ENVIRONMENT: "production" } as CloudflareEnv;
	const input = {
		organizationIdentity: {
			provider: "descope",
			issuer: "issuer",
			subject: "tenant-one",
		},
		userIdentity: {
			provider: "descope",
			issuer: "issuer",
			subject: "subject-one",
		},
		reviewProjectId: "review-one",
	};
	const resolve = async () => {
		const context = createContext(
			new Request("https://api.example.test/rpc/test", {
				headers: { "x-d1-bookmark": "untrusted-bookmark" },
			}),
			env,
		);
		context.dbReadOnly = true;
		const value = await resolvePrimaryUserIdentity(context, input);
		return { value, metrics: context.dbMetrics };
	};
	const first = await resolve();
	expect(first.value?.memberRole).toBe("owner");
	expect(first.value?.reviewProject?.project?.metadata).toEqual({});
	expect(first.metrics?.queries).toBe(2);
	expect(session).toHaveBeenNthCalledWith(1, "first-primary");
	expect(batch).toHaveBeenCalledTimes(1);
	sqlite.exec(
		"UPDATE organization_members SET role = 'viewer' WHERE id = 'member-one'",
	);
	sqlite.exec(
		`UPDATE projects SET metadata = '{"agentReviewTriage":{"tediId":"triage-one"}}' WHERE id = 'review-one'`,
	);
	const second = await resolve();
	expect(second.value?.memberRole).toBe("viewer");
	expect(second.value?.reviewProject?.project?.metadata).toEqual({
		agentReviewTriage: { tediId: "triage-one" },
	});
	expect(batch).toHaveBeenCalledTimes(2);
	sqlite.exec(
		"UPDATE organization_members SET status = 'deactivated' WHERE id = 'member-one'",
	);
	expect((await resolve()).value).toMatchObject({
		memberIsActive: false,
		memberRole: null,
	});
	sqlite.exec("DELETE FROM projects WHERE id = 'review-one'");
	expect((await resolve()).value?.reviewProject).toEqual({
		id: "review-one",
		project: undefined,
	});
});

it("answers from a replica while the primary stalls, but never trusts a replica's missing identity", async () => {
	vi.useFakeTimers();
	try {
		const stalled = () => new Promise<string | undefined>(() => {});
		const replica = vi.fn(async () => "replica-identity");
		const hedged = hedgeIdentityRead(stalled(), replica);
		await vi.advanceTimersByTimeAsync(PRIMARY_IDENTITY_HEDGE_MS);
		await expect(hedged).resolves.toBe("replica-identity");

		replica.mockClear();
		await expect(
			hedgeIdentityRead(Promise.resolve("primary-identity"), replica),
		).resolves.toBe("primary-identity");
		await vi.advanceTimersByTimeAsync(PRIMARY_IDENTITY_HEDGE_MS);
		expect(replica).not.toHaveBeenCalled();

		let answerPrimary = (_value: string | undefined) => {};
		let settled = false;
		const waiting = hedgeIdentityRead(
			new Promise<string | undefined>((resolve) => {
				answerPrimary = resolve;
			}),
			async () => undefined,
		).finally(() => {
			settled = true;
		});
		await vi.advanceTimersByTimeAsync(PRIMARY_IDENTITY_HEDGE_MS * 3);
		expect(settled).toBe(false);
		answerPrimary(undefined);
		await expect(waiting).resolves.toBeUndefined();
	} finally {
		vi.useRealTimers();
	}
});

it("answers the request from a fresh identity read when the first one stalls", async () => {
	vi.useFakeTimers();
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		const read = vi
			.fn<() => Promise<string>>()
			.mockImplementationOnce(() => new Promise(() => {}))
			.mockResolvedValueOnce("identity");
		const identity = withTransientD1ReadRetry(
			"auth.user_tenant_context",
			read,
			IDENTITY_READ_BUDGET,
		);
		await vi.advanceTimersByTimeAsync(IDENTITY_READ_BUDGET.attemptTimeoutMs);
		await expect(identity).resolves.toBe("identity");
		expect(read).toHaveBeenCalledTimes(2);
	} finally {
		warn.mockRestore();
		vi.useRealTimers();
	}
});

it("recalls a recent identity only until it expires or a fresh read finds none", () => {
	vi.useFakeTimers();
	try {
		const input = {
			organizationIdentity: { issuer: "fictional", subject: "tenant-a" },
			userIdentity: { issuer: "fictional", subject: "user-a" },
		} as unknown as Parameters<typeof rememberIdentity>[0];
		const identity = { organizationId: "org-a" } as unknown as Parameters<
			typeof rememberIdentity
		>[1];
		rememberIdentity(input, identity);
		expect(recallIdentity(input)).toBe(identity);
		rememberIdentity(input, undefined);
		expect(recallIdentity(input)).toBeUndefined();
		rememberIdentity(input, identity);
		vi.advanceTimersByTime(LAST_IDENTITY_MAX_AGE_MS + 1);
		expect(recallIdentity(input)).toBeUndefined();
	} finally {
		vi.useRealTimers();
	}
});
