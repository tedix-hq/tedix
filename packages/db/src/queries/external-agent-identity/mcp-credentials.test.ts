import { createMigratedPostgres } from "../../test/test-postgres";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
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

async function fixture() {
	const { engine, db, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
 INSERT INTO organizations (id, name, slug) VALUES ('org', 'Example', 'example'), ('other-org', 'Other', 'other'), ('org-2','Third','third');
 INSERT INTO external_agent_principals (id, organization_id, key, display_name, credential_binding_type, credential_binding_id, created_by_type, created_by_id) VALUES
 ('prin','org','main','Example','api_key','key','user','user'),
 ('other-prin','other-org','other','Other','api_key','key','user','user'),
 ('third-prin','org-2','third','Third','api_key','key','user','user');
 INSERT INTO external_agent_sessions (id, organization_id, principal_id, external_session_key, harness, harness_version, model_provider, model_id, model_version, identity_source, started_at, last_seen_at)
 SELECT id, org, principal, id, 'codex', '1', 'openai', 'example', '1', 'explicit', '${NOW}', '${NOW}'
 FROM (VALUES ('sess','org','prin'), ('other-session','org','prin'), ('s-issuing','org','prin'), ('s-stale-lease','org','prin'), ('s-other-org','org-2','third-prin'), ('foreign-session','other-org','other-prin')) AS seed(id, org, principal);
 `);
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
		engine.query(
			`INSERT INTO external_agent_mcp_credentials
 (id, organization_id, principal_id, session_id, client_record_id, mcp_server_id, mcp_server_url, status, issued_at, expires_at, revoked_at)
 VALUES ($1, $2, $3, $4, $5, $6, 'https://x.mcp.tedix.dev/mcp', $7, $8, $9, $10)`,
			[
				row.id ?? row.client,
				row.organizationId ?? "org",
				row.organizationId === "other-org" ? "other-prin" : "prin",
				row.sessionId ??
					(row.organizationId === "other-org" ? "foreign-session" : "sess"),
				row.client,
				row.server ?? "srv-a",
				row.status ?? "active",
				row.issuedAt ?? "2026-01-01T00:00:00.000Z",
				row.expiresAt ?? "2026-08-20T00:00:00.000Z",
				row.revokedAt ?? (row.status === "revoked" ? NOW : null),
			],
		);
	return { engine, insert, db };
}

describe("active credential reads", () => {
	it("isolates active credentials by tenant and session newest-first", async () => {
		const { insert, db } = await fixture();
		await insert({
			client: "target-old",
			issuedAt: "2026-08-10T00:00:00.000Z",
		});
		await insert({
			client: "target-new",
			server: "srv-b",
			issuedAt: "2026-08-11T00:00:00.000Z",
		});
		await insert({ client: "other-tenant", organizationId: "other-org" });
		await insert({ client: "other-session", sessionId: "other-session" });
		await insert({
			client: "revoked-target",
			status: "revoked",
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

	it("bounds both reads newest-first while retaining expired credentials", async () => {
		const { insert, db } = await fixture();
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
			await insert({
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
		const { engine, insert, db } = await fixture();
		await insert({
			client: "expired-old",
			expiresAt: "2026-08-10T00:00:00.000Z",
		});
		await insert({
			client: "expired-new",
			server: "srv-b",
			expiresAt: "2026-08-12T00:00:00.000Z",
		});
		await insert({ client: "still-valid" });
		const revoked = {
			status: "revoked",
			expiresAt: "2026-08-01T00:00:00.000Z",
			revokedAt: "2026-08-02T00:00:00.000Z",
		};
		await insert({ client: "revoked-unfinished", ...revoked });
		await insert({ client: "revoked-cleaned", ...revoked });
		await engine.exec(
			`UPDATE external_agent_mcp_credentials SET provider_cleanup_at = '${NOW}' WHERE id = 'revoked-cleaned'`,
		);
		await insert({
			client: "m2m-binding",
			expiresAt: "2026-08-01T00:00:00.000Z",
		});
		await engine.exec(
			"INSERT INTO external_agent_principals (id, organization_id, key, display_name, credential_binding_type, credential_binding_id, created_by_type, created_by_id) VALUES ('m2m', 'org', 'm2m', 'M2M', 'aih_m2m', 'm2m-binding', 'user', 'user')",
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
		const { insert, db } = await fixture();
		// The dead server's rows are all older than the live server's.
		for (let i = 0; i < 8; i++) {
			await insert({
				client: `dead-${i}`,
				server: "MS-dead",
				status: "revoked",
				expiresAt: `2026-07-0${i + 1}T00:00:00.000Z`,
				revokedAt: "2026-07-10T00:00:00.000Z",
			});
			await insert({
				client: `live-${i}`,
				server: "RS-live",
				expiresAt: `2026-08-0${i + 1}T00:00:00.000Z`,
			});
		}
		await insert({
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
		const { engine, insert, db } = await fixture();
		await insert({ client: "reap" });
		await insert({ client: "keep" });
		await insert({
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
			(
				await engine.query(
					"SELECT client_record_id, status, revoked_at, provider_cleanup_at FROM external_agent_mcp_credentials ORDER BY client_record_id",
				)
			).rows,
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
		const { engine, insert, db } = await fixture();
		await engine.exec(`
			INSERT INTO external_agent_mcp_issuance_leases
   (id, organization_id, principal_id, session_id, expires_at, mcp_server_id, owner_token, created_at, updated_at)
   SELECT session, org, principal, session, expiry, 'srv-a', 'token', '${NOW}', '${NOW}'
   FROM (VALUES ('s-issuing','org','prin','2026-12-09T12:01:00.000Z'), ('s-stale-lease','org','prin','2026-12-09T11:59:00.000Z'), ('s-other-org','org-2','third-prin','2026-12-09T12:01:00.000Z')) AS seed(session, org, principal, expiry);
		`);
		await insert({ client: "live", expiresAt: "2026-12-10T00:00:00.000Z" });
		await insert({ client: "expired", expiresAt: "2026-12-09T11:00:00.000Z" });
		await insert({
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
