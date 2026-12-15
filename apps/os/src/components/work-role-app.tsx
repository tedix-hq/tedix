import { ConfiguredApp } from "@/components/configured-app";
import { WorkAppearance } from "@/components/work-appearance";
import { defaultWorkApps, useWorkApps } from "@/lib/use-work-apps";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import "./feed-deck.css";

/**
 * The organization's Decisions or Activity app inside a Work tab. Both are
 * workspace apps an organization can change; without an installed one the
 * built-in app with its default settings is shown.
 */
export function WorkRoleApp({ role }: { role: "deck" | "feed" }) {
	const { apps, pending, failed, truncated, retry } = useWorkApps();
	const installed = apps.find((app) => app.role === role);
	const complete = !pending && !failed && !truncated;
	const fallback = defaultWorkApps[role];
	const permissions = useOsOperationalContext().data?.authority.permissions;
	const canCustomize =
		permissions?.includes("settings:manage") ||
		(permissions?.includes("os:admin") && permissions.includes("os:author"));
	return (
		<>
			{canCustomize &&
				(installed
					? installed.manifest.entry === fallback.entry
					: complete) && (
					<div className="flex justify-end">
						<WorkAppearance key={role} role={role} installed={installed} />
					</div>
				)}
			<ConfiguredApp
				lookup={{ installed, complete, pending, retry }}
				fallback={fallback}
				failureTitle={
					role === "deck" ? "Decisions unavailable" : "Updates unavailable"
				}
			/>
		</>
	);
}
