import { ConfiguredApp } from "@/components/configured-app";
import { defaultWorkApps, useWorkApps } from "@/lib/use-work-apps";
import "./feed-deck.css";

/**
 * The organization's Decisions or Activity app inside a Work tab. Both are
 * workspace apps an organization can change; without an installed one the
 * built-in app with its default settings is shown.
 */
export function WorkRoleApp({ role }: { role: "deck" | "feed" }) {
	const { apps, pending, failed, truncated, retry } = useWorkApps();
	return (
		<ConfiguredApp
			lookup={{
				installed: apps.find((app) => app.role === role),
				complete: !pending && !failed && !truncated,
				pending,
				retry,
			}}
			fallback={defaultWorkApps[role]}
			failureTitle={
				role === "deck" ? "Decisions unavailable" : "Updates unavailable"
			}
		/>
	);
}
