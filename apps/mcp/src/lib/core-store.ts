import {
	coreConnectionString,
	type CoreStoreEnv,
} from "@tedix/db/core-store/client";

/** True when the core store binding this Worker needs is present. */
export function coreStoreReady(env: CoreStoreEnv): boolean {
	return Boolean(coreConnectionString(env));
}
