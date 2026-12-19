import { createHash } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import { beforeEach, afterEach, expect, it, vi } from "vite-plus/test";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import {
	D1_STATEMENT_PAUSE_MS,
	readMigrationEvidence,
} from "../../../services/d1-migration-evidence";
import type { BaseContext } from "../../orpc";
import { readD1MigrationEvidence } from "./d1-migration-evidence";

const mocks = vi.hoisted(() => ({
	actor: vi.fn(),
	grant: vi.fn(),
	policy: vi.fn(),
	attempt: vi.fn(),
	source: vi.fn(),
	secret: vi.fn(),
	decrypt: vi.fn(),
	submit: vi.fn(),
}));
vi.mock("../work-items-external-agent-session", () => ({
	verifiedExternalAgent: mocks.actor,
}));
vi.mock("@tedix/db/queries/capability-links", () => ({
	hasActiveCapabilityLink: mocks.grant,
}));
vi.mock("@tedix/db/queries/control-plane/definitions", () => ({
	getPolicyPackBySlugForOrganization: mocks.policy,
}));
vi.mock("@tedix/db/queries/work-items/attempt-authority", () => ({
	getAuthoritativeWorkItemAttempt: mocks.attempt,
}));
vi.mock("@tedix/db/queries/work-items/evidence", () => ({
	getWorkItemEvidence: mocks.source,
	submitWorkItemEvidence: mocks.submit,
}));
vi.mock("@tedix/db/queries/organization-secrets", () => ({
	getOrgSecret: mocks.secret,
}));
vi.mock("@tedix/db/utils/secrets-encryption", () => ({
	decryptSecret: mocks.decrypt,
}));

const ids = {
	org: "00000000-0000-4000-8000-000000000001",
	actor: "00000000-0000-4000-8000-000000000002",
	session: "00000000-0000-4000-8000-000000000003",
	check: "00000000-0000-4000-8000-000000000004",
	attempt: "00000000-0000-4000-8000-000000000005",
	database: "00000000-0000-4000-8000-000000000006",
	archiveWork: "00000000-0000-4000-8000-000000000007",
	archiveEvidence: "00000000-0000-4000-8000-000000000008",
	policy: "00000000-0000-4000-8000-000000000009",
	receipt: "00000000-0000-4000-8000-000000000010",
};
const account = "a".repeat(32);
const archiveUri = "r2://example-archive/work-evidence/scoped ledger.json";
const archiveBytes = new Uint8Array([0x00, 0xff, 0x0a]);
const sha256 = (value: string | Uint8Array) =>
	createHash("sha256").update(value).digest("hex");
const policy = {
	checkWorkItemId: ids.check,
	archiveWorkItemId: ids.archiveWork,
	archiveEvidenceId: ids.archiveEvidence,
	archiveSha256: sha256(archiveBytes),
	accountId: account,
	databaseId: ids.database,
	d1CredentialRef: "d1-reader",
	r2CredentialRef: "r2-reader",
};
const executor = {
	type: "external_agent",
	id: ids.actor,
	sessionId: ids.session,
};
const input = { attemptId: ids.attempt };

