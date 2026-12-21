import { beforeEach, expect, test, vi } from "vite-plus/test";

import {
	databaseSchemaDiagnosticResponse,
	databaseStorageAdminResponse,
} from "./database-inspection-admin";
import { errorResponse } from "./internal-admin-http";

beforeEach(() => {
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	return () => log.mockRestore();
});

function failingDatabaseEnv(error: unknown) {
	return {
		CMS_INTERNAL_AUTH_TOKEN: "internal-secret",
		DB_DO: {
			idFromName: () => "id",
			get: () => ({
				query: async () => {
					throw error;
				},
			}),
		},
	} as never;
}

test.each([
	["storage", databaseStorageAdminResponse, "cms_storage_query_failed"],
	[
		"schema-diagnostic",
		databaseSchemaDiagnosticResponse,
		"cms_schema_diagnostic_failed",
	],
] as const)(
	"%s reports database failures without exposing the stack",
	async (path, handler, code) => {
		const url = new URL(
			`https://tenant.cms.tedix.dev/_tedix/internal/database-runtime/${path}`,
		);
		const response = await handler({
			env: failingDatabaseEnv(new Error("SQLITE_BUSY")),
			request: new Request(url, {
				headers: { "X-Tedix-CMS-Internal-Auth": "internal-secret" },
			}),
			slug: "tenant",
			url,
		});
		expect(response?.status).toBe(502);
		expect(await response?.json()).toEqual({
			ok: false,
			success: false,
			code,
			error: "SQLITE_BUSY",
		});
	},
);

test("errorResponse truncates long messages and hides raw thrown values", async () => {
	const long = await errorResponse(
		502,
		"cms_probe_failed",
		new Error("x".repeat(500)),
	).json();
	expect((long as { error: string }).error).toHaveLength(200);
	const thrownString = await errorResponse(
		502,
		"cms_probe_failed",
		"private thrown value",
	).json();
	expect(thrownString).toMatchObject({ error: "cms_probe_failed" });
	expect(JSON.stringify(thrownString)).not.toContain("private thrown value");
});
