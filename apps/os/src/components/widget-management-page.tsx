import { ExperienceEditor } from "@/components/widget-experience-editor";
import { WidgetContacts } from "@/components/widget-contacts";
import { WidgetAccessSettings } from "@/components/widget-access-settings";
import { getOsSurface } from "@/lib/os-navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Empty } from "@/components/kumo/empty";
import {
	Collection,
	PageSection,
	PageToolbar,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { PageShell } from "@/components/kumo/page-shell";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Skeleton } from "@/components/kumo/skeleton";
import { Switch } from "@/components/kumo/switch";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/components/kumo/tabs";
import { osApi } from "@/lib/api";
import { PortableWebMcpBuilder } from "@/components/portable-webmcp-builder";
import { osQuery } from "@/lib/os-query-options";
import {
	operationalContextQueryOptions,
	organizationDetailQueryOptions,
} from "@/lib/query-options/admin";
import {
	appAnalyticsRange,
	widgetLifecycleHealthQueryOptions,
} from "@/lib/query-options/apps";
import { resolveTediWidgetConfig } from "@/lib/tedi-widget-config";

type Tab = "experience" | "customers" | "settings" | "performance";

const widgetTitle = getOsSurface("widget").label;

function WidgetLoading() {
	return (
		<PageShell isPending width="full">
			<div
				role="status"
				aria-label="Loading website chat settings"
				aria-busy="true"
				className="grid gap-4"
			>
				<Skeleton className="h-10 w-96 max-w-full" />
				<Skeleton className="h-24 w-full" />
				<Skeleton className="h-40 w-full" />
			</div>
		</PageShell>
	);
}

function WidgetSection({
	title,
	description,
	children,
}: {
	title: string;
	description: string;
	children: ReactNode;
}) {
	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>{title}</SectionTitle>
					<SectionDescription>{description}</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{children}
		</PageSection>
	);
}

export function WidgetManagementPage() {
	const context = useQuery(operationalContextQueryOptions());
	if (context.isPending) return <WidgetLoading />;
	if (context.isLoadingError)
		return (
			<PageShell title={widgetTitle} width="full">
				<LoadError
					title="Website chat settings unavailable"
					error={context.error}
					onRetry={() => {
						void context.refetch();
					}}
					retrying={context.isFetching}
					help="The organization context could not be loaded."
				/>
			</PageShell>
		);
	return <WidgetManagementBody organizationId={context.data.organization.id} />;
}

