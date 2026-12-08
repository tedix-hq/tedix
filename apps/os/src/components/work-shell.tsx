import { Outlet } from "@tanstack/react-router";
import { lazy, Suspense } from "react";

const WorkWebMcpTools = lazy(() =>
	import("@/components/work-webmcp-tools").then((module) => ({
		default: module.WorkWebMcpTools,
	})),
);

/** Every Work page: the Work tab page and the record pages it links to. */
export function WorkShell() {
	return (
		<div className="fd-work-shell flex min-h-0 flex-1 flex-col">
			<Suspense fallback={null}>
				<WorkWebMcpTools />
			</Suspense>
			<Outlet />
		</div>
	);
}
