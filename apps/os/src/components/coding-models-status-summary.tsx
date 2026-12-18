import { CheckCircle, WarningCircle } from "@phosphor-icons/react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { type ProviderStatus } from "./coding-models-status";

type Row = { id: string; name: string; status: ProviderStatus };

/**
 * Leads the provider list with what needs doing: the providers that are on but
 * not working, and one action that opens the first of them.
 */
export function ProvidersStatusSummary({
	rows,
	onReview,
}: {
	rows: readonly Row[];
	onReview: (id: string) => void;
}) {
	const on = rows.filter(({ status }) => status.label !== "Off");
	if (on.length === 0) return null;
	const attention = on.filter(
		({ status }) => status.variant === "error" || status.variant === "warning",
	);
	const working = on.filter(({ status }) => status.variant === "success");
	if (attention.length === 0)
		return (
			<Alert variant="info" aria-label="Provider status">
				<CheckCircle aria-hidden />
				<AlertTitle>
					{working.length === on.length
						? `All ${on.length} providers that are on are working`
						: `${working.length} of ${on.length} providers that are on are working`}
				</AlertTitle>
				{working.length < on.length && (
					<AlertDescription>
						The others have no recent check yet.
					</AlertDescription>
				)}
			</Alert>
		);
	const first = attention[0]!;
	const listed = attention
		.slice(0, 4)
		.map(({ name, status }) => `${name}: ${status.label}`)
		.join(" · ");
	const more =
		attention.length > 4 ? ` · and ${attention.length - 4} more` : "";
	return (
		<Alert
			variant="warning"
			aria-label="Provider status"
			action={
				<Button variant="default" size="sm" onClick={() => onReview(first.id)}>
					Review {first.name}
				</Button>
			}
		>
			<WarningCircle aria-hidden />
			<AlertTitle>
				{attention.length === 1
					? "1 provider that is on is not working"
					: `${attention.length} providers that are on are not working`}
			</AlertTitle>
			<AlertDescription>
				{listed}
				{more}.
			</AlertDescription>
		</Alert>
	);
}
