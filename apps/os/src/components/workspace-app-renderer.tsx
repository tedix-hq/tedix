import {
	CUSTOMER_PAGE_ENTRY,
	CustomerPageConfigSchema,
} from "@tedix/api-contract/schemas/customer-page";
import {
	AGENT_USAGE_ENTRY,
	WORK_DISPATCH_ENTRY,
	OFFICE_ENTRY,
	AGENTS_ENTRY,
	AGENT_SCORECARD_ENTRY,
	COMPUTERS_ENTRY,
	BROWSER_VIEW_ENTRY,
	MACHINE_VIEW_ENTRY,
	WORKSPACE_CLOUD_BROWSER_ENTRY,
} from "@tedix/api-contract/schemas/app-entries";
import type { GuestBrowserView } from "@tedix/api-contract/schemas/tedi-guest-turn";
import { BrowserViewApp } from "@/components/browser-view-app";
import { ASK_MEMORY_ENTRY } from "@tedix/api-contract/schemas/memory-graph";
import { AGENT_BROWSER_CHAT_ENTRY } from "@tedix/api-contract/schemas/agent-browser-chat";
import { CHAT_IMPORT_ENTRY } from "@tedix/api-contract/schemas/chat-import";
import { AgentUsagePeriodSchema } from "@tedix/api-contract/schemas/billing-agent-usage";
import {
	WORKSPACE_ACTIVITY_ENTRY,
	WorkspaceActivityConfigSchema,
} from "@tedix/api-contract/schemas/workspace-feed";
import { ORGANIZATION_DOMAIN_ENTRY } from "@tedix/api-contract/schemas/organization-domains";
import { CREDIT_ALLOWANCE_ENTRY } from "@tedix/api-contract/schemas/billing-credits";
import { isLocalSession } from "@/lib/local-inference";
import {
	RUNNER_SUPERVISOR_ENTRY,
	RunnerSupervisorConfigSchema,
} from "@tedix/api-contract/schemas/dispatcher-health";
import { ROUTING_MODE_ENTRY } from "@tedix/api-contract/schemas/routing-mode";
import { CODING_MODELS_ENTRY } from "@tedix/api-contract/schemas/runner-policy";
import {
	WorkDispatchConfigSchema,
	OfficeConfigSchema,
	AgentsConfigSchema,
	AgentScorecardConfigSchema,
	ComputersConfigSchema,
} from "@tedix/api-contract/schemas/os-session-apps";
import { REMOVAL_CHECKS_ENTRY } from "@tedix/api-contract/schemas/member-removal";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import {
	SCHEDULES_APP_ENTRY,
	SchedulesAppConfigSchema,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import {
	PERSONAL_READ_CONSENT_ENTRY,
	PersonalReadConsentConfigSchema,
} from "@tedix/api-contract/schemas/os-gadgets";
import {
	DECISION_DECK_ENTRY,
	DecisionDeckConfigSchema,
} from "@tedix/api-contract/schemas/os-decision-deck";
import {
	ACTIVITY_FEED_ENTRY,
	ActivityFeedConfigSchema,
} from "@tedix/api-contract/schemas/os-activity-feed";
import {
	SYSTEM_MAP_ENTRY,
	SystemMapConfigSchema,
} from "@tedix/api-contract/schemas/os-system-map";
import {
	BROWSER_SIGN_IN_ENTRY,
	BrowserSignInConfigSchema,
} from "@tedix/api-contract/schemas/os-browser-sign-in";
import {
	WORK_MAP_ENTRY,
	WorkMapConfigSchema,
} from "@tedix/api-contract/schemas/os-work-map";
import {
	CATALOG_SURFACE_ENTRY,
	CatalogSurfaceConfigSchema,
} from "@tedix/api-contract/schemas/os-catalog-surface";
import type { ActivityFeedNavigation } from "@/components/focus-feed-filters";
import { HomeUpdatesCard } from "@/components/home-updates-card";
import { HOME_UPDATES_ENTRY } from "@/components/home-updates-model";
import type { ComputersNavigation } from "@/components/computers-app";
import { ComputersApp, UsageApp } from "@/components/sidebar-page-code";
import { PLANNED_WORK_ENTRY } from "@/lib/work-home-search";
import type { PlannedWorkNavigation } from "./work-items-view";
import {
	OUTBOUND_REVIEW_ENTRY,
	OutboundReviewConfigSchema,
} from "@tedix/api-contract/schemas/os-outbound-review";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Page } from "@/components/kumo/page";
import { cardReviewConfigFromManifest } from "@tedix/api-contract/utils/card-review-manifest";
import { type ComponentProps, lazy, Suspense } from "react";
import { AppLoading } from "@/components/app-loading";
import { WorkListSkeleton } from "@/components/work-surface-primitives";
import {
	DEFAULT_KERNEL_TRACE_LIMIT,
	KERNEL_TRACES_ENTRY,
	KernelTracesConfigSchema,
} from "@tedix/api-contract/schemas/os-kernel-traces";
import {
	SKILL_LOW_QUALITY_ENTRY,
	SKILL_WORKSHOP_ENTRY,
} from "@/components/skill-diagnostic-app-entries";

