import type { DbQueryClient } from "@tedix/db/query-client";
import type { WorkflowStep } from "cloudflare:workers";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import {
	coreDb,
	scopedCoreQueryDb,
	trackCoreStoreWork,
	withCoreStore,
} from "@tedix/db/core-store/scope";

export interface CmsCoreStoreEnv extends Omit<CoreStoreEnv, "DB"> {
	PLATFORM_DB: D1Database;
}

export function cmsDb(env: CmsCoreStoreEnv) {
	cmsQueryDb(env);
	return coreDb({ ...env, DB: env.PLATFORM_DB });
}

export function cmsQueryDb(_env: CmsCoreStoreEnv) {
	const db = scopedCoreQueryDb();
	if (!db) throw new Error("CMS runtime requires a CORE_STORE=postgres scope");
	return db;
}

export function withCmsCoreStore<T>(
	env: CmsCoreStoreEnv,
	run: () => T | Promise<T>,
	schedule?: (promise: Promise<unknown>) => void,
	graceMs?: number,
	label?: string,
): Promise<T> {
	return withCoreStore(
		{ ...env, DB: env.PLATFORM_DB },
		run,
		schedule,
		graceMs,
		label,
	);
}

export function withFreshCmsCoreStore<T>(
	env: CmsCoreStoreEnv,
	run: () => T | Promise<T>,
	schedule?: (promise: Promise<unknown>) => void,
): Promise<T> {
	return withCoreStore(
		{ ...env, DB: env.PLATFORM_DB },
		run,
		schedule,
		0,
		undefined,
		true,
	);
}

export type WithCmsQueryDb = <T>(
	run: (db: DbQueryClient) => Promise<T>,
) => Promise<T>;

/** Timers and stream callbacks can inherit the async context of a closed pool. */
export function freshCmsQueryDb(env: CmsCoreStoreEnv): WithCmsQueryDb {
	return (run) => withFreshCmsCoreStore(env, () => run(cmsQueryDb(env)));
}

export function cmsWaitUntil(ctx: {
	waitUntil(promise: Promise<unknown>): void;
}): (promise: Promise<unknown>) => void {
	return (promise) => {
		trackCoreStoreWork(promise);
		ctx.waitUntil(promise);
	};
}

export function trackedCmsContext<
	C extends { waitUntil(promise: Promise<unknown>): void },
>(ctx: C): C {
	const waitUntil = cmsWaitUntil(ctx);
	return new Proxy(ctx, {
		get(target, key) {
			if (key === "waitUntil") return waitUntil;
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** Workflow callbacks cross an RPC boundary that drops run()'s async context. */
export function withCmsCoreStoreSteps(
	env: CmsCoreStoreEnv,
	step: WorkflowStep,
): WorkflowStep {
	const doStep = (...args: unknown[]) => {
		const callbackIndex = typeof args[1] === "function" ? 1 : 2;
		const callback = args[callbackIndex] as (
			...args: unknown[]
		) => Promise<unknown>;
		args[callbackIndex] = (...callbackArgs: unknown[]) =>
			withCmsCoreStore(env, () => callback(...callbackArgs));
		return Reflect.apply(step.do, step, args);
	};
	return new Proxy(step, {
		get(target, key) {
			if (key === "do") return doStep;
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
