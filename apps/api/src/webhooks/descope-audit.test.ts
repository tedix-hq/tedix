import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import "@tedix/db/client";
import {
	auditDeliveryOutbox,
	auditEvents,
} from "@tedix/db/schema/audit-events";
import { organizations } from "@tedix/db/schema/organizations";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { Hono } from "hono";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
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

function auditFixture() {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	sqlite.exec(schemaDdl(organizations, auditEvents, auditDeliveryOutbox));
	const insertOrg = sqlite.prepare(
		"INSERT INTO organizations(id,name,slug,descope_tenant_id) VALUES(?,?,?,?)",
	);
	for (const suffix of ["a", "b"]) {
		insertOrg.run(`org-${suffix}`, suffix, suffix, `tenant-${suffix}`);
	}
	const binding = createD1Facade(sqlite);
	return {
		sqlite,
		binding,
		send: (payload: unknown) =>
			deliver(webhookRequest(JSON.stringify(payload)), { DB: binding }),
		rows: () =>
			sqlite
				.prepare("SELECT * FROM audit_delivery_outbox ORDER BY actor_id")
				.all(),
	};
}

describe("Descope webhook persistence", () => {
	it("routes to the first known tenant and skips events with no tenant", async () => {
		const { send, rows } = auditFixture();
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
		const persisted = rows();
		expect(persisted).toEqual([
			expect.objectContaining({
				actor_id: "numeric",
				organization_id: "org-b",
				timestamp: 1780949905,
			}),
		]);
		expect(JSON.parse(String(persisted[0]?.metadata))).toMatchObject({ data });
	});

	it("rejects an invalid batch before persisting even its valid events", async () => {
		const { send, rows } = auditFixture();
		const response = await send([
			auditEvent("valid"),
			{ ...auditEvent("invalid"), occurred: "1780949905843" },
		]);
		expect(response.status).toBe(400);
		expect(rows()).toEqual([]);
	});

	it("retries a partially persisted batch without duplicating its first event", async () => {
		const { sqlite, send, rows } = auditFixture();
		const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
		onTestFinished(() => {
			errorLog.mockRestore();
		});
		sqlite.exec(`
			CREATE TRIGGER synthetic_failure BEFORE INSERT ON audit_delivery_outbox
			WHEN NEW.actor_id = 'middle'
			BEGIN SELECT RAISE(ABORT, 'private-ingestion-error-marker'); END;
		`);
		const payload = ["first", "middle", "third"].map(auditEvent);

		expect((await send(payload)).status).toBe(503);
		const output = errorLog.mock.calls.flat().map(String).join("\n");
		expect(output).toContain("descope_audit.ingestion_failed");
		expect(output).not.toContain("private-ingestion-error-marker");
		expect(output).not.toContain("middle");
		const partial = rows();
		expect(partial).toEqual([expect.objectContaining({ actor_id: "first" })]);

		sqlite.exec("DROP TRIGGER synthetic_failure");
		expect((await send(payload)).status).toBe(200);
		expect(rows()).toEqual([
			partial[0],
			expect.objectContaining({ actor_id: "middle" }),
			expect.objectContaining({ actor_id: "third" }),
		]);
	});

	it("waits for persistence before acknowledging", async () => {
		const { binding, send, rows } = auditFixture();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const prepare = binding.prepare.bind(binding);
		vi.spyOn(binding, "prepare").mockImplementation((sql) => {
			const statement = prepare(sql);
			const run = statement.run.bind(statement);
			statement.run = async () => {
				entered.resolve();
				await release.promise;
				return run();
			};
			return statement;
		});

		const response = send([auditEvent("delayed")]);
		const acknowledged = response.then(() => "acknowledged");
		try {
			expect(
				await Promise.race([entered.promise, acknowledged]),
			).toBeUndefined();
			const nextTurn = new Promise((resolve) =>
				setTimeout(resolve, 0, "pending"),
			);
			expect(await Promise.race([acknowledged, nextTurn])).toBe("pending");
		} finally {
			release.resolve();
			await response;
		}
		expect((await response).status).toBe(200);
		expect(rows()).toEqual([expect.objectContaining({ actor_id: "delayed" })]);
	});

	it("fails delivery if tenant lookup fails", async () => {
		const { sqlite, send } = auditFixture();
		sqlite.exec("DROP TABLE organizations");
		expect((await send([auditEvent("lookup")])).status).toBe(503);
	});
});
