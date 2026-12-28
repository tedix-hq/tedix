import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import setupTestPostgres from "../../../packages/db/src/test/postgres-global-setup";

export async function runtimeCorePostgres() {
	const stop = await setupTestPostgres();
	try {
		const fixture = await createMigratedPostgres();
		return {
			...fixture,
			env: { CORE_STORE: "postgres", CORE_DATABASE_URL: fixture.url },
			async [Symbol.asyncDispose]() {
				try {
					await fixture.close();
				} finally {
					await stop();
				}
			},
		};
	} catch (error) {
		await stop();
		throw error;
	}
}