const MemberRemovalChecksApp = lazy(() =>
	import("./member-removal-checks-app").then((m) => ({
		default: m.MemberRemovalChecksApp,
	})),
);

const WorkspaceCloudBrowserApp = lazy(() =>
	import("./workspace-cloud-browser-app").then((m) => ({
		default: m.WorkspaceCloudBrowserApp,
	})),
);

const MachineViewApp = lazy(() =>
	import("./machine-view-app").then((m) => ({ default: m.MachineViewApp })),
);

const SkillWorkshop = lazy(() =>
	import("./skill-workshop").then((m) => ({ default: m.SkillWorkshop })),
);

const ChatRouterTracesApp = lazy(() =>
	import("./chat-router-traces-app").then((m) => ({
		default: m.ChatRouterTracesApp,
	})),
);

const SkillLowQualityReview = lazy(() =>
	import("./skill-low-quality-review").then((m) => ({
		default: m.SkillLowQualityReview,
	})),
);

const DataResidencyApp = lazy(() =>
	import("./data-residency-app").then((m) => ({
		default: m.DataResidencyApp,
	})),
);

const FetchApprovalSettingsApp = lazy(() =>
	import("./fetch-approval-settings-app").then((m) => ({
		default: m.FetchApprovalSettingsApp,
	})),
);
const ChatGuestLinkSettingsApp = lazy(() =>
	import("./chat-guest-link-settings-app").then((m) => ({
		default: m.ChatGuestLinkSettingsApp,
	})),
);
const AgentRequestApprovalSettingsApp = lazy(() =>
	import("./agent-request-approval-settings-app").then((m) => ({
		default: m.AgentRequestApprovalSettingsApp,
	})),
);
const DelegatedApprovalSettingsApp = lazy(() =>
	import("./delegated-approval-settings-app").then((m) => ({
		default: m.DelegatedApprovalSettingsApp,
	})),
);

const WorkGmailDraftApp = lazy(() => import("./work-gmail-draft-app"));

const WorkspaceTemplateSettingsApp = lazy(() =>
	import("./workspace-template-settings-app").then((m) => ({
		default: m.WorkspaceTemplateSettingsApp,
	})),
);

const WorkProposalTriageSettingsApp = lazy(() =>
	import("./work-proposal-triage-settings-app").then((m) => ({
		default: m.WorkProposalTriageSettingsApp,
	})),
);

