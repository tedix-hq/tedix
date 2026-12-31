import { germanCopy } from "@/shared/os-copy-de";
import { CaretRight } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { BillingOverview } from "@tedix/api-contract/schemas/billing";
import { monthlyAllowanceCredits } from "@tedix/api-contract/utils/credit-pricing";
import { summarizeAccounts } from "@/components/connections-status-summary";
import {
	creditsLeft,
	creditsPaused,
	creditsTooLowForReply,
} from "@/lib/billing-credits";
import { formatCount, formatCredits } from "@/lib/format";
import { AdminAutomationInventory } from "@/components/admin-automation-inventory";
import { canAccessAdminSection } from "@/components/admin-layout";
import { AdminScheduleHealth } from "@/components/admin-schedule-health";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Link } from "@/components/kumo/link";
import { Collection, SettingsSection } from "@/components/kumo/page";
import { SettingsRows } from "@/components/kumo/settings-row";
import { Text } from "@/components/kumo/text";
import { ListState } from "@/components/list-state";
import { billingOverviewQueryOptions } from "@/lib/query-options/billing";
import {
	connectionsOverviewQueryOptions,
	connectionsPageInput,
} from "@/lib/query-options/connections";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

type OverviewStatus = {
	label: string;
	variant: BadgeVariant;
	detail: string;
};

function creditStatus({
	account,
	plan,
	credits,
	admission,
}: BillingOverview): OverviewStatus {
	const left = creditsLeft(credits);
	const allowance = monthlyAllowanceCredits(credits);
	const detail = [
		germanCopy(`${plan.name} plan`, `Tarif: ${plan.name}`),
		allowance
			? germanCopy(
					`${formatCount(credits.usedCredits)} of ${formatCredits(allowance)} used`,
					`${formatCount(credits.usedCredits)} von ${formatCount(allowance)} Guthabenpunkten verbraucht`,
				)
			: germanCopy(
					`${formatCredits(credits.usedCredits)} used`,
					`Verbraucht: ${formatCount(credits.usedCredits)}`,
				),
		germanCopy(
			`${formatCredits(left.plan)} left from ${account.status === "trial" ? "trial" : "plan"}`,
			`${account.status === "trial" ? "Testguthaben" : "Tarifguthaben"} übrig: ${formatCount(left.plan)}`,
		),
		left.packs > 0 &&
			germanCopy(
				`${formatCredits(left.packs)} in packs`,
				`Aus Paketen: ${formatCount(left.packs)}`,
			),
		credits.setAsideCredits > 0 &&
			germanCopy(
				`${formatCredits(credits.setAsideCredits)} set aside`,
				`Reserviert: ${formatCount(credits.setAsideCredits)}`,
			),
		credits.payAsYouGo.enabled &&
			germanCopy("Pay-as-you-go enabled", "Abrechnung nach Verbrauch aktiv"),
	]
		.filter(Boolean)
		.join(" · ");
	if (admission.blockingReason === "billing_period_inactive")
		return {
			label: germanCopy("Billing period ended", "Abrechnungszeitraum beendet"),
			variant: "warning",
			detail,
		};
	if (creditsPaused(credits))
		return {
			label: germanCopy("No credits left", "Kein Guthaben mehr"),
			variant: "warning",
			detail,
		};
	if (creditsTooLowForReply(credits))
		return {
			label: germanCopy(
				"Too few credits to start a reply",
				"Zu wenig Guthaben für eine Antwort",
			),
			variant: "warning",
			detail,
		};
	return {
		label: germanCopy("Credit balance", "Guthaben"),
		variant: "outline",
		detail,
	};
}

function StatusRow({
	to,
	title,
	status,
}: {
	to?: string;
	title: string;
	status: OverviewStatus;
}) {
	const className =
		"flex w-full min-w-0 items-center gap-3! rounded-none! px-4 py-3 max-sm:flex-col max-sm:items-start max-sm:gap-2!";
	const content = (
		<>
			<div className="min-w-0 flex-1">
				<Text weight="medium">{title}</Text>
				<Text
					role="label"
					tone="secondary"
					className="mt-1 break-words"
					data-row-description
				>
					{status.detail}
				</Text>
			</div>
			<Badge variant={status.variant} className="shrink-0">
				{status.label}
			</Badge>
		</>
	);
	if (!to) return <div className={className}>{content}</div>;
	return (
		<Link variant="collection" className={className} href={to}>
			{content}
			<CaretRight
				className="shrink-0 text-kumo-subtle max-sm:hidden"
				size={14}
			/>
		</Link>
	);
}

