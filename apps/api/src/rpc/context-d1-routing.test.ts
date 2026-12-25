import { describe, expect, it, vi } from "vite-plus/test";
import { coreDb, withCoreStore } from "@tedix/db/core-store/scope";
import { getLogStores } from "@tedix/db/log-stores";
import { createContext } from "./context";
import type { BaseContext } from "./context";
import { os } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import "@orpc/openapi/extensions/route";
import { withD1ReadRouting } from "./d1-read-routing";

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
				CORE_DATABASE_URL: "postgres://localhost/unused",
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
			const { response } = await withCoreStore(context.env, () =>
				handler.handle(request, {
					prefix: "/rpc",
					context,
				}),
			);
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
		expect(withSession).not.toHaveBeenCalled();
	});
});
