import { errorMessage } from "@/lib/orpc-error";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DelegatedApprovalsPolicySchema } from "@tedix/api-contract/schemas/delegated-approvals";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { Button } from "@/components/kumo/button";
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Skeleton } from "@/components/kumo/skeleton";
import { Switch } from "@/components/kumo/switch";
import { SectionDescription, SettingsSection } from "@/components/kumo/page";
import { SettingsRow, SettingsRows } from "@/components/kumo/settings-row";
import { Text } from "@/components/kumo/text";

export function DelegatedApprovalSettingsApp({
	organizationId,
}: {
	organizationId: string;
}) {
	const context = useOsOperationalContext();
	if (context.isPending) {
		return (
			<div aria-busy="true" aria-label="Loading delegated approval access">
				<Skeleton className="h-6 w-64" />
			</div>
		);
	}
	if (context.isError) {
		return (
			<LoadError
				title="Delegated approval access could not be loaded"
				error={context.error}
				onRetry={() => void context.refetch()}
				retrying={context.isFetching}
			/>
		);
	}
	if (
		context.data.organization.id !== organizationId ||
		context.data.authority.role !== "owner"
	)
		return (
			<SectionDescription>
				Only the organization owner can manage delegated approvals.
			</SectionDescription>
		);
	return (
		<DelegatedApprovalSettings
			key={organizationId}
			organizationId={organizationId}
		/>
	);
}

function DelegatedApprovalSettings({
	organizationId,
}: {
	organizationId: string;
}) {
	const cache = useQueryClient();
	const organization = useQuery(
		osQuery.organizations.get.queryOptions({ input: { organizationId } }),
	);
	const agents = useQuery(
		osQuery.externalAgentIdentity.listPrincipals.queryOptions({
			input: { organizationId, limit: 500 },
		}),
	);
	const [offset, setOffset] = useState(0);
	const members = useQuery(
		osQuery.members.listMembers.queryOptions({
			input: { organizationId, status: "active", limit: 100, offset },
		}),
	);
	const people = members.data?.data.filter(
		(member) => member.userId && (!member.kind || member.kind === "human"),
	);
	const [draft, setDraft] = useState<{
		enabled: boolean;
		leadAgents: Record<string, string>;
	}>();
	const policy = draft ??
		DelegatedApprovalsPolicySchema.safeParse(
			organization.data?.metadata?.delegatedApprovals,
		).data ?? { enabled: false, leadAgents: {} };
	const save = useMutation({
		mutationFn: () =>
			osApi.organizations.update({
				organizationId,
				metadata: { delegatedApprovals: policy },
			}),
		onSuccess: async () => {
			await cache.invalidateQueries({ queryKey: osQuery.organizations.key() });
			setDraft(undefined);
		},
	});
	return (
		<SettingsSection
			aria-label="Delegated approvals"
			heading="Delegated approvals"
			description="Let a person’s own tedi or designated lead agent decide eligible, reversible internal approvals. Human-only steps still need the person."
		>
			{organization.isPending ? (
				<div aria-busy="true" data-testid="approval-settings-skeleton">
					<Skeleton className="h-6 w-64" />
				</div>
			) : organization.isError ? (
				<LoadError
					title="Approval settings could not be loaded"
					error={organization.error}
					onRetry={() => void organization.refetch()}
					retrying={organization.isFetching}
				/>
			) : (
				<>
					<SettingsRows>
						<SettingsRow
							title="Allow delegated approvals"
							description="Turning this off restores the usual approval rules."
						>
							<Switch
								aria-label="Allow delegated approvals"
								checked={policy.enabled}
								onCheckedChange={(enabled) => setDraft({ ...policy, enabled })}
								disabled={save.isPending}
							/>
						</SettingsRow>
					</SettingsRows>
					<div className="grid gap-1">
						<Text as="h3" role="body" weight="medium">
							Lead agents
						</Text>
						<Text as="p" role="label" tone="secondary">
							Choose a lead agent for each person. A lead must have independent
							credentials; an agent using that person’s own login cannot approve
							on their behalf.
						</Text>
					</div>
					{members.isError || agents.isError ? (
						<LoadError
							title="People or agents could not be loaded"
							error={members.error ?? agents.error}
							onRetry={() => {
								void members.refetch();
								void agents.refetch();
							}}
							retrying={members.isFetching || agents.isFetching}
						/>
					) : members.isPending || agents.isPending ? (
						<div
							className="space-y-4"
							aria-busy="true"
							data-testid="people-agents-skeleton"
						>
							{[0, 1, 2].map((row) => (
								<div key={row} className="grid gap-1">
									<Skeleton className="h-4 w-32" />
									<Skeleton className="h-9 w-full" />
								</div>
							))}
						</div>
					) : !people?.length ? (
						<Text as="p" tone="secondary">
							No people on this page.
						</Text>
					) : (
						<SettingsRows>
							{people.map((member) => {
								const ownerId = member.userId!;
								const selected = policy.leadAgents[ownerId] ?? "";
								const eligible = agents.data.filter(
									(agent) =>
										agent.status === "active" &&
										!(
											agent.credentialBindingType === "owner_user" &&
											agent.credentialBindingId === ownerId
										),
								);
								return (
									<SettingsRow
										key={member.id}
										title={member.name || member.email}
									>
										<Select
											value={selected}
											disabled={save.isPending}
											onValueChange={(value) => {
												const leadAgents = { ...policy.leadAgents };
												if (value) leadAgents[ownerId] = value;
												else delete leadAgents[ownerId];
												setDraft({ ...policy, leadAgents });
											}}
										>
											<SelectTrigger
												aria-label={`Lead agent for ${member.name || member.email}`}
												className="w-full sm:w-64"
											>
												<SelectValue placeholder="No lead agent" />
											</SelectTrigger>
											<SelectContent>
												<SelectItem value="">No lead agent</SelectItem>
												{selected &&
													!eligible.some((agent) => agent.id === selected) && (
														<SelectItem value={selected}>
															Unavailable agent ({selected})
														</SelectItem>
													)}
												{eligible.map((agent) => (
													<SelectItem key={agent.id} value={agent.id}>
														{agent.displayName}
													</SelectItem>
												))}
											</SelectContent>
										</Select>
									</SettingsRow>
								);
							})}
						</SettingsRows>
					)}
					{(offset > 0 || members.data?.data.length === 100) && (
						<div className="flex gap-2">
							{offset > 0 && (
								<Button
									size="sm"
									variant="outline"
									onClick={() => setOffset(offset - 100)}
								>
									Previous people
								</Button>
							)}
							{members.data?.data.length === 100 && (
								<Button
									size="sm"
									variant="outline"
									onClick={() => setOffset(offset + 100)}
								>
									More people
								</Button>
							)}
						</div>
					)}
					{save.isError && (
						<Alert variant="destructive">
							<AlertDescription>
								Approval settings could not be saved:{" "}
								{errorMessage(save.error, "Try again.")}
							</AlertDescription>
						</Alert>
					)}
					<div className="flex flex-wrap items-center gap-2">
						<Button
							disabled={!draft || save.isPending}
							onClick={() => save.mutate()}
						>
							{save.isPending ? "Saving…" : "Save approval settings"}
						</Button>
						{save.isSuccess && !draft && (
							<p role="status" className="text-kumo-subtle type-tedix-body">
								Approval settings saved.
							</p>
						)}
					</div>
				</>
			)}
		</SettingsSection>
	);
}
