import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../../client";
import { externalAgentBindingCleanup } from "../../schema/external-agent-identity";
import { createD1Facade } from "../../test/d1-facade";
import { tableDdl } from "../../test/schema-ddl";
import {
	listActiveExternalAgentMcpCredentials,
	listActiveExternalAgentMcpCredentialsForSession,
} from "./mcp-credential-reads";
import {
	listHeldExternalAgentSessionClients,
	listReapableExternalAgentMcpCredentials,
	markExternalAgentMcpCredentialCleanupAttempted,
	markExternalAgentMcpCredentialsReaped,
} from "./mcp-credential-reaping";

const NOW = "2026-08-13T00:00:00.000Z";

function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(`
		CREATE TABLE external_agent_principals (id TEXT, organization_id TEXT, metadata TEXT, credential_binding_type TEXT, credential_binding_id TEXT);
		CREATE UNIQUE INDEX test_principals_org_id ON external_agent_principals (organization_id, id);
		CREATE TABLE external_agent_mcp_credentials (
			id TEXT PRIMARY KEY NOT NULL,
			organization_id TEXT NOT NULL,
			principal_id TEXT NOT NULL,
			session_id TEXT NOT NULL,
			client_record_id TEXT NOT NULL,
			client_id TEXT, scopes TEXT, provider_cleanup_attempted_at TEXT,
			mcp_server_id TEXT NOT NULL,
			mcp_server_url TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'active',
			issued_at TEXT NOT NULL,
			expires_at TEXT NOT NULL,
			revoked_at TEXT, provider_cleanup_at TEXT
		);
	`);
	sqlite.exec(tableDdl(externalAgentBindingCleanup).join(";"));
	const insert = (row: {
		client: string;
		id?: string;
		server?: string;
		status?: string;
		expiresAt?: string;
		organizationId?: string;
		sessionId?: string;
		issuedAt?: string;
		revokedAt?: string;
	}) =>
		sqlite
			.prepare(
				`INSERT INTO external_agent_mcp_credentials
				 (id, organization_id, principal_id, session_id, client_record_id,
				  mcp_server_id, mcp_server_url, status, issued_at, expires_at, revoked_at)
				 VALUES (?, ?, 'prin', ?, ?, ?, 'https://x.mcp.tedix.dev/mcp', ?, ?, ?, ?)`,
			)
			.run(
				row.id ?? row.client,
				row.organizationId ?? "org",
				row.sessionId ?? "sess",
				row.client,
				row.server ?? "srv-a",
				row.status ?? "active",
				row.issuedAt ?? "2026-01-01T00:00:00.000Z",
				row.expiresAt ?? "2026-08-20T00:00:00.000Z",
				row.revokedAt ?? null,
			);
	return { sqlite, insert, db: createDbClient(createD1Facade(sqlite)) };
}

describe("active credential reads", () => {
	it("isolates active credentials by tenant and session newest-first", async () => {
		const { insert, db } = fixture();
		insert({ client: "target-old", issuedAt: "2026-08-10T00:00:00.000Z" });
		insert({
			client: "target-new",
			server: "srv-b",
			issuedAt: "2026-08-11T00:00:00.000Z",
		});
		insert({ client: "other-tenant", organizationId: "other-org" });
		insert({ client: "other-session", sessionId: "other-session" });
		insert({ client: "revoked-target", status: "revoked", revokedAt: NOW });

		const rows = await listActiveExternalAgentMcpCredentialsForSession(db, {
			organizationId: "org",
			principalId: "prin",
			sessionId: "sess",
		});

		expect(rows.map((row) => row.clientRecordId)).toEqual([
			"target-new",
			"target-old",
		]);
	});

	it("bounds both reads newest-first while retaining expired credentials", async () => {
		const { insert, db } = fixture();
		const target = {
			organizationId: "org",
			principalId: "prin",
			sessionId: "sess",
			mcpServerId: "srv-a",
		};
		const ids = Array.from({ length: 101 }, (_, index) =>
			String(index).padStart(3, "0"),
		);
		for (const id of ids)
			insert({
				client: id,
				issuedAt: "2020-01-01T00:00:00.000Z",
				expiresAt: "2020-01-02T00:00:00.000Z",
			});

		const results = await Promise.all([
			listActiveExternalAgentMcpCredentials(db, target),
			listActiveExternalAgentMcpCredentialsForSession(db, target),
		]);
		for (const rows of results)
			expect(rows.map((row) => row.id)).toEqual(ids.slice(1).reverse());
	});
});

