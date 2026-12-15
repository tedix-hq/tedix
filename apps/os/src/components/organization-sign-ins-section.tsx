import { formatDateTime } from "@/lib/time";
/**
 * Admin › Organization › Tedix sign-ins.
 *
 * Lists every live Connect sign-in whose organizations include this one, one
 * row per grant revision, with the member, agent, device, organizations,
 * creation and last use. Revoke ends exactly that sign-in; the member's other
 * sign-ins keep working. The API re-checks admin authority and tenant
 * selection on both calls.
 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { OrganizationMcpSignIn } from "@tedix/api-contract/schemas/mcp-grant";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadingArea } from "@/components/loading-area";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Collection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SettingsSection,
	SettingsSectionContent,
} from "@/components/kumo/page";
import { CopyableId } from "@/components/kumo/page-shell";
import { SettingsRow, SettingsRows } from "@/components/kumo/settings-row";
import { Text } from "@/components/kumo/text";
import { allMyOrganizationsQueryOptions } from "@/account/query-options";
import { osApi } from "@/lib/api";
import { organizationSignInsQueryOptions } from "@/lib/query-options/admin";
import { osQueryKeys } from "@/lib/os-query-options";

function formatDate(value: string | null) {
	if (!value) return "Never";
	const date = new Date(value);
	return Number.isNaN(date.getTime())
		? value
		: formatDateTime(date, {
				year: "numeric",
				month: "short",
				day: "numeric",
			});
}

function deviceLabel(device: string | null) {
	switch (device) {
		case "app":
			return "App";
		case "browser":
			return "Browser";
		default:
			return "Device not reported";
	}
}

function personLabel(row: OrganizationMcpSignIn) {
	return row.memberName || row.memberEmail || "Member name not listed";
}

function clientLabel(row: OrganizationMcpSignIn) {
	return row.clientName ?? "Unnamed agent";
}

function signInDetails(row: OrganizationMcpSignIn) {
	return [
		clientLabel(row),
		deviceLabel(row.device),
		row.serverSlug || "Server name not listed",
		`created ${formatDate(row.createdAt)}`,
		`last used ${formatDate(row.lastUsedAt)}`,
	].join(" · ");
}

function organizationList(
	tenantIds: readonly string[],
	names: Record<string, string>,
) {
	if (tenantIds.length === 0) return "None";
	const named = tenantIds.flatMap((id) => (names[id] ? [names[id]] : []));
	const unnamed = tenantIds.length - named.length;
	if (unnamed > 0)
		named.push(
			unnamed === 1 ? "1 other organization" : `${unnamed} other organizations`,
		);
	return named.join(", ");
}

export function OrganizationSignInsSection({
	organizationId,
	organizationName,
	descopeTenantId,
}: {
	organizationId: string;
	organizationName?: string;
	descopeTenantId?: string | null;
}) {
	const queryClient = useQueryClient();
	const myOrganizations = useQuery(allMyOrganizationsQueryOptions());
	const organizationNames: Record<string, string> = Object.fromEntries(
		(myOrganizations.data?.data ?? []).flatMap((org) =>
			org.descopeTenantId ? [[org.descopeTenantId, org.organizationName]] : [],
		),
	);
	if (descopeTenantId && organizationName)
		organizationNames[descopeTenantId] = organizationName;
	const [target, setTarget] = useState<OrganizationMcpSignIn | null>(null);
	const [confirming, setConfirming] = useState(false);
	const signIns = useQuery(organizationSignInsQueryOptions(organizationId));
	const revoke = useMutation({
		mutationFn: (row: OrganizationMcpSignIn) =>
			osApi.organizations.revokeOrganizationMcpSignIn({
				organizationId,
				descopeUserId: row.descopeUserId,
				mcpServerId: row.mcpServerId,
				clientId: row.clientId,
				revision: row.revision,
			}),
		onSuccess: async () => {
			setConfirming(false);
			await queryClient.invalidateQueries({
				queryKey: osQueryKeys.organizationSignIns(),
			});
		},
	});
	if (signIns.isPending)
		return (
			<SettingsSection>
				<SectionHeader>
					<SectionTitle>Tedix sign-ins</SectionTitle>
				</SectionHeader>
				<SettingsSectionContent>
					<LoadingArea className="h-24" label="Loading sign-ins" />
				</SettingsSectionContent>
			</SettingsSection>
		);
	if (signIns.isError || !signIns.data)
		return (
			<SettingsSection>
				<SectionHeader>
					<SectionTitle>Tedix sign-ins</SectionTitle>
				</SectionHeader>
				<SettingsSectionContent>
					<LoadError
						error={signIns.error}
						onRetry={() => {
							void signIns.refetch();
						}}
						retrying={signIns.isFetching}
					/>
				</SettingsSectionContent>
			</SettingsSection>
		);
	return (
		<SettingsSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Tedix sign-ins</SectionTitle>
					<SectionDescription>
						Every sign-in members gave an agent to reach this organization, one
						row per installation. Ending a sign-in stops only that installation;
						the member's other sign-ins keep working.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent className="space-y-4">
				{signIns.data.items.length === 0 ? (
					<Text role="label" tone="secondary">
						No member sign-ins reach this organization yet.
					</Text>
				) : (
					<SettingsRows>
						<Collection aria-label="Member sign-ins">
							{signIns.data.items.map((row) => (
								<li
									key={`${row.descopeUserId} ${row.mcpServerId} ${row.clientId} ${row.revision}`}
								>
									<SettingsRow
										title={
											<span className="flex flex-wrap items-center gap-2">
												{personLabel(row)}
											</span>
										}
										description={
											<>
												<span className="block">{signInDetails(row)}</span>
												{!row.memberName && !row.memberEmail ? (
													<CopyableId
														value={row.descopeUserId}
														label="member ID"
													/>
												) : null}
												{!row.serverSlug ? (
													<CopyableId
														value={row.mcpServerId}
														label="server ID"
													/>
												) : null}
												<span className="block">
													Organizations:{" "}
													{organizationList(
														row.selectedTenantIds,
														organizationNames,
													)}
												</span>
											</>
										}
									>
										<Button
											variant="secondary"
											disabled={revoke.isPending}
											aria-label={`End ${personLabel(row)}'s sign-in`}
											onClick={() => {
												revoke.reset();
												setTarget(row);
												setConfirming(true);
											}}
										>
											End sign-in
										</Button>
									</SettingsRow>
								</li>
							))}
						</Collection>
					</SettingsRows>
				)}
			</SettingsSectionContent>
			<ConfirmDialog
				open={confirming}
				onOpenChange={setConfirming}
				title={`End ${target ? personLabel(target) : "this member"}'s sign-in?`}
				description={`${target ? personLabel(target) : "This member"}'s ${target ? clientLabel(target) : "agent"} installation can no longer use Tedix until they sign in from it again. Their other sign-ins keep working.`}
				confirmLabel="End sign-in"
				pendingLabel="Ending…"
				retryLabel="Try again"
				destructive
				isPending={revoke.isPending}
				error={revoke.error}
				onConfirm={() => target && revoke.mutate(target)}
			/>
		</SettingsSection>
	);
}
