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
import { germanCopy } from "@/shared/os-copy-de";
import { personOnlyClasses } from "./activity-approval-authority";
import { ActivitySavedApprovals } from "./activity-saved-approvals";

const APPROVAL_PRESENTATION = [
	{
		mode: "Allow",
		modeDe: "Erlauben",
		title: "Runs when permitted",
		titleDe: "Wird ausgeführt, wenn es erlaubt ist",
		tone: "success",
		Icon: Lightning,
		description:
			"When a matching rule and the connection permit the action, it can run without a decision. Check History for the result.",
		descriptionDe:
			"Wenn eine passende Regel und die Verbindung es erlauben, kann die Aktion ohne Rückfrage ausgeführt werden. Das Ergebnis steht im Verlauf.",
	},
	{
		mode: "Notify",
		modeDe: "Benachrichtigen",
		title: "Shows an update",
		titleDe: "Zeigt eine Mitteilung an",
		tone: "secondary",
		Icon: BookOpen,
		description:
			"Updates arrive in Unread. Reading an update never approves an action.",
		descriptionDe:
			"Mitteilungen erscheinen unter „Ungelesen“. Das Lesen einer Mitteilung genehmigt keine Aktion.",
	},
	{
		mode: "Stage",
		modeDe: "Vorbereiten",
		title: "Saves a draft",
		titleDe: "Speichert einen Entwurf",
		tone: "secondary",
		Icon: BookOpen,
		description:
			"Staged drafts and proposals stay unapplied. Applying a change follows its own approval rules.",
		descriptionDe:
			"Entwürfe und Vorschläge werden nicht angewendet. Für die Übernahme einer Änderung gelten eigene Genehmigungsregeln.",
	},
	{
		mode: "Ask",
		modeDe: "Nachfragen",
		title: "Waits for a decision",
		titleDe: "Wartet auf eine Entscheidung",
		tone: "warning",
		Icon: UserCircleCheck,
		description:
			"Routine approval requests appear in the digest. Urgent requests stay visible on their own. Some actions always need a person.",
		descriptionDe:
			"Routineanfragen werden zusammengefasst. Dringende Anfragen bleiben einzeln sichtbar. Einige Aktionen brauchen immer eine menschliche Entscheidung.",
	},
	{
		mode: "Deny",
		modeDe: "Verweigern",
		title: "Stops the action",
		titleDe: "Stoppt die Aktion",
		tone: "warning",
		Icon: ShieldCheck,
		description:
			"A denied action does not run. An approval request that expires unanswered is denied by default.",
		descriptionDe:
			"Eine abgelehnte Aktion wird nicht ausgeführt. Läuft eine Anfrage unbeantwortet ab, wird sie standardmäßig abgelehnt.",
	},
] as const;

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
	const helpLabel = germanCopy(
		"How approvals work",
		"So funktionieren Genehmigungen",
	);
	return (
		<div className="grid min-w-0">
			<ActivitySavedApprovals canChange={canChange} />
			<OrganizationAutoApproval canChange={canChange} />
			<TenantToolPolicies canChange={canChange} />
			<GovernanceOverview />
			<ProviderIdentityProfiles canChange={canChange} />
			<Collapsible className="border-t border-kumo-hairline px-2 py-2">
				<CollapsibleDefaultTrigger>{helpLabel}</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<ul aria-label={helpLabel} className="m-0 grid list-none p-0">
						{APPROVAL_PRESENTATION.map(
							({
								mode,
								modeDe,
								title,
								titleDe,
								description,
								descriptionDe,
								tone,
								Icon,
							}) => (
								<PolicyRow
									key={mode}
									icon={<Icon size={14} />}
									title={germanCopy(title, titleDe)}
									mode={germanCopy(mode, modeDe)}
									tone={tone}
								>
									<Text as="p" className="m-0" role="label" tone="secondary">
										{germanCopy(description, descriptionDe)}
									</Text>
									{mode === "Ask" ? (
										<Chips items={personOnlyClasses()} />
									) : null}
								</PolicyRow>
							),
						)}
					</ul>
				</CollapsibleDefaultContent>
			</Collapsible>
			<div className="grid gap-1 border-t border-kumo-hairline px-4 py-3">
				<Text as="p" className="m-0" role="label" tone="secondary">
					{canChange
						? germanCopy(
								"You can also save an approval from a decision card. Turn a saved approval off before deleting it.",
								"Du kannst eine Genehmigung auch direkt auf einer Entscheidungskarte speichern. Deaktiviere sie, bevor du sie löschst.",
							)
						: germanCopy(
								"Owners and admins with approval rights can change these. You can see them.",
								"Die Organisationsleitung und Admins mit Genehmigungsrechten können diese Regeln ändern. Du kannst sie ansehen.",
							)}
				</Text>
				<Link className="type-tedix-label" href="/team">
					{germanCopy(
						"Per-tedi limits: Team → tedi → Settings",
						"Limits pro Tedi: Team → Tedi → Einstellungen",
					)}
				</Link>
			</div>
		</div>
	);
}
