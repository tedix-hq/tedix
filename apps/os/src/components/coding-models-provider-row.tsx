import { CaretDown, Check, DotsThree, Info, Plus } from "@phosphor-icons/react";
import {
	type RunnerProvider,
	type RunnerProviderKind,
} from "@tedix/api-contract/schemas/runner-policy";
import type { ModelsDevModel } from "@tedix/api-contract/schemas/models-dev";
import { modelsDevProviderFor } from "@tedix/api-contract/utils/models-dev";
import { useState } from "react";
import { AppLogo } from "@/components/app-logo";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Input } from "@/components/kumo/input";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/kumo/popover";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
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
import { WithTooltip } from "@/components/kumo/tooltip";
import { formatUsd } from "@/lib/format";
import { absoluteTime } from "@/lib/time";
import { PROVIDER_TEMPLATES } from "@/lib/runner-policy";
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

type StatusVariant = "success" | "error" | "warning" | "secondary";

/** Short kind labels for the compact rows. */
const KIND_LABELS: Record<RunnerProviderKind, string> = {
	tedix_included: "Included",
	api_key: "Your key",
	gateway: "Your gateway",
	subscription: "Subscription",
	local: "This Mac",
};

const LOGO_DOMAINS: Record<string, string> = {
	anthropic: "anthropic.com",
	openai: "openai.com",
	"azure-openai": "azure.microsoft.com",
	azure: "azure.microsoft.com",
	"aws-bedrock": "aws.amazon.com",
	"amazon-bedrock": "aws.amazon.com",
	"workers-ai": "cloudflare.com",
	cloudflare: "cloudflare.com",
	google: "gemini.google.com",
	"google-vertex": "cloud.google.com",
	codex: "openai.com",
	"claude-code": "claude.ai",
	claude: "claude.ai",
	devin: "devin.ai",
	antigravity: "antigravity.google",
	cursor: "cursor.com",
	opencode: "opencode.ai",
	openrouter: "openrouter.ai",
};

/** The website whose icon stands for a provider, when one is known. */
function providerDomain(provider: RunnerProvider): string | null {
	if (provider.gateway?.type === "cloudflare-ai-gateway")
		return "cloudflare.com";
	if (provider.gateway?.type === "openai-compatible") {
		try {
			return new URL(provider.gateway.baseUrl).hostname
				.split(".")
				.slice(-2)
				.join(".");
		} catch {
			return null;
		}
	}
	for (const key of [
		provider.apiKey?.vendor,
		provider.executor === "opencode" ? undefined : provider.executor,
		provider.vendor,
		provider.priceList?.provider,
		provider.executor,
	])
		if (key && LOGO_DOMAINS[key]) return LOGO_DOMAINS[key];
	return null;
}

function ProviderLogo({
	provider,
	className,
}: {
	provider: RunnerProvider;
	className?: string;
}) {
	return (
		<AppLogo
			id={provider.name}
			name={provider.name}
			domain={providerDomain(provider)}
			size="sm"
			decorative
			className={className}
		/>
	);
}

type ProviderStatus = {
	label: string;
	variant: StatusVariant;
	/** One plain sentence on what the status is based on. */
	detail: string;
	checkedAt?: string;
};

export function providerStatus(
	provider: RunnerProvider,
	live: ProviderSummary | undefined,
	spend: ProviderSpend | undefined,
	check: { checkedAt: string; ok: boolean } | undefined,
): ProviderStatus {
	if (!provider.enabled)
		return {
			label: "Off",
			variant: "secondary",
			detail: "Chat and coding skip this provider.",
		};
	if (check)
		return {
			label: check.ok ? "Working" : "Error",
			variant: check.ok ? "success" : "error",
			detail: check.ok
				? "The scheduled connection check passed."
				: "The scheduled connection check failed.",
			checkedAt: check.checkedAt,
		};
	if (
		spend?.lastErrorAt &&
		(!spend.lastSuccessAt || spend.lastErrorAt > spend.lastSuccessAt)
	)
		return {
			label: "Error",
			variant: "error",
			detail: `The last call failed ${absoluteTime(spend.lastErrorAt)}${spend.lastErrorModel ? ` (${spend.lastErrorModel})` : ""}.`,
		};
	if (live?.statusTone === "error")
		return { label: "Error", variant: "error", detail: live.statusLabel };
	if (spend?.lastSuccessAt)
		return {
			label: "Working",
			variant: "success",
			detail: `The last call worked ${absoluteTime(spend.lastSuccessAt)}.`,
		};
	if (live?.connected === true)
		return { label: "Working", variant: "success", detail: live.statusLabel };
	if (live?.connected === false)
		return { label: "Not ready", variant: "warning", detail: live.statusLabel };
	if (hasOwnCredential(provider))
		return {
			label: "Check pending",
			variant: "secondary",
			detail: "Waiting for a scheduled connection check.",
		};
	return {
		label: "Not checked",
		variant: "secondary",
		detail: "On. No recent check shows whether this provider works.",
	};
}

