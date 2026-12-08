import { createFileRoute } from "@tanstack/react-router";
import { OsHome } from "@/components/os-home";

export const Route = createFileRoute("/_session/_tenant/")({
	component: OsHome,
});
