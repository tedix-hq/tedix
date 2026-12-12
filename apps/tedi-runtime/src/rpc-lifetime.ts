import { exceptionTopology } from "@tedix/worker-kit/exception-topology";

/** Some bindings return plain values locally and disposable RPC objects in workerd. */
export function releaseOnExit(value: unknown): Disposable {
	return {
		[Symbol.dispose]() {
			try {
				// A string-keyed "dispose" lookup can manufacture a remote call.
				(value as Partial<Disposable> | null | undefined)?.[Symbol.dispose]?.();
			} catch (error) {
				console.warn("[isolate.rpc] failed to dispose RPC value", {
					exception: exceptionTopology(error),
				});
			}
		},
	};
}
