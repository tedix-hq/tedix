import { expect, it, vi } from "vite-plus/test";
import { coreDb, withCoreStore } from "@tedix/db/core-store/scope";
import { getLogStores } from "@tedix/db/log-stores";
import { createContext } from "./context";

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