const WorkDispatchApp = lazy(() =>
	import("./work-dispatch-app").then((m) => ({ default: m.WorkDispatchApp })),
);
const CustomerPageApp = lazy(() =>
	import("./customer-page-app").then((m) => ({ default: m.CustomerPageApp })),
);
const OfficeApp = lazy(() =>
	import("./work-office-page").then((m) => ({ default: m.OfficeApp })),
);
const AgentsApp = lazy(() =>
	import("./work-agents-page").then((m) => ({ default: m.AgentsApp })),
);
const AgentScorecardApp = lazy(() =>
	import("./agent-scorecard-app").then((m) => ({
		default: m.AgentScorecardApp,
	})),
);
const PersonalReadConsentApp = lazy(() =>
	import("./personal-read-consent-app").then((m) => ({
		default: m.PersonalReadConsentApp,
	})),
);
const DecisionDeckApp = lazy(() =>
	import("./decision-deck-app").then((m) => ({ default: m.DecisionDeckApp })),
);
const CardReviewApp = lazy(() =>
	import("./card-review-app").then((m) => ({ default: m.CardReviewApp })),
);
const OutboundReviewApp = lazy(() =>
	import("./outbound-review-app").then((m) => ({
		default: m.OutboundReviewApp,
	})),
);
const AttentionApp = lazy(() =>
	import("./work-attention-page").then((m) => ({ default: m.AttentionApp })),
);
const WorkspaceActivity = lazy(() =>
	import("./workspace-activity").then((m) => ({
		default: m.WorkspaceActivity,
	})),
);
const ActivityFeedApp = lazy(() =>
	import("./activity-feed-app").then((m) => ({ default: m.ActivityFeedApp })),
);
const WorkMapApp = lazy(() =>
	import("./work-map-app").then((m) => ({ default: m.WorkMapApp })),
);
const BrowserSignInApp = lazy(() =>
	import("./browser-sign-in-app").then((m) => ({
		default: m.BrowserSignInApp,
	})),
);
const SystemMapApp = lazy(() =>
	import("./system-map-app").then((m) => ({ default: m.SystemMapApp })),
);
const SchedulesApp = lazy(() =>
	import("./schedules-app").then((m) => ({ default: m.SchedulesApp })),
);

const AccountOrganizationsApp = lazy(() =>
	import("./account-organizations-app").then((m) => ({
		default: m.AccountOrganizationsApp,
	})),
);

const AgentIdentityStatusApp = lazy(() =>
	import("./agent-identity-status-app").then((m) => ({
		default: m.AgentIdentityStatusApp,
	})),
);

const AgentValidationReliabilityApp = lazy(() =>
	import("./agent-validation-reliability-app").then((m) => ({
		default: m.AgentValidationReliabilityApp,
	})),
);

const CreditAllowanceApp = lazy(() =>
	import("./credit-allowance-app").then((m) => ({
		default: m.CreditAllowanceApp,
	})),
);

const OrganizationDomainApp = lazy(() =>
	import("./organization-domain-app").then((m) => ({
		default: m.OrganizationDomainApp,
	})),
);

const HostAgentApp = lazy(() =>
	import("./host-agent-app").then((m) => ({
		default: m.HostAgentApp,
	})),
);

const CodingModelsApp = lazy(() =>
	import("./coding-models-app").then((m) => ({
		default: m.CodingModelsApp,
	})),
);
const RoutingModeApp = lazy(() =>
	import("./routing-mode-app").then((m) => ({
		default: m.RoutingModeApp,
	})),
);

const Portfolio = lazy(() =>
	import("./organization-portfolio-app").then((m) => ({
		default: m.OrganizationPortfolioApp,
	})),
);
const PortfolioSettings = lazy(() =>
	import("./organization-portfolio-app").then((m) => ({
		default: m.PortfolioSettingsApp,
	})),
);
const CatalogSurfaceApp = lazy(() =>
	import("./catalog-surface-app").then((m) => ({
		default: m.CatalogSurfaceApp,
	})),
);
const AskMemoryApp = lazy(() =>
	import("./ask-memory-app").then((m) => ({ default: m.AskMemoryApp })),
);
const TeamRulesApp = lazy(() => import("./team-rules-app"));
const AgentBrowserChatApp = lazy(() =>
	import("./agent-browser-chat-app").then((m) => ({
		default: m.AgentBrowserChatApp,
	})),
);

