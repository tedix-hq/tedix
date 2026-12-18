import { type RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Switch } from "@/components/kumo/switch";
import { SettingsRow } from "@/components/kumo/settings-row";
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
		<SettingsRow
			title="Tedix credits"
			description={
				off
					? "Off. Nothing is billed to your credits. Chat uses Claude Code on each person's own computer and waits while it is offline; other AI features need your own key or gateway."
					: "On. Tedix may run AI for this organization and bill it to your credits. Turn off to use only your own subscriptions, keys and gateways."
			}
		>
			<Switch
				aria-label="Tedix credits"
				checked={!off}
				disabled={!canEdit || busy}
				onCheckedChange={(checked) => onChange(checked === true)}
			/>
		</SettingsRow>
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
		<SettingsRow
			title="Fall back to Tedix included"
			description={
				creditsOff
					? "Unavailable while Tedix credits are off. A failing own key or gateway stops the call."
					: tedixIncluded
						? "On. When your own key or gateway fails, the call moves to a model Tedix runs and is billed to your credits."
						: "Off. When your own key or gateway fails, the call stops and nothing is billed to your credits."
			}
		>
			<Switch
				aria-label="Fall back to Tedix included"
				checked={tedixIncluded && !creditsOff}
				disabled={!canEdit || busy || creditsOff}
				onCheckedChange={(checked) => onChange(checked === true)}
			/>
		</SettingsRow>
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
			<Button
				type="button"
				variant="ghost"
				multiline
				onClick={actions.onDetails}
				aria-label={`${position}. ${provider.name}: details`}
				className="min-w-0 flex-1 gap-3 py-2.5 ps-3 text-start"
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
			</Button>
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
