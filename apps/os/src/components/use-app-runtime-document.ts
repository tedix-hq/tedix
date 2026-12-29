import type { AppRuntimeFiles } from "@tedix/api-contract/schemas/os-app-runtime";
import { useEffect, useMemo, useState } from "react";
import { standaloneAppRuntimeDocument } from "@/lib/app-runtime-document";

let build:
	| typeof import("@/lib/build-app-runtime-document").buildAppRuntimeDocument
	| undefined;

/**
 * An app's document, or null while the compiler loads. The compiler is large,
 * so only an app with modules to link waits for it, and only once.
 */
export function useAppRuntimeDocument(files: AppRuntimeFiles): string | null {
	const [ready, setReady] = useState(Boolean(build));
	const [failure, setFailure] = useState<{ error: unknown }>();
	const html = useMemo(
		() =>
			standaloneAppRuntimeDocument(files) ??
			(ready && build ? build(files) : null),
		[files, ready],
	);
	const waiting = html === null;
	useEffect(() => {
		if (!waiting) return;
		let current = true;
		import("@/lib/build-app-runtime-document").then(
			(module) => {
				build = module.buildAppRuntimeDocument;
				if (current) setReady(true);
			},
			(error: unknown) => {
				if (current) setFailure({ error });
			},
		);
		return () => {
			current = false;
		};
	}, [waiting]);
	if (failure) throw failure.error;
	return html;
}