const ChatImportApp = lazy(() =>
	import("./chat-import-app").then((m) => ({ default: m.ChatImportApp })),
);

const ProjectTodayTotalsApp = lazy(() =>
	import("./project-today-totals-app").then((m) => ({
		default: m.ProjectTodayTotalsApp,
	})),
);

const PlannedWorkApp = lazy(() =>
	import("./work-items-view").then((m) => ({ default: m.PlannedWorkApp })),
);

export function WorkspaceAppRenderer({
	manifest,
	browserPresentation,
	browserView,
	workspaceId,
	gadgetId,
	activityFeed,
	computers,
	usageNavigation,
	plannedWork,
	onSelectChat,
	pageWidth,
	sessionControls,
	homeUpdates,
}: {
	manifest: OsGadgetManifest;
	browserPresentation?: string;
	browserView?: GuestBrowserView;
	workspaceId?: string;
	/** The installed app being shown, when it is one a person opened. */
	gadgetId?: string;
	activityFeed?: ActivityFeedNavigation;
	computers?: ComputersNavigation;
	usageNavigation?: ComponentProps<typeof UsageApp>["navigation"];
	plannedWork?: PlannedWorkNavigation;
	onSelectChat?: (conversationId: string) => void;
	pageWidth?: ComponentProps<typeof Page>["width"];
	sessionControls?: boolean;
	homeUpdates?: ComponentProps<typeof HomeUpdatesCard>;
}) {
	if (manifest.entry.trim() === HOME_UPDATES_ENTRY) {
		return homeUpdates && manifest.config?.enabled !== false ? (
			<HomeUpdatesCard {...homeUpdates} />
		) : null;
	}
	if (
		manifest.entry === WORKSPACE_CLOUD_BROWSER_ENTRY &&
		workspaceId &&
		typeof manifest.config?.conversationId === "string"
	)
		return (
			<Suspense fallback={<AppLoading className="h-60" />}>
				<WorkspaceCloudBrowserApp
					workspaceId={workspaceId}
					conversationId={manifest.config.conversationId}
					presentation={browserPresentation}
				/>
			</Suspense>
		);
	if (manifest.entry === BROWSER_VIEW_ENTRY && browserView)
		return <BrowserViewApp view={browserView} />;
	if (
		manifest.entry === MACHINE_VIEW_ENTRY &&
		typeof manifest.config?.deviceId === "string" &&
		(manifest.config.view === "terminal" || manifest.config.view === "device")
	)
		return (
			<Suspense fallback={<AppLoading className="h-60" />}>
				<MachineViewApp
					id={manifest.config.deviceId}
					view={manifest.config.view}
				/>
			</Suspense>
		);
	if (
		manifest.entry === CHAT_IMPORT_ENTRY &&
		onSelectChat &&
		typeof manifest.config?.organizationId === "string"
	)
		return (
			<Suspense fallback={null}>
				<ChatImportApp
					key={manifest.config.organizationId}
					onSelect={onSelectChat}
				/>
			</Suspense>
		);
	if (manifest.entry === PLANNED_WORK_ENTRY)
		return (
			<Suspense fallback={<WorkListSkeleton />}>
				<PlannedWorkApp navigation={plannedWork} config={manifest.config} />
			</Suspense>
		);
	if (manifest.entry.trim() === COMPUTERS_ENTRY) {
		const config = ComputersConfigSchema.safeParse(manifest.config);
		if (config.success) {
			return (
				<Suspense
					fallback={
						pageWidth ? (
							<Page width={pageWidth}>
								<WorkListSkeleton label="Loading computers" />
							</Page>
						) : (
							<AppLoading className="h-60" />
						)
					}
				>
					<ComputersApp config={config.data} navigation={computers} />
				</Suspense>
			);
		}
	}
	if (manifest.entry.trim() === AGENT_USAGE_ENTRY) {
		if (isLocalSession()) return null;
		const loading = <WorkListSkeleton label="Loading usage" />;
		return (
			<Suspense
				fallback={
					pageWidth ? <Page width={pageWidth}>{loading}</Page> : loading
				}
			>
				<UsageApp
					navigation={usageNavigation}
					defaultPeriod={
						AgentUsagePeriodSchema.safeParse(manifest.config?.period).data
					}
				/>
			</Suspense>
		);
	}
	const content = (
		<Suspense fallback={<AppLoading className="h-60" />}>
			<InstalledApp
				manifest={manifest}
				workspaceId={workspaceId}
				gadgetId={gadgetId}
				activityFeed={activityFeed}
				sessionControls={sessionControls}
			/>
		</Suspense>
	);
	return pageWidth ? <Page width={pageWidth}>{content}</Page> : content;
}

