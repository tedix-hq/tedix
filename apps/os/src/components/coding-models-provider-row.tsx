import { Info } from "@phosphor-icons/react";
import { type RunnerProvider } from "@tedix/api-contract/schemas/runner-policy";
import type { ModelsDevModel } from "@tedix/api-contract/schemas/models-dev";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/kumo/popover";
import {
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "@/components/kumo/sheet";
import { Surface } from "@/components/kumo/surface";
import { Switch } from "@/components/kumo/switch";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/components/kumo/tabs";
import { Text } from "@/components/kumo/text";
import { formatUsd } from "@/lib/format";
import { type ModelLimitsAndPrices } from "@/lib/runner-policy-provider-edits";
import { type ProviderSummary } from "@/lib/runner-policy-providers-read";
import {
	hasOwnCredential,
	type ProviderSpend,
	type ProviderTestRun,
	type QueryState,
} from "./coding-models-shared";
import { OverviewTab } from "./coding-models-overview-tab";
import { ModelsTab } from "./coding-models-models-tab";
import { UsageTab } from "./coding-models-usage-tab";
import { type ProviderStatus, StatusBadge } from "./coding-models-status";
import { KIND_LABELS, ProviderLogo } from "./coding-models-identity";
import { type ProviderActions, ProviderMenu } from "./coding-models-actions";

/**
 * The organization's switch for AI Tedix pays for. Off, Tedix runs no AI it
 * bills to the organization's credits: chat answers through Claude Code on
 * the sender's own computer, and anything else needs the organization's own
 * key or gateway.
 */
export function TedixCreditsRow({
	off,
	canEdit,
	busy,
	onChange,
}: {
	off: boolean;
	canEdit: boolean;
	busy: boolean;
	onChange: (on: boolean) => void;
}) {
	return (
		<Surface className="flex items-center justify-between gap-3 px-4 py-3">
			<span className="flex min-w-0 items-center gap-2">
				<Text as="span" weight="medium">
					Tedix credits
				</Text>
				<Popover>
					<PopoverTrigger
						render={
							<Button
								size="icon-xs"
								variant="ghost"
								aria-label="What Tedix credits pay for"
							/>
						}
					>
						<Info aria-hidden size={14} />
					</PopoverTrigger>
					<PopoverContent className="max-w-80 p-3" align="start">
						<Text role="caption">
							{off
								? "Tedix runs no AI billed to your credits. Chat answers through Claude Code signed in on each person's own computer, and waits while that computer is offline. Other AI features need your own key or gateway."
								: "Tedix may run AI for this organization and bill it to your credits. Turn this off to use only your own subscriptions, keys and gateways."}
						</Text>
					</PopoverContent>
				</Popover>
				<Text as="span" role="caption" tone="secondary">
					{off ? "Off" : "On"}
				</Text>
			</span>
			<Switch
				aria-label="Tedix credits"
				checked={!off}
				disabled={!canEdit || busy}
				onCheckedChange={(checked) => onChange(checked === true)}
			/>
		</Surface>
	);
}

export function ProviderRow({
	position,
	provider,
	status,
	spend,
	spendState,
	testing,
	canEdit,
	busy,
	onToggle,
	actions,
}: {
	/** Its place in the order sources are tried, from 1. */
	position: number;
	provider: RunnerProvider;
	status: ProviderStatus;
	spend: ProviderSpend | undefined;
	spendState: QueryState;
	testing: boolean;
	canEdit: boolean;
	busy: boolean;
	onToggle: (enabled: boolean) => void;
	actions: ProviderActions;
}) {
	const limit = provider.monthlySpendLimitUsd;
	const spendLabel =
		limit === undefined
			? formatUsd(spend?.costUsd ?? 0)
			: `${formatUsd(spend?.costUsd ?? 0)} of ${formatUsd(limit)}`;
	return (
		<li className="flex items-center gap-1 border-kumo-hairline border-b pe-2 last:border-b-0 hover:bg-kumo-tint">
			<button
				type="button"
				onClick={actions.onDetails}
				aria-label={`${position}. ${provider.name}: details`}
				className="flex min-w-0 flex-1 items-center gap-3 py-2.5 ps-3 text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-kumo-focus"
			>
				<Text
					as="span"
					role="caption"
					tone="secondary"
					className="w-5 shrink-0 text-end tabular-nums max-sm:hidden"
				>
					{position}
				</Text>
				<ProviderLogo provider={provider} className="size-7" />
				<span className="grid min-w-0 flex-1 gap-0.5 sm:flex sm:items-center sm:gap-3">
					<span className="flex min-w-0 items-center gap-2">
						<Text as="span" weight="medium" className="truncate">
							{provider.name}
						</Text>
						<Badge variant="outline" className="shrink-0">
							{KIND_LABELS[provider.kind]}
						</Badge>
					</span>
					<span className="flex items-center gap-3 sm:ms-auto">
						{testing ? (
							<Badge appearance="dot" variant="info">
								Testing…
							</Badge>
						) : (
							<StatusBadge status={status} />
						)}
						{hasOwnCredential(provider) && (
							<Text
								as="span"
								role="caption"
								tone="secondary"
								className="tabular-nums sm:w-28 sm:text-end"
							>
								{spendState.isPending
									? "Loading spend…"
									: spendState.isError
										? "Spend unavailable"
										: spendLabel}
							</Text>
						)}
					</span>
				</span>
			</button>
			<Switch
				aria-label={`Enable ${provider.name}`}
				checked={provider.enabled}
				disabled={!canEdit || busy}
				onCheckedChange={(checked) => onToggle(checked === true)}
			/>
			<ProviderMenu
				provider={provider}
				canEdit={canEdit}
				busy={busy}
				testing={testing}
				actions={actions}
			/>
		</li>
	);
}

export type DetailsTab = "overview" | "models" | "usage";

export function ProviderDetails({
	id,
	tab,
	onTab,
	provider,
	live,
	status,
	spend,
	spendState,
	hint,
	catalog,
	catalogState,
	test,
	canEdit,
	busy,
	onToggle,
	actions,
	onHidden,
	onGoodAt,
	onEfforts,
	onLimitsAndPrices,
	onAddModels,
	onRefreshModels,
}: {
	id: string;
	tab: DetailsTab;
	onTab: (tab: DetailsTab) => void;
	provider: RunnerProvider;
	live: ProviderSummary | undefined;
	status: ProviderStatus;
	spend: ProviderSpend | undefined;
	spendState: QueryState;
	hint: string | null;
	/** models.dev models of this provider's vendor. */
	catalog: ModelsDevModel[];
	catalogState: QueryState;
	test: ProviderTestRun | null;
	canEdit: boolean;
	busy: boolean;
	onToggle: (enabled: boolean) => void;
	actions: ProviderActions;
	onHidden: (slugs: string[], hidden: boolean) => void;
	onGoodAt: (slug: string, line: string) => void;
	onEfforts: (efforts: string[]) => void;
	onLimitsAndPrices: (slug: string, values: ModelLimitsAndPrices) => void;
	onAddModels: (slugs: string[]) => void;
	onRefreshModels?: () => Promise<string>;
}) {
	return (
		<>
			<SheetHeader className="gap-3 pe-16">
				<div className="flex items-center gap-3">
					<ProviderLogo provider={provider} className="size-9" />
					<div className="grid min-w-0 gap-0.5">
						<SheetTitle className="truncate">{provider.name}</SheetTitle>
						<SheetDescription className="flex flex-wrap items-center gap-2">
							<Badge variant="outline">{KIND_LABELS[provider.kind]}</Badge>
							<StatusBadge status={status} />
						</SheetDescription>
					</div>
				</div>
				<div className="flex flex-wrap items-center gap-2">
					<Switch
						label={provider.enabled ? "On" : "Off"}
						checked={provider.enabled}
						disabled={!canEdit || busy}
						onCheckedChange={(checked) => onToggle(checked === true)}
					/>
					<span className="ms-auto flex items-center gap-2">
						{canEdit && actions.onTest && (
							<Button
								size="sm"
								variant="outline"
								disabled={busy || test?.running}
								onClick={actions.onTest}
							>
								{test?.running
									? "Testing…"
									: provider.gateway && !provider.enabled
										? "Test and turn on"
										: "Test connection"}
							</Button>
						)}
						<ProviderMenu
							provider={provider}
							canEdit={canEdit}
							busy={busy}
							testing={test?.running ?? false}
							actions={actions}
						/>
					</span>
				</div>
			</SheetHeader>
			<Tabs
				value={tab}
				onValueChange={(value) => onTab(value as DetailsTab)}
				className="px-4 pb-6 sm:px-6"
			>
				<TabsList aria-label={`${provider.name} details`} variant="line">
					<TabsTrigger value="overview">Overview</TabsTrigger>
					<TabsTrigger value="models">Models</TabsTrigger>
					<TabsTrigger value="usage">Usage</TabsTrigger>
				</TabsList>
				<TabsContent value="overview" className="pt-4">
					<OverviewTab
						id={id}
						provider={provider}
						live={live}
						spend={spend}
						spendState={spendState}
						hint={hint}
						test={test}
						canEdit={canEdit}
						busy={busy}
						catalog={catalog}
						onCodingWork={actions.onCodingWork}
						onEfforts={onEfforts}
						onAddModels={onAddModels}
					/>
				</TabsContent>
				<TabsContent value="models" className="pt-4">
					<ModelsTab
						provider={provider}
						live={live}
						catalog={catalog}
						catalogState={catalogState}
						canEdit={canEdit}
						busy={busy}
						onHidden={onHidden}
						onGoodAt={onGoodAt}
						onLimitsAndPrices={onLimitsAndPrices}
						onAddModels={onAddModels}
						onRefreshModels={onRefreshModels}
					/>
				</TabsContent>
				<TabsContent value="usage" className="pt-4">
					<UsageTab
						provider={provider}
						live={live}
						spend={spend}
						spendState={spendState}
					/>
				</TabsContent>
			</Tabs>
		</>
	);
}
