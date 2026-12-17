import { type RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import { useId, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Meter } from "@/components/kumo/meter";
import { Skeleton } from "@/components/kumo/skeleton";
import { Surface } from "@/components/kumo/surface";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import { formatCount, formatUsd } from "@/lib/format";
import { absoluteDate, absoluteTime } from "@/lib/time";
import { type ProviderSummary } from "@/lib/runner-policy-providers-read";
import {
	hasOwnCredential,
	type ProviderSpend,
	type QueryState,
} from "./coding-models-shared";

export function SpendBar({
	costUsd,
	limitUsd,
}: {
	costUsd: number;
	limitUsd: number;
}) {
	return (
		<Meter
			className="w-full max-w-72"
			label={`${formatUsd(costUsd)} of ${formatUsd(limitUsd)} this month`}
			value={Math.min(costUsd, limitUsd)}
			max={limitUsd}
			indicatorClassName={costUsd >= limitUsd ? "bg-kumo-danger" : undefined}
		/>
	);
}

function DailySpendChart({ daily }: { daily: ProviderSpend["daily"] }) {
	const max = Math.max(...daily.map((d) => d.costUsd), 0.000001);
	const firstDay = daily[0]?.day;
	const lastDay = daily[daily.length - 1]?.day;
	return (
		<div className="grid gap-1">
			<Text role="caption" tone="secondary">
				Spend per day (UTC)
			</Text>
			<div
				className="flex h-24 items-end gap-0.5"
				role="img"
				aria-label={`Daily spend this month: ${daily
					.map((d) => `${absoluteDate(d.day)} ${formatUsd(d.costUsd)}`)
					.join(", ")}`}
			>
				{daily.map((d) => (
					<div
						key={d.day}
						title={`${absoluteDate(d.day)}: ${formatUsd(d.costUsd)}, ${formatCount(d.calls)} calls`}
						className="min-w-1 flex-1 rounded-t bg-kumo-brand"
						style={{ height: `${Math.max((d.costUsd / max) * 100, 2)}%` }}
					/>
				))}
			</div>
			<div className="flex justify-between">
				<Text role="caption" tone="secondary">
					{firstDay && absoluteDate(firstDay)}
				</Text>
				<Text role="caption" tone="secondary">
					{lastDay && absoluteDate(lastDay)}
				</Text>
			</div>
		</div>
	);
}

export function UsageTab({
	provider,
	live,
	spend,
	spendState,
}: {
	provider: RunnerProvider;
	live: ProviderSummary | undefined;
	spend: ProviderSpend | undefined;
	spendState: QueryState;
}) {
	if (hasOwnCredential(provider)) {
		if (spendState.isPending)
			return (
				<div
					className="grid gap-4"
					role="status"
					aria-busy="true"
					aria-label="Loading this month's usage"
				>
					<div className="grid grid-cols-2 gap-3">
						<Skeleton className="h-16" />
						<Skeleton className="h-16" />
					</div>
					<Skeleton className="h-24" />
				</div>
			);
		if (spendState.isError)
			return (
				<LoadError
					title="Usage could not be loaded"
					error={spendState.error}
					onRetry={() => spendState.refetch()}
					retrying={spendState.isFetching}
				/>
			);
		const limit = provider.monthlySpendLimitUsd;
		return (
			<div className="grid gap-4">
				<div className="grid grid-cols-2 gap-3">
					<Surface className="grid gap-1 p-3">
						<Text role="caption" tone="secondary">
							Spend this month
						</Text>
						<Text role="metric">{formatUsd(spend?.costUsd ?? 0)}</Text>
					</Surface>
					<Surface className="grid gap-1 p-3">
						<Text role="caption" tone="secondary">
							Calls this month
						</Text>
						<Text role="metric">{formatCount(spend?.calls ?? 0)}</Text>
					</Surface>
				</div>
				{spend?.unpricedCalls ? (
					<Text role="caption" tone="secondary">
						Calls without a price, excluded from spend (
						{formatCount(spend.unpricedCalls)})
					</Text>
				) : null}
				{limit !== undefined ? (
					<SpendBar costUsd={spend?.costUsd ?? 0} limitUsd={limit} />
				) : (
					<Text role="caption" tone="secondary">
						No spend limit. Set one from the menu.
					</Text>
				)}
				{spend && spend.daily.length > 0 && (
					<DailySpendChart daily={spend.daily} />
				)}
				{spend && spend.models.length > 0 && (
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead scope="col">Model</TableHead>
								<TableHead scope="col" className="text-right">
									Tokens
								</TableHead>
								<TableHead scope="col" className="text-right">
									Calls
								</TableHead>
								<TableHead scope="col" className="text-right">
									Cost
								</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{spend.models.map((m) => (
								<TableRow key={m.model}>
									<TableCell className="whitespace-normal break-all">
										{m.model}
									</TableCell>
									<TableCell className="text-right tabular-nums">
										{formatCount(m.tokens)}
									</TableCell>
									<TableCell className="text-right tabular-nums">
										{formatCount(m.calls)}
									</TableCell>
									<TableCell className="text-right tabular-nums">
										{formatUsd(m.costUsd)}
									</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				)}
				<Text role="caption" tone="secondary">
					{spend
						? provider.gateway
							? "Estimated from calls Tedix sent through this gateway."
							: "Estimated from priced calls; updates about every 15 minutes."
						: "No calls recorded yet this month. Usage shows here once chat or coding routes through this provider."}
				</Text>
			</div>
		);
	}
	if (provider.kind === "subscription" && live?.allowanceLeftPercent != null)
		return (
			<div className="grid gap-2">
				<Meter
					className="max-w-72"
					label="Allowance left"
					value={live.allowanceLeftPercent}
					max={100}
				/>
				{live.resetsAt && (
					<Text role="caption" tone="secondary">
						Resets {absoluteTime(live.resetsAt)}.
					</Text>
				)}
			</div>
		);
	return (
		<Text role="caption" tone="secondary">
			{provider.kind === "tedix_included"
				? "Billed to your Tedix credits. See Usage in the sidebar for totals."
				: provider.kind === "subscription"
					? "Your plan's allowance shows here once one of your computers reports it."
					: "Runs on your own machines; Tedix does not bill or count these calls."}
		</Text>
	);
}

const MAX_SPEND_LIMIT_USD = 10_000_000;

export function SpendLimitDialog({
	open,
	onOpenChange,
	providerId,
	provider,
	busy,
	onSave,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	providerId: string | null;
	provider: RunnerProvider | undefined;
	busy: boolean;
	onSave: (limitUsd: number | null) => void;
}) {
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent size="sm" showCloseButton>
				<DialogHeader>
					<DialogTitle>
						Spend limit for {provider?.name ?? "provider"}
					</DialogTitle>
					<DialogDescription>
						Tedix stops sending calls here once this month's spend reaches the
						limit. Leave it empty for no limit.
					</DialogDescription>
				</DialogHeader>
				<SpendLimitForm
					key={providerId}
					saved={provider?.monthlySpendLimitUsd}
					busy={busy}
					onCancel={() => onOpenChange(false)}
					onSave={onSave}
				/>
			</DialogContent>
		</Dialog>
	);
}

function SpendLimitForm({
	saved,
	busy,
	onCancel,
	onSave,
}: {
	saved: number | undefined;
	busy: boolean;
	onCancel: () => void;
	onSave: (limitUsd: number | null) => void;
}) {
	const [limit, setLimit] = useState(saved === undefined ? "" : String(saved));
	const parsed = limit.trim() === "" ? null : Number(limit);
	const errorId = useId();
	const valid =
		parsed === null ||
		(Number.isFinite(parsed) && parsed > 0 && parsed <= MAX_SPEND_LIMIT_USD);
	return (
		<form
			className="grid gap-4"
			onSubmit={(event) => {
				event.preventDefault();
				if (valid && !busy && (parsed ?? undefined) !== saved) onSave(parsed);
			}}
		>
			<label className="grid gap-1.5">
				<Text role="label" weight="medium">
					US dollars a month
				</Text>
				<Input
					size="sm"
					inputMode="decimal"
					autoFocus
					placeholder="No spend limit"
					value={limit}
					aria-invalid={valid ? undefined : true}
					aria-describedby={valid ? undefined : errorId}
					onChange={(event) => setLimit(event.target.value)}
				/>
				{!valid && (
					<Text role="caption" tone="error" id={errorId} aria-live="polite">
						Enter an amount above zero and up to{" "}
						{formatCount(MAX_SPEND_LIMIT_USD)}, or leave it empty.
					</Text>
				)}
			</label>
			<DialogFooter>
				<Button type="button" size="sm" variant="ghost" onClick={onCancel}>
					Cancel
				</Button>
				<Button
					type="submit"
					size="sm"
					disabled={busy || !valid || (parsed ?? undefined) === saved}
				>
					{parsed === null && saved !== undefined
						? "Remove limit"
						: "Save limit"}
				</Button>
			</DialogFooter>
		</form>
	);
}