function StatusBadge({ status }: { status: ProviderStatus }) {
	return (
		<span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5">
			<WithTooltip label={status.detail}>
				<span className="inline-flex cursor-default">
					<Badge appearance="dot" variant={status.variant}>
						{status.label}
					</Badge>
				</span>
			</WithTooltip>
			{status.checkedAt && (
				<time dateTime={status.checkedAt} className="text-xs text-kumo-subtle">
					Checked {absoluteTime(status.checkedAt)}
				</time>
			)}
		</span>
	);
}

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

export function AddProviderMenu({
	busy,
	canEdit,
	onKey,
	onGateway,
	onImport,
	onTemplate,
}: {
	busy: boolean;
	canEdit: boolean;
	onKey: () => void;
	onGateway: () => void;
	onImport: () => void;
	onTemplate: (kind: "subscription" | "local") => void;
}) {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger render={<Button size="sm" disabled={busy} />}>
				<Plus aria-hidden size={14} />
				Add provider
				<CaretDown aria-hidden size={12} />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="w-72">
				<DropdownMenuGroup>
					<MenuChoice
						onClick={onKey}
						title="Your key"
						detail="Use a key from your model vendor. The vendor bills you."
					/>
					{canEdit && (
						<>
							<MenuChoice
								onClick={onGateway}
								title="Your gateway"
								detail="Cloudflare AI Gateway, OpenRouter, LiteLLM or Portkey."
							/>
							<MenuChoice
								onClick={() => onTemplate("subscription")}
								title="Subscription"
								detail="A Codex, Claude, Devin or Antigravity plan signed in on a runner."
							/>
							<MenuChoice
								onClick={() => onTemplate("local")}
								title="Local"
								detail="OpenCode with a model server on your own machines."
							/>
						</>
					)}
					<MenuChoice
						onClick={onImport}
						title="Import from OpenCode"
						detail="Paste opencode.json to add its gateways and models."
					/>
				</DropdownMenuGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

function MenuChoice({
	title,
	detail,
	onClick,
}: {
	title: string;
	detail: string;
	onClick: () => void;
}) {
	return (
		<DropdownMenuItem onClick={onClick} className="items-start py-2">
			<span className="grid gap-0.5">
				<Text as="span" role="control" weight="medium">
					{title}
				</Text>
				<Text as="span" role="caption" tone="secondary">
					{detail}
				</Text>
			</span>
		</DropdownMenuItem>
	);
}

export type ProviderActions = {
	onDetails: () => void;
	onTest?: () => void;
	onReplace?: () => void;
	onLimit?: () => void;
	onCodingWork?: () => void;
	onMove?: (direction: -1 | 1) => void;
	canMoveUp: boolean;
	canMoveDown: boolean;
	onRemove?: () => void;
};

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

function ProviderMenu({
	provider,
	canEdit,
	busy,
	testing,
	actions,
}: {
	provider: RunnerProvider;
	canEdit: boolean;
	busy: boolean;
	testing: boolean;
	actions: ProviderActions;
}) {
	const edits = canEdit
		? [
				actions.onTest && (
					<DropdownMenuItem
						key="test"
						disabled={busy || testing}
						onClick={actions.onTest}
					>
						{testing ? "Testing…" : "Test connection"}
					</DropdownMenuItem>
				),
				actions.onReplace && (
					<DropdownMenuItem
						key="replace"
						disabled={busy}
						onClick={actions.onReplace}
					>
						Replace key
					</DropdownMenuItem>
				),
				actions.onLimit && (
					<DropdownMenuItem
						key="limit"
						disabled={busy}
						onClick={actions.onLimit}
					>
						Set spend limit…
					</DropdownMenuItem>
				),
				actions.onCodingWork && (
					<DropdownMenuItem
						key="coding"
						disabled={busy}
						onClick={actions.onCodingWork}
					>
						<Check
							aria-hidden
							size={14}
							className={provider.useForCodingWork ? "" : "invisible"}
						/>
						Use for coding Work
					</DropdownMenuItem>
				),
			].filter(Boolean)
		: [];
	const move =
		canEdit && actions.onMove
			? [
					<DropdownMenuItem
						key="up"
						disabled={busy || !actions.canMoveUp}
						onClick={() => actions.onMove?.(-1)}
					>
						Move up
					</DropdownMenuItem>,
					<DropdownMenuItem
						key="down"
						disabled={busy || !actions.canMoveDown}
						onClick={() => actions.onMove?.(1)}
					>
						Move down
					</DropdownMenuItem>,
				]
			: [];
	return (
		<DropdownMenu>
			<WithTooltip label="More actions">
				<DropdownMenuTrigger
					render={
						<Button
							variant="ghost"
							size="icon-sm"
							aria-label={`Actions for ${provider.name}`}
						/>
					}
				>
					<DotsThree aria-hidden weight="bold" className="size-5" />
				</DropdownMenuTrigger>
			</WithTooltip>
			<DropdownMenuContent align="end" className="min-w-48">
				<DropdownMenuGroup>
					<DropdownMenuItem onClick={actions.onDetails}>
						Details
					</DropdownMenuItem>
					{edits}
				</DropdownMenuGroup>
				{move.length > 0 && (
					<>
						<DropdownMenuSeparator />
						<DropdownMenuGroup>{move}</DropdownMenuGroup>
					</>
				)}
				{canEdit && actions.onRemove && (
					<>
						<DropdownMenuSeparator />
						<DropdownMenuItem
							variant="destructive"
							disabled={busy}
							onClick={actions.onRemove}
						>
							Remove…
						</DropdownMenuItem>
					</>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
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

export function AddProviderDialog({
	open,
	kind,
	onOpenChange,
	busy,
	onAdd,
	catalogModels,
}: {
	catalogModels: ModelsDevModel[];
	open: boolean;
	kind: "subscription" | "local";
	onOpenChange: (open: boolean) => void;
	busy: boolean;
	onAdd: (input: { templateKey: string; name: string }) => void;
}) {
	const templates = PROVIDER_TEMPLATES.filter((t) => t.provider.kind === kind);
	const [templateKey, setTemplateKey] = useState("");
	const [name, setName] = useState("");
	const template = templates.find((t) => t.key === templateKey) ?? templates[0];
	const listed = template
		? catalogModels.filter(
				(m) => m.provider === modelsDevProviderFor(template.provider),
			)
		: [];
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (next) {
					setTemplateKey("");
					setName("");
				}
				onOpenChange(next);
			}}
		>
			<DialogContent size="sm" showCloseButton>
				<DialogHeader>
					<DialogTitle>
						{kind === "local" ? "Add a local model" : "Add a subscription"}
					</DialogTitle>
					<DialogDescription>
						{kind === "local"
							? "OpenCode runs the model on your own machines. Pick where it gets its model and give it a name."
							: "Runners sign in to the plan on your machines; Tedix never holds the login. Pick the plan and give it a name."}
					</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						if (template) onAdd({ templateKey: template.key, name });
					}}
				>
					<label className="grid gap-1.5">
						<Text role="label" weight="medium">
							{kind === "local" ? "Model source" : "Plan"}
						</Text>
						<Select
							value={template?.key ?? ""}
							onValueChange={(value) => setTemplateKey(String(value))}
						>
							<SelectTrigger
								aria-label={kind === "local" ? "Model source" : "Plan"}
								size="sm"
							>
								<SelectValue>
									{(value) =>
										templates.find((t) => t.key === value)?.label ??
										String(value)
									}
								</SelectValue>
							</SelectTrigger>
							<SelectContent>
								{templates.map((t) => (
									<SelectItem key={t.key} value={t.key}>
										{t.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</label>
					{listed.length > 0 && (
						<Text role="caption" tone="secondary">
							{listed.length} models from models.dev will be listed, for example{" "}
							{listed
								.slice(0, 3)
								.map((m) => m.name)
								.join(", ")}
							.
						</Text>
					)}
					<label className="grid gap-1.5">
						<Text role="label" weight="medium">
							Name
						</Text>
						<Input
							size="sm"
							value={name}
							onChange={(event) => setName(event.target.value)}
							placeholder={
								kind === "local" ? "e.g. Studio Mac" : "e.g. Team Codex"
							}
						/>
					</label>
					<DialogFooter>
						<Button
							type="button"
							size="sm"
							variant="ghost"
							onClick={() => onOpenChange(false)}
						>
							Cancel
						</Button>
						<Button
							type="submit"
							size="sm"
							disabled={busy || !template || !name.trim()}
							loading={busy}
						>
							Add provider
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
