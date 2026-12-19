import { Code } from "@phosphor-icons/react";
import { useSuspenseQuery } from "@tanstack/react-query";
import type { CatalogAppDetail } from "@tedix/api-contract/schemas/catalog-apps";
import { useState } from "react";
import { AppLogo } from "@/components/app-logo";
import {
	AppStoreDetailNotFound,
	CatalogDetailFrame,
} from "@/components/app-store-detail-states";
import { CatalogHealthBadge } from "@/components/app-store-shared";
import { CatalogInstallButton } from "@/components/catalog-install-button";
import {
	CatalogAppFacts,
	CatalogAppOverview,
} from "@/components/catalog-app-overview";
import { CatalogToolList } from "@/components/catalog-tool-list";
import { Badge } from "@/components/kumo/badge";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { KumoTabs } from "@/components/kumo/tabs";
import { toast } from "@/components/kumo/toast";
import { copyText } from "@/hooks/use-copy-text";
import { catalogCategoryLabel } from "@/lib/catalog-search";
import { isLocalSession } from "@/lib/local-inference";
import { catalogAppDetailQueryOptions } from "@/lib/query-options/apps";

export function AppStoreDetailPage({ slug }: { slug: string }) {
	const { data: app } = useSuspenseQuery(catalogAppDetailQueryOptions(slug));
	if (!app) return <AppStoreDetailNotFound />;
	return <CatalogAppDetailContent key={app.id} app={app} />;
}

function CatalogAppDetailContent({ app }: { app: CatalogAppDetail }) {
	const [tab, setTab] = useState("overview");
	const tools = app.tools ?? [];
	const showTools = tools.length > 0 && tab === "tools";
	return (
		<CatalogDetailFrame
			leading={
				<AppLogo
					id={app.slug ?? app.id}
					logoUrl={app.logoUrl}
					domain={isLocalSession() ? null : app.website}
					name={app.name}
					size="lg"
					decorative
				/>
			}
			title={app.name}
			description={app.description}
			status={<CatalogHealthBadge status={app.healthStatus ?? null} />}
			meta={
				<>
					{app.developer ? (
						<li className="[overflow-wrap:anywhere]">by {app.developer}</li>
					) : null}
					{app.category ? (
						<li>
							<Badge variant="secondary">
								{catalogCategoryLabel(app.category)}
							</Badge>
						</li>
					) : null}
					{app.connectorType === "MCP" ? (
						<li>
							<Badge variant="outline" className="gap-1">
								<Code className="size-3" />
								MCP
							</Badge>
						</li>
					) : null}
					{app.hasInteractive ? (
						<li>
							<Badge variant="secondary">Interactive</Badge>
						</li>
					) : null}
					{app.hasWrites ? (
						<li>
							<Badge variant="secondary">Writes</Badge>
						</li>
					) : null}
					{app.hasFileSearch ? (
						<li>
							<Badge variant="secondary">File search</Badge>
						</li>
					) : null}
					{app.hasDeepResearch ? (
						<li>
							<Badge variant="secondary">Deep research</Badge>
						</li>
					) : null}
				</>
			}
			actions={
				<CatalogInstallButton
					appId={app.id}
					name={app.name}
					disabled={!app.installability.installable}
					reason={app.installability.reason}
				/>
			}
			menu={
				<DropdownMenuItem
					onClick={async () => {
						if (await copyText(window.location.href))
							toast.success("Link copied");
						else toast.warning("The clipboard is unavailable");
					}}
				>
					Copy link
				</DropdownMenuItem>
			}
			tabs={
				tools.length > 0 ? (
					<KumoTabs
						aria-label="App sections"
						variant="underline"
						value={showTools ? "tools" : "overview"}
						onValueChange={setTab}
						tabs={[
							{ value: "overview", label: "Overview" },
							{ value: "tools", label: "Tools" },
						]}
					/>
				) : null
			}
			summary={<CatalogAppFacts app={app} />}
		>
			{showTools ? (
				<PageSection>
					<SectionHeader>
						<SectionHeading>
							<SectionTitle>Tools</SectionTitle>
							<SectionDescription>
								Actions this app provides to your assistant.
							</SectionDescription>
						</SectionHeading>
					</SectionHeader>
					<CatalogToolList tools={tools} />
				</PageSection>
			) : (
				<CatalogAppOverview app={app} />
			)}
		</CatalogDetailFrame>
	);
}
