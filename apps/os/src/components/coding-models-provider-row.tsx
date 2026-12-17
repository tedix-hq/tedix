import { Info } from "@phosphor-icons/react";
import { type RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/kumo/popover";
import { Surface } from "@/components/kumo/surface";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { formatUsd } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import {
	hasOwnCredential,
	type ProviderSpend,
	type QueryState,
} from "./coding-models-shared";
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

/**
 * What happens when the organization's own key or gateway fails. Off, the call
 * stops with the reason. On, it moves to a model Tedix runs and bills to
 * credits. Calls Tedix pays for never move to an own key or gateway.
 */
export function ProviderFallbackRow({
	tedixIncluded,
	creditsOff,
	canEdit,
	busy,
	onChange,
}: {
	tedixIncluded: boolean;
	creditsOff: boolean;
	canEdit: boolean;
	busy: boolean;
	onChange: (tedixIncluded: boolean) => void;
}) {
	return (
		<Surface className="flex items-center justify-between gap-3 px-4 py-3">
			<span className="flex min-w-0 items-center gap-2">
				<Text as="span" weight="medium">
					Fall back to Tedix included
				</Text>
				<Popover>
					<PopoverTrigger
						render={
							<Button
								size="icon-xs"
								variant="ghost"
								aria-label="What falling back to Tedix included does"
							/>
						}
					>
						<Info aria-hidden size={14} />
					</PopoverTrigger>
					<PopoverContent className="max-w-80 p-3" align="start">
						<Text role="caption">
							{creditsOff
								? "Tedix credits are off, so a failing own key or gateway always stops the call."
								: tedixIncluded
									? "When your own key or gateway fails, the call moves to a model Tedix runs and bills to your credits. Each switch is recorded with who paid before and after."
									: "When your own key or gateway fails, the call stops with the reason and nothing is billed to your Tedix credits. Turn this on to let it move to a model Tedix runs."}{" "}
							A call that Tedix pays for never moves to your own key or gateway.
						</Text>
					</PopoverContent>
				</Popover>
				<Text as="span" role="caption" tone="secondary">
					{tedixIncluded && !creditsOff ? "On" : "Own providers only"}
				</Text>
			</span>
			<Switch
				aria-label="Fall back to Tedix included"
				checked={tedixIncluded && !creditsOff}
				disabled={!canEdit || busy || creditsOff}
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
	spendState: QueryState & { error: unknown };
	testing: boolean;
	canEdit: boolean;
	busy: boolean;
	onToggle: (enabled: boolean) => void;
	actions: ProviderActions;
}) {
	const showsSpend = hasOwnCredential(provider);
	const spendError =
		showsSpend && spendState.isError
			? errorMessage(spendState.error, "Could not load provider spend.")
			: undefined;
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
						{showsSpend && (
							<Text
								as="span"
								role="caption"
								tone="secondary"
								className="tabular-nums sm:w-28 sm:text-end"
								title={spendError}
							>
								{spendState.isPending
									? "Loading spend…"
									: spendError
										? "Spend unavailable"
										: spendLabel}
							</Text>
						)}
					</span>
				</span>
			</button>
			{spendError && (
				<Button
					type="button"
					size="xs"
					variant="ghost"
					aria-label={`Retry loading spend for ${provider.name}`}
					aria-description={spendError}
					disabled={spendState.isFetching}
					onClick={() => void spendState.refetch()}
				>
					Retry
				</Button>
			)}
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