function client(scopes = "connections.read") {
	return createRouterClient(readD1MigrationEvidence, {
		context: {
			organizationId: ids.org,
			serviceBindingPrincipal: "mcp-edge",
			db: {},
			env: { SECRETS_MASTER_KEY: "test-master" },
			headers: new Headers({
				"X-Service-Binding": "true",
				"X-Tedix-Caller-Type": "mcp-edge-external-agent",
				"X-Tedix-Tedi-Scopes": scopes,
				"X-Tedix-Mcp-Tool-Id": "read_d1_migration_evidence",
				"X-Tedix-External-Agent-Principal-Id": ids.actor,
				"X-Tedix-External-Agent-Session-Id": ids.session,
				"X-Tedix-External-Agent-Client-Record-Id": "test-client",
			}),
		} as unknown as BaseContext,
	});
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.actor.mockResolvedValue({ executor, externalSessionKey: "test-fence" });
	mocks.grant.mockImplementation(
		async (_db, { slug }) => slug === "production-read",
	);
	mocks.attempt.mockResolvedValue({ admissionId: "test-admission" });
	mocks.policy.mockResolvedValue({
		status: "active",
		id: ids.policy,
		definition: { "d1-migration-evidence": policy },
	});
	mocks.source.mockResolvedValue({
		claimKey: "archive_parity",
		uri: archiveUri,
	});
	mocks.secret.mockImplementation(async (_db, _org, name) => ({
		encryptedValue: name,
	}));
	mocks.decrypt.mockImplementation(async (_masterKey, _org, value) => value);
	mocks.submit.mockResolvedValue({ id: ids.receipt });
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

it("paces pinned ledger reads and records tenant-scoped evidence for the ledgers and archive", async () => {
	const queries: { sql: string; time: number }[] = [];
	const fetch = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(async (url, init) => {
			expect(init?.redirect).toBe("manual");
			const headers = new Headers(init?.headers);
			const base = `https://api.cloudflare.com/client/v4/accounts/${account}`;
			if (init?.method === "GET") {
				expect(url).toBe(
					`${base}/r2/buckets/example-archive/objects/work-evidence/scoped%20ledger.json`,
				);
				expect(headers.get("cf-r2-jurisdiction")).toBe("eu");
				expect(headers.get("authorization")).toBe("Bearer r2-reader");
				return new Response(archiveBytes);
			}
			expect(url).toBe(`${base}/d1/database/${ids.database}/query`);
			expect(init?.method).toBe("POST");
			expect(headers.get("authorization")).toBe("Bearer d1-reader");
			const { sql } = JSON.parse(String(init?.body));
			queries.push({ sql, time: Date.now() });
			const results = sql.includes("sqlite_schema")
				? ["d1_migrations", "tedix_drizzle_migrations"].map((name) => ({
						name,
						sql: `CREATE TABLE ${name} (id INTEGER, name TEXT)`,
					}))
				: sql.includes('"d1_migrations"')
					? []
					: [{ name: "first", id: 1 }];
			return Response.json({
				success: true,
				result: [{ success: true, results }],
			});
		});

	vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
	vi.setTimerTickMode("nextTimerAsync");
	const result = await client()(input);
	expect(fetch).toHaveBeenCalledTimes(4);
	expect(queries.map(({ sql }) => sql)).toEqual([
		expect.stringMatching(/^SELECT .+ FROM sqlite_schema\b/),
		expect.stringMatching(
			/^SELECT .+ FROM "d1_migrations" ORDER BY id LIMIT \d+$/,
		),
		expect.stringMatching(
			/^SELECT .+ FROM "tedix_drizzle_migrations" ORDER BY id LIMIT \d+$/,
		),
	]);
	for (const [index, query] of queries.slice(1).entries()) {
		expect(query.time - queries[index]!.time).toBeGreaterThanOrEqual(
			D1_STATEMENT_PAUSE_MS,
		);
	}
	expect(mocks.grant).toHaveBeenCalledWith(
		{},
		{
			organizationId: ids.org,
			slug: "production-read",
			entityId: ids.actor,
			entityKind: "external_agent",
		},
	);
	expect(mocks.policy).toHaveBeenCalledWith({}, ids.org, {
		scope: "organization",
		slug: `d1-migration-evidence-${ids.org}`,
	});
	expect(mocks.source).toHaveBeenCalledWith(
		{},
		{
			orgId: ids.org,
			workItemId: ids.archiveWork,
			evidenceId: ids.archiveEvidence,
		},
	);
	expect(mocks.secret.mock.calls.map(([, orgId]) => orgId)).toEqual([
		ids.org,
		ids.org,
	]);
	expect(result).toMatchObject({
		evidenceId: ids.receipt,
		policyRevisionId: ids.policy,
		ledgers: {
			d1_migrations: { present: true, rowCount: 0 },
			tedix_drizzle_migrations: {
				present: true,
				rowCount: 1,
				rowsSha256: sha256('[{"id":1,"name":"first"}]'),
			},
		},
		archive: { sha256: policy.archiveSha256 },
	});
	expect(mocks.submit).toHaveBeenCalledWith(
		{},
		expect.objectContaining({
			orgId: ids.org,
			claimKey: "production_d1_migration_read",
			workItemId: ids.check,
			attemptId: ids.attempt,
			externalSessionKey: "test-fence",
			submittedBy: executor,
			submittedAt: result.observedAt,
			uri: archiveUri,
			digest: result.archive.sha256,
		}),
	);
});

it("rejects missing scope or grant, an attempt outside the Check, and target overrides before reading", async () => {
	const fetch = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValue(new Response(null, { status: 403 }));
	await expect(client("mcp:work.read")(input)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	mocks.grant.mockResolvedValueOnce(false);
	await expect(client()(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
	mocks.attempt.mockRejectedValueOnce(
		new WorkFactoryError("STALE_ATTEMPT", "Wrong Work"),
	);
	await expect(client()({ attemptId: ids.archiveWork })).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	expect(mocks.attempt).toHaveBeenCalledWith(
		{},
		{
			orgId: ids.org,
			workItemId: ids.check,
			attemptId: ids.archiveWork,
			executor,
			sessionId: ids.session,
			externalSessionKey: "test-fence",
		},
	);
	const override = { ...input, databaseId: ids.archiveWork };
	await expect(client()(override)).rejects.toMatchObject({
		code: "BAD_REQUEST",
	});
	expect(mocks.secret).not.toHaveBeenCalled();
	expect(fetch).not.toHaveBeenCalled();
	expect(mocks.submit).not.toHaveBeenCalled();
});

it("aborts the in-flight archive fetch and reports a ledger HTTP 403", async () => {
	const archiveAborted = vi.fn();
	vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
		if (init?.method === "POST") return new Response(null, { status: 403 });
		const signal = init?.signal;
		return new Promise<Response>((_resolve, reject) => {
			signal?.addEventListener(
				"abort",
				() => {
					archiveAborted();
					reject(signal.reason);
				},
				{ once: true },
			);
		});
	});
	await expect(
		readMigrationEvidence({
			policy,
			archivePath: "/r2/buckets/example-archive/objects/x",
			d1Token: "d1-reader",
			r2Token: "r2-reader",
		}),
	).rejects.toThrow("Cloudflare read failed (HTTP 403)");
	expect(archiveAborted).toHaveBeenCalledOnce();
});
