/**
 * Admin › Organization › Outside apps.
 *
 * Edits the organization's inbound client policy (`mcpInboundClientPolicy`
 * through `organizations.update`) and lists the outside apps people connected
 * or tried to connect (`organizations.listInboundClientInventory`). The API
 * re-checks admin authority on both and judges every connection itself; this
 * view only prepares the stored list.
 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	isClientIdMetadataDocumentUrl,
	McpInboundClientPolicySchema,
	type InboundClientInventoryItem,
	type McpInboundClientPolicy,
} from "@tedix/api-contract/schemas/mcp-grant";
import { LoadingArea } from "@/components/loading-area";
import { LoadError, Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SettingsSection,
	SettingsSectionContent,
} from "@/components/kumo/page";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { SettingsRow, SettingsRows } from "@/components/kumo/settings-row";
import { osApi } from "@/lib/api";
import { organizationInboundClientsQueryOptions } from "@/lib/query-options/admin";
import { osQueryKeys } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";
import { OrganizationInboundClientForm } from "./organization-inbound-client-form";
import {
	AllowedInboundClients,
	RecentInboundClients,
} from "./organization-inbound-client-lists";
import {
	isClientAllowed,
	sameClient,
	TEMPORARY_ALLOW_DAYS,
	type InboundClientIdentity,
	type InboundClientPolicyEntry,
} from "./organization-inbound-client-policy";

const EMPTY_POLICY: McpInboundClientPolicy = { mode: "audit", entries: [] };

function daysFromNow(days: number) {
	return new Date(Date.now() + days * 86_400_000).toISOString();
}

export function OrganizationInboundClientsSection({
	organizationId,
}: {
	organizationId: string;
}) {
	const inventory = useQuery(
		organizationInboundClientsQueryOptions(organizationId),
	);
	if (inventory.isPending)
		return (
			<SettingsSection>
				<SectionHeader>
					<SectionTitle>Outside apps</SectionTitle>
				</SectionHeader>
				<SettingsSectionContent>
					<LoadingArea className="h-24" label="Loading outside apps" />
				</SettingsSectionContent>
			</SettingsSection>
		);
	if (inventory.isError || !inventory.data)
		return (
			<SettingsSection>
				<SectionHeader>
					<SectionTitle>Outside apps</SectionTitle>
				</SectionHeader>
				<SettingsSectionContent>
					<LoadError
						error={inventory.error}
						onRetry={() => {
							void inventory.refetch();
						}}
						retrying={inventory.isFetching}
					/>
				</SettingsSectionContent>
			</SettingsSection>
		);
	return (
		<InboundClientsEditor
			key={organizationId}
			organizationId={organizationId}
			stored={inventory.data.policy}
			storedInvalid={inventory.data.policyInvalid}
			items={inventory.data.items}
		/>
	);
}

function InboundClientsEditor({
	organizationId,
	stored,
	storedInvalid,
	items,
}: {
	organizationId: string;
	stored: McpInboundClientPolicy | null;
	storedInvalid: boolean;
	items: InboundClientInventoryItem[];
}) {
	const queryClient = useQueryClient();
	const [policy, setPolicy] = useState<McpInboundClientPolicy>(() =>
		structuredClone(stored ?? EMPTY_POLICY),
	);
	const [dirty, setDirty] = useState(false);
	const save = useMutation({
		mutationFn: (next: McpInboundClientPolicy) =>
			osApi.organizations.update({
				organizationId,
				metadata: { mcpInboundClientPolicy: next },
			}),
		onSuccess: async () => {
			setDirty(false);
			await Promise.all([
				queryClient.invalidateQueries({
					queryKey: osQueryKeys.organizationInboundClients(),
				}),
				queryClient.invalidateQueries({
					queryKey: osQueryKeys.organizationDetail(),
				}),
			]);
		},
	});
	const validation = McpInboundClientPolicySchema.safeParse(policy);
	const servers = new Map(
		[
			...items.map((item) => [item.mcpServerId, item.serverSlug] as const),
			...policy.entries.map(
				(entry) =>
					[
						entry.mcpServerId,
						items.find((item) => item.mcpServerId === entry.mcpServerId)
							?.serverSlug ?? null,
					] as const,
			),
		].reverse(),
	);
	const wouldBlock = items.filter(
		(item) => item.connectedPeople > 0 && !isClientAllowed(policy, item),
	);

	function edit(next: McpInboundClientPolicy) {
		setPolicy(next);
		setDirty(true);
		save.reset();
	}
	function addEntry(entry: InboundClientPolicyEntry) {
		edit({
			...policy,
			entries: [
				...policy.entries.filter((other) => !sameClient(other, entry)),
				entry,
			],
		});
	}
	function removeEntry(entry: InboundClientPolicyEntry) {
		edit({
			...policy,
			entries: policy.entries.filter((other) => !sameClient(other, entry)),
		});
	}
	function allow(item: InboundClientIdentity) {
		const temporary = !isClientIdMetadataDocumentUrl(item.clientId);
		addEntry({
			mcpServerId: item.mcpServerId,
			clientId: item.clientId,
			...(temporary ? { expiresAt: daysFromNow(TEMPORARY_ALLOW_DAYS) } : {}),
		});
	}

	return (
		<SettingsSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Outside apps</SectionTitle>
					<SectionDescription>
						Choose which outside apps people may use to reach this organization,
						such as an AI assistant or a coding agent. Start by watching which
						apps people use, then allow only the ones on your list.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent className="space-y-6">
				{storedInvalid && (
					<Alert variant="destructive">
						<AlertDescription>
							The saved list could not be read, so no outside app can connect
							right now. Save the list below to fix it.
						</AlertDescription>
					</Alert>
				)}

				<SettingsRows>
					<SettingsRow
						title="Only allow apps on the list"
						description={
							policy.mode === "enforce"
								? "Apps that are not on the list cannot connect, and people already using them lose access on their next request."
								: "Every app people sign in with can connect. Apps not on the list are recorded below so you can review them first."
						}
					>
						<Switch
							aria-label="Only allow apps on the list"
							checked={policy.mode === "enforce"}
							disabled={save.isPending}
							onCheckedChange={(checked) =>
								edit({ ...policy, mode: checked ? "enforce" : "audit" })
							}
						/>
					</SettingsRow>
				</SettingsRows>

				{policy.mode === "enforce" && wouldBlock.length > 0 && (
					<Alert variant="warning">
						<AlertDescription>
							{wouldBlock.length === 1
								? "1 app people use now is not on the list and will be blocked: "
								: `${wouldBlock.length} apps people use now are not on the list and will be blocked: `}
							{wouldBlock
								.map((item) => item.clientName ?? item.clientId)
								.join(", ")}
							.
						</AlertDescription>
					</Alert>
				)}

				<AllowedInboundClients
					entries={policy.entries}
					items={items}
					serverLabel={(serverId) => servers.get(serverId) ?? serverId}
					disabled={save.isPending}
					onRemove={removeEntry}
				/>
				<OrganizationInboundClientForm
					servers={[...servers]}
					initialServerId={items[0]?.mcpServerId ?? ""}
					disabled={save.isPending}
					onAdd={addEntry}
				/>

				{!validation.success && (
					<Alert variant="destructive">
						<AlertDescription>
							{validation.error.issues.map((issue) => issue.message).join(". ")}
						</AlertDescription>
					</Alert>
				)}
				{save.isError && (
					<Alert variant="destructive">
						<AlertDescription>
							{errorMessage(save.error, "The list could not be saved.")}
						</AlertDescription>
					</Alert>
				)}
				{save.isSuccess && <Text role="label">Outside app list saved.</Text>}
				<div className="flex flex-wrap gap-2">
					<Button
						disabled={
							save.isPending ||
							!validation.success ||
							(!dirty && !storedInvalid)
						}
						onClick={() => {
							if (validation.success) save.mutate(validation.data);
						}}
					>
						Save outside app list
					</Button>
				</div>

				<RecentInboundClients
					items={items}
					policy={policy}
					disabled={save.isPending}
					onAllow={allow}
				/>
			</SettingsSectionContent>
		</SettingsSection>
	);
}
