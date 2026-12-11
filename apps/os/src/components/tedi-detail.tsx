import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { TediSetupChecklist } from "@/components/tedi-setup";
import type { MachineCallsSearch } from "@/lib/machine-calls-search";
import { MachineToolCallHistoryPanel } from "@/components/machine-activity";
import { TediCodeExecutions } from "@/components/tedi-code-executions";
import { TediHealth } from "@/components/tedi-health";
import { TediOperations } from "@/components/tedi-operations";
import { TediAgentRuns } from "@/components/tedi-agent-runs";
import { TediSessions } from "@/components/tedi-sessions";
import { TediRecoveryDiagnostic } from "@/components/tedi-recovery-diagnostic";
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
	Page,
	PageBack,
	PageDescription,
	PageHeader,
	PageHeading,
	PageMeta,
	PageSection,
	PageTitle,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { KumoTabs } from "@/components/kumo/tabs";
import { ListSkeleton } from "@/components/list-skeleton";
import {
	TediAvatar,
	TediLastActive,
	TediStatusBadge,
} from "@/components/team-page";
import { useOsFormattingPreferences } from "@/lib/format";
import { isLocalSession } from "@/lib/local-inference";
import {
	tediDetailQueryOptions,
	tediSetupQueryOptions,
} from "@/lib/os-query-options";
import { tediRoleLabel } from "@/lib/tedi-description";

function TediDetailHeader({ tedi }: { tedi: TediType }) {
	useOsFormattingPreferences();
	const local = isLocalSession();
	const model =
		tedi.primaryModel?.label ??
		(tedi.primaryModel === null ? "Default model" : null);
	return (
		<PageHeader>
			<div className="flex min-w-0 items-start gap-3">
				<TediAvatar tedi={tedi} className="size-10" />
				<PageHeading>
					<PageTitle className="break-words">
						{tedi.displayName ?? tedi.name}
					</PageTitle>
					<PageDescription className="break-words">
						{tediRoleLabel(tedi)}
					</PageDescription>
					<PageMeta>
						<li>
							{local ? (
								<Badge variant="secondary">Configured</Badge>
							) : (
								<TediStatusBadge status={tedi.status} />
							)}
						</li>
						{tedi.scope === "personal" ? <li>Personal</li> : null}
						{model ? <li>{model}</li> : null}
						<li>
							{local ? (
								"Does not run in local mode"
							) : (
								<TediLastActive tedi={tedi} />
							)}
						</li>
					</PageMeta>
				</PageHeading>
			</div>
		</PageHeader>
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

	return (
		<Page width="lg">
			<PageBack render={<Link to="/team" />}>Team</PageBack>

			<div className="grid min-w-0 gap-4">
				{tediQuery.isPending && <ListSkeleton rows={1} rowClassName="h-20" />}
				{tediQuery.isError && (
					<LoadError
						title="This tedi could not be loaded"
						error={tediQuery.error}
						onRetry={() => {
							void tediQuery.refetch();
						}}
						retrying={tediQuery.isFetching}
					/>
				)}
				{tedi && <TediDetailHeader tedi={tedi} />}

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
			</div>

			<Outlet />
		</Page>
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
					<SectionTitle>Configuration</SectionTitle>
					<SectionDescription>
						What this tedi is for, and the models, tools, and skills it uses.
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
						<Text role="body" weight="semibold">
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
	const tediQuery = useQuery(tediDetailQueryOptions(tediId));
	const setupQuery = useQuery(tediSetupQueryOptions(tediId));
	return (
		<div className="grid min-w-0 gap-8">
			<TediSetupChecklist tediId={tediId} />
			{tediQuery.data && <TediHealth key={tediId} tediId={tediId} />}
			{tediQuery.data && (
				<TediWiringView tedi={tediQuery.data} setup={setupQuery.data} />
			)}
			<TediOperations tediId={tediId} />
			<TediAgentRuns tediId={tediId} />
			<TediSessions tediId={tediId} />
			<TediCodeExecutions tediId={tediId} />
			<MachineToolCallHistoryPanel
				search={machineCalls}
				onSearchChange={onMachineCallsChange}
			/>
			<Collapsible>
				<CollapsibleDefaultTrigger>Technical details</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<div className="grid gap-4 p-1 -m-1">
						<Text role="label" tone="secondary" className="break-all">
							Tedi ID: {tediId}
						</Text>
						<TediRecoveryDiagnostic tediId={tediId} />
					</div>
				</CollapsibleDefaultContent>
			</Collapsible>
		</div>
	);
}
