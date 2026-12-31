import { germanCopy } from "@/shared/os-copy-de";
import { WorkspaceAppRenderer } from "@/components/workspace-app-renderer";
import { AgentIdentityStatusApp } from "@/components/agent-identity-status-app";
import { AgentValidationReliabilityApp } from "@/components/agent-validation-reliability-app";
import { ConnectedRunners } from "@/components/connected-runners";
import { OrganizationStatusSummary } from "@/components/organization-status-summary";
import { DesktopSettingsSections } from "@/components/desktop-settings";
import { ORGANIZATION_DOMAIN_ENTRY } from "@tedix/api-contract/schemas/organization-domains";
import { CREDIT_ALLOWANCE_ENTRY } from "@tedix/api-contract/schemas/billing-credits";
import { ROUTING_MODE_ENTRY } from "@tedix/api-contract/schemas/routing-mode";
import { CODING_MODELS_ENTRY } from "@tedix/api-contract/schemas/runner-policy";
import { WebPushSettings } from "@/components/web-push-settings";
import { SETTINGS_PAGES, type SettingsPageId } from "@/lib/os-settings-pages";
import { resolveOsTenant } from "@/shared/os-tenant";
import type { ComponentType } from "react";
import { useEffect } from "react";
import { CodeInline } from "@/components/kumo/code";
import { LoadError } from "@/components/kumo/alert";
import { SettingsRow, SettingsRows } from "@/components/kumo/settings-row";
import { SettingsSection } from "@/components/kumo/page";
import { PageShell } from "@/components/kumo/page-shell";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import {
	OperationalContextSection,
	type TeamMembersLinkProps,
} from "@/components/operational-context-section";
import { PersonalAgentEnrollments } from "@/components/personal-agent-enrollments";
import { PersonalAgentValue } from "@/components/personal-agent-value";
import { PersonalMemory } from "@/components/personal-memory";
import { PersonalPreferences } from "@/components/personal-preferences";
import { SavedSignInsSection } from "@/components/saved-sign-ins-section";
import { desktopShell } from "@/lib/desktop-shell";
import { useOsFormattingPreferences } from "@/lib/format";
import { localAiMode } from "@/lib/local-inference";
import {
	useOsOperationalContext,
	useOsPreferences,
} from "@/lib/use-os-preferences";

declare const __LOCAL_DEMO_ENABLED__: boolean;

