import { DurableObject } from "cloudflare:workers";
import type { WorkspaceEnv } from "./env";

type ObjectClass<T> = new (ctx: DurableObjectState, env: WorkspaceEnv) => T;

/** Every public method of `T`: what other Workers, alarms and sockets call. */
export type ObjectMethods<T> = Record<
	{
		[K in keyof T]-?: T[K] extends (...args: never[]) => unknown ? K : never;
	}[Exclude<keyof T, keyof Rpc.DurableObjectBranded>],
	true
>;

/**
 * A Durable Object class whose code runs when its first object is made, not
 * when the Worker starts. The runtime calls a method only if the exported class
 * has it, so `methods` names each one; the type refuses a missing or extra name.
 */
export function deferredObject<T extends object>(
	load: () => Promise<ObjectClass<T>>,
	methods: ObjectMethods<T>,
): ObjectClass<T & Rpc.DurableObjectBranded> {
	let loaded: ObjectClass<T> | undefined;
	class DeferredObject extends DurableObject<WorkspaceEnv> {
		object!: T;

		constructor(ctx: DurableObjectState, env: WorkspaceEnv) {
			super(ctx, env);
			if (loaded) {
				this.object = new loaded(ctx, env);
				return;
			}
			// No request, alarm or socket message arrives before the object exists.
			void ctx.blockConcurrencyWhile(async () => {
				loaded = await load();
				this.object = new loaded(ctx, env);
			});
		}
	}
	for (const name of Object.keys(methods) as (keyof T)[])
		Object.defineProperty(DeferredObject.prototype, name, {
			value(this: DeferredObject, ...args: unknown[]) {
				return (this.object[name] as (...args: unknown[]) => unknown)(...args);
			},
		});
	return DeferredObject as unknown as ObjectClass<T & Rpc.DurableObjectBranded>;
}
