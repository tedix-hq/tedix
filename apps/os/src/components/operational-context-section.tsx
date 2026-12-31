import type { OsCallerAuthority } from "@tedix/api-contract/schemas/user-settings";
import { useQuery } from "@tanstack/react-query";
import type { ComponentType, ReactNode } from "react";
import { canAccessAdminSection } from "@/components/admin-layout";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { SettingsRow, SettingsRows } from "@/components/kumo/settings-row";
import { OsRouterLink } from "@/components/kumo/link-provider";
import {
	SettingsSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { ListSkeleton } from "@/components/list-skeleton";
import {
	authoritySummary,
	inferenceAdmissionLabel,
	modelPolicySummary,
} from "@/components/settings-summaries";
import { membersListQueryOptions } from "@/lib/query-options/admin";
import { runtimeEntitlementsQueryOptions } from "@/lib/query-options/tedis";
import { errorMessage } from "@/lib/orpc-error";
import {
	formatCount,
	sentenceCase,
	useOsFormattingPreferences,
} from "@/lib/format";
import { absoluteTime } from "@/lib/time";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { germanCopy } from "@/shared/os-copy-de";

/** Injectable-link seam for tests that render without a RouterProvider. */
export type TeamMembersLinkProps = {
	to:
		| "/team"
		| "/admin/organization"
		| "/admin/billing"
		| "/account/connections";
	search?: { tab: "members" };
	className?: string;
	children?: ReactNode;
};
const DefaultTeamMembersLink: ComponentType<TeamMembersLinkProps> =
	OsRouterLink;

/**
 * The plain-English access summary is what a person reads first; the exact
 * role value, credential type, permission codes, and machine scopes stay
 * reachable under Advanced instead of fronting the row.
 */
function AuthorityDescription({
	authority,
	local,
}: {
	authority: OsCallerAuthority;
	local: boolean;
}) {
	const details: Array<[string, string]> = [];
	if (authority.role)
		details.push([germanCopy("Role", "Rolle"), authority.role]);
	if (authority.authType)
		details.push([
			germanCopy("Sign-in type", "Anmeldeart"),
			authority.authType,
		]);
	if (authority.permissions.length > 0)
		details.push([
			germanCopy("Permissions", "Berechtigungen"),
			authority.permissions.join(" · "),
		]);
	if (authority.machineScopes.length > 0)
		details.push([
			germanCopy("Machine permissions", "Geräteberechtigungen"),
			authority.machineScopes.join(" · "),
		]);
	return (
		<div className="grid gap-1">
			<span>{authoritySummary(authority, local)}</span>
			{details.length > 0 && (
				<Collapsible>
					<CollapsibleDefaultTrigger className="group/disclosure w-fit">
						{germanCopy("Advanced", "Erweitert")}
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<dl className="m-0 mt-1 grid gap-2">
							{details.map(([label, value]) => (
								<div className="grid gap-0.5" key={label}>
									<dt className="text-kumo-subtle">{label}</dt>
									<dd className="m-0 break-words font-mono text-kumo-default type-tedix-caption">
										{value}
									</dd>
								</div>
							))}
						</dl>
					</CollapsibleDefaultContent>
				</Collapsible>
			)}
		</div>
	);
}

export function OperationalContextSection({
	localEvaluation,
	localInferenceEnabled,
	MembersLinkComponent = DefaultTeamMembersLink,
}: {
	localEvaluation: boolean;
	localInferenceEnabled: boolean;
	MembersLinkComponent?: ComponentType<TeamMembersLinkProps>;
}) {
	useOsFormattingPreferences();
	const context = useOsOperationalContext();
	const entitlement = useQuery({
		...runtimeEntitlementsQueryOptions(),
		enabled: !localEvaluation,
		staleTime: 60_000,
	});

	const organizationId = context.data?.organization.id ?? "";
	const canOpenAdmin =
		!localEvaluation &&
		context.data &&
		canAccessAdminSection(context.data.authority);
	const canReadMembers =
		!localEvaluation &&
		context.data?.authority.permissions.includes("team:read") === true;
	const activeMembers = useQuery({
		...membersListQueryOptions({ organizationId, limit: 1, status: "active" }),
		enabled: canReadMembers && organizationId !== "",
		staleTime: 60_000,
	});
	const invitedMembers = useQuery({
		...membersListQueryOptions({
			organizationId,
			limit: 1,
			status: "invited",
		}),
		enabled: canReadMembers && organizationId !== "",
		staleTime: 60_000,
	});
	const memberCount = activeMembers.data?.pagination.total;
	const inviteCount = invitedMembers.data?.pagination.total;
	const membersSummary =
		memberCount === undefined || inviteCount === undefined
			? germanCopy(
					"View team members and their roles.",
					"Sieh dir die Teammitglieder und ihre Rollen an.",
				)
			: germanCopy(
					`${formatCount(memberCount)} ${memberCount === 1 ? "member" : "members"} · ${formatCount(inviteCount)} ${inviteCount === 1 ? "invite" : "invites"} pending`,
					`${formatCount(memberCount)} ${memberCount === 1 ? "Mitglied" : "Mitglieder"} · ${formatCount(inviteCount)} ${inviteCount === 1 ? "offene Einladung" : "offene Einladungen"}`,
				);

	return (
		<SettingsSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>
						{localEvaluation
							? germanCopy("Tedix on this Mac", "Tedix auf diesem Mac")
							: germanCopy("Organization details", "Organisationsdetails")}
					</SectionTitle>
					<SectionDescription>
						{localEvaluation
							? germanCopy(
									"Your local Tedix settings and services.",
									"Deine lokalen Einstellungen und Dienste für Tedix.",
								)
							: germanCopy(
									"Your organization, permissions and usage.",
									"Deine Organisation, Berechtigungen und Nutzung.",
								)}
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>

			{context.isPending && <ListSkeleton rows={2} rowClassName="h-20" />}
			{context.isError && (
				<LoadError
					title={
						localEvaluation
							? germanCopy(
									"Local settings are unavailable",
									"Lokale Einstellungen sind nicht verfügbar",
								)
							: germanCopy(
									"Organization details are unavailable",
									"Organisationsdetails sind nicht verfügbar",
								)
					}
					error={context.error}
					onRetry={() => {
						void context.refetch();
					}}
					retrying={context.isFetching}
				/>
			)}

			{context.data && (
				<SettingsRows>
					<SettingsRow
						title={
							localEvaluation
								? germanCopy("Local access", "Lokaler Zugriff")
								: context.data.organization.name
						}
						description={
							localEvaluation
								? germanCopy("Saved on this Mac", "Auf diesem Mac gespeichert")
								: `${context.data.organization.slug} · ${
										context.data.organization.type === "personal"
											? germanCopy(
													"Personal organization",
													"Persönliche Organisation",
												)
											: germanCopy("Organization", "Organisation")
									}`
						}
					>
						<Badge variant={context.data.authority.role ? "info" : "outline"}>
							{context.data.authority.role
								? sentenceCase(context.data.authority.role)
								: germanCopy("No role", "Keine Rolle")}
						</Badge>
					</SettingsRow>

					<SettingsRow
						title={
							localEvaluation
								? germanCopy(
										"What you can do on this Mac",
										"Was du auf diesem Mac tun kannst",
									)
								: germanCopy("What you can do", "Was du tun kannst")
						}
						description={
							<AuthorityDescription
								authority={context.data.authority}
								local={localEvaluation}
							/>
						}
					>
						{context.data.authority.crossTenantOverrideActive && (
							<Badge variant="warning">
								{germanCopy(
									"Acting in another organization",
									"In einer anderen Organisation aktiv",
								)}
							</Badge>
						)}
					</SettingsRow>

					{!localEvaluation && (
						<SettingsRow
							title={germanCopy("Purpose", "Zweck")}
							description={
								context.data.purpose.access === "restricted"
									? germanCopy(
											"Only owners and admins can read this organization's purpose.",
											"Nur die Administration und der Eigentümer dieser Organisation können ihren Zweck lesen.",
										)
									: context.data.purpose.charter
										? `${context.data.purpose.charter.status === "superseded" ? germanCopy("Replaced by a newer version · ", "Durch eine neuere Version ersetzt · ") : ""}${germanCopy("Review due", "Überprüfung fällig am")} ${absoluteTime(
												context.data.purpose.charter.reviewDueAt,
											)}`
										: germanCopy(
												"No purpose has been written for this organization yet.",
												"Für diese Organisation wurde noch kein Zweck festgehalten.",
											)
							}
						>
							{canOpenAdmin && (
								<Button
									render={<MembersLinkComponent to="/admin/organization" />}
									size="sm"
									variant="outline"
								>
									{germanCopy("Manage", "Verwalten")}
								</Button>
							)}
						</SettingsRow>
					)}

					<SettingsRow
						title={
							localEvaluation
								? germanCopy("AI replies", "KI-Antworten")
								: germanCopy("AI usage and limits", "KI-Nutzung und Limits")
						}
						description={
							localEvaluation
								? localInferenceEnabled
									? germanCopy(
											"AI replies are on.",
											"KI-Antworten sind aktiviert.",
										)
									: germanCopy(
											"AI replies are off.",
											"KI-Antworten sind deaktiviert.",
										)
								: entitlement.isPending
									? germanCopy("Loading AI usage…", "KI-Nutzung wird geladen …")
									: entitlement.isError
										? `${germanCopy("AI usage could not be loaded.", "Die KI-Nutzung konnte nicht geladen werden.")} ${errorMessage(entitlement.error, germanCopy("Try again.", "Versuche es erneut."))}`
										: entitlement.data?.entitlement
											? `${entitlement.data.entitlement.planName} · ${inferenceAdmissionLabel(
													{
														active: entitlement.data.entitlement.active,
														localEvaluation,
														localInferenceEnabled,
													},
												)} · ${modelPolicySummary(entitlement.data.modelPolicy)}`
											: germanCopy(
													"No AI plan is set up, so AI cannot run in this organization.",
													"Ohne KI-Tarif kann diese Organisation keine KI nutzen.",
												)
						}
					>
						{!localEvaluation && entitlement.isError && (
							<Button
								size="sm"
								variant="outline"
								onClick={() => void entitlement.refetch()}
							>
								{germanCopy("Try again", "Erneut versuchen")}
							</Button>
						)}
						{!localEvaluation && canOpenAdmin && (
							<Button
								render={<MembersLinkComponent to="/admin/billing" />}
								size="sm"
								variant="outline"
							>
								{germanCopy("Billing", "Abrechnung")}
							</Button>
						)}
					</SettingsRow>

					<SettingsRow
						title={germanCopy("Connections", "Verbindungen")}
						description={
							localEvaluation
								? germanCopy(
										"Manage accounts you connect to Tedix on this Mac.",
										"Verwalte Konten, die du auf diesem Mac mit Tedix verbindest.",
									)
								: germanCopy(
										"Check and manage your personal accounts.",
										"Prüfe und verwalte deine persönlichen Konten.",
									)
						}
					>
						<Button
							render={<MembersLinkComponent to="/account/connections" />}
							size="sm"
							variant="outline"
						>
							{germanCopy("Manage", "Verwalten")}
						</Button>
					</SettingsRow>

					{canReadMembers && (
						<SettingsRow
							title={germanCopy("Members and roles", "Mitglieder und Rollen")}
							description={membersSummary}
						>
							<Button
								render={
									<MembersLinkComponent
										search={{ tab: "members" }}
										to="/team"
									/>
								}
								size="sm"
								variant="outline"
							>
								{germanCopy("Members", "Mitglieder")}
							</Button>
						</SettingsRow>
					)}
				</SettingsRows>
			)}
		</SettingsSection>
	);
}
