import { formatPercent, formatPercentPoints } from "@/lib/format";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import {
	useMutation,
	useQueryClient,
	useSuspenseQuery,
} from "@tanstack/react-query";
import type {
	CatalogAppDetail,
	CatalogMcpToolWithMetrics,
} from "@tedix/api-contract/schemas/catalog";
import {
	ArrowSquareOut,
	Code,
	DownloadSimple,
	Globe,
	Shield,
} from "@phosphor-icons/react";
import { toast } from "@/components/kumo/toast";
import { AppLogo } from "@/components/app-logo";
import { CatalogHealthBadge } from "@/components/app-store-shared";
import { CatalogQualityPanel } from "@/components/catalog-quality-panel";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Link as KumoLink } from "@/components/kumo/link";
import { Card } from "@/components/kumo/card";
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyTitle,
} from "@/components/kumo/empty";
import { CodeBlock } from "@/components/kumo/code";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import {
	Collection,
	Page,
	PageActions,
	PageBack,
	PageDescription,
	PageHeader,
	PageHeading,
	PageSection,
	PageTitle,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { catalogCategoryLabel } from "@/lib/catalog-search";
import {
	catalogAppDetailQueryOptions,
	osQueryKeys,
} from "@/lib/os-query-options";

function InfoRow({ label, value }: { label: string; value: string }) {
	return (
		<div className="flex min-w-0 items-start justify-between gap-4">
			<Text as="span" role="body" tone="secondary">
				{label}
			</Text>
			<Text
				as="span"
				role="body"
				weight="medium"
				className="min-w-0 text-right [overflow-wrap:anywhere]"
			>
				{value}
			</Text>
		</div>
	);
}

export function CatalogToolList({
	tools,
}: {
	tools: CatalogMcpToolWithMetrics[];
}) {
	return (
		<Collection aria-label="MCP tools">
			{tools.map((tool) => (
				<li key={tool.id} className="min-w-0 space-y-2 px-4 py-3">
					<div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
						<Text
							as="code"
							role="body"
							tone="mono"
							weight="semibold"
							className="min-w-0 max-w-full [overflow-wrap:anywhere]"
						>
							{tool.toolName}
						</Text>
						<div className="flex flex-wrap gap-2">
							{tool.annotations?.readOnlyHint ? (
								<Badge variant="outline">Read-only</Badge>
							) : null}
							{tool.annotations?.destructiveHint ? (
								<Badge variant="error">Destructive</Badge>
							) : null}
							{tool.testSuccessRate != null ? (
								<Badge
									variant={
										tool.testSuccessRate >= 0.8
											? "success"
											: tool.testSuccessRate >= 0.5
												? "secondary"
												: "error"
									}
								>
									{formatPercent(tool.testSuccessRate)} success
								</Badge>
							) : null}
						</div>
					</div>
					{tool.description ? (
						<Text
							as="p"
							role="label"
							tone="secondary"
							className="[overflow-wrap:anywhere]"
						>
							{tool.description}
						</Text>
					) : null}
					{tool.inputSchema ? (
						<Collapsible className="min-w-0 text-xs">
							<CollapsibleDefaultTrigger className="cursor-pointer text-kumo-subtle hover:text-kumo-default">
								Input schema
							</CollapsibleDefaultTrigger>
							<CollapsibleDefaultContent className="min-w-0 max-w-full">
								<CodeBlock
									className="mt-1 max-h-48 w-full min-w-0 max-w-full overflow-auto"
									code={JSON.stringify(tool.inputSchema, null, 2)}
									lang="json"
								/>
							</CollapsibleDefaultContent>
						</Collapsible>
					) : null}
				</li>
			))}
		</Collection>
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

export function CatalogAppMetadata({ app }: { app: CatalogAppDetail }) {
	const listings = app.storeListings ?? [];
	const variants = app.variants ?? [];
	const hasLinks = Boolean(
		app.website || app.privacyPolicy || app.termsOfService,
	);
	return (
		<Card
			size="sm"
			aria-label="App metadata"
			className="gap-0 overflow-hidden p-0"
		>
			<section
				aria-labelledby="app-details-heading"
				className="space-y-3 p-4 text-sm"
			>
				<Text
					as="h2"
					id="app-details-heading"
					role="section"
					weight="semibold"
					className="m-0"
				>
					Details
				</Text>
				<InfoRow label="Status" value={app.status ?? "—"} />
				<InfoRow
					label="Installability"
					value={
						app.installability.installable
							? "Installable"
							: app.installability.reason
					}
				/>
				<InfoRow label="Connector" value={app.connectorType ?? "—"} />
				<InfoRow label="Developer type" value={app.developerType ?? "—"} />
				{app.mcpToolCount != null ? (
					<InfoRow label="Tools" value={String(app.mcpToolCount)} />
				) : null}
				{app.mcpResourceCount != null ? (
					<InfoRow label="Resources" value={String(app.mcpResourceCount)} />
				) : null}
				{app.healthUptimePercent != null ? (
					<InfoRow
						label="Uptime (30d)"
						value={formatPercentPoints(app.healthUptimePercent)}
					/>
				) : null}
				{app.healthConnectTimeMs != null ? (
					<InfoRow
						label="Connect time"
						value={`${app.healthConnectTimeMs}ms`}
					/>
				) : null}
				{app.mcpServerName ? (
					<InfoRow label="Server" value={app.mcpServerName} />
				) : null}
				{app.mcpServerVersion ? (
					<InfoRow label="Version" value={app.mcpServerVersion} />
				) : null}
				{app.baseUrl ? (
					<div>
						<Text as="p" role="label" tone="secondary">
							MCP endpoint
						</Text>
						<Text
							as="code"
							role="label"
							className="block max-w-full [overflow-wrap:anywhere]"
						>
							{app.baseUrl}
						</Text>
					</div>
				) : null}
			</section>
			{listings.length ? (
				<section
					aria-labelledby="store-listings-heading"
					className="border-kumo-line border-t p-4"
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
									<Text
										as="p"
										role="body"
										weight="medium"
										className="capitalize"
									>
										{listing.source}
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
										aria-label={`Open ${listing.source} store listing`}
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
					className="border-kumo-line border-t p-4"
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
										<span className="capitalize"> · {variant.source}</span>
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
					className="border-kumo-line border-t p-4"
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
					<div className="grid gap-2 text-sm">
						{app.website ? (
							<KumoLink
								href={app.website}
								target="_blank"
								rel="noopener noreferrer"
								className="flex items-center gap-2"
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
								className="flex items-center gap-2"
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
								className="flex items-center gap-2"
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

export function CatalogAboutSection({ content }: { content: string }) {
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

export function InstallButton({
	appId,
	name,
	disabled,
	reason,
}: {
	appId: string;
	name: string;
	disabled: boolean;
	reason: string;
}) {
	const queryClient = useQueryClient();
	const [reviewOpen, setReviewOpen] = useState(false);
	const mutation = useMutation({
		mutationFn: () =>
			osApi.catalog.installFromCatalog({
				catalogAppId: appId,
				visibility: "private",
			}),
		onSuccess: () => {
			setReviewOpen(false);
			toast.success(
				`Installed ${name} for this organization. Review account setup in Installed apps.`,
			);
		},
		onError: (error) =>
			toast.error(error instanceof Error ? error.message : "Install failed"),
		onSettled: async () => {
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: osQueryKeys.apps() }),
				queryClient.invalidateQueries({ queryKey: osQueryKeys.catalog() }),
			]);
		},
	});
	return (
		<>
			{mutation.isSuccess ? (
				<Button variant="outline" render={<KumoLink href="/apps" />}>
					Manage installed apps
				</Button>
			) : (
				<Button
					size="sm"
					className="gap-1.5"
					disabled={disabled || mutation.isPending}
					title={disabled ? reason : undefined}
					onClick={() => setReviewOpen(true)}
				>
					<DownloadSimple className="size-3.5" />
					{mutation.isPending
						? "Installing…"
						: disabled
							? "Not installable"
							: "Review installation"}
				</Button>
			)}
			<ConfirmDialog
				open={reviewOpen}
				onOpenChange={setReviewOpen}
				title={`Install ${name} for this organization?`}
				description="This adds the app for your organization. After installing, connect the accounts it needs and choose who can use its tools. Set up any automations separately."
				confirmLabel="Install for organization"
				pendingLabel="Installing…"
				isPending={mutation.isPending}
				confirmDisabled={disabled}
				error={
					mutation.isError
						? "Installation failed. You can retry or cancel."
						: undefined
				}
				onConfirm={() => mutation.mutate()}
			/>
		</>
	);
}

export function AppStoreDetailPage({ slug }: { slug: string }) {
	const { data: app } = useSuspenseQuery(catalogAppDetailQueryOptions(slug));
	if (!app)
		return (
			<Page width="lg">
				<Empty appearance="quiet">
					<EmptyHeader>
						<EmptyTitle>App not found</EmptyTitle>
						<EmptyDescription>
							This app is unavailable in the catalog.
						</EmptyDescription>
					</EmptyHeader>
					<EmptyContent>
						<Button render={<KumoLink href="/explore/apps" />}>
							Browse apps
						</Button>
					</EmptyContent>
				</Empty>
			</Page>
		);
	const tools = app.tools ?? [];
	return (
		<Page width="xl">
			<PageBack render={<KumoLink href="/explore/apps" />}>
				Browse apps
			</PageBack>
			<PageHeader divided>
				<div className="flex min-w-0 items-start gap-4">
					<AppLogo
						id={app.slug ?? app.id}
						logoUrl={app.logoUrl}
						domain={app.website}
						name={app.name}
						size="xl"
						decorative
					/>
					<PageHeading>
						<div className="flex min-w-0 flex-wrap items-center gap-2">
							<PageTitle className="min-w-0 [overflow-wrap:anywhere]">
								{app.name}
							</PageTitle>
							<CatalogHealthBadge status={app.healthStatus ?? null} />
						</div>
						{app.developer ? (
							<Text
								as="p"
								role="body"
								tone="secondary"
								className="[overflow-wrap:anywhere]"
							>
								by {app.developer}
							</Text>
						) : null}
						{app.description ? (
							<PageDescription className="[overflow-wrap:anywhere]">
								{app.description}
							</PageDescription>
						) : null}
						<div className="flex flex-wrap gap-2">
							{app.category ? (
								<Badge variant="secondary">
									{catalogCategoryLabel(app.category)}
								</Badge>
							) : null}
							{app.connectorType === "MCP" ? (
								<Badge variant="outline" className="gap-1">
									<Code className="size-3" />
									MCP
								</Badge>
							) : null}
							{app.hasInteractive ? (
								<Badge variant="secondary">Interactive</Badge>
							) : null}
							{app.hasWrites ? <Badge variant="secondary">Writes</Badge> : null}
							{app.hasFileSearch ? (
								<Badge variant="secondary">File search</Badge>
							) : null}
							{app.hasDeepResearch ? (
								<Badge variant="secondary">Deep research</Badge>
							) : null}
						</div>
					</PageHeading>
				</div>
				<PageActions>
					<InstallButton
						appId={app.id}
						name={app.name}
						disabled={!app.installability.installable}
						reason={app.installability.reason}
					/>
				</PageActions>
			</PageHeader>
			<div className="grid min-w-0 grid-cols-1 gap-6 lg:grid-cols-3">
				<div className="min-w-0 space-y-6 lg:col-span-2">
					{tools.length ? (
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
					) : null}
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
				</div>
				<div className="min-w-0 space-y-6">
					<CatalogAppMetadata app={app} />
					<CatalogQualityPanel catalogAppId={app.id} />
				</div>
			</div>
		</Page>
	);
}
