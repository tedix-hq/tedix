import { env } from "cloudflare:workers";
import {
	cmsQueryDb,
	withCmsCoreStore,
	type CmsCoreStoreEnv,
} from "./core-store";

export const testCoreStore = {
	CORE_STORE: "postgres",
	CORE_DATABASE_URL: (env as unknown as { CORE_DATABASE_URL: string })
		.CORE_DATABASE_URL,
};

export function withTestCoreStore<T>(
	run: (db: ReturnType<typeof cmsQueryDb>) => T | Promise<T>,
): Promise<T> {
	const scopeEnv = { ...env, ...testCoreStore } as unknown as CmsCoreStoreEnv;
	return withCmsCoreStore(scopeEnv, () => run(cmsQueryDb(scopeEnv)));
}
