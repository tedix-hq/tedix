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

/** Bring the switch into view for a link that names it. */
function showWhenLinked(element: HTMLElement | null) {
	if (globalThis.location?.hash === "#tedix-credits")
		element?.scrollIntoView({ block: "center" });
}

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
		<div id="tedix-credits" ref={showWhenLinked}>
			<SettingsRow
				title="Tedix credits"
				description={
					off
						? "Off. In Chat settings, choose a model that uses your own key, gateway or connected computer. Tedix won’t charge your credits."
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
		</div>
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
	/** Its place in the order Tedix tries, from 1; none until it is set up. */
	position: number | undefined;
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
				aria-label={`${position ? `${position}. ` : ""}${provider.name}: details`}
				aria-description={testing ? "Testing connection" : status.detail}
				className="min-w-0 flex-1 gap-3 py-2.5 ps-3 text-start"
			>
				{position !== undefined && (
					<Text
						as="span"
						role="caption"
						tone="secondary"
						className="w-5 shrink-0 text-end tabular-nums max-sm:w-4"
					>
						{position}
					</Text>
				)}
				<ProviderLogo provider={provider} className="size-7" />
				<span className="grid min-w-0 flex-1 gap-1 sm:grid-cols-[minmax(0,1fr)_minmax(0,auto)] sm:items-center sm:gap-3">
					<span className="grid min-w-0 gap-0.5">
						<Text as="span" weight="medium" className="truncate">
							{provider.name}
						</Text>
						<Text
							as="span"
							role="caption"
							tone="secondary"
							className="truncate"
						>
							{KIND_LABELS[provider.kind]}
						</Text>
					</span>
					<span className="flex flex-wrap items-center gap-x-3 gap-y-1 sm:flex-col sm:items-end lg:flex-row lg:items-center lg:justify-end">
						{testing ? (
							<Badge appearance="dot" variant="info">
								Testing…
							</Badge>
						) : (
							<StatusBadge compact status={status} />
						)}
						{showsSpend && (
							<Text
								as="span"
								role="caption"
								tone="secondary"
								className="tabular-nums sm:w-32 sm:text-end"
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
					Try again
				</Button>
			)}
			{position !== undefined && (
				<Switch
					aria-label={`Enable ${provider.name}`}
					checked={provider.enabled}
					disabled={!canEdit || busy}
					onCheckedChange={(checked) => onToggle(checked === true)}
				/>
			)}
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
