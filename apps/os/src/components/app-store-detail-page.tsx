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
import { CatalogAppOverview } from "@/components/catalog-app-overview";
import { CatalogToolList } from "@/components/catalog-tool-list";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { OsRouterLink } from "@/components/kumo/link-provider";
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
import { useAddedCatalogApps } from "@/lib/use-added-catalog-apps";

export function AppStoreDetailPage({ slug }: { slug: string }) {
	const { data: app } = useSuspenseQuery(catalogAppDetailQueryOptions(slug));
	if (!app) return <AppStoreDetailNotFound />;
	return <CatalogAppDetailContent key={app.id} app={app} />;
}

function CatalogAppDetailContent({ app }: { app: CatalogAppDetail }) {
	const [tab, setTab] = useState("overview");
	const { installable } = app.installability;
	const added = useAddedCatalogApps();
	const isAdded = added.byCatalogId.has(app.id);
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
			status={
				isAdded ? (
					<Badge variant="success">Added</Badge>
				) : !installable ? (
					<Badge variant="outline">Not available yet</Badge>
				) : app.healthStatus && app.healthStatus !== "unknown" ? (
					<CatalogHealthBadge status={app.healthStatus} />
				) : null
			}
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
				installable || isAdded ? (
					<CatalogInstallButton
						appId={app.id}
						name={app.name}
						authTypes={app.authTypes}
						added={added}
					/>
				) : null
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
		>
			{installable || isAdded ? null : (
				<Alert
					action={
						<Button
							size="sm"
							variant="outline"
							render={<OsRouterLink to="/explore/apps" />}
						>
							See apps you can add
						</Button>
					}
				>
					<AlertTitle>{`You can't add ${app.name} yet`}</AlertTitle>
					<AlertDescription>
						{app.installability.note ??
							"Tedix lists this app but can't connect to it so far."}
					</AlertDescription>
				</Alert>
			)}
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
