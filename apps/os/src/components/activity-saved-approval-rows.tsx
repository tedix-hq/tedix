import { Trash } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { OsApprovalRule } from "@tedix/api-contract/contracts/os-approval-rules";
import { useState } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import {
	RuleDurationPicker,
	type RuleDuration,
} from "@/components/rule-duration-picker";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { absoluteTime, relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { hasOsAdminAuthority } from "./activity-approval-authority";
import { ruleExpired, savedRuleTitle } from "./activity-approval-rule";

function TimeAgo({ iso }: { iso: string }) {
	return (
		<time dateTime={iso} title={absoluteTime(iso)}>
			{relativeTime(iso)}
		</time>
	);
}

/**
 * One saved rule. The switch turns it on or off; a rule that is off can be
 * deleted after one confirmation (the API only deletes a disabled rule, so a
 * live rule can never vanish in one click). An expired rule stops approving
 * and can be renewed for a new duration. Every write is audited server-side.
 */
export function SavedRuleRow({
	rule,
	canChange,
}: {
	rule: OsApprovalRule;
	canChange: boolean;
}) {
	const queryClient = useQueryClient();
	const context = useOsOperationalContext();
	const canDelete = hasOsAdminAuthority(context.data?.authority);
	const [confirmDelete, setConfirmDelete] = useState(false);
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: osQueryKeys.approvalRules() });
	const toggle = useMutation({
		mutationFn: (enabled: boolean) =>
			osApi.osApprovalRules.setEnabled({ ruleId: rule.id, enabled }),
		onSettled: refresh,
	});
	const remove = useMutation({
		mutationFn: () => osApi.osApprovalRules.delete({ ruleId: rule.id }),
		onSettled: refresh,
	});
	const [duration, setDuration] = useState<RuleDuration>(30);
	const renew = useMutation({
		mutationFn: () =>
			osApi.osApprovalRules.setEnabled({
				ruleId: rule.id,
				enabled: true,
				expiresInDays: duration,
			}),
		onSettled: refresh,
	});
	const title = sanitizeUntrustedText(savedRuleTitle(rule));
	const expired = ruleExpired(rule);
	const busy = toggle.isPending || remove.isPending || renew.isPending;
	const error = toggle.error ?? remove.error ?? renew.error;
	return (
		<li className="grid min-w-0 gap-1 border-b border-kumo-hairline px-4 py-2.5 last:border-b-0">
			<div className="flex min-w-0 items-start gap-2">
				<span className="min-w-0 flex-1 break-words font-medium text-kumo-default type-tedix-control">
					Always approve: {title}
				</span>
				{rule.enabled && expired ? (
					<Badge className="shrink-0" variant="warning">
						Expired
					</Badge>
				) : null}
				{canChange ? (
					<Switch
						className="mt-0.5 shrink-0"
						size="sm"
						aria-label={`Always approve ${title}`}
						checked={rule.enabled}
						disabled={busy}
						onCheckedChange={(next) => {
							setConfirmDelete(false);
							toggle.mutate(next);
						}}
					/>
				) : (
					<Badge
						className="shrink-0"
						variant={rule.enabled ? "success" : "secondary"}
					>
						{rule.enabled ? "On" : "Off"}
					</Badge>
				)}
			</div>
			<Text as="span" role="label" tone="secondary">
				{!rule.enabled
					? "Off: this rule won't approve requests."
					: expired
						? "Expired: matching requests go back to a person."
						: "On: this rule can approve matching requests."}{" "}
				Added <TimeAgo iso={rule.createdAt} />
				{rule.createdByKind === "tedi" ? " by a tedi" : ""}.
			</Text>
			<Text as="span" role="label" tone="secondary">
				{rule.expiresAt ? (
					<>
						{expired ? "Expired" : "Expires"} <TimeAgo iso={rule.expiresAt} />
					</>
				) : (
					"No end date"
				)}
				{" · "}
				{rule.lastUsedAt ? (
					<>
						Last used <TimeAgo iso={rule.lastUsedAt} />
					</>
				) : (
					"Not used yet"
				)}
			</Text>
			{canChange && rule.enabled && expired ? (
				<div
					className="flex flex-wrap items-center gap-2"
					role="group"
					aria-label="Renew rule"
				>
					<RuleDurationPicker
						value={duration}
						onChange={setDuration}
						disabled={busy}
					/>
					<Button
						size="sm"
						variant="secondary"
						loading={renew.isPending}
						disabled={busy}
						onClick={() => renew.mutate()}
					>
						Renew
					</Button>
				</div>
			) : null}
			{canChange && canDelete && !rule.enabled ? (
				confirmDelete ? (
					<div
						className="flex flex-wrap items-center gap-2"
						role="group"
						aria-label="Confirm delete"
					>
						<Text as="span" role="label" tone="secondary">
							Delete this rule? Past approvals keep a record of it.
						</Text>
						<Button
							size="sm"
							variant="destructive"
							loading={remove.isPending}
							onClick={() => remove.mutate()}
						>
							Delete
						</Button>
						<Button
							size="sm"
							variant="ghost"
							disabled={remove.isPending}
							onClick={() => setConfirmDelete(false)}
						>
							Cancel
						</Button>
					</div>
				) : (
					<Button
						size="sm"
						variant="link"
						onClick={() => setConfirmDelete(true)}
					>
						<Trash size={14} /> Delete rule
					</Button>
				)
			) : null}
			{error ? (
				<Text as="p" className="m-0" role="label" tone="error">
					{remove.error
						? "Couldn't delete this rule."
						: renew.error
							? "Couldn't renew this rule."
							: "Couldn't change this rule."}{" "}
					{errorMessage(error, "Try again in a moment.")}
				</Text>
			) : null}
		</li>
	);
}

