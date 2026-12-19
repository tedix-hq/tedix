import { expect, it, vi } from "vite-plus/test";
import { REQUIRED_CORE_MIGRATIONS } from "./core-schema-migrations.generated";
import { serveFetch } from "./worker-fetch";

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

it("retries a failed schema read on the next health request and logs its exception shape", async () => {
	readAppliedPostgresMigrations
		.mockRejectedValueOnce(
			new Error("query details", {
				cause: new TypeError("connection details"),
			}),
		)
		.mockResolvedValueOnce(REQUIRED_CORE_MIGRATIONS);
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	const health = () =>
		serveFetch(
			new Request("https://api.example.test/health"),
			{ CORE_STORE: "postgres" } as CloudflareEnv,
			{ waitUntil: vi.fn() } as ExecutionContext,
		);

	try {
		const failed = await health();
		expect(failed.status).toBe(503);
		expect(await failed.json()).toMatchObject({ error: "schema_check_failed" });
		expect(log).toHaveBeenCalledWith({
			event: "schema_check_failed",
			migration: REQUIRED_CORE_MIGRATIONS.at(-1),
			message: `schema_check_failed: ${REQUIRED_CORE_MIGRATIONS.at(-1)}`,
			exception: { type: "Error", cause: { type: "TypeError" } },
		});

		expect((await health()).status).toBe(200);
		expect((await health()).status).toBe(200);
		expect(readAppliedPostgresMigrations).toHaveBeenCalledTimes(2);
	} finally {
		log.mockRestore();
	}
});
