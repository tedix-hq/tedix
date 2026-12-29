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
import { useStoredAccounts } from "@/lib/stored-accounts";
import { absoluteTime } from "@/lib/time";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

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
function AuthorityDescription({ authority }: { authority: OsCallerAuthority }) {
	const details: Array<[string, string]> = [];
	if (authority.role) details.push(["Role", authority.role]);
	if (authority.authType) details.push(["Sign-in type", authority.authType]);
	if (authority.permissions.length > 0)
		details.push(["Permissions", authority.permissions.join(" · ")]);
	if (authority.machineScopes.length > 0)
		details.push(["Machine permissions", authority.machineScopes.join(" · ")]);
	return (
		<div className="grid gap-1">
			<span>{authoritySummary(authority)}</span>
			{details.length > 0 && (
				<Collapsible>
					<CollapsibleDefaultTrigger className="group/disclosure w-fit">
						Advanced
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
		staleTime: 60_000,
	});
	const { personal, shared } = useStoredAccounts();
	const accountReads = [personal, shared];
	const failedAccountRead = accountReads.find((read) => read.isError);

	const organizationId = context.data?.organization.id ?? "";
	const canOpenAdmin =
		localEvaluation ||
		(context.data && canAccessAdminSection(context.data.authority));
	const canReadMembers =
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
			? "View team members and their roles."
			: `${formatCount(memberCount)} ${memberCount === 1 ? "member" : "members"} · ${formatCount(inviteCount)} ${inviteCount === 1 ? "invite" : "invites"} pending`;

	const connected = accountReads
		.flatMap((read) => read.data?.rows ?? [])
		.filter((row) => row.hasStoredGrant).length;

	return (
		<SettingsSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Organization details</SectionTitle>
					<SectionDescription>
						{localEvaluation
							? "A sample organization kept on this computer. It gives no access to real data."
							: "Your organization, permissions and usage."}
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>

			{context.isPending && <ListSkeleton rows={2} rowClassName="h-20" />}
			{context.isError && (
				<LoadError
					title="Organization details are unavailable"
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
						title={context.data.organization.name}
						description={`${context.data.organization.slug} · ${
							context.data.organization.type === "personal"
								? "Personal organization"
								: "Organization"
						}`}
					>
						<Badge variant={context.data.authority.role ? "info" : "outline"}>
							{context.data.authority.role
								? sentenceCase(context.data.authority.role)
								: "No role"}
						</Badge>
					</SettingsRow>

					<SettingsRow
						title={
							localEvaluation
								? "What you can do in this sample"
								: "What you can do"
						}
						description={
							<AuthorityDescription authority={context.data.authority} />
						}
					>
						{context.data.authority.crossTenantOverrideActive && (
							<Badge variant="warning">Acting in another organization</Badge>
						)}
					</SettingsRow>

					<SettingsRow
						title="Purpose"
						description={
							context.data.purpose.access === "restricted"
								? "Your role is not allowed to read the purpose. One may still have been written."
								: context.data.purpose.charter
									? `${context.data.purpose.charter.status === "superseded" ? "Replaced by a newer version · " : ""}Review due ${absoluteTime(
											context.data.purpose.charter.reviewDueAt,
										)}`
									: "No purpose has been written for this organization yet."
						}
					>
						{canOpenAdmin && (
							<Button
								render={<MembersLinkComponent to="/admin/organization" />}
								size="sm"
								variant="outline"
							>
								Manage
							</Button>
						)}
					</SettingsRow>

					<SettingsRow
						title="AI usage and limits"
						description={
							entitlement.isPending
								? "Loading AI usage…"
								: entitlement.isError
									? `AI usage could not be loaded. ${errorMessage(entitlement.error, "Try again.")}`
									: entitlement.data?.entitlement
										? `${entitlement.data.entitlement.planName} · ${inferenceAdmissionLabel(
												{
													active: entitlement.data.entitlement.active,
													localEvaluation,
													localInferenceEnabled,
												},
											)} · ${modelPolicySummary(entitlement.data.modelPolicy)}`
										: "No AI plan is set up, so AI cannot run in this organization."
						}
					>
						{entitlement.isError && (
							<Button
								size="sm"
								variant="outline"
								onClick={() => void entitlement.refetch()}
							>
								Try again
							</Button>
						)}
						{canOpenAdmin && (
							<Button
								render={<MembersLinkComponent to="/admin/billing" />}
								size="sm"
								variant="outline"
							>
								Billing
							</Button>
						)}
					</SettingsRow>

					<SettingsRow
						title="Connections"
						description={
							failedAccountRead
								? localEvaluation
									? "Real connections are not copied into this sample organization."
									: `Connections could not be loaded. ${errorMessage(failedAccountRead.error, "Try again.")}`
								: accountReads.some((read) => read.isPending)
									? "Reading your connections…"
									: `${formatCount(connected)} connected ${connected === 1 ? "account" : "accounts"}, yours and shared.`
						}
					>
						{failedAccountRead && !localEvaluation && (
							<Button
								size="sm"
								variant="outline"
								onClick={() => void failedAccountRead.refetch()}
							>
								Try again
							</Button>
						)}
						<Button
							render={<MembersLinkComponent to="/account/connections" />}
							size="sm"
							variant="outline"
						>
							Manage
						</Button>
					</SettingsRow>

					{canReadMembers && (
						<SettingsRow title="Members and roles" description={membersSummary}>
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
								Members
							</Button>
						</SettingsRow>
					)}
				</SettingsRows>
			)}
		</SettingsSection>
	);
}