/**
 * What needs attention in the organization, at the top of Organization
 * overview: connected accounts and credits, with links for admins. Rows the
 * caller cannot read are left out; platform admins also see maintenance
 * health and the automation inventory.
 */
export function OrganizationStatusSummary() {
	const context = useOsOperationalContext();
	const authority = context.data?.authority;
	const canOpenAdmin = authority && canAccessAdminSection(authority);
	const can = (permission: "apps:read" | "billing:read") =>
		authority?.permissions.includes(permission) ||
		authority?.machineScopes.includes(permission) ||
		false;
	const canReadConnections = can("apps:read");
	const canReadBilling = can("billing:read");
	const connections = useQuery({
		...connectionsOverviewQueryOptions(connectionsPageInput("organization")),
		enabled: canReadConnections,
	});
	const billing = useQuery({
		...billingOverviewQueryOptions(),
		enabled: canReadBilling,
	});
	let connectionsStatus: OverviewStatus | null = null;
	if (connections.data) {
		const { total, attention, title, uncheckedNote } = summarizeAccounts(
			connections.data.rows,
		);
		const partial =
			uncheckedNote ||
			connections.data.hasMore ||
			!connections.data.verificationComplete ||
			!connections.data.referencesComplete;
		connectionsStatus = {
			label: attention.length
				? germanCopy("Needs attention", "Bitte prüfen")
				: partial
					? germanCopy("Not fully checked", "Prüfung unvollständig")
					: total
						? germanCopy("All signed in", "Alle angemeldet")
						: germanCopy("No accounts", "Keine Konten"),
			variant: attention.length ? "warning" : partial ? "secondary" : "outline",
			detail: total
				? `${title}.${uncheckedNote}`
				: germanCopy(
						"No accounts are connected to this organization.",
						"Mit dieser Organisation sind keine Konten verbunden.",
					),
		};
	}
	const billingStatus = billing.data ? creditStatus(billing.data) : null;

	const rows = [
		...(canReadConnections
			? [
					{
						title: germanCopy("Connected accounts", "Verbundene Konten"),
						to: "/admin/connections",
						status: connectionsStatus,
						query: connections,
						needsAttention:
							connectionsStatus?.variant === "warning" || connections.isError,
					},
				]
			: []),
		...(canReadBilling
			? [
					{
						title: germanCopy("Plan and credits", "Tarif und Guthaben"),
						to: "/admin/billing",
						status: billingStatus,
						query: billing,
						needsAttention:
							billingStatus?.variant === "warning" || billing.isError,
					},
				]
			: []),
	].sort((a, b) => Number(b.needsAttention) - Number(a.needsAttention));

	return (
		<>
			{rows.length > 0 ? (
				<SettingsSection
					heading="Status"
					description={germanCopy(
						"What needs attention in this organization.",
						"Was du in dieser Organisation prüfen solltest.",
					)}
					aria-label="Status"
				>
					<SettingsRows className="overflow-hidden">
						<Collection appearance="inline" aria-label="Status">
							{rows.map(({ title, to, status, query }) => (
								<li key={to}>
									<ListState
										query={query}
										label={title.toLowerCase()}
										rows={1}
										isEmpty={false}
										empty={null}
									>
										{status ? (
											<StatusRow
												title={title}
												to={canOpenAdmin ? to : undefined}
												status={status}
											/>
										) : null}
									</ListState>
								</li>
							))}
						</Collection>
					</SettingsRows>
				</SettingsSection>
			) : null}
			{authority?.permissions.includes("platform:admin") ? (
				<>
					<AdminScheduleHealth />
					<AdminAutomationInventory />
				</>
			) : null}
		</>
	);
}