type ActionTypeGrant = {
	grantId: string;
	actionType: string;
	createdAt: string;
};

/**
 * An older organization-wide grant for one action class, shown beside saved
 * rules with the same words. Turning it off ends the grant, so it leaves the list.
 */
export function ActionGrantRow({
	grant,
	canChange,
}: {
	grant: ActionTypeGrant;
	canChange: boolean;
}) {
	const queryClient = useQueryClient();
	const turnOff = useMutation({
		mutationFn: () =>
			osApi.mcpGovernance.setActionTypeOptIn({
				actionType: grant.actionType as Parameters<
					typeof osApi.mcpGovernance.setActionTypeOptIn
				>[0]["actionType"],
				enabled: false,
			}),
		onSettled: () =>
			queryClient.invalidateQueries({
				queryKey: osQuery.mcpGovernance.listActionTypeOptIns.key({
					type: "query",
				}),
			}),
	});
	const title = sanitizeUntrustedText(
		savedRuleTitle({
			toolSlug: null,
			verb: null,
			actionKind: grant.actionType,
		}),
	);
	return (
		<li className="grid min-w-0 gap-1 border-b border-kumo-hairline px-4 py-2.5 last:border-b-0">
			<div className="flex min-w-0 items-start gap-2">
				<span className="min-w-0 flex-1 break-words font-medium text-kumo-default type-tedix-control">
					Always approve: {title}
				</span>
				{canChange ? (
					<Switch
						className="mt-0.5 shrink-0"
						size="sm"
						aria-label={`Always approve ${title}`}
						checked
						disabled={turnOff.isPending}
						onCheckedChange={() => turnOff.mutate()}
					/>
				) : (
					<Badge className="shrink-0" variant="success">
						On
					</Badge>
				)}
			</div>
			<Text as="span" role="label" tone="secondary">
				On: this rule can approve matching requests. Added{" "}
				<time dateTime={grant.createdAt} title={absoluteTime(grant.createdAt)}>
					{relativeTime(grant.createdAt)}
				</time>
			</Text>
			{turnOff.error ? (
				<Text as="p" className="m-0" role="label" tone="error">
					Couldn't change this rule.{" "}
					{errorMessage(turnOff.error, "Try again in a moment.")}
				</Text>
			) : null}
		</li>
	);
}

export function ApplyRulesNow({
	canChange,
	rules,
}: {
	canChange: boolean;
	rules: readonly OsApprovalRule[];
}) {
	const queryClient = useQueryClient();
	const apply = useMutation({
		mutationFn: () => osApi.osApprovalRules.apply(),
		onSettled: () =>
			Promise.all([
				queryClient.invalidateQueries({
					queryKey: osQueryKeys.approvalRules(),
				}),
				queryClient.invalidateQueries({ queryKey: osQueryKeys.approvals() }),
			]),
	});
	if (!canChange) return null;
	const result = apply.data;
	const perRule = new Map<string, number>();
	for (const match of result?.ruleMatches ?? []) {
		perRule.set(match.ruleId, (perRule.get(match.ruleId) ?? 0) + 1);
	}
	return (
		<div className="grid gap-1 px-4 pb-2">
			<div className="flex min-w-0 flex-wrap items-center gap-2">
				<Button
					disabled={apply.isPending}
					onClick={() => apply.mutate()}
					size="sm"
					variant="secondary"
				>
					{apply.isPending ? "Applying…" : "Apply rules now"}
				</Button>
				{result ? (
					<Text as="span" role="label" tone="secondary">
						{result.resolved} {result.resolved === 1 ? "approval" : "approvals"}{" "}
						resolved
					</Text>
				) : null}
			</div>
			{perRule.size > 0 ? (
				<ul
					aria-label="Rules that approved requests"
					className="m-0 grid list-none gap-0.5 p-0"
				>
					{[...perRule].map(([ruleId, count]) => {
						const rule = rules.find((item) => item.id === ruleId);
						const title = rule
							? sanitizeUntrustedText(savedRuleTitle(rule))
							: "A deleted rule";
						return (
							<li key={ruleId}>
								<Text as="span" role="label" tone="secondary">
									{title}: {count}
								</Text>
							</li>
						);
					})}
				</ul>
			) : null}
			{apply.isError ? (
				<Text className="m-0" role="label" tone="error">
					Rules could not be applied. Try again.
				</Text>
			) : null}
		</div>
	);
}