export function SettingsPage({
	section = "preferences",
	MembersLinkComponent,
}: {
	section?: SettingsPageId;
	MembersLinkComponent?: ComponentType<TeamMembersLinkProps>;
} = {}) {
	useOsFormattingPreferences();
	const operationalContext = useOsOperationalContext();
	const preferences = useOsPreferences();
	const desktop = desktopShell();
	const savedTheme = preferences.query.data?.preferences.theme;
	useEffect(() => {
		if (desktop && savedTheme)
			void desktop.appearance(savedTheme).catch(() => {});
	}, [desktop, savedTheme]);
	const localEvaluation =
		__LOCAL_DEMO_ENABLED__ &&
		resolveOsTenant(window.location.hostname).kind === "local";
	const page = SETTINGS_PAGES[section];
	const organization = operationalContext.data;
	const operationalContextError = (
		<LoadError
			title={
				localEvaluation
					? germanCopy(
							"Settings couldn't be loaded",
							"Einstellungen konnten nicht geladen werden",
						)
					: germanCopy(
							"Organization settings couldn't be loaded",
							"Organisationseinstellungen konnten nicht geladen werden",
						)
			}
			error={operationalContext.error}
			onRetry={() => operationalContext.refetch()}
			retrying={operationalContext.isRefetching}
		/>
	);

	return (
		<PageShell
			title={page.label}
			description={page.description}
			announceDescription
		>
			{section === "preferences" && (
				<>
					<PersonalPreferences
						key={JSON.stringify(preferences.query.data?.scope)}
						localEvaluation={localEvaluation}
						preferences={preferences}
					/>
					{localEvaluation ? null : <SavedSignInsSection />}
				</>
			)}
			{section === "memory" &&
				(localEvaluation ? (
					<Text tone="secondary">
						{germanCopy(
							"This page is available in Tedix Cloud.",
							"Diese Seite ist in Tedix Cloud verfügbar.",
						)}
					</Text>
				) : (
					<PersonalMemory />
				))}
			{section === "notifications" &&
				(localEvaluation ? (
					<Text tone="secondary">
						{germanCopy(
							"Push notifications are unavailable on this Mac.",
							"Auf diesem Mac sind keine Push-Benachrichtigungen verfügbar.",
						)}
					</Text>
				) : (
					<WebPushSettings />
				))}
			{section === "organizations" &&
				(localEvaluation ? (
					<Text tone="secondary">
						{germanCopy(
							"Manage your memberships in Tedix Cloud.",
							"Verwalte deine Mitgliedschaften in Tedix Cloud.",
						)}
					</Text>
				) : (
					<>
						<SettingsSection>
							<WorkspaceAppRenderer
								manifest={{
									entry: "tedix:app/account-organizations",
									capabilities: [],
									config: {},
								}}
							/>
						</SettingsSection>
						<PersonalAgentEnrollments />
						<PersonalAgentValue />
					</>
				))}
			{section === "workspace" && (
				<>
					{!localEvaluation && organization && <OrganizationStatusSummary />}
					<OperationalContextSection
						localEvaluation={localEvaluation}
						localInferenceEnabled={localAiMode() !== ""}
						MembersLinkComponent={MembersLinkComponent}
					/>
					{!localEvaluation && organization && (
						<WorkspaceAppRenderer
							manifest={{
								entry: CREDIT_ALLOWANCE_ENTRY,
								capabilities: [],
								config: {},
							}}
						/>
					)}
					{!localEvaluation &&
						organization &&
						["owner", "admin"].includes(organization.authority.role ?? "") && (
							<SettingsSection>
								<WorkspaceAppRenderer
									manifest={{
										entry: ORGANIZATION_DOMAIN_ENTRY,
										capabilities: [],
										config: { organizationId: organization.organization.id },
									}}
								/>
							</SettingsSection>
						)}
				</>
			)}
			{(section === "routing" || section === "models") && (
				<SettingsSection>
					{localEvaluation ? (
						<Text tone="secondary">
							{section === "routing"
								? germanCopy(
										"Routing settings are available in Tedix Cloud.",
										"Die Einstellungen zur Aufgabenverteilung findest du in Tedix Cloud.",
									)
								: germanCopy(
										"Choose a model in Options at the top of the Tedix window.",
										"Wähle oben im Tedix-Fenster unter „Optionen“ ein Modell.",
									)}
						</Text>
					) : organization ? (
						<WorkspaceAppRenderer
							manifest={{
								entry:
									section === "routing"
										? ROUTING_MODE_ENTRY
										: CODING_MODELS_ENTRY,
								capabilities: [],
								config: { organizationId: organization.organization.id },
							}}
						/>
					) : operationalContext.isPending ? (
						<ListSkeleton
							label={germanCopy(
								`Loading ${page.label}`,
								`${page.label} wird geladen`,
							)}
						/>
					) : (
						operationalContextError
					)}
				</SettingsSection>
			)}
			{section === "connected-agents" &&
				!localEvaluation &&
				(organization ? (
					<>
						<AgentIdentityStatusApp
							key={organization.organization.id}
							organizationId={organization.organization.id}
						/>
						<ConnectedRunners />
						<AgentValidationReliabilityApp
							organizationId={organization.organization.id}
						/>
					</>
				) : (
					<SettingsSection
						heading={germanCopy("Agents", "Agenten")}
						aria-label={germanCopy("Agents", "Agenten")}
					>
						{operationalContext.isPending ? (
							<ListSkeleton
								label={germanCopy(
									"Loading connected agents",
									"Verbundene Agenten werden geladen",
								)}
							/>
						) : (
							operationalContextError
						)}
					</SettingsSection>
				))}
			{section === "connected-agents" && (
				<SettingsSection
					heading={germanCopy("Command line", "Kommandozeile")}
					description={
						localEvaluation
							? germanCopy(
									"Check what your command-line tool is connected to.",
									"Prüfe, womit dein Kommandozeilenwerkzeug verbunden ist.",
								)
							: germanCopy(
									"Check which organization your command-line tool is connected to.",
									"Prüfe, mit welcher Organisation dein Kommandozeilenwerkzeug verbunden ist.",
								)
					}
				>
					<SettingsRows>
						<SettingsRow
							title={germanCopy("Gateway connection", "Gateway-Verbindung")}
							description={
								<>
									{germanCopy("Run", "Führe")}{" "}
									<CodeInline>tedix auth status</CodeInline>{" "}
									{localEvaluation
										? germanCopy(
												"to see your CLI connection. Tedix on this Mac uses separate credentials.",
												"aus, um deine CLI-Verbindung zu sehen. Tedix auf diesem Mac verwendet eigene Zugangsdaten.",
											)
										: germanCopy(
												"to see your CLI organization and gateway.",
												"aus, um die Organisation und das Gateway deiner CLI zu sehen.",
											)}
								</>
							}
						/>
					</SettingsRows>
				</SettingsSection>
			)}
			{(section === "this-mac" || section === "coding-tools") && (
				<DesktopSettingsSections section={section} />
			)}
		</PageShell>
	);
}
