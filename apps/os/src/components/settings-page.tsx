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
import { PersonalPreferences } from "@/components/personal-preferences";
import { desktopShell } from "@/lib/desktop-shell";
import { useOsFormattingPreferences } from "@/lib/format";
import {
	useOsOperationalContext,
	useOsPreferences,
} from "@/lib/use-os-preferences";

declare const __LOCAL_DEMO_ENABLED__: boolean;
declare const __LOCAL_INFERENCE_ENABLED__: boolean;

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

	return (
		<PageShell
			title={page.label}
			description={page.description}
			announceDescription
		>
			{section === "preferences" && (
				<PersonalPreferences
					localEvaluation={localEvaluation}
					preferences={preferences}
				/>
			)}
			{section === "notifications" &&
				(localEvaluation ? (
					<Text tone="secondary">
						Push notifications are unavailable in the sample organization.
					</Text>
				) : (
					<WebPushSettings />
				))}
			{section === "organizations" &&
				(localEvaluation ? (
					<Text tone="secondary">
						Organization memberships are unavailable in the sample organization.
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
						localInferenceEnabled={__LOCAL_INFERENCE_ENABLED__}
						MembersLinkComponent={MembersLinkComponent}
					/>
					{organization && (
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
			{section === "routing" && (
				<SettingsSection>
					{localEvaluation || !organization ? (
						<Text tone="secondary">
							Routing is unavailable in the sample organization.
						</Text>
					) : (
						<WorkspaceAppRenderer
							manifest={{
								entry: ROUTING_MODE_ENTRY,
								capabilities: [],
								config: { organizationId: organization.organization.id },
							}}
						/>
					)}
				</SettingsSection>
			)}
			{section === "models" && (
				<SettingsSection>
					{localEvaluation || !organization ? (
						<Text tone="secondary">
							Models are unavailable in the sample organization.
						</Text>
					) : (
						<WorkspaceAppRenderer
							manifest={{
								entry: CODING_MODELS_ENTRY,
								capabilities: [],
								config: { organizationId: organization.organization.id },
							}}
						/>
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
				) : operationalContext.isPending ? (
					<SettingsSection heading="Agents" aria-label="Agents">
						<ListSkeleton rows={3} />
					</SettingsSection>
				) : null)}
			{section === "connected-agents" && (
				<SettingsSection
					heading="Command line"
					description="Check which organization your command-line tool is connected to."
				>
					<SettingsRows>
						<SettingsRow
							title="Gateway connection"
							description={
								<>
									Run <CodeInline>tedix auth status</CodeInline> to see your CLI
									organization and gateway.
									{localEvaluation
										? " This preview uses separate credentials."
										: null}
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