describe("listReapableExternalAgentMcpCredentials", () => {
	it("returns expired and unfinished revoked rows, oldest-first, failures last", async () => {
		const { sqlite, insert, db } = fixture();
		insert({ client: "expired-old", expiresAt: "2026-08-10T00:00:00.000Z" });
		insert({
			client: "expired-new",
			server: "srv-b",
			expiresAt: "2026-08-12T00:00:00.000Z",
		});
		insert({ client: "still-valid" });
		const revoked = {
			status: "revoked",
			expiresAt: "2026-08-01T00:00:00.000Z",
			revokedAt: "2026-08-02T00:00:00.000Z",
		};
		insert({ client: "revoked-unfinished", ...revoked });
		insert({ client: "revoked-cleaned", ...revoked });
		sqlite.exec(
			`UPDATE external_agent_mcp_credentials SET provider_cleanup_at = '${NOW}' WHERE id = 'revoked-cleaned'`,
		);
		insert({ client: "m2m-binding", expiresAt: "2026-08-01T00:00:00.000Z" });
		sqlite.exec(
			"INSERT INTO external_agent_principals VALUES ('m2m', 'org', '{}', 'aih_m2m', 'm2m-binding')",
		);
		await markExternalAgentMcpCredentialCleanupAttempted(db, {
			clientRecordIds: ["expired-old"],
			attemptedAt: NOW,
		});

		const reapable = await listReapableExternalAgentMcpCredentials(db, {
			expiredBefore: NOW,
			limit: 10,
		});

		expect(reapable.map((r) => r.clientRecordId)).toEqual([
			"expired-new",
			"revoked-unfinished",
			"expired-old",
		]);
	});

	it("shares the limit across servers so one backlog cannot hide another", async () => {
		const { insert, db } = fixture();
		// The dead server's rows are all older than the live server's.
		for (let i = 0; i < 8; i++) {
			insert({
				client: `dead-${i}`,
				server: "MS-dead",
				status: "revoked",
				expiresAt: `2026-07-0${i + 1}T00:00:00.000Z`,
				revokedAt: "2026-07-10T00:00:00.000Z",
			});
			insert({
				client: `live-${i}`,
				server: "RS-live",
				expiresAt: `2026-08-0${i + 1}T00:00:00.000Z`,
			});
		}
		insert({
			client: "small",
			server: "RS-small",
			expiresAt: "2026-08-09T00:00:00.000Z",
		});

		const reapable = await listReapableExternalAgentMcpCredentials(db, {
			expiredBefore: NOW,
			limit: 9,
		});

		const perServer = (server: string) =>
			reapable.filter((row) => row.mcpServerId === server).length;
		// RS-small needs 1 of its 3; the other two split the rest 4 and 4.
		expect(perServer("RS-small")).toBe(1);
		expect(perServer("RS-live")).toBe(4);
		expect(perServer("MS-dead")).toBe(4);
	});
});

describe("markExternalAgentMcpCredentialsReaped", () => {
	it("cleans exactly the named rows once, keeping an earlier revocation time", async () => {
		const { sqlite, insert, db } = fixture();
		insert({ client: "reap" });
		insert({ client: "keep" });
		insert({
			client: "already",
			status: "revoked",
			revokedAt: "2026-08-05T00:00:00.000Z",
		});
		const reap = () =>
			markExternalAgentMcpCredentialsReaped(db, {
				clientRecordIds: ["reap", "already"],
				revokedAt: NOW,
			});

		expect(await reap()).toBe(2);
		expect(
			sqlite
				.prepare(
					"SELECT client_record_id, status, revoked_at, provider_cleanup_at FROM external_agent_mcp_credentials ORDER BY client_record_id",
				)
				.all(),
		).toEqual([
			{
				client_record_id: "already",
				status: "revoked",
				revoked_at: "2026-08-05T00:00:00.000Z",
				provider_cleanup_at: NOW,
			},
			{
				client_record_id: "keep",
				status: "active",
				revoked_at: null,
				provider_cleanup_at: null,
			},
			{
				client_record_id: "reap",
				status: "revoked",
				revoked_at: NOW,
				provider_cleanup_at: NOW,
			},
		]);
		expect(await reap()).toBe(0);
	});
});

describe("listHeldExternalAgentSessionClients", () => {
	it("holds a client an unexpired active row names or whose session is issuing", async () => {
		const { sqlite, insert, db } = fixture();
		sqlite.exec(`
			CREATE TABLE external_agent_mcp_issuance_leases (organization_id TEXT, principal_id TEXT, session_id TEXT, expires_at TEXT);
			INSERT INTO external_agent_mcp_issuance_leases VALUES
				('org', 'prin', 's-issuing', '2026-12-09T12:01:00.000Z'),
				('org', 'prin', 's-stale-lease', '2026-12-09T11:59:00.000Z'),
				('org-2', 'prin', 's-other-org', '2026-12-09T12:01:00.000Z');
		`);
		insert({ client: "live", expiresAt: "2026-12-10T00:00:00.000Z" });
		insert({ client: "expired", expiresAt: "2026-12-09T11:00:00.000Z" });
		insert({
			client: "revoked",
			status: "revoked",
			expiresAt: "2026-12-10T00:00:00.000Z",
		});
		const client = (clientRecordId: string, sessionId = "s-none") => ({
			clientRecordId,
			organizationId: "org",
			principalId: "prin",
			sessionId,
		});

		const held = await listHeldExternalAgentSessionClients(db, {
			clients: [
				client("live"),
				client("expired"),
				client("revoked"),
				client("unrecorded"),
				client("issuing", "s-issuing"),
				client("stale-lease", "s-stale-lease"),
				client("other-org-lease", "s-other-org"),
			],
			now: "2026-12-09T12:00:00.000Z",
		});

		expect([...held].sort()).toEqual(["issuing", "live"]);
	});
});
