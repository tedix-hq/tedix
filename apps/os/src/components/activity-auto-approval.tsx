import { LoadingArea } from "@/components/loading-area";
import {
	BookOpen,
	Lightning,
	ListChecks,
	ShieldCheck,
	Trash,
	UserCircleCheck,
} from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import criticalActions from "@tedix/api-contract/assets/critical-actions.v1.json";
import type { OsApprovalRule } from "@tedix/api-contract/contracts/os-approval-rules";
import type { ApprovalRequest } from "@tedix/api-contract/contracts/tedi-approvals";
import { type ReactNode, useState } from "react";
import { isAutomaticApproval } from "@/components/activity-history";
import { TenantToolPolicies } from "@/components/tenant-tool-policies";
import { GovernanceOverview } from "@/components/governance-overview";
import { OrganizationAutoApproval } from "@/components/organization-auto-approval";
import { ProviderIdentityProfiles } from "@/components/provider-identity-profiles";
import {
	RuleDurationPicker,
	type RuleDuration,
} from "@/components/rule-duration-picker";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Empty } from "@/components/kumo/empty";
import { IconFrame } from "@/components/kumo/icon-frame";
import { Link } from "@/components/kumo/link";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import {
	appLabel,
	plainApprovalTitle,
	plainToolTitle,
} from "@/lib/approval-titles";
import { osApi } from "@/lib/api";
import {
	approvalRulesQueryOptions,
	osQuery,
	osQueryKeys,
} from "@/lib/os-query-options";
import { absoluteTime, relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

/** Every action class that always waits for a person, in plain words. */
export const PERSON_ONLY_LABELS: Record<string, string> = {
	legal: "Legal commitments",
	money: "Paying or moving money",
	external_message: "Sending messages",
	public_publish: "Publishing",
	credentials: "Sign-ins and secrets",
	access_control: "Changing who has access",
	delete_data: "Deleting data",
	production_settings: "Production settings",
};

export function personOnlyClasses(): string[] {
	return criticalActions.classes.map(
		(rule) => PERSON_ONLY_LABELS[rule.id] ?? rule.id.replace(/_/g, " "),
	);
}

/** What the org's policy approved on its own lately, most frequent first. */
export function automaticCoverage(
	approvals: readonly ApprovalRequest[],
	limit = 6,
): { label: string; count: number }[] {
	const counts = new Map<string, number>();
	for (const approval of approvals) {
		if (!isAutomaticApproval(approval)) continue;
		const payload = approval.payload as Record<string, unknown>;
		const tool = typeof payload.toolName === "string" ? payload.toolName : null;
		const label = tool
			? plainApprovalTitle(tool, payload)
			: plainApprovalTitle(approval.review.summary || approval.description);
		counts.set(label, (counts.get(label) ?? 0) + 1);
	}
	return [...counts.entries()]
		.map(([label, count]) => ({ label, count }))
		.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
		.slice(0, limit);
}

/** A saved rule as one sentence: what it lets run without asking. */
export function savedRuleTitle(
	rule: Pick<OsApprovalRule, "toolSlug" | "verb" | "actionKind">,
): string {
	if (rule.toolSlug) {
		const dot = rule.toolSlug.indexOf(".");
		const app = dot > 0 ? rule.toolSlug.slice(0, dot) : null;
		const tool = dot > 0 ? rule.toolSlug.slice(dot + 1) : rule.toolSlug;
		const label = appLabel(app);
		const action = plainToolTitle(tool);
		return label && label !== "Tedix" ? `${action} in ${label}` : action;
	}
	return rule.verb
		? `Any “${rule.verb}” action`
		: `Any ${rule.actionKind.replace(/[._]/g, " ")} request`;
}

/** Whether a saved approval has passed its end date and stopped approving. */
export function ruleExpired(
	rule: Pick<OsApprovalRule, "expiresAt">,
	now: Date = new Date(),
): boolean {
	return rule.expiresAt != null && Date.parse(rule.expiresAt) <= now.getTime();
}

function TimeAgo({ iso }: { iso: string }) {
	return (
		<time dateTime={iso} title={absoluteTime(iso)}>
			{relativeTime(iso)}
		</time>
	);
}

function PolicyRow({
	icon,
	title,
	mode,
	tone,
	children,
}: {
	icon: ReactNode;
	title: string;
	mode: string;
	tone: "success" | "secondary" | "warning";
	children: ReactNode;
}) {
	return (
		<li className="flex min-w-0 gap-3 border-b border-kumo-hairline px-4 py-3 last:border-b-0">
			<IconFrame
				aria-hidden
				appearance="fill"
				size="sm"
				className="mt-0.5 size-7"
			>
				{icon}
			</IconFrame>
			<div className="grid min-w-0 flex-1 gap-1.5">
				<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
					<span className="min-w-0 font-medium text-kumo-default type-tedix-control">
						{title}
					</span>
					<Badge variant={tone}>{mode}</Badge>
				</div>
				{children}
			</div>
		</li>
	);
}

function Chips({ items }: { items: readonly string[] }) {
	return (
		<ul className="m-0 flex min-w-0 list-none flex-wrap gap-1 p-0">
			{items.map((item) => (
				<li key={item}>
					<Badge className="max-w-full break-words" variant="outline">
						{sanitizeUntrustedText(item)}
					</Badge>
				</li>
			))}
		</ul>
	);
}

/**
 * One saved rule. The switch turns it on or off; a rule that is off can be
 * deleted after one confirmation (the API only deletes a disabled rule, so a
 * live rule can never vanish in one click). An expired rule stops approving
 * and can be renewed for a new duration. Every write is audited server-side.
 */
function SavedRuleRow({
	rule,
	canChange,
}: {
	rule: OsApprovalRule;
	canChange: boolean;
}) {
	const queryClient = useQueryClient();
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
			{canChange && !rule.enabled ? (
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
					{(error as Error).message}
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
function ActionGrantRow({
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
					Couldn't change this rule. {(turnOff.error as Error).message}
				</Text>
			) : null}
		</li>
	);
}

const sectionHeading =
	"m-0 px-4 pb-1 pt-3 text-kumo-subtle type-tedix-caption font-semibold";

function ApplyRulesNow({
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

export function ActivityAutoApproval({ canChange }: { canChange: boolean }) {
	const rules = useQuery(approvalRulesQueryOptions());
	const grants = useQuery(
		osQuery.mcpGovernance.listActionTypeOptIns.queryOptions(),
	);
	const savedRules =
		rules.data?.items.filter((rule) => rule.decision === "approve") ?? [];
	const actionGrants = grants.data?.data ?? [];
	return (
		<div className="grid min-w-0">
			<h3 className={sectionHeading}>Saved approvals</h3>
			<ApplyRulesNow canChange={canChange} rules={savedRules} />
			{rules.isPending ? (
				<LoadingArea className="h-20" label="Loading saved rules" />
			) : rules.isError ? (
				<Text className="m-0 px-4 py-3" role="label" tone="error">
					Saved rules could not be loaded.
				</Text>
			) : savedRules.length === 0 && actionGrants.length === 0 ? (
				<Empty
					appearance="inline"
					className="px-4! py-4!"
					description="Choose “Always allow” on a decision card and that exact action stops asking. It appears here."
					icon={
						<ListChecks aria-hidden className="text-kumo-subtle" size={24} />
					}
					title="No saved rules"
				/>
			) : (
				<ul aria-label="Saved rules" className="m-0 grid list-none p-0">
					{savedRules.map((rule) => (
						<SavedRuleRow key={rule.id} rule={rule} canChange={canChange} />
					))}
					{actionGrants.map((grant) => (
						<ActionGrantRow
							key={grant.grantId}
							grant={grant}
							canChange={canChange}
						/>
					))}
				</ul>
			)}

			<OrganizationAutoApproval canChange={canChange} />
			<TenantToolPolicies canChange={canChange} />
			<GovernanceOverview />
			<ProviderIdentityProfiles canChange={canChange} />
			<Collapsible className="border-t border-kumo-hairline px-2 py-2">
				<CollapsibleDefaultTrigger>
					How approvals work
				</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<ul
						aria-label="How approvals work"
						className="m-0 grid list-none p-0"
					>
						<PolicyRow
							icon={<BookOpen size={14} />}
							mode="Usually automatic"
							title="Reading information"
							tone="success"
						>
							<Text as="p" className="m-0" role="label" tone="secondary">
								Reads usually run without asking, when the agent has access.
								Connection permissions and other safeguards still apply.
							</Text>
						</PolicyRow>
						<PolicyRow
							icon={<Lightning size={14} />}
							mode="May run automatically"
							title="Small changes"
							tone="secondary"
						>
							<Text as="p" className="m-0" role="label" tone="secondary">
								Some changes can run without asking when a rule and the required
								permissions allow them. See History for what happened.
							</Text>
						</PolicyRow>
						<PolicyRow
							icon={<UserCircleCheck size={14} />}
							mode="Needs a person"
							title="Sensitive actions"
							tone="warning"
						>
							<Text as="p" className="m-0" role="label" tone="secondary">
								These actions require a person to approve them:
							</Text>
							<Chips items={personOnlyClasses()} />
						</PolicyRow>
						<PolicyRow
							icon={<ShieldCheck size={14} />}
							mode="Needs you"
							title="Other changes"
							tone="warning"
						>
							<Text as="p" className="m-0" role="label" tone="secondary">
								Some other changes need a decision. Access and other checks can
								also prevent an action from running.
							</Text>
						</PolicyRow>
					</ul>
				</CollapsibleDefaultContent>
			</Collapsible>
			<div className="grid gap-1 border-t border-kumo-hairline px-4 py-3">
				<Text as="p" className="m-0" role="label" tone="secondary">
					{canChange
						? "You can also save an approval from a decision card. Turn a saved approval off before deleting it."
						: "Owners and admins with approval rights can change these. You can see them."}
				</Text>
				<Link className="type-tedix-label" href="/team">
					Per-tedi limits: Team → tedi → Settings
				</Link>
			</div>
		</div>
	);
}
