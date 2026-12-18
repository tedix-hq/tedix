import { formatPercent, formatPercentPoints } from "@/lib/format";
import { type ComponentProps, useState } from "react";
import { type ErrorComponentProps, useRouter } from "@tanstack/react-router";
import { ConfirmDialog } from "@/components/confirm-dialog";
import {
	useMutation,
	useQueryClient,
	useSuspenseQuery,
} from "@tanstack/react-query";
import type { CatalogAppDetail } from "@tedix/api-contract/schemas/catalog-apps";
import type { CatalogMcpToolWithMetrics } from "@tedix/api-contract/schemas/catalog-mcp-surface";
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
import { LoadError } from "@/components/kumo/alert";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import {
	DetailFact,
	DetailFacts,
	DetailLayout,
} from "@/components/kumo/page-shell";
import { KumoTabs } from "@/components/kumo/tabs";
import { copyText } from "@/hooks/use-copy-text";
import { errorMessage, orpcErrorCode } from "@/lib/orpc-error";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Link as KumoLink } from "@/components/kumo/link";
import { Card } from "@/components/kumo/card";
import {
	Empty,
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
	PageBack,
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { catalogCategoryLabel, catalogSourceLabel } from "@/lib/catalog-search";
import { isLocalSession } from "@/lib/local-inference";
import { catalogAppDetailQueryOptions } from "@/lib/query-options/apps";
import { osQueryKeys } from "@/lib/os-query-options";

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
						<Collapsible className="min-w-0 type-tedix-caption">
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

function InstallButton({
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
			toast.error(errorMessage(error, `Could not install ${name}`)),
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

function CatalogDetailFrame(
	props: Omit<ComponentProps<typeof DetailLayout>, "back">,
) {
	return (
		<DetailLayout
			back={
				<PageBack render={<KumoLink href="/explore/apps" />}>
					Browse apps
				</PageBack>
			}
			{...props}
		/>
	);
}

export function AppStoreDetailPending() {
	return <CatalogDetailFrame isPending leading={null} />;
}

export function AppStoreDetailNotFound() {
	return (
		<CatalogDetailFrame
			error={
				<Empty appearance="quiet">
					<EmptyHeader>
						<EmptyTitle>App not found</EmptyTitle>
						<EmptyDescription>
							This app is unavailable in the catalog.
						</EmptyDescription>
					</EmptyHeader>
				</Empty>
			}
		/>
	);
}

export function AppStoreDetailRouteError({
	error,
	reset,
}: ErrorComponentProps) {
	const router = useRouter();
	if (orpcErrorCode(error) === "NOT_FOUND") return <AppStoreDetailNotFound />;
	return (
		<CatalogDetailFrame
			error={
				<LoadError
					title="App is unavailable"
					error={error}
					onRetry={() => {
						reset();
						void router.invalidate();
					}}
				/>
			}
		/>
	);
}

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
				<InstallButton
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
				</>
			)}
		</CatalogDetailFrame>
	);
}
