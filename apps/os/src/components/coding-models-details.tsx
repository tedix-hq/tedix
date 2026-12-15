import { type RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import type { ModelsDevModel } from "@tedix/api-contract/schemas/models-dev";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "@/components/kumo/sheet";
import { Switch } from "@/components/kumo/switch";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/components/kumo/tabs";
import { type ModelLimitsAndPrices } from "@/lib/runner-policy-provider-edits";
import { type ProviderSummary } from "@/lib/runner-policy-providers-read";
import {
	type KeyHint,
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
	keyHint,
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
	keyHint: KeyHint;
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
	onAddModels: (slugs: string[]) => Promise<boolean>;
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
						keyHint={keyHint}
						test={test}
						canEdit={canEdit}
						busy={busy}
						catalog={catalog}
						onCodingWork={actions.onCodingWork}
						onReplace={actions.onReplace}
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
