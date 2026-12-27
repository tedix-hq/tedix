import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Button } from "@/components/kumo/button";
import { LoadError } from "@/components/kumo/alert";
import { CodeBlock } from "@/components/kumo/code";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";

type TenantToolPolicyRule = Awaited<
	ReturnType<typeof osApi.mcpGovernance.listTenantToolPolicies>
>["items"][number];
type DeletedTenantPolicyFence = Awaited<
	ReturnType<typeof osApi.mcpGovernance.listDeletedTenantPolicyFences>
>["items"][number];

/** Saved, revoked and deleted tool rules, with revoke and re-review entry points. */
export function TenantToolPolicyRuleList({
	canChange,
	onChanged,
	onEdit,
	onReviewDeleted,
}: {
	canChange: boolean;
	onChanged: () => Promise<unknown>;
	onEdit: (rule: TenantToolPolicyRule) => void;
	onReviewDeleted: (fence: DeletedTenantPolicyFence) => void;
}) {
	const policies = useQuery(
		osQuery.mcpGovernance.listTenantToolPolicies.queryOptions(),
	);
	const deletedPolicies = useQuery(
		osQuery.mcpGovernance.listDeletedTenantPolicyFences.queryOptions(),
	);
	const revoke = useMutation({
		mutationFn: (id: string) =>
			osApi.mcpGovernance.revokeTenantToolPolicy({ id }),
		onSuccess: onChanged,
	});
	const [revokeTarget, setRevokeTarget] = useState<{
		id: string;
		toolLabel: string;
		app: string;
	} | null>(null);
	const [revokeOpen, setRevokeOpen] = useState(false);
	return (
		<>
			{(policies.data?.items.length ?? 0) > 0 ? (
				<Text as="p" role="label" tone="secondary">
					This list also shows older rules. A saved rule may have been replaced
					since; this list cannot tell.
				</Text>
			) : null}
			{policies.isPending ? (
				<div
					role="status"
					aria-label="Loading rules for connected apps"
					aria-busy="true"
				>
					<ListSkeleton />
				</div>
			) : policies.isError ? (
				<LoadError
					title="Could not load the rules for connected apps"
					error={policies.error}
					onRetry={() => void policies.refetch()}
					retrying={policies.isFetching}
				/>
			) : policies.data && policies.data.items.length === 0 ? (
				<Text as="p" role="label" tone="secondary">
					No rules for connected apps yet.
				</Text>
			) : null}
			<ul className="m-0 grid list-none gap-2 p-0">
				{(policies.data?.items ?? []).map((rule) => {
					const descriptor = rule.mountDescriptor;
					const mount = descriptor.mount;
					const toolLabel = mount.mountedToolId;
					return (
						<li
							key={rule.id}
							className="grid gap-1 border-b border-kumo-hairline pb-2"
						>
							<span>
								{mount.mountedToolId} ·{" "}
								{rule.revokedAt
									? "Revoked"
									: "Saved · may have been replaced since"}
							</span>
							<Text as="span" role="label" tone="secondary">
								{"providerId" in mount ? mount.providerId : "Inside Tedix"} ·{" "}
								{`${rule.policySet.rules.length} ${rule.policySet.rules.length === 1 ? "rule" : "rules"}`}
								{descriptor.kind === "profile"
									? " · Person"
									: ` · Agent${descriptor.subject.scope === "session" ? " · One session only" : " · Every verified session"}`}
							</Text>
							<Collapsible>
								<CollapsibleDefaultTrigger>Advanced</CollapsibleDefaultTrigger>
								<CollapsibleDefaultContent>
									<Text as="p" role="label" tone="secondary">
										Rule ID: {rule.id}. Reviewed for:{" "}
										{descriptor.kind === "profile"
											? descriptor.actorUserId
											: descriptor.subject.principalId}
										.
									</Text>
									<Text as="p" role="label" tone="secondary">
										Operation:{" "}
										{"upstreamOperation" in mount
											? mount.upstreamOperation
											: mount.endpoint}
										. Connection:{" "}
										{"connectionInstanceId" in mount
											? (mount.connectionInstanceId ?? "verified account")
											: "none, it runs inside Tedix"}
										.
									</Text>
									<CodeBlock
										code={JSON.stringify(rule.policySet, null, 2)}
										lang="json"
									/>
								</CollapsibleDefaultContent>
							</Collapsible>
							{canChange ? (
								<Button variant="ghost" size="sm" onClick={() => onEdit(rule)}>
									{rule.revokedAt
										? "Review a new rule for this action"
										: "Edit rule"}
								</Button>
							) : null}
							{canChange && !rule.revokedAt ? (
								<Button
									variant="ghost"
									size="sm"
									aria-label={`Revoke rule for ${toolLabel} (${rule.id.slice(0, 8)})`}
									disabled={revoke.isPending}
									onClick={() => {
										revoke.reset();
										setRevokeTarget({
											id: rule.id,
											toolLabel,
											app:
												(mount && "providerId" in mount
													? mount.providerId
													: null) ?? "inside Tedix",
										});
										setRevokeOpen(true);
									}}
								>
									Revoke rule
								</Button>
							) : null}
						</li>
					);
				})}
			</ul>
			{deletedPolicies.isPending ? (
				<div role="status" aria-label="Loading deleted rules" aria-busy="true">
					<ListSkeleton rows={1} />
				</div>
			) : deletedPolicies.isError ? (
				<LoadError
					title="Could not load the deleted rules"
					error={deletedPolicies.error}
					onRetry={() => void deletedPolicies.refetch()}
					retrying={deletedPolicies.isFetching}
				/>
			) : null}
			{(deletedPolicies.data?.items ?? []).map((fence) => (
				<div key={fence.revisionId}>
					<Text as="p" role="label">
						A rule for {fence.mountedToolId} was deleted. Nothing it allowed is
						allowed now.
					</Text>
					{canChange ? (
						<Button
							variant="ghost"
							size="sm"
							onClick={() => onReviewDeleted(fence)}
						>
							Review a new rule for this action
						</Button>
					) : null}
				</div>
			))}
			<ConfirmDialog
				open={revokeOpen}
				onOpenChange={setRevokeOpen}
				title={`Revoke rule for ${revokeTarget?.toolLabel ?? ""}?`}
				description={`This revokes the saved rule for ${revokeTarget?.toolLabel ?? ""} (${revokeTarget?.app ?? ""}). The rule stops applying; to use it again, review and save a new rule.`}
				confirmLabel="Revoke rule"
				pendingLabel="Revoking…"
				retryLabel="Try again"
				destructive
				isPending={revoke.isPending}
				error={revoke.error}
				onConfirm={() => {
					if (!revokeTarget) return;
					revoke.mutate(revokeTarget.id, {
						onSuccess: () => setRevokeOpen(false),
					});
				}}
			/>
		</>
	);
}