function InstalledApp({
	manifest,
	workspaceId,
	gadgetId,
	activityFeed,
	sessionControls,
}: {
	manifest: OsGadgetManifest;
	workspaceId?: string;
	gadgetId?: string;
	activityFeed?: ActivityFeedNavigation;
	sessionControls?: boolean;
}) {
	const entry = manifest.entry.trim();
	if (
		entry === REMOVAL_CHECKS_ENTRY &&
		typeof manifest.config?.organizationId === "string" &&
		typeof manifest.config.removalId === "string"
	)
		return (
			<MemberRemovalChecksApp
				key={`${manifest.config.organizationId}:${manifest.config.removalId}`}
				organizationId={manifest.config.organizationId}
				removalId={manifest.config.removalId}
			/>
		);
	if (
		entry === SKILL_WORKSHOP_ENTRY &&
		typeof manifest.config?.organizationId === "string" &&
		typeof manifest.config.tediId === "string"
	)
		return (
			<SkillWorkshop
				key={`${manifest.config.organizationId}:${manifest.config.tediId}`}
				tediId={manifest.config.tediId}
			/>
		);
	if (
		entry === "tedix:app/project-today-totals" &&
		typeof manifest.config?.projectId === "string"
	)
		return <ProjectTodayTotalsApp projectId={manifest.config.projectId} />;
	if (
		entry === SKILL_LOW_QUALITY_ENTRY &&
		typeof manifest.config?.organizationId === "string"
	)
		return (
			<SkillLowQualityReview
				key={manifest.config.organizationId}
				organizationId={manifest.config.organizationId}
			/>
		);
	if (
		entry === "tedix:app/data-residency" &&
		typeof manifest.config?.organizationId === "string"
	)
		return <DataResidencyApp key={manifest.config.organizationId} />;
	if (
		entry === "tedix:app/work-proposal-triage-settings" &&
		typeof manifest.config?.organizationId === "string"
	)
		return (
			<WorkProposalTriageSettingsApp
				organizationId={manifest.config.organizationId}
			/>
		);
	if (
		entry === ASK_MEMORY_ENTRY &&
		typeof manifest.config?.organizationId === "string"
	)
		return <AskMemoryApp key={manifest.config.organizationId} />;
	if (
		entry === "tedix:app/team-rules" &&
		typeof manifest.config?.organizationId === "string"
	)
		return <TeamRulesApp key={manifest.config.organizationId} />;
	if (entry === AGENT_BROWSER_CHAT_ENTRY) return <AgentBrowserChatApp />;
	if (
		entry === "tedix:app/work-gmail-draft" &&
		typeof manifest.config?.organizationId === "string"
	)
		return (
			<WorkGmailDraftApp
				key={manifest.config.organizationId}
				organizationId={manifest.config.organizationId}
			/>
		);
	if (
		entry === "tedix:app/fetch-approval-settings" &&
		typeof manifest.config?.organizationId === "string"
	)
		return (
			<FetchApprovalSettingsApp
				key={manifest.config.organizationId}
				organizationId={manifest.config.organizationId}
			/>
		);
	if (
		entry === "tedix:app/chat-guest-link-settings" &&
		typeof manifest.config?.organizationId === "string"
	)
		return (
			<ChatGuestLinkSettingsApp
				key={manifest.config.organizationId}
				organizationId={manifest.config.organizationId}
			/>
		);
	if (
		entry === "tedix:app/agent-request-approval-settings" &&
		typeof manifest.config?.organizationId === "string"
	)
		return (
			<AgentRequestApprovalSettingsApp
				key={manifest.config.organizationId}
				organizationId={manifest.config.organizationId}
			/>
		);
	if (
		entry === "tedix:app/delegated-approval-settings" &&
		typeof manifest.config?.organizationId === "string"
	)
		return (
			<DelegatedApprovalSettingsApp
				organizationId={manifest.config.organizationId}
			/>
		);
	if (
		entry === "tedix:app/workspace-template-settings" &&
		typeof manifest.config?.organizationId === "string"
	)
		return (
			<WorkspaceTemplateSettingsApp
				key={manifest.config.organizationId}
				organizationId={manifest.config.organizationId}
			/>
		);
	if (
		entry === "tedix:app/agent-identity-status" &&
		typeof manifest.config?.organizationId === "string"
	)
		return (
			<AgentIdentityStatusApp
				key={manifest.config.organizationId}
				organizationId={manifest.config.organizationId}
			/>
		);
	if (
		entry === "tedix:app/agent-validation-reliability" &&
		typeof manifest.config?.organizationId === "string"
	)
		return (
			<AgentValidationReliabilityApp
				key={manifest.config.organizationId}
				organizationId={manifest.config.organizationId}
			/>
		);
	if (entry === "tedix:app/account-organizations")
		return <AccountOrganizationsApp />;
	if (entry === CREDIT_ALLOWANCE_ENTRY) {
		if (isLocalSession()) return null;
		const tediId = manifest.config?.tediId;
		return typeof tediId === "string" ? (
			<CreditAllowanceApp key={tediId} tediId={tediId} />
		) : (
			<CreditAllowanceApp />
		);
	}
	if (
		entry === ORGANIZATION_DOMAIN_ENTRY &&
		typeof manifest.config?.organizationId === "string"
	)
		return (
			<OrganizationDomainApp organizationId={manifest.config.organizationId} />
		);
	if (entry === ROUTING_MODE_ENTRY)
		return isLocalSession() ? null : <RoutingModeApp />;
	if (entry === CODING_MODELS_ENTRY)
		return isLocalSession() ? null : <CodingModelsApp />;
	if (entry === RUNNER_SUPERVISOR_ENTRY) {
		const config = RunnerSupervisorConfigSchema.safeParse(manifest.config);
		if (config.success)
			return <HostAgentApp dailyGoal={config.data.dailyGoal} />;
	}
	if (
		entry === "tedix:app/portfolio" ||
		entry === "tedix:app/portfolio-settings"
	)
		return (
			<Suspense fallback={<AppLoading />}>
				{entry === "tedix:app/portfolio" ? (
					<Portfolio />
				) : (
					<PortfolioSettings />
				)}
			</Suspense>
		);
	if (entry === PERSONAL_READ_CONSENT_ENTRY && workspaceId) {
		const config = PersonalReadConsentConfigSchema.safeParse(manifest.config);
		if (config.success)
			return (
				<PersonalReadConsentApp
					workspaceId={workspaceId}
					config={config.data}
				/>
			);
	}
	if (entry === DECISION_DECK_ENTRY) {
		const config = DecisionDeckConfigSchema.safeParse(manifest.config);
		if (config.success)
			return <DecisionDeckApp config={config.data} workspaceId={workspaceId} />;
	}
	if (entry === WORKSPACE_ACTIVITY_ENTRY) {
		const config = WorkspaceActivityConfigSchema.safeParse(manifest.config);
		if (
			config.success &&
			(!workspaceId || config.data.workspaceId === workspaceId)
		)
			return <WorkspaceActivity workspaceId={config.data.workspaceId} />;
	}
	if (entry === ACTIVITY_FEED_ENTRY) {
		const config = ActivityFeedConfigSchema.safeParse(manifest.config);
		if (config.success)
			return (
				<ActivityFeedApp
					config={config.data}
					postsPerPage={
						typeof manifest.config?.pageSize === "number"
							? config.data.pageSize
							: undefined
					}
					navigation={activityFeed}
				/>
			);
	}
	if (entry === WORK_MAP_ENTRY) {
		const config = WorkMapConfigSchema.safeParse(manifest.config);
		if (config.success) return <WorkMapApp config={config.data} />;
	}
	if (entry === SYSTEM_MAP_ENTRY) {
		const config = SystemMapConfigSchema.safeParse(manifest.config);
		if (config.success) return <SystemMapApp config={config.data} />;
	}
	if (
		entry === SCHEDULES_APP_ENTRY &&
		SchedulesAppConfigSchema.safeParse(manifest.config).success
	)
		return <SchedulesApp />;
	if (entry === BROWSER_SIGN_IN_ENTRY) {
		const config = BrowserSignInConfigSchema.safeParse(manifest.config);
		if (config.success) return <BrowserSignInApp config={config.data} />;
	}
	if (entry === WORK_DISPATCH_ENTRY) {
		const config = WorkDispatchConfigSchema.safeParse(manifest.config);
		if (config.success) return <WorkDispatchApp config={config.data} />;
	}
	if (entry === KERNEL_TRACES_ENTRY) {
		const config = KernelTracesConfigSchema.safeParse(manifest.config);
		if (config.success)
			return (
				<ChatRouterTracesApp
					limit={config.data.limit ?? DEFAULT_KERNEL_TRACE_LIMIT}
				/>
			);
	}
	if (entry === "tedix:app/attention")
		return (
			<AttentionApp
				workspaceId={
					manifest.config?.scope === "personal" ? undefined : workspaceId
				}
			/>
		);
	if (entry === OUTBOUND_REVIEW_ENTRY) {
		const config = OutboundReviewConfigSchema.safeParse(manifest.config);
		if (config.success) return <OutboundReviewApp config={config.data} />;
	}
	if (
		entry === OFFICE_ENTRY &&
		OfficeConfigSchema.safeParse(manifest.config).success
	)
		return <OfficeApp />;
	if (entry === CUSTOMER_PAGE_ENTRY && workspaceId) {
		const config = CustomerPageConfigSchema.safeParse(manifest.config);
		if (config.success)
			return (
				<CustomerPageApp
					key={`${workspaceId}:${config.data.sheetOutputId ?? ""}`}
					workspaceId={workspaceId}
					sheetOutputId={config.data.sheetOutputId}
				/>
			);
	}
	if (entry === AGENTS_ENTRY) {
		const config = AgentsConfigSchema.safeParse(manifest.config);
		if (config.success)
			return (
				<AgentsApp
					key={JSON.stringify(config.data)}
					config={config.data}
					sessionControls={sessionControls}
				/>
			);
	}
	if (entry === AGENT_SCORECARD_ENTRY) {
		const config = AgentScorecardConfigSchema.safeParse(manifest.config);
		if (config.success) return <AgentScorecardApp config={config.data} />;
	}
	if (entry === CATALOG_SURFACE_ENTRY) {
		const config = CatalogSurfaceConfigSchema.safeParse(manifest.config);
		if (config.success)
			return (
				<CatalogSurfaceApp config={config.data} workspaceId={workspaceId} />
			);
	}
	const review = cardReviewConfigFromManifest(manifest);
	if (review.kind === "ok")
		return (
			<CardReviewApp
				config={review.config}
				reviewGadget={
					workspaceId && gadgetId ? { workspaceId, gadgetId } : undefined
				}
			/>
		);
	return (
		<Alert variant="warning">
			<AlertTitle>This app's settings need a fix</AlertTitle>
			<AlertDescription>
				Open Edit to change the entry and settings in manifest.json.
			</AlertDescription>
		</Alert>
	);
}
