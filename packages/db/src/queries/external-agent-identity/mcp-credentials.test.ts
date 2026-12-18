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
	return { sqlite, db: createDbClient(createD1Facade(sqlite)) };
}

function insert(
	sqlite: DatabaseSync,
	row: {
		id: string;
		client: string;
		server: string;
		status: string;
		expiresAt: string;
		organizationId?: string;
		principalId?: string;
		sessionId?: string;
		issuedAt?: string;
		revokedAt?: string | null;
	},
) {
	sqlite
		.prepare(
			`INSERT INTO external_agent_mcp_credentials
			 (id, organization_id, principal_id, session_id, client_record_id,
			  mcp_server_id, mcp_server_url, status, issued_at, expires_at, revoked_at)
			 VALUES (?, ?, ?, ?, ?, ?, 'https://x.mcp.tedix.dev/mcp', ?, ?, ?, ?)`,
		)
		.run(
			row.id,
			row.organizationId ?? "org",
			row.principalId ?? "prin",
			row.sessionId ?? "sess",
			row.client,
			row.server,
			row.status,
			row.issuedAt ?? "2026-01-01T00:00:00.000Z",
			row.expiresAt,
			row.revokedAt ?? null,
		);
}

describe("listActiveExternalAgentMcpCredentialsForSession", () => {
	it("isolates active credentials by tenant, principal, and session newest-first", async () => {
		const { sqlite, db } = fixture();
		insert(sqlite, {
			id: "1",
			client: "target-old",
			server: "srv-a",
			status: "active",
			expiresAt: "2026-08-20T00:00:00.000Z",
			issuedAt: "2026-08-10T00:00:00.000Z",
		});
		insert(sqlite, {
			id: "2",
			client: "target-new",
			server: "srv-b",
			status: "active",
			expiresAt: "2026-08-20T00:00:00.000Z",
			issuedAt: "2026-08-11T00:00:00.000Z",
		});
		insert(sqlite, {
			id: "3",
			client: "other-tenant",
			server: "srv-a",
			status: "active",
			expiresAt: "2026-08-20T00:00:00.000Z",
			organizationId: "other-org",
		});
		insert(sqlite, {
			id: "4",
			client: "other-session",
			server: "srv-a",
			status: "active",
			expiresAt: "2026-08-20T00:00:00.000Z",
			sessionId: "other-session",
		});
		insert(sqlite, {
			id: "5",
			client: "revoked-target",
			server: "srv-a",
			status: "revoked",
			expiresAt: "2026-08-20T00:00:00.000Z",
			revokedAt: NOW,
		});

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
});

it("bounds both active reads newest-first while retaining expired credentials", async () => {
	const { sqlite, db } = fixture();
	const target = {
		organizationId: "org",
		principalId: "prin",
		sessionId: "sess",
		mcpServerId: "srv-a",
	};
	const expiredAt = "2020-01-02T00:00:00.000Z";
	const ids = Array.from({ length: 101 }, (_, index) =>
		String(index).padStart(3, "0"),
	);
	for (const id of ids) {
		insert(sqlite, {
			id,
			client: id,
			server: target.mcpServerId,
			status: "active",
			issuedAt: "2020-01-01T00:00:00.000Z",
			expiresAt: expiredAt,
		});
	}

	const results = await Promise.all([
		listActiveExternalAgentMcpCredentials(db, target),
		listActiveExternalAgentMcpCredentialsForSession(db, target),
	]);
	const expectedIds = ids.slice(1).reverse();
	for (const rows of results) {
		expect(rows.map((row) => row.id)).toEqual(expectedIds);
	}
});

const NOW = "2026-08-13T00:00:00.000Z";

describe("listReapableExternalAgentMcpCredentials", () => {
	it("returns expired and unfinished revoked rows, oldest-first, failures last", async () => {
		const { sqlite, db } = fixture();
		insert(sqlite, {
			id: "1",
			client: "expired-old",
			server: "srv-a",
			status: "active",
			expiresAt: "2026-08-10T00:00:00.000Z",
		});
		insert(sqlite, {
			id: "2",
			client: "expired-new",
			server: "srv-b",
			status: "active",
			expiresAt: "2026-08-12T00:00:00.000Z",
		});
		insert(sqlite, {
			id: "3",
			client: "still-valid",
			server: "srv-a",
			status: "active",
			expiresAt: "2026-08-20T00:00:00.000Z",
		});
		insert(sqlite, {
			id: "4",
			client: "revoked-unfinished",
			server: "srv-a",
			status: "revoked",
			expiresAt: "2026-08-01T00:00:00.000Z",
			revokedAt: "2026-08-02T00:00:00.000Z",
		});
		insert(sqlite, {
			id: "5",
			client: "revoked-cleaned",
			server: "srv-a",
			status: "revoked",
			expiresAt: "2026-08-01T00:00:00.000Z",
			revokedAt: "2026-08-02T00:00:00.000Z",
		});
		sqlite
			.prepare(
				"UPDATE external_agent_mcp_credentials SET provider_cleanup_at = ? WHERE id = '5'",
			)
			.run(NOW);
		insert(sqlite, {
			id: "6",
			client: "m2m-binding",
			server: "srv-a",
			status: "active",
			expiresAt: "2026-08-01T00:00:00.000Z",
		});
		sqlite
			.prepare(
				"INSERT INTO external_agent_principals VALUES ('m2m', 'org', '{}', 'aih_m2m', 'm2m-binding')",
			)
			.run();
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
		expect(reapable[2]).toEqual({
			clientRecordId: "expired-old",
			mcpServerId: "srv-a",
		});
	});

	it("shares the limit across servers so one backlog cannot hide another", async () => {
		const { sqlite, db } = fixture();
		// The dead server's rows are all older than the live server's.
		for (let i = 0; i < 8; i++)
			insert(sqlite, {
				id: `dead-${i}`,
				client: `dead-${i}`,
				server: "MS-dead",
				status: "revoked",
				expiresAt: `2026-07-0${i + 1}T00:00:00.000Z`,
				revokedAt: "2026-07-10T00:00:00.000Z",
			});
		for (let i = 0; i < 8; i++)
			insert(sqlite, {
				id: `live-${i}`,
				client: `live-${i}`,
				server: "RS-live",
				status: "active",
				expiresAt: `2026-08-0${i + 1}T00:00:00.000Z`,
			});
		insert(sqlite, {
			id: "small",
			client: "small",
			server: "RS-small",
			status: "active",
			expiresAt: "2026-08-09T00:00:00.000Z",
		});

		const reapable = await listReapableExternalAgentMcpCredentials(db, {
			expiredBefore: NOW,
			limit: 9,
		});

		const perServer = (server: string) =>
			reapable.filter((row) => row.mcpServerId === server).length;
		expect(reapable).toHaveLength(9);
		// RS-small needs 1 of its 3; the other two split the rest 4 and 4.
		expect(perServer("RS-small")).toBe(1);
		expect(perServer("RS-live")).toBe(4);
		expect(perServer("MS-dead")).toBe(4);
	});
});

describe("markExternalAgentMcpCredentialsReaped", () => {
	it("revokes exactly the named active rows and returns the count", async () => {
		const { sqlite, db } = fixture();
		insert(sqlite, {
			id: "1",
			client: "reap-a",
			server: "srv-a",
			status: "active",
			expiresAt: "2026-08-10T00:00:00.000Z",
		});
		insert(sqlite, {
			id: "2",
			client: "reap-b",
			server: "srv-a",
			status: "active",
			expiresAt: "2026-08-10T00:00:00.000Z",
		});
		insert(sqlite, {
			id: "3",
			client: "keep",
			server: "srv-a",
			status: "active",
			expiresAt: "2026-08-10T00:00:00.000Z",
		});

		const revoked = await markExternalAgentMcpCredentialsReaped(db, {
			clientRecordIds: ["reap-a", "reap-b"],
			revokedAt: NOW,
		});

		expect(revoked).toBe(2);
		const rows = sqlite
			.prepare(
				"SELECT client_record_id, status, revoked_at FROM external_agent_mcp_credentials ORDER BY client_record_id",
			)
			.all() as Array<{
			client_record_id: string;
			status: string;
			revoked_at: string | null;
		}>;
		expect(rows).toEqual([
			{ client_record_id: "keep", status: "active", revoked_at: null },
			{ client_record_id: "reap-a", status: "revoked", revoked_at: NOW },
			{ client_record_id: "reap-b", status: "revoked", revoked_at: NOW },
		]);
	});

	it("records cleanup without changing the original revocation timestamp", async () => {
		const { sqlite, db } = fixture();
		insert(sqlite, {
			id: "1",
			client: "already",
			server: "srv-a",
			status: "revoked",
			expiresAt: "2026-08-10T00:00:00.000Z",
			revokedAt: "2026-08-05T00:00:00.000Z",
		});
		const revoked = await markExternalAgentMcpCredentialsReaped(db, {
			clientRecordIds: ["already"],
			revokedAt: NOW,
		});
		expect(revoked).toBe(1);
		expect(
			sqlite
				.prepare(
					"SELECT revoked_at, provider_cleanup_at FROM external_agent_mcp_credentials",
				)
				.get(),
		).toMatchObject({
			revoked_at: "2026-08-05T00:00:00.000Z",
			provider_cleanup_at: NOW,
		});
		expect(
			await markExternalAgentMcpCredentialsReaped(db, {
				clientRecordIds: ["already"],
				revokedAt: NOW,
			}),
		).toBe(0);
	});
});

describe("listHeldExternalAgentSessionClients", () => {
	it("holds a client an unexpired active row names or whose session is issuing", async () => {
		const { sqlite, db } = fixture();
		sqlite.exec(`
			CREATE TABLE external_agent_mcp_issuance_leases (organization_id TEXT, principal_id TEXT, session_id TEXT, expires_at TEXT);
			INSERT INTO external_agent_mcp_issuance_leases VALUES
				('org', 'prin', 's-issuing', '2026-12-09T12:01:00.000Z'),
				('org', 'prin', 's-stale-lease', '2026-12-09T11:59:00.000Z'),
				('org-2', 'prin', 's-other-org', '2026-12-09T12:01:00.000Z');
		`);
		const now = "2026-12-09T12:00:00.000Z";
		insert(sqlite, {
			id: "1",
			client: "live",
			server: "srv",
			status: "active",
			expiresAt: "2026-12-10T00:00:00.000Z",
		});
		insert(sqlite, {
			id: "2",
			client: "expired",
			server: "srv",
			status: "active",
			expiresAt: "2026-12-09T11:00:00.000Z",
		});
		insert(sqlite, {
			id: "3",
			client: "revoked",
			server: "srv",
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
			now,
		});

		expect([...held].sort()).toEqual(["issuing", "live"]);
	});
});
