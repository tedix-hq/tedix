/**
 * Pay-as-you-go. Off by default: when the included and top-up credits run
 * out, new work stops. Only an owner can turn it on with a monthly euro
 * cap; extra credits are then billed at €0.01 each until the cap.
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Warning } from "@phosphor-icons/react";
import { useState } from "react";
import { BillingCard } from "@/components/billing-card";
import { SettingsRow } from "@/components/kumo/settings-row";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import {
	type CreditPayAsYouGo,
	MAX_PAY_AS_YOU_GO_CAP_EUROS,
	microsToCredits,
	parseEuroCapMicros,
} from "@/lib/billing-credits";
import { formatBillingAmount } from "@/lib/billing-price";
import { formatCount } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { billingOverviewQueryOptions } from "@/lib/query-options/billing";

function capEuros(micros: number | null): string {
	return micros === null ? "" : String(micros / 1_000_000);
}

/** A monthly euro limit: the amount, and what it buys or why it is refused. */
export function MonthlyCapField({
	id,
	label,
	value,
	onChange,
	disabled,
	describe,
}: {
	id: string;
	label: string;
	value: string;
	onChange: (value: string) => void;
	disabled: boolean;
	/** The hint for a valid amount, given the credits it buys. */
	describe: (credits: string) => string;
}) {
	const micros = parseEuroCapMicros(value);
	return (
		<div className="grid gap-2">
			<Label htmlFor={id}>
				<span id={`${id}-label`}>{label}</span>
			</Label>
			<Input
				id={id}
				aria-labelledby={`${id}-label`}
				type="number"
				inputMode="decimal"
				min={0}
				step="1"
				value={value}
				disabled={disabled}
				aria-invalid={micros === null}
				aria-describedby={`${id}-description`}
				onChange={(event) => onChange(event.target.value)}
			/>
			<Text
				id={`${id}-description`}
				tone={micros === null ? "error" : "secondary"}
			>
				{micros === null
					? `Enter an amount above €0 and at most €${formatCount(MAX_PAY_AS_YOU_GO_CAP_EUROS)}.`
					: describe(formatCount(microsToCredits(micros)))}
			</Text>
		</div>
	);
}

export function BillingPayAsYouGoSection({
	payAsYouGo,
}: {
	payAsYouGo: CreditPayAsYouGo;
}) {
	const queryClient = useQueryClient();
	return (
		<PayAsYouGoForm
			key={`${payAsYouGo.enabled}:${payAsYouGo.monthlyCapMicros}`}
			settings={payAsYouGo}
			onSaved={() =>
				queryClient.invalidateQueries({
					queryKey: billingOverviewQueryOptions().queryKey,
				})
			}
		/>
	);
}

function PayAsYouGoForm({
	settings,
	onSaved,
}: {
	settings: CreditPayAsYouGo;
	onSaved: () => void;
}) {
	const [enabled, setEnabled] = useState(settings.enabled);
	const [cap, setCap] = useState(capEuros(settings.monthlyCapMicros));
	const capMicros = parseEuroCapMicros(cap);
	const capInvalid = enabled && capMicros === null;
	const dirty =
		enabled !== settings.enabled ||
		(enabled && capMicros !== settings.monthlyCapMicros);
	const capReached =
		settings.enabled &&
		settings.monthlyCapMicros !== null &&
		settings.spentMicros >= settings.monthlyCapMicros;
	const mutation = useMutation({
		mutationFn: () =>
			osApi.billing.setPayAsYouGo({
				enabled,
				monthlyCapMicros: enabled ? capMicros : null,
			}),
		onSuccess: onSaved,
	});

	return (
		<BillingCard
			title="Pay-as-you-go"
			actions={capReached && <Badge variant="error">Cap reached</Badge>}
			bodyClassName="grid gap-4"
		>
			{capReached && (
				<Alert variant="destructive">
					<Warning aria-hidden />
					<AlertTitle>Monthly pay-as-you-go cap reached</AlertTitle>
					<AlertDescription>
						New work has stopped until next month. Raise the cap or buy a credit
						pack to continue now.
					</AlertDescription>
				</Alert>
			)}
			<SettingsRow
				className="grid-cols-[minmax(0,1fr)_auto] items-center border-b border-kumo-hairline px-0 pt-0"
				description="Extra credits cost €0.01 each, up to your monthly cap."
				title={
					<Label htmlFor="pay-as-you-go-enabled">
						Keep working past my credits
					</Label>
				}
			>
				<Switch
					id="pay-as-you-go-enabled"
					aria-label="Keep working past my credits"
					checked={enabled}
					disabled={mutation.isPending}
					onCheckedChange={setEnabled}
				/>
			</SettingsRow>
			{enabled && (
				<MonthlyCapField
					id="pay-as-you-go-cap"
					label="Monthly cap (EUR)"
					value={cap}
					onChange={setCap}
					disabled={mutation.isPending}
					describe={(credits) =>
						`Up to ${credits} extra credits a month. You are never billed more than the cap.`
					}
				/>
			)}
			<Text tone="secondary">
				This month: {formatBillingAmount(settings.spentMicros, "eur")}{" "}
				pay-as-you-go
				{settings.enabled && settings.monthlyCapMicros !== null
					? ` of ${formatBillingAmount(settings.monthlyCapMicros, "eur")} cap`
					: ""}
				.
			</Text>
			<div className="flex items-center gap-3">
				<Button
					onClick={() => mutation.mutate()}
					disabled={!dirty || capInvalid || mutation.isPending}
				>
					{mutation.isPending ? "Saving…" : "Save"}
				</Button>
				{mutation.isError && (
					<Text tone="error">
						{errorMessage(
							mutation.error,
							"Pay-as-you-go settings could not be saved",
						)}
					</Text>
				)}
			</div>
		</BillingCard>
	);
}