function WidgetManagementBody({ organizationId }: { organizationId: string }) {
	const [tab, setTab] = useState<Tab>("experience");
	const [performanceInstallation, setPerformanceInstallation] = useState("all");
	const [audienceBusiness, setAudienceBusiness] = useState<string | null>();
	const client = useQueryClient();
	const organizationQuery = useQuery(
		organizationDetailQueryOptions(organizationId),
	);
	const businesses = useQuery({
		...osQuery.tedis.listWidgetAccessConfigurations.queryOptions({ input: {} }),
		enabled: tab === "settings" || tab === "performance",
	});
	const businessByInstallation = new Map(
		(businesses.data?.data ?? []).map((row) => [row.installationId, row]),
	);
	const lifecycleHealth = useQuery({
		...widgetLifecycleHealthQueryOptions({
			...appAnalyticsRange(),
			...(performanceInstallation === "all"
				? {}
				: { installationId: performanceInstallation }),
		}),
		refetchInterval: tab === "performance" ? 30_000 : false,
	});
	const rows = businesses.data?.data ?? [];
	const hasProviderInstallations = rows.length > 0;
	if (organizationQuery.isPending) return <WidgetLoading />;
	if (organizationQuery.isLoadingError)
		return (
			<PageShell title={widgetTitle} width="full">
				<LoadError
					title="Website chat settings unavailable"
					error={organizationQuery.error}
					onRetry={() => {
						void organizationQuery.refetch();
					}}
					retrying={organizationQuery.isFetching}
					help="The organization profile could not be loaded."
				/>
			</PageShell>
		);
	const organization = organizationQuery.data;
	const config = resolveTediWidgetConfig(organization);
	const selectedPerformanceBusiness = businessByInstallation.get(
		performanceInstallation,
	);

	return (
		<Tabs
			className="min-h-0 flex-1 font-normal"
			value={tab}
			onValueChange={(value) => setTab(value as Tab)}
		>
			<PageShell
				width="full"
				title={widgetTitle}
				description={`Customize your assistant, manage customer access, and review usage for ${organization.name}.`}
				tabs={
					<TabsList variant="line" aria-label="Website chat settings">
						<TabsTrigger value="experience">Customize</TabsTrigger>
						<TabsTrigger value="customers">Customers</TabsTrigger>
						<TabsTrigger value="settings">Installations</TabsTrigger>
						<TabsTrigger value="performance">Performance</TabsTrigger>
					</TabsList>
				}
			>
				<TabsContent value="experience" keepMounted className="grid gap-8">
					<ExperienceEditor
						key={organization.id}
						organization={organization}
						config={config}
					/>
					<Collapsible>
						<CollapsibleDefaultTrigger>Advanced</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent>
							<WidgetSection
								title="Tenant route profiles"
								description="Choose which read-only tools website chat can use on each customer's site. Each customer keeps its own published versions. To undo a change, pick the customer and select Restore revision to publish an earlier version again."
							>
								<PortableWebMcpBuilder fallbackProfile={config.webMcpProfile} />
							</WidgetSection>
						</CollapsibleDefaultContent>
					</Collapsible>
				</TabsContent>
				<TabsContent value="customers" className="grid gap-8">
					{audienceBusiness === undefined ? (
						<>
							<Button
								className="w-fit"
								variant="secondary"
								onClick={() => setAudienceBusiness(null)}
							>
								Manage audience
							</Button>
							<WidgetContacts onAudience={setAudienceBusiness} />
						</>
					) : (
						<>
							<Button
								className="w-fit"
								variant="secondary"
								onClick={() => setAudienceBusiness(undefined)}
							>
								Back to customers
							</Button>
							<WidgetAccessSettings
								key={audienceBusiness ?? "all"}
								initialBusinessId={audienceBusiness ?? undefined}
							/>
						</>
					)}
				</TabsContent>
				<TabsContent value="settings" className="grid max-w-4xl gap-8">
					<WidgetSection
						title="Distribution"
						description="Embedded website chat installations for this organization."
					>
						{businesses.isPending ? (
							<Skeleton
								role="status"
								aria-label="Loading installations"
								aria-busy="true"
								className="h-16 w-full"
							/>
						) : businesses.isLoadingError ? (
							<LoadError
								title="Installations unavailable"
								error={businesses.error}
								onRetry={() => void businesses.refetch()}
								retrying={businesses.isFetching}
							/>
						) : hasProviderInstallations ? (
							<>
								<p>
									{organization.name} is the provider and billing relationship.
								</p>
								<div className="flex flex-wrap items-center gap-2">
									<p>
										{rows.length} tenant installation
										{rows.length === 1 ? "" : "s"}
									</p>
									<Badge variant="success">Embedded provider</Badge>
								</div>
								<Collection
									aria-label="Tenant installations"
									className="[&>li]:px-4 [&>li]:py-3"
								>
									{rows.map((row) => (
										<li
											key={row.installationId}
											className="[overflow-wrap:anywhere]"
										>
											<p className="font-medium text-kumo-strong">
												{row.businessName || "Unnamed installation"}
											</p>
											<p className="text-kumo-subtle type-tedix-label">
												{row.allowedOrigin ?? "Business details unavailable"}
											</p>
										</li>
									))}
								</Collection>
							</>
						) : (
							<Empty
								appearance="inline"
								title="No external host installations"
								description="Connected installations appear here when an external host installs website chat."
							/>
						)}
					</WidgetSection>
					<Alert>
						<AlertTitle>
							{organization.name} can see only its own embedded installations
						</AlertTitle>
						<AlertDescription>
							You see sign-ins from visitors on the customer sites listed here.
							Each customer site is kept separate, so one customer never sees
							another customer's visitors. People who sign in to Tedix OS
							directly are not listed.
						</AlertDescription>
					</Alert>
				</TabsContent>
				<TabsContent value="performance" className="grid max-w-4xl gap-8">
					<PageToolbar
						appearance="inline"
						className="sm:flex-row sm:items-center"
					>
						<Select
							value={performanceInstallation}
							onValueChange={(value) =>
								setPerformanceInstallation(value ?? "all")
							}
						>
							<SelectTrigger
								disabled={businesses.isPending || businesses.isLoadingError}
								aria-label="Customer app"
								className="w-full min-w-0 max-w-full sm:w-64"
							>
								<SelectValue>
									{performanceInstallation === "all"
										? "All customer apps"
										: selectedPerformanceBusiness
											? `${selectedPerformanceBusiness.businessName || "Unnamed installation"} · ${new URL(selectedPerformanceBusiness.allowedOrigin).host}`
											: "Selected customer app"}
								</SelectValue>
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="all">All customer apps</SelectItem>
								{businesses.data?.data.map((row) => (
									<SelectItem
										key={row.installationId}
										value={row.installationId}
									>
										{row.businessName || "Unnamed installation"} ·{" "}
										{new URL(row.allowedOrigin).host}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<Button
							variant="secondary"
							disabled={lifecycleHealth.isFetching}
							onClick={() => void lifecycleHealth.refetch()}
						>
							Refresh
						</Button>
					</PageToolbar>
					{businesses.isLoadingError && (
						<LoadError
							title="Customer filters unavailable"
							error={businesses.error}
							onRetry={() => void businesses.refetch()}
							retrying={businesses.isFetching}
						/>
					)}
					<WidgetSection
						title="Assistant performance"
						description="Response speed and reliability in your customers’ apps over the last 30 days. Updates every 30 seconds; new measurements can take a few minutes to appear. Console chat is excluded."
					>
						{lifecycleHealth.isPending ? (
							<div
								role="status"
								aria-label="Loading performance"
								aria-busy="true"
								className="grid gap-2"
							>
								<Skeleton className="h-6 w-24" />
								<Skeleton className="h-5 w-72 max-w-full" />
								<Skeleton className="h-5 w-96 max-w-full" />
							</div>
						) : lifecycleHealth.isLoadingError ? (
							<LoadError
								title="Performance unavailable"
								error={lifecycleHealth.error}
								onRetry={() => void lifecycleHealth.refetch()}
								retrying={lifecycleHealth.isFetching}
							/>
						) : (
							<>
								<Badge
									className="w-fit"
									variant={
										lifecycleHealth.data.status === "healthy"
											? "success"
											: "warning"
									}
								>
									{!config.analyticsEnabled
										? "Collection off"
										: lifecycleHealth.data.status === "no_data"
											? "Awaiting first event"
											: lifecycleHealth.data.status.replace("_", " ")}
								</Badge>
								{!config.analyticsEnabled ? (
									<p className="text-kumo-subtle">
										Customer activity still appears under Customers. Response
										speed and reliability measurements are turned off.
									</p>
								) : (
									<>
										<p>
											{lifecycleHealth.data.totalEvents} measurements ·{" "}
											{lifecycleHealth.data.sessionAttempts} successful
											connections measured
										</p>
										<p>
											{lifecycleHealth.data.messageSubmissions} messages ·{" "}
											{lifecycleHealth.data.completedAnswers} completed ·{" "}
											{lifecycleHealth.data.cancelledAnswers} cancelled ·{" "}
											{lifecycleHealth.data.failedAnswers} failed
										</p>
										<p className="text-kumo-subtle">
											Average ready {lifecycleHealth.data.avgReadyMs} ms ·
											session {lifecycleHealth.data.avgSessionMs} ms · first
											token {lifecycleHealth.data.avgFirstTokenMs} ms · answer{" "}
											{lifecycleHealth.data.avgAnswerMs} ms. No transcript, tool
											payload, or page URL is collected.
										</p>
									</>
								)}
							</>
						)}
					</WidgetSection>
					<WidgetSection
						title="Performance analytics"
						description="Choose whether to collect assistant performance measurements."
					>
						<div className="flex items-center justify-between gap-4">
							<div>
								<p className="font-medium">Collect performance measurements</p>
								<p className="text-kumo-subtle">
									Collect timing and outcomes without message content. New
									widget sessions collect automatically; an explicit host
									opt-out takes priority.
								</p>
							</div>
							<Switch
								aria-label="Collect assistant performance measurements"
								checked={config.analyticsEnabled === true}
								disabled={organizationQuery.isFetching}
								onCheckedChange={(analyticsEnabled) => {
									void osApi.organizations
										.update({
											organizationId: organization.id,
											metadata: { tediWidget: { ...config, analyticsEnabled } },
										})
										.then(() =>
											client.invalidateQueries({
												queryKey: organizationDetailQueryOptions(
													organization.id,
												).queryKey,
											}),
										);
								}}
							/>
						</div>
					</WidgetSection>
				</TabsContent>
			</PageShell>
		</Tabs>
	);
}
