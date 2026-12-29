import { useQuery } from "@tanstack/react-query";
import { useCanManageApps } from "@/lib/app-permissions";
import { catalogAppDetailQueryOptions } from "@/lib/query-options/apps";
import { useAddedCatalogApps } from "@/lib/use-added-catalog-apps";
import { AppGatewayMembership } from "./app-gateway-membership";
import {
	CatalogInstallButton,
	catalogSetupHint,
} from "./catalog-install-button";

export function catalogSuggestions(reply: string) {
	const slugs = new Set<string>();
	for (const match of reply.matchAll(
		/\]\(\/explore\/apps\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,159})\)/g,
	)) {
		if (match[1]) slugs.add(match[1]);
		if (slugs.size === 3) break;
	}
	return [...slugs];
}

export default function ChatCatalogApps({ reply }: { reply: string }) {
	return catalogSuggestions(reply).map((slug) => (
		<ChatCatalogApp key={slug} slug={slug} />
	));
}

function ChatCatalogApp({ slug }: { slug: string }) {
	const { data: app } = useQuery(catalogAppDetailQueryOptions(slug));
	const added = useAddedCatalogApps();
	const canManage = useCanManageApps();
	if (!app || app.slug !== slug) return null;
	const appId = added.byCatalogId.get(app.id);
	return (
		<section
			aria-label={app.name}
			className="my-3 space-y-2 rounded-xl border p-3 text-sm"
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<strong>{app.name}</strong>
				{appId ? (
					<span>Installed</span>
				) : app.installability.installable ? (
					<CatalogInstallButton
						appId={app.id}
						name={app.name}
						authTypes={app.authTypes}
						added={added}
					/>
				) : null}
			</div>
			<p>
				{!appId && !app.installability.installable
					? (app.installability.note ?? "This app is currently unavailable.")
					: catalogSetupHint(app.authTypes)}
			</p>
			{appId ? (
				<details>
					<summary className="cursor-pointer">
						Manage access for this organization
					</summary>
					<AppGatewayMembership appId={appId} canManage={canManage} />
				</details>
			) : null}
		</section>
	);
}
