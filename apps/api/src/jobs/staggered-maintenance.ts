import { nextSkillScheduleFireAt } from "@tedix/api-contract/utils/cron-schedule";

// Odd-minute maintenance stays off the frequent even-minute installation tick.
export const MAINTENANCE_TRIGGER = "1-59/2 * * * *";
export const MAINTENANCE_CRONS = {
	"decision-outcome-labeller": "1,31 * * * *",
	"mcp-scan": "35 1 * * *",
	"site-reconciliation": "3 * * * *",
	"external-agent-mcp-client-reaper": "5 * * * *",
	"recurring-work": "7 * * * *",
	"site-versions": "13 2 * * *",
	"cms-template-upstream": "41 3 * * 1",
	"daily-billing-and-catalog-maintenance": "17 2 * * *",
	"cloudflare-billable-usage": "19 2 * * *",
	"gateway-cost-reconciliation": "23 2 * * *",
	"output-asset-gc": "13 3 * * *",
	"tedi-access-key-rotation": "19 3 * * *",
	"tool-test-and-quality": "13 6 * * *",
	"content-sync": "13 7 * * *",
	"routing-retune": "47 4 * * *",
	"routing-calibration": "53 4 * * *",
	"factory-weight-update": "17 7 * * *",
	"capture-health-heartbeat": "19 7 * * *",
	"platform-health-digest": "13 8 * * *",
	"cost-anomaly-check": "13 9 * * *",
	"models-dev-sync": "29 3 * * *",
	"provider-connection-checks": "33 * * * *",
	"provider-credit-refresh": "37 */3 * * *",
	"tedi-mcp-access-health": "25 */6 * * *",
	"d1-retention": "11,27,41,57 * * * *",
	"identity-routing-cache-expiry": "9,39 * * * *",
} as const;

export function maintenanceIsDue(
	id: keyof typeof MAINTENANCE_CRONS,
	event: Pick<ScheduledController, "cron" | "scheduledTime">,
): boolean {
	// Provider timestamps can include seconds; cron due decisions use UTC minutes.
	const scheduledMinute = Math.floor(event.scheduledTime / 60_000) * 60_000;
	return (
		event.cron === MAINTENANCE_TRIGGER &&
		Date.parse(
			nextSkillScheduleFireAt(MAINTENANCE_CRONS[id], scheduledMinute - 60_000),
		) === scheduledMinute
	);
}
