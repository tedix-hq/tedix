import { ConfiguredApp } from "@/components/configured-app";
import { defaultWorkApps } from "@/lib/use-work-apps";
import "./feed-deck.css";

/**
 * The organization's Decisions or Activity app inside a Work tab. Both are
 * workspace apps an organization can change; without an installed one the
 * built-in app with its default settings is shown.
 */
export function WorkRoleApp({ role }: { role: "deck" | "feed" }) {
	return (
		<ConfiguredApp
			select={(app) => app.role === role}
			fallback={defaultWorkApps[role]}
			failureTitle={
				role === "deck" ? "Decisions unavailable" : "Updates unavailable"
			}
		/>
	);
}
