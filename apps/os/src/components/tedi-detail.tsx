import { useTediModelLine } from "./tedi-model-line";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { TediSetupChecklist } from "@/components/tedi-setup";
import type { MachineCallsSearch } from "@/lib/machine-calls-search";
import { MachineToolCallHistoryPanel } from "@/components/machine-tool-call-history-panel";
import { MachineGrantsPanel } from "@/components/machine-grants";
import { TediCodeExecutions } from "@/components/tedi-code-executions";
import { TediHealth } from "@/components/tedi-health";
import { TediLearning } from "@/components/tedi-learning";
import { TediRuntimeStability } from "@/components/tedi-runtime-stability";
import { TediOperations } from "@/components/tedi-operations";
import { TediAgentRuns } from "@/components/tedi-agent-runs";
import { TediSessions } from "@/components/tedi-sessions";
import { TediArtifacts } from "@/components/tedi-artifacts";
import { TediRecoveryDiagnostic } from "@/components/tedi-recovery-diagnostic";
import { WorkspaceAppRenderer } from "@/components/workspace-app-renderer";
import { CREDIT_ALLOWANCE_ENTRY } from "@tedix/api-contract/schemas/billing-credits";
import { useQuery } from "@tanstack/react-query";
import type { TediSetup } from "@tedix/api-contract/contracts/tedis";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { renderTediWiring } from "@/lib/tedi-wiring";
import { copyText } from "@/hooks/use-copy-text";
import {
	Link,
	Outlet,
	useParams,
	useRouterState,
} from "@tanstack/react-router";
import type { TediType } from "@tedix/api-contract/schemas/tedi";
import { LoadError } from "@/components/kumo/alert";
import {
	DropdownMenuItem,
	DropdownMenuLinkItem,
} from "@/components/kumo/dropdown-menu";
import {
	PageBack,
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import {
	DetailFact,
	DetailFacts,
	DetailLayout,
} from "@/components/kumo/page-shell";
import { KumoTabs } from "@/components/kumo/tabs";
import { TediAvatar } from "@/components/tedi-avatar";
import { TediLastActive } from "@/components/tedi-last-active";
import { TediStatusBadge } from "@/components/tedi-status-badge";
import { mayPickWorkspaceTedi } from "@tedix/api-contract/utils/workspace-guest-tedi";
import { useContext } from "react";
import { OsIdentityContext } from "@/lib/os-identity-context";
import { absoluteTime, relativeTime } from "@/lib/time";
import { useOsFormattingPreferences } from "@/lib/format";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { isLocalSession } from "@/lib/local-inference";
import { activeHarnessVersionQueryOptions } from "@/lib/query-options/harness";
import {
	tediDetailQueryOptions,
	tediSetupQueryOptions,
} from "@/lib/query-options/tedis";
import { tediRoleLabel } from "@/lib/tedi-description";

/** Who a tedi works for: one person, a named team, or the organization. */
function tediOwnerLabel(tedi: TediType) {
	if (tedi.scope === "personal") return "Personal";
	return tedi.ownerTeam?.trim() || "Organization";
}

/** Key facts beside every tab: what a person checks before acting. */
function TediSummary({ tedi }: { tedi: TediType }) {
	useOsFormattingPreferences();
	const local = isLocalSession();
	const modelLine = useTediModelLine(tedi.id);
	return (
		<DetailFacts>
			<DetailFact label="Status">
				{local ? (
					<Badge variant="secondary">Set up</Badge>
				) : (
					<TediStatusBadge status={tedi.status} />
				)}
			</DetailFact>
			<DetailFact label="Owner">{tediOwnerLabel(tedi)}</DetailFact>
			<DetailFact label="Model">
				{modelLine ?? tedi.primaryModel?.label ?? "Default model"}
				{local ? null : (
					<Text as="span" tone="secondary" className="block">
						Used for its tasks. In chat, the model chosen in the message box
						answers.
					</Text>
				)}
			</DetailFact>
			<DetailFact label="Last activity">
				{local ? "Does not run in local mode" : <TediLastActive tedi={tedi} />}
			</DetailFact>
			{tedi.createdAt ? (
				<DetailFact label="Created">
					<time dateTime={tedi.createdAt} title={absoluteTime(tedi.createdAt)}>
						{relativeTime(tedi.createdAt)}
					</time>
				</DetailFact>
			) : null}
		</DetailFacts>
	);
}

/**
 * The tabs every tedi page shares. Each tab is its own lazy route that owns
 * its reads and actions.
 */
const DETAIL_NAV = [
	{ path: "/team/$tediId", value: "overview", label: "Overview" },
	{ path: "/team/$tediId/authority", value: "authority", label: "Permissions" },
	{ path: "/team/$tediId/telemetry", value: "telemetry", label: "Tool use" },
	{ path: "/team/$tediId/learning", value: "learning", label: "Learning" },
	{ path: "/team/$tediId/memory", value: "memory", label: "Memory" },
	{ path: "/team/$tediId/mailbox", value: "mailbox", label: "Email" },
	{ path: "/team/$tediId/settings", value: "settings", label: "Settings" },
] as const;

export function TediDetailPage() {
	const { tediId } = useParams({
		from: "/_session/_tenant/team_/$tediId",
	});
	const pathname = useRouterState({
		select: (state) => state.location.pathname,
	});
	const activeTab =
		DETAIL_NAV.find(
			(item) =>
				item.value !== "overview" &&
				pathname.startsWith(item.path.replace("$tediId", tediId)),
		)?.value ?? "overview";

	// Read the exact id: a tedi beyond the roster's first page still opens.
	const tediQuery = useQuery(tediDetailQueryOptions(tediId));
	const tedi = tediQuery.data;
	const { data: activeHarness } = useQuery({
		...activeHarnessVersionQueryOptions(tediId),
		enabled: tediQuery.isSuccess,
	});
	const activeVersion = activeHarness?.version;
	useOsFormattingPreferences();
	const identity = useContext(OsIdentityContext);
	const permissions = useOsOperationalContext().data?.authority.permissions;
	const canChat =
		tedi &&
		permissions?.includes("os:author") &&
		mayPickWorkspaceTedi(tedi, identity?.subject);

	const copyId = async () => {
		if (await copyText(tediId)) toast.success("Tedi ID copied");
		else toast.warning("Copy it by hand; the clipboard is blocked");
	};

	return (
		<DetailLayout
			back={<PageBack render={<Link to="/team" />}>Team</PageBack>}
			isPending={tediQuery.isPending}
			error={
				tediQuery.isError ? (
					<LoadError
						title="This tedi could not be loaded"
						error={tediQuery.error}
						onRetry={() => {
							void tediQuery.refetch();
						}}
						retrying={tediQuery.isFetching}
					/>
				) : null
			}
			leading={tedi ? <TediAvatar tedi={tedi} className="size-10" /> : null}
			title={tedi ? (tedi.displayName ?? tedi.name) : null}
			description={tedi ? tediRoleLabel(tedi) : null}
			status={
				tedi ? (
					isLocalSession() ? (
						<Badge variant="secondary">Set up</Badge>
					) : (
						<TediStatusBadge status={tedi.status} />
					)
				) : null
			}
			meta={
				<>
					{tedi?.scope === "personal" && <li>Personal</li>}
					{activeVersion && (
						<li>
							<Link
								to="/team/$tediId/learning"
								params={{ tediId }}
								hash="harness-history"
								className="no-underline hover:underline"
							>
								Setup last changed
							</Link>{" "}
							<time dateTime={activeVersion.createdAt}>
								{absoluteTime(activeVersion.createdAt)}
							</time>
						</li>
					)}
				</>
			}
			actions={
				tedi ? (
					<>
						{canChat ? (
							<Button render={<Link to="/chat" search={{ tedi: tedi.id }} />}>
								Chat
							</Button>
						) : null}
						<Button
							variant="outline"
							render={<Link to="/team/$tediId/settings" params={{ tediId }} />}
						>
							Edit settings
						</Button>
					</>
				) : null
			}
			menuLabel="More tedi actions"
			menu={
				tedi ? (
					<>
						<DropdownMenuLinkItem
							render={<Link to="/team/$tediId/authority" params={{ tediId }} />}
						>
							Permissions
						</DropdownMenuLinkItem>
						<DropdownMenuItem onClick={() => void copyId()}>
							Copy tedi ID
						</DropdownMenuItem>
					</>
				) : null
			}
			tabs={
				<KumoTabs
					aria-label="Tedi sections"
					variant="underline"
					value={activeTab}
					tabs={DETAIL_NAV.map((item) => ({
						value: item.value,
						label: item.label,
						nativeButton: false,
						render: (
							<Link to={item.path} params={{ tediId }} preload="intent" />
						),
					}))}
				/>
			}
			summary={tedi ? <TediSummary tedi={tedi} /> : null}
			summaryLabel="Tedi summary"
		>
			<Outlet />
		</DetailLayout>
	);
}

/** Readable "what is this tedi wired to" document, generated from its config. */
function TediWiringView({
	tedi,
	setup,
}: {
	tedi: TediType;
	setup?: TediSetup;
}) {
	const wiring = renderTediWiring(tedi, setup);
	const copy = async () => {
		if (await copyText(wiring.markdown)) toast.success("Copied as Markdown");
		else toast.warning("Copy it by hand; the clipboard is blocked");
	};
	return (
		<PageSection id="wiring" className="scroll-mt-6">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>About this tedi</SectionTitle>
					<SectionDescription>
						What it is for, and the models, tools and skills it uses.
					</SectionDescription>
				</SectionHeading>
				<Button variant="outline" size="sm" onClick={() => void copy()}>
					Copy as Markdown
				</Button>
			</SectionHeader>
			<div className="grid min-w-0 gap-4 md:grid-cols-2">
				{wiring.sections.map((section) => (
					<div
						key={section.id}
						className="grid min-w-0 content-start gap-1 [overflow-wrap:anywhere]"
					>
						<Text role="body" weight="medium">
							{section.title}
						</Text>
						<ul className="grid gap-0.5">
							{section.lines.map((line) => (
								<li key={line}>
									<Text role="label" tone="secondary">
										{line.replace(/^ {2}- /, "· ")}
									</Text>
								</li>
							))}
						</ul>
					</div>
				))}
			</div>
		</PageSection>
	);
}

export function TediOverview({
	tediId,
	machineCalls,
	onMachineCallsChange,
}: {
	tediId: string;
	machineCalls: MachineCallsSearch;
	onMachineCallsChange: (search: MachineCallsSearch) => void;
}) {
	const canInspectRecovery =
		useOsOperationalContext().data?.authority.permissions.includes(
			"platform:admin",
		) ?? false;
	const tediQuery = useQuery(tediDetailQueryOptions(tediId));
	const setupQuery = useQuery(tediSetupQueryOptions(tediId));
	return (
		<div className="grid min-w-0 gap-8">
			<TediSetupChecklist tediId={tediId} />
			{tediQuery.data && <TediHealth key={tediId} tediId={tediId} />}
			{tediQuery.data && (
				<WorkspaceAppRenderer
					manifest={{
						entry: CREDIT_ALLOWANCE_ENTRY,
						capabilities: [],
						config: { tediId },
					}}
				/>
			)}
			{tediQuery.data && <TediLearning key={tediId} tediId={tediId} />}
			{tediQuery.data && (
				<TediWiringView tedi={tediQuery.data} setup={setupQuery.data} />
			)}
			<TediRuntimeStability tediId={tediId} />
			<TediOperations tediId={tediId} />
			<TediAgentRuns tediId={tediId} />
			<TediSessions tediId={tediId} />
			<TediArtifacts tediId={tediId} />
			<TediCodeExecutions tediId={tediId} />
			<PageSection>
				<SectionTitle>Requests to use a computer</SectionTitle>
				<MachineToolCallHistoryPanel
					search={machineCalls}
					onSearchChange={onMachineCallsChange}
				/>
			</PageSection>
			<MachineGrantsPanel tediId={tediId} />
			{canInspectRecovery && (
				<Collapsible>
					<CollapsibleDefaultTrigger>Advanced</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<div className="grid gap-4 p-1 -m-1">
							<TediRecoveryDiagnostic tediId={tediId} />
						</div>
					</CollapsibleDefaultContent>
				</Collapsible>
			)}
		</div>
	);
}
