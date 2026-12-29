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
	// Only providers that something can check; the others have no result to wait for.
	const on = rows.filter(
		({ status }) => !["Off", "On", "Needs a computer"].includes(status.label),
	);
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
						? "All checked providers are working"
						: `${working.length} working · ${on.length - working.length} awaiting a check`}
				</AlertTitle>
				{working.length < on.length && (
					<AlertDescription>
						Open a provider to review its connection.
					</AlertDescription>
				)}
			</Alert>
		);
	const first = attention[0]!;
	const listed = attention
		.slice(0, 4)
		.map(({ name, status }) =>
			status.label === "Error"
				? `${name}: its last call or check failed`
				: `${name}: ${status.label}`,
		)
		.join(" · ");
	const more =
		attention.length > 4 ? ` · and ${attention.length - 4} more` : "";
	return (
		<Alert
			variant="warning"
			aria-label="Provider status"
			action={
				<Button variant="outline" size="sm" onClick={() => onReview(first.id)}>
					Review {first.name}
				</Button>
			}
		>
			<WarningCircle aria-hidden />
			<AlertTitle>
				{attention.length === 1
					? "1 provider needs attention"
					: `${attention.length} providers need attention`}
			</AlertTitle>
			<AlertDescription>
				{listed}
				{more}.
				{first.status.label === "Error"
					? " Open it and choose Test connection to see why and what to do."
					: null}
			</AlertDescription>
		</Alert>
	);
}
