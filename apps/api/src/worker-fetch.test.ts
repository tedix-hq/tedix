import { beforeEach, expect, it, vi } from "vite-plus/test";
import { REQUIRED_CORE_MIGRATIONS } from "./core-schema-migrations.generated";

const { readAppliedPostgresMigrations } = vi.hoisted(() => ({
	readAppliedPostgresMigrations: vi.fn(),
}));

vi.mock("@tedix/db/core-store/scope", () => ({
	coreQueryDb: vi.fn(),
	withCoreStore: (_env: unknown, read: () => unknown) => read(),
}));

vi.mock("@tedix/db/queries/migration-inspection", () => ({
	readAppliedPostgresMigrations,
}));

beforeEach(() => {
	vi.resetModules();
	readAppliedPostgresMigrations.mockReset();
});

async function healthRequest() {
	const { serveFetch } = await import("./worker-fetch");
	return () =>
		serveFetch(
			new Request("https://api.example.test/health"),
			{ CORE_STORE: "postgres" } as CloudflareEnv,
			{ waitUntil: vi.fn() } as ExecutionContext,
		);
}

it.each([
	["schema_check_failed", new TypeError("query details"), "TypeError"],
	[
		"schema_check_unavailable",
		new Error("Connection terminated unexpectedly"),
		"Error",
	],
] as const)(
	"reports %s without caching the failure",
	async (code, cause, causeType) => {
		const health = await healthRequest();
		readAppliedPostgresMigrations
			.mockRejectedValueOnce(new Error("query details", { cause }))
			.mockResolvedValueOnce(REQUIRED_CORE_MIGRATIONS);
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const failed = await health();
			expect(failed.status).toBe(503);
			expect(await failed.json()).toMatchObject({ error: code });
			expect(log).toHaveBeenCalledWith({
				event: code,
				migration: REQUIRED_CORE_MIGRATIONS.at(-1),
				message: `${code}: ${REQUIRED_CORE_MIGRATIONS.at(-1)}`,
				exception: { type: "Error", cause: { type: causeType } },
			});
			expect((await health()).status).toBe(200);
			expect((await health()).status).toBe(200);
			expect(readAppliedPostgresMigrations).toHaveBeenCalledTimes(2);
		} finally {
			log.mockRestore();
		}
	},
);

it("keeps refusing requests when the migration ledger is missing", async () => {
	const health = await healthRequest();
	readAppliedPostgresMigrations.mockRejectedValueOnce(
		new Error("query details", {
			cause: Object.assign(new Error("relation does not exist"), {
				code: "42P01",
			}),
		}),
	);
	const failed = await health();
	expect(failed.status).toBe(503);
	expect(await failed.json()).toMatchObject({ error: "schema_behind" });
	expect((await health()).status).toBe(503);
	expect(readAppliedPostgresMigrations).toHaveBeenCalledOnce();
});
