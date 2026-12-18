import { errorMessage } from "@/lib/orpc-error";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DelegatedApprovalsPolicySchema } from "@tedix/api-contract/schemas/delegated-approvals";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { Button } from "@/components/kumo/button";
import { LoadError } from "@/components/kumo/alert";
import { Label } from "@/components/kumo/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Skeleton } from "@/components/kumo/skeleton";
import { Switch } from "@/components/kumo/switch";
import { SectionTitle } from "@/components/kumo/page";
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
		return <p>Only the organization owner can manage delegated approvals.</p>;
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
		<section className="space-y-4" aria-label="Delegated approvals">
			<SectionTitle>Delegated approvals</SectionTitle>
			<p>
				Let a person’s own tedi or designated lead agent decide eligible,
				reversible internal approvals. Human-only steps still need the person.
				Turning this off restores the usual approval rules.
			</p>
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
					<Switch
						label="Allow delegated approvals"
						checked={policy.enabled}
						onCheckedChange={(enabled) => setDraft({ ...policy, enabled })}
						disabled={save.isPending}
					/>
					<p>
						Choose a lead agent for each person. A lead must have independent
						credentials; an agent using that person’s own login cannot approve
						on their behalf.
					</p>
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
						people.map((member) => {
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
								<div key={member.id} className="grid gap-1">
									<Label htmlFor={`lead-agent-${member.id}`}>
										{member.name || member.email}
									</Label>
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
											id={`lead-agent-${member.id}`}
											aria-label={`Lead agent for ${member.name || member.email}`}
											className="w-full"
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
								</div>
							);
						})
					)}
					<div className="flex gap-2">
						{offset > 0 && (
							<Button onClick={() => setOffset(offset - 100)}>
								Previous people
							</Button>
						)}
						{members.data?.data.length === 100 && (
							<Button onClick={() => setOffset(offset + 100)}>
								More people
							</Button>
						)}
					</div>
					<Button
						disabled={!draft || save.isPending}
						onClick={() => save.mutate()}
					>
						{save.isPending ? "Saving…" : "Save approval settings"}
					</Button>
					{save.isSuccess && !draft && (
						<p role="status">Approval settings saved.</p>
					)}
					{save.isError && (
						<p role="alert">
							Approval settings could not be saved:{" "}
							{errorMessage(save.error, "Try again.")}
						</p>
					)}
				</>
			)}
		</section>
	);
}
