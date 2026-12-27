import type { WorkflowStep } from "cloudflare:workers";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { withLogArchive } from "../services/api-log-archive";

/** Workflow callbacks cross an RPC boundary that drops run()'s async context. */
export function withCoreStoreSteps(
	env: CloudflareEnv,
	step: WorkflowStep,
): WorkflowStep {
	const doStep = (...args: unknown[]) => {
		const callbackIndex = typeof args[1] === "function" ? 1 : 2;
		const callback = args[callbackIndex] as (
			...args: unknown[]
		) => Promise<unknown>;
		args[callbackIndex] = (...callbackArgs: unknown[]) =>
			withCoreStore(
				env,
				withLogArchive(env, () => callback(...callbackArgs)),
			);
		return Reflect.apply(step.do, step, args);
	};
	return new Proxy(step, {
		get(target, key) {
			if (key === "do") return doStep;
			const value = Reflect.get(target, key, target);
			// The step is a remote stub: `value.bind` would be a call to the engine.
			return typeof value === "function"
				? (...args: unknown[]) => Reflect.apply(value, target, args)
				: value;
		},
	});
}
