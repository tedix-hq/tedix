import {
	BookOpen,
	Lightning,
	ShieldCheck,
	UserCircleCheck,
} from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { GovernanceOverview } from "@/components/governance-overview";
import { Badge } from "@/components/kumo/badge";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { IconFrame } from "@/components/kumo/icon-frame";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { OrganizationAutoApproval } from "@/components/organization-auto-approval";
import { ProviderIdentityProfiles } from "@/components/provider-identity-profiles";
import { TenantToolPolicies } from "@/components/tenant-tool-policies";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { personOnlyClasses } from "./activity-approval-authority";
import { ActivitySavedApprovals } from "./activity-saved-approvals";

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

export function ActivityAutoApproval({ canChange }: { canChange: boolean }) {
	return (
		<div className="grid min-w-0">
			<ActivitySavedApprovals canChange={canChange} />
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
