import { createFileRoute, redirect } from "@tanstack/react-router";

// The organization's status summary lives in Organization overview.
export const Route = createFileRoute("/_session/_tenant/admin/")({
	beforeLoad: () => {
		throw redirect({
			to: "/account/settings/$section",
			params: { section: "workspace" },
			replace: true,
		});
	},
});
