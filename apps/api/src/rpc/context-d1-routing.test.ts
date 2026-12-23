import { beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { loadD1ClientFactory } from "@tedix/db/d1-client-factory";
import { coreDb, withCoreStore } from "@tedix/db/core-store/scope";
import { getLogStores } from "@tedix/db/log-stores";
import { createContext, d1SessionConstraintFor } from "./context";
import type { BaseContext } from "./context";
import { os } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import "@orpc/openapi/extensions/route";
import { withD1ReadRouting } from "./d1-read-routing";

// The API's withCoreStore loads the D1 client before any D1 request work.
beforeAll(() => loadD1ClientFactory());

const at = (path: string) =>
	new Request(`https://api.internal${path}`, { method: "POST" });

it("keeps archive reads available alongside the request's registered logs partitions", async () => {
	const list = vi.fn(async () => ({ objects: [], truncated: false }));
	const env = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: "postgres://localhost/unused",
		LOGS_DB: {},
		TEDI_R2_BUCKET: { list },
	} as unknown as CloudflareEnv;
	await withCoreStore(env, async () => {
		const writer = getLogStores(coreDb(env))!.logs;
		const context = createContext(at("/rpc/audit/search"), env);
		const archive = getLogStores(context.db)!.archives![0]!;
		await archive.readPage({
			ownerId: "org-example",
			table: "audit_events",
			order: "desc",
			limit: 1,
		});
		expect(list).toHaveBeenCalledWith({
			prefix: "pg-archive/v1/audit_events/org-example/",
			cursor: undefined,
		});
		expect(getLogStores(context.db)!.logs).toBe(writer);
	});
});

describe("d1SessionConstraintFor", () => {
	it.each(["GET", "HEAD", "POST", "DELETE"] as const)(
		"routes POST RPC transport using the %s contract before database access",
		async (method) => {
			const withSession = vi.fn(() => ({ getBookmark: () => "after-query" }));
			const request = new Request("https://api.internal/rpc/run", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ json: {} }),
			});
			const context = createContext(request, {
				DB: { withSession },
			} as unknown as CloudflareEnv);
			const procedure = os
				.$context<BaseContext>()
				.route({ method })
				.handler(({ context }) => {
					void context.db;
					return "ok";
				});
			const handler = new RPCHandler(
				{ run: procedure },
				{ clientInterceptors: [withD1ReadRouting] },
			);
			const result = await handler.handle(request, { prefix: "/rpc", context });
			expect(result.response?.status).toBe(200);
			expect(withSession).toHaveBeenCalledExactlyOnceWith(
				method === "GET" || method === "HEAD"
					? "first-unconstrained"
					: "first-primary",
			);
		},
	);
	it("lets the named POST reads start on a replica", () => {
		for (const path of [
			"/rpc/externalAgentIdentity/resolveSessionAuth",
			"/rpc/osTenant/resolve",
			"/v1/external-agents/internal/session-auth",
			"/v1/os-tenant/resolve",
		]) {
			expect(d1SessionConstraintFor(at(path))).toBe("first-unconstrained");
		}
		expect(
			d1SessionConstraintFor(at("/rpc/organizations/verifyMultiOrgMcpGrant")),
		).toBe("first-unconstrained");
		expect(d1SessionConstraintFor(at("/rpc/apps/getBySlugsWithTools"))).toBe(
			"first-unconstrained",
		);
		expect(d1SessionConstraintFor(at("/rpc/skills/listSummariesByApps"))).toBe(
			"first-unconstrained",
		);
	});

	it("keeps every other request on the primary", () => {
		expect(d1SessionConstraintFor(at("/rpc/workItems/claim"))).toBe(
			"first-primary",
		);
		expect(
			d1SessionConstraintFor(at("/rpc/organizations/verifyMultiOrgMcpGrant/x")),
		).toBe("first-primary");
		expect(d1SessionConstraintFor(at("/v1/apps"))).toBe("first-primary");
	});
});

describe("CORE_WRITE_FREEZE", () => {
	it("refuses writes before database access and keeps reads working", async () => {
		const withSession = vi.fn(() => ({ getBookmark: () => "after-query" }));
		const call = async (method: "GET" | "POST") => {
			const request = new Request("https://api.internal/rpc/run", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ json: {} }),
			});
			const context = createContext(request, {
				DB: { withSession },
				CORE_WRITE_FREEZE: "1",
			} as unknown as CloudflareEnv);
			const procedure = os
				.$context<BaseContext>()
				.route({ method })
				.handler(({ context }) => {
					void context.db;
					return "ok";
				});
			const handler = new RPCHandler(
				{ run: procedure },
				{ clientInterceptors: [withD1ReadRouting] },
			);
			const { response } = await handler.handle(request, {
				prefix: "/rpc",
				context,
			});
			return { status: response?.status, body: await response?.json() };
		};

		const write = await call("POST");
		expect(write.status).toBe(503);
		expect(write.body.json).toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			message: expect.stringContaining("Writes are paused for maintenance"),
		});
		expect(withSession).not.toHaveBeenCalled();

		const read = await call("GET");
		expect(read.status).toBe(200);
		expect(withSession).toHaveBeenCalledExactlyOnceWith("first-unconstrained");
	});
});
