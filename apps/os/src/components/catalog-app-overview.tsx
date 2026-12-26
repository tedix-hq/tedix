import { ArrowSquareOut, Globe, Shield } from "@phosphor-icons/react";
import type { CatalogAppDetail } from "@tedix/api-contract/schemas/catalog-apps";
import { CatalogQualityPanel } from "@/components/catalog-quality-panel";
import { Button } from "@/components/kumo/button";
import { Card } from "@/components/kumo/card";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Link as KumoLink } from "@/components/kumo/link";
import {
	Collection,
	PageSection,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { DetailFact, DetailFacts } from "@/components/kumo/page-shell";
import { Text } from "@/components/kumo/text";
import { catalogSourceLabel } from "@/lib/catalog-search";
import { formatPercentPoints } from "@/lib/format";

export function CatalogAppOverview({ app }: { app: CatalogAppDetail }) {
	return (
		<>
			{app.seoDescription ? (
				<CatalogAboutSection content={app.seoDescription} />
			) : null}
			{app.screenshotUrl ? (
				<PageSection>
					<SectionHeader>
						<SectionHeading>
							<SectionTitle>Preview</SectionTitle>
						</SectionHeading>
					</SectionHeader>
					<img
						src={app.screenshotUrl}
						alt={`${app.name} screenshot`}
						className="w-full rounded-lg border border-kumo-line"
						loading="lazy"
					/>
				</PageSection>
			) : null}
			<CatalogAppLinks app={app} />
			<CatalogQualityPanel catalogAppId={app.id} />
			<Collapsible>
				<CollapsibleDefaultTrigger>Technical details</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<CatalogAppFacts app={app} />
				</CollapsibleDefaultContent>
			</Collapsible>
		</>
	);
}

function CatalogAboutSection({ content }: { content: string }) {
	return (
		<PageSection aria-labelledby="catalog-about-heading">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="catalog-about-heading">About</SectionTitle>
				</SectionHeading>
			</SectionHeader>
			<Text
				as="p"
				role="body"
				className="m-0 max-w-3xl whitespace-pre-wrap leading-relaxed [overflow-wrap:anywhere]"
			>
				{content}
			</Text>
		</PageSection>
	);
}

function CatalogAppFacts({ app }: { app: CatalogAppDetail }) {
	return (
		<DetailFacts>
			<DetailFact label="Status">{app.status ?? "—"}</DetailFact>
			<DetailFact label="Installability">
				{app.installability.installable
					? "Installable"
					: app.installability.reason}
			</DetailFact>
			<DetailFact label="Connector">{app.connectorType ?? "—"}</DetailFact>
			<DetailFact label="Developer type">{app.developerType ?? "—"}</DetailFact>
			{app.mcpToolCount != null ? (
				<DetailFact label="Tools">{String(app.mcpToolCount)}</DetailFact>
			) : null}
			{app.mcpResourceCount != null ? (
				<DetailFact label="Resources">
					{String(app.mcpResourceCount)}
				</DetailFact>
			) : null}
			{app.healthUptimePercent != null ? (
				<DetailFact label="Uptime (30d)">
					{formatPercentPoints(app.healthUptimePercent)}
				</DetailFact>
			) : null}
			{app.healthConnectTimeMs != null ? (
				<DetailFact label="Connect time">{`${app.healthConnectTimeMs}ms`}</DetailFact>
			) : null}
			{app.mcpServerName ? (
				<DetailFact label="Server">{app.mcpServerName}</DetailFact>
			) : null}
			{app.mcpServerVersion ? (
				<DetailFact label="Version">{app.mcpServerVersion}</DetailFact>
			) : null}
			{app.baseUrl ? (
				<DetailFact label="MCP endpoint">
					<code className="[overflow-wrap:anywhere]">{app.baseUrl}</code>
				</DetailFact>
			) : null}
		</DetailFacts>
	);
}

function CatalogAppLinks({ app }: { app: CatalogAppDetail }) {
	const listings = app.storeListings ?? [];
	const variants = app.variants ?? [];
	const hasLinks = Boolean(
		app.website || app.privacyPolicy || app.termsOfService,
	);
	if (!listings.length && !variants.length && !hasLinks) return null;
	return (
		<Card
			size="sm"
			aria-label="Catalog listings and links"
			className="gap-0 overflow-hidden p-0"
		>
			{listings.length ? (
				<section
					aria-labelledby="store-listings-heading"
					className="border-kumo-line border-t p-4 first:border-t-0"
				>
					<Text
						as="h2"
						id="store-listings-heading"
						role="section"
						weight="semibold"
						className="m-0 mb-3 flex items-center gap-2"
					>
						<Globe className="size-4" />
						Store listings ({listings.length})
					</Text>
					<Collection appearance="inline" aria-label="Store listings">
						{listings.map((listing) => (
							<li
								key={listing.id}
								className="flex min-w-0 items-center justify-between gap-2 py-2 first:pt-0 last:pb-0"
							>
								<div className="min-w-0">
									<Text as="p" role="body" weight="medium">
										{catalogSourceLabel(listing.source)}
									</Text>
									{listing.regions?.length ? (
										<Text
											as="p"
											role="label"
											tone="secondary"
											className="[overflow-wrap:anywhere]"
										>
											{listing.regions.join(", ")}
										</Text>
									) : null}
								</div>
								{listing.storeUrl ? (
									<Button
										variant="ghost"
										size="sm"
										aria-label={`Open ${catalogSourceLabel(listing.source)} store listing`}
										render={
											<a
												href={listing.storeUrl}
												target="_blank"
												rel="noopener noreferrer"
											/>
										}
									>
										<ArrowSquareOut className="size-3" />
									</Button>
								) : null}
							</li>
						))}
					</Collection>
				</section>
			) : null}
			{variants.length ? (
				<section
					aria-labelledby="app-variants-heading"
					className="border-kumo-line border-t p-4 first:border-t-0"
				>
					<Text
						as="h2"
						id="app-variants-heading"
						role="section"
						weight="semibold"
						className="m-0 mb-3"
					>
						Also available as
					</Text>
					<Collection appearance="inline" aria-label="Same-vendor variants">
						{variants.map((variant) => (
							<li
								key={variant.id}
								className="flex min-w-0 items-center justify-between gap-2 py-2 first:pt-0 last:pb-0"
							>
								<KumoLink
									href={`/explore/apps/${variant.slug ?? variant.id}`}
									className="min-w-0 [overflow-wrap:anywhere]"
								>
									{variant.name}
									{variant.source ? (
										<span> · {catalogSourceLabel(variant.source)}</span>
									) : null}
								</KumoLink>
								<Text as="span" role="label" tone="secondary">
									{variantSummary(variant)}
								</Text>
							</li>
						))}
					</Collection>
				</section>
			) : null}
			{hasLinks ? (
				<section
					aria-labelledby="app-links-heading"
					className="border-kumo-line border-t p-4 first:border-t-0"
				>
					<Text
						as="h2"
						id="app-links-heading"
						role="section"
						weight="semibold"
						className="m-0 mb-3"
					>
						Links
					</Text>
					<div className="grid gap-2">
						{app.website ? (
							<KumoLink
								href={app.website}
								target="_blank"
								rel="noopener noreferrer"
								className="flex items-center gap-2 type-tedix-control"
							>
								<Globe className="size-3.5" />
								Website
							</KumoLink>
						) : null}
						{app.privacyPolicy ? (
							<KumoLink
								href={app.privacyPolicy}
								target="_blank"
								rel="noopener noreferrer"
								className="flex items-center gap-2 type-tedix-control"
							>
								<Shield className="size-3.5" />
								Privacy policy
							</KumoLink>
						) : null}
						{app.termsOfService ? (
							<KumoLink
								href={app.termsOfService}
								target="_blank"
								rel="noopener noreferrer"
								className="flex items-center gap-2 type-tedix-control"
							>
								<Shield className="size-3.5" />
								Terms of service
							</KumoLink>
						) : null}
					</div>
				</section>
			) : null}
		</Card>
	);
}

function variantSummary(
	variant: NonNullable<CatalogAppDetail["variants"]>[number],
): string {
	const runnable =
		variant.installabilityState === "installable" ||
		variant.installabilityState === "needs_base_app";
	if (!runnable) return "Listing only";
	if (variant.mcpToolCount === 0) return "MCP server";
	return `${variant.mcpToolCount} ${variant.mcpToolCount === 1 ? "tool" : "tools"}`;
}
