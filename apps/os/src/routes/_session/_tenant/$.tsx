import { createFileRoute } from "@tanstack/react-router";
import { OsRouteNotFound } from "@/components/os-route-boundaries";

/** An address that matches no page still opens inside the shell. */
export const Route = createFileRoute("/_session/_tenant/$")({
	component: OsRouteNotFound,
});
