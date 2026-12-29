import type { BillingOverview } from "@tedix/api-contract/schemas/billing";
import { formatDateTime } from "@/lib/time";

export function formatResetDate(periodEnd: string, year = false): string {
	return formatDateTime(new Date(periodEnd), {
		month: "long",
		...(year ? { year: "numeric" } : {}),
		day: "numeric",
		timeZone: "UTC",
	});
}

export function creditPeriodLabel(
	end: string,
	status?: BillingOverview["account"]["status"],
	accessEndsAt?: string | null,
): string {
	if (Date.parse(end) <= Date.now())
		return `Period ended ${formatResetDate(end, true)}`;
	if (status === "trial") return `Trial ends ${formatResetDate(end)}`;
	if (accessEndsAt && Date.parse(accessEndsAt) <= Date.parse(end))
		return `Ends ${formatResetDate(accessEndsAt, true)}`;
	const label = status === "cancelled" ? "Period ends" : "Renews";
	return `${label} ${formatResetDate(end, true)}`;
}
