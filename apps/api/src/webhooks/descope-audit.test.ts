import { createHmac } from "node:crypto";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { Hono } from "hono";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { migratedCoreFixture } from "../../test/core-postgres";
import { handleDescopeAuditWebhook } from "./descope-audit";

const SECRET = "test-webhook-secret";
const app = new Hono<{ Bindings: CloudflareEnv }>().post(
	"/webhooks/descope/audit",
	handleDescopeAuditWebhook,
);

function sign(body: string, secret = SECRET) {
	return createHmac("sha256", secret).update(body).digest("base64");
}

function webhookRequest(
	body: string,
	signature = sign(body),
	contentLength?: string,
) {
	const headers = new Headers({ "x-descope-webhook-s256": signature });
	if (contentLength !== undefined) headers.set("content-length", contentLength);
	return new Request("http://localhost/webhooks/descope/audit", {
		method: "POST",
		body,
		headers,
	});
}

async function deliver(request: Request, env: Partial<CloudflareEnv> = {}) {
	return app.request(request, undefined, {
		ENVIRONMENT: "test",
		DESCOPE_WEBHOOK_SECRET: SECRET,
		...env,
	} as CloudflareEnv);
}

describe("Descope webhook request guards", () => {
	it("fails closed with no configured secret", async () => {
		const response = await deliver(webhookRequest("[]"), {
			DESCOPE_WEBHOOK_SECRET: undefined,
		});
		expect(response.status).toBe(500);
	});

	it.each([
		{ reason: "wrong key", body: "[]", signature: sign("[]", "other-secret") },
		{ reason: "changed raw body", body: "[]\n", signature: sign("[]") },
	])("rejects a signature for the $reason", async ({ body, signature }) => {
		expect((await deliver(webhookRequest(body, signature))).status).toBe(401);
	});

	it("rejects a declared oversize body before reading it", async () => {
		const request = webhookRequest("[]", undefined, String(1024 * 1024 + 1));
		const read = vi.spyOn(request, "text");
		expect((await deliver(request)).status).toBe(413);
		expect(read).not.toHaveBeenCalled();
	});

	it("enforces the byte limit even when Content-Length is below it", async () => {
		const body = "é".repeat(512 * 1024 + 1);
		expect((await deliver(webhookRequest(body, undefined, "10"))).status).toBe(
			413,
		);
	});
});

const auditEvent = (actorId: string) => ({
	action: "LoginSucceed",
	actorId,
	userId: actorId,
	occurred: 1780949905843,
	tenants: ["tenant-a"],
});

async function auditFixture() {
	const { engine, url } = await migratedCoreFixture();
	await engine.exec(
		`INSERT INTO organizations(id,name,slug,descope_tenant_id) VALUES ${[
			"a",
			"b",
		]
			.map(
				(suffix) =>
					`('org-${suffix}','${suffix}','${suffix}','tenant-${suffix}')`,
			)
			.join(",")}`,
	);
	const env = {
		ENVIRONMENT: "test",
		DESCOPE_WEBHOOK_SECRET: SECRET,
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
	} as unknown as CloudflareEnv;
	return {
		engine,
		send: (payload: unknown) =>
			withCoreStore(env, () =>
				deliver(webhookRequest(JSON.stringify(payload)), env),
			),
		rows: async () =>
			(
				await engine.query<Record<string, unknown>>(
					"SELECT * FROM audit_delivery_outbox ORDER BY actor_id",
				)
			).rows,
	};
}

describe("Descope webhook persistence", () => {
	it("routes to the first known tenant and skips events with no tenant", async () => {
		const { send, rows } = await auditFixture();
		const data = { nested: { value: 1780949905843 } };
		const response = await send([
			{
				...auditEvent("numeric"),
				data,
				tenants: ["missing", "tenant-b", "tenant-a"],
			},
			{ ...auditEvent("unmapped"), tenants: null },
		]);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ processed: 1, skipped: 1 });
		const persisted = await rows();
		expect(persisted).toEqual([
			expect.objectContaining({
				actor_id: "numeric",
				organization_id: "org-b",
				timestamp: new Date(1780949905843),
			}),
		]);
		expect(persisted[0]?.metadata).toMatchObject({ data });
	});

	it("rejects an invalid batch before persisting even its valid events", async () => {
		const { send, rows } = await auditFixture();
		const response = await send([
			auditEvent("valid"),
			{ ...auditEvent("invalid"), occurred: "1780949905843" },
		]);
		expect(response.status).toBe(400);
		expect(await rows()).toEqual([]);
	});

	it("retries a partially persisted batch without duplicating its first event", async () => {
		const { engine, send, rows } = await auditFixture();
		const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
		onTestFinished(() => {
			errorLog.mockRestore();
		});
		await engine.exec(`
			CREATE FUNCTION synthetic_failure() RETURNS trigger LANGUAGE plpgsql
			AS $$ BEGIN RAISE EXCEPTION 'private-ingestion-error-marker'; END $$;
			CREATE TRIGGER synthetic_failure BEFORE INSERT ON audit_delivery_outbox
			FOR EACH ROW WHEN (NEW.actor_id = 'middle')
			EXECUTE FUNCTION synthetic_failure();
		`);
		const payload = ["first", "middle", "third"].map(auditEvent);

		expect((await send(payload)).status).toBe(503);
		const output = errorLog.mock.calls.flat().map(String).join("\n");
		expect(output).toContain("descope_audit.ingestion_failed");
		expect(output).not.toContain("private-ingestion-error-marker");
		expect(output).not.toContain("middle");
		const partial = await rows();
		expect(partial).toEqual([expect.objectContaining({ actor_id: "first" })]);

		await engine.exec(
			"DROP TRIGGER synthetic_failure ON audit_delivery_outbox",
		);
		expect((await send(payload)).status).toBe(200);
		expect(await rows()).toEqual([
			partial[0],
			expect.objectContaining({ actor_id: "middle" }),
			expect.objectContaining({ actor_id: "third" }),
		]);
	});

	it("waits for persistence before acknowledging", async () => {
		const { engine, send, rows } = await auditFixture();
		// This session's table lock keeps the handler's insert waiting.
		await engine.exec("BEGIN");
		await engine.exec(
			"LOCK TABLE audit_delivery_outbox IN ACCESS EXCLUSIVE MODE",
		);
		let polling = true;
		const insertWaiting = async () => {
			while (polling) {
				const waiting = await engine.query(
					`SELECT 1 FROM pg_locks WHERE NOT granted
					 AND relation = 'audit_delivery_outbox'::regclass
					 AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
				);
				if (waiting.rows.length > 0) return;
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
		};

		const response = send([auditEvent("delayed")]);
		const acknowledged = response.then(() => "acknowledged");
		try {
			expect(
				await Promise.race([insertWaiting(), acknowledged]),
			).toBeUndefined();
			const later = new Promise((resolve) =>
				setTimeout(resolve, 50, "pending"),
			);
			expect(await Promise.race([acknowledged, later])).toBe("pending");
		} finally {
			polling = false;
			await engine.exec("COMMIT");
			await response;
		}
		expect((await response).status).toBe(200);
		expect(await rows()).toEqual([
			expect.objectContaining({ actor_id: "delayed" }),
		]);
	});

	it("fails delivery if tenant lookup fails", async () => {
		const { engine, send } = await auditFixture();
		await engine.exec(
			"ALTER TABLE organizations RENAME TO organizations_unavailable",
		);
		expect((await send([auditEvent("lookup")])).status).toBe(503);
	});
});
