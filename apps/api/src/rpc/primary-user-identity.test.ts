import { resolveUserTenantIdentityContext } from "@tedix/db/queries/principal-identities";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { expect, it, vi } from "vite-plus/test";
import { migratedCoreFixture } from "../../test/core-postgres";
import { createContext } from "./context";
import {
	LAST_IDENTITY_MAX_AGE_MS,
	recallIdentity,
	rememberIdentity,
} from "./primary-user-identity";

const seededRows = [
	"INSERT INTO organizations (id, name, slug, descope_tenant_id) VALUES ('org-one', 'One', 'one', 'tenant-one')",
	"INSERT INTO organization_members (id, organization_id, descope_user_id, email, role) VALUES ('member-one', 'org-one', 'subject-one', 'one@example.test', 'owner')",
	"INSERT INTO projects (id, org_id, name, key, metadata, created_at) VALUES ('review-one', 'org-one', 'Reviews', 'REV', '{}', '2026-11-20T00:00:00Z')",
];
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
/** A read-only production request that carries a caller bookmark. */
async function resolveIdentity(env: CloudflareEnv) {
	const context = createContext(
		new Request("https://api.example.test/rpc/test", {
			headers: { "x-d1-bookmark": "untrusted-bookmark" },
		}),
		env,
	);
	context.dbReadOnly = true;
	return resolveUserTenantIdentityContext(context.db, input);
}
it("reads current membership and review policy from the Postgres core on every request", async () => {
	const core = await migratedCoreFixture();
	for (const row of seededRows) await core.engine.exec(row);
	const env = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: core.url,
		ENVIRONMENT: "production",
	} as CloudflareEnv;
	const resolve = () => withCoreStore(env, () => resolveIdentity(env));
	const first = await resolve();
	expect(first?.memberRole).toBe("owner");
	expect(first?.reviewProject?.project?.metadata).toEqual({});
	await core.engine.exec(
		"UPDATE organization_members SET role = 'viewer' WHERE id = 'member-one'",
	);
	await core.engine.exec(
		`UPDATE projects SET metadata = '{"agentReviewTriage":{"tediId":"triage-one"}}' WHERE id = 'review-one'`,
	);
	const second = await resolve();
	expect(second?.memberRole).toBe("viewer");
	expect(second?.reviewProject?.project?.metadata).toEqual({
		agentReviewTriage: { tediId: "triage-one" },
	});
	await core.engine.exec(
		"UPDATE organization_members SET status = 'deactivated' WHERE id = 'member-one'",
	);
	expect(await resolve()).toMatchObject({
		memberIsActive: false,
		memberRole: null,
	});
	await core.engine.exec("DELETE FROM projects WHERE id = 'review-one'");
	expect((await resolve())?.reviewProject).toEqual({
		id: "review-one",
		project: undefined,
	});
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
