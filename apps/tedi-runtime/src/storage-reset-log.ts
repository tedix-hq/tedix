import { AsyncLocalStorage } from "node:async_hooks";
import { Agent } from "agents";

const STORAGE_RESET = /storage caused object to be reset/i;

export function isDurableObjectStorageResetError(error: unknown): boolean {
	try {
		return STORAGE_RESET.test(
			error instanceof Error ? error.message : String(error),
		);
	} catch {
		return false;
	}
}

type ObjectIdentity = { tediId?: string; slug?: string; facetName?: string };

/** Read identity without failing: after a reset even state reads can throw. */
function read<T>(value: () => T): T | undefined {
	try {
		return value() ?? undefined;
	} catch {
		return undefined;
	}
}

function logStorageReset(
	doClass: string,
	entry: string,
	instance: object,
	identity: ObjectIdentity,
	error: unknown,
): void {
	const message = read(() => (error as Error).message) ?? "";
	console.error({
		component: "tedi-runtime",
		event: "tedi.runtime.storage_reset",
		doClass,
		entry,
		// `ctx` is protected on Agent subclasses.
		objectId: read(() =>
			(instance as { ctx: DurableObjectState }).ctx.id.toString(),
		),
		...identity,
		reference: /reference = ([a-z0-9]{1,64})/i.exec(message)?.[1],
	});
}

const entered = new AsyncLocalStorage<true>();

/**
 * Name the object and the method that received a Cloudflare storage reset.
 * The platform error carries only a reference, so wrap each entry point the
 * runtime defines, plus `fetch` and `alarm`; only the outermost call logs.
 */
export function logStorageResetsAtEntries<T extends object>(
	target: abstract new (...args: never[]) => T,
	doClass: string,
	identity: (instance: T) => ObjectIdentity,
): void {
	const names = new Set(["fetch", "alarm"]);
	for (
		let proto = target.prototype as object;
		proto && proto !== Agent.prototype;
		proto = Object.getPrototypeOf(proto)
	) {
		for (const name of Object.getOwnPropertyNames(proto)) {
			const descriptor = Object.getOwnPropertyDescriptor(proto, name);
			// SDK hooks and queue callbacks run inside another entry.
			if (
				name !== "constructor" &&
				!/^on[A-Z]/.test(name) &&
				typeof descriptor?.value === "function"
			)
				names.add(name);
		}
	}
	for (const name of names) {
		const original = (target.prototype as Record<string, unknown>)[name];
		if (typeof original !== "function") continue;
		const report = (instance: T, error: unknown) => {
			if (isDurableObjectStorageResetError(error))
				logStorageReset(
					doClass,
					name,
					instance,
					read(() => identity(instance)) ?? {},
					error,
				);
		};
		Object.defineProperty(target.prototype, name, {
			configurable: true,
			writable: true,
			value: function (this: T, ...args: unknown[]) {
				if (entered.getStore()) return original.apply(this, args);
				return entered.run(true, () => {
					try {
						const result = original.apply(this, args);
						if (
							result &&
							typeof (result as Promise<unknown>).then === "function"
						)
							return (result as Promise<unknown>).then(undefined, (error) => {
								report(this, error);
								throw error;
							});
						return result;
					} catch (error) {
						report(this, error);
						throw error;
					}
				});
			},
		});
	}
}
