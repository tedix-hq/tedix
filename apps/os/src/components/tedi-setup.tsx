import { formatDateTime } from "@/lib/time";
import { useQuery } from "@tanstack/react-query";
import type { TediSetup } from "@tedix/api-contract/contracts/tedis";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Link } from "@/components/kumo/link";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import {
	PageSection,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SectionDescription,
	Collection,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { ConnectionCapabilities } from "@/components/connection-capabilities";
import { tediSetupQueryOptions } from "@/lib/os-query-options";

function needsSetupAction(item: TediSetup["items"][number]) {
	return item.state !== "ready" && item.actionable !== false;
}

export function SetupChip({
	tediId,
	setup,
	failed = false,
}: {
	tediId: string;
	setup?: TediSetup;
	failed?: boolean;
}) {
	const outstanding = new Set(
		setup?.items.filter(needsSetupAction).map((item) => item.href),
	).size;
	const label = failed
		? "unavailable"
		: !setup
			? "loading…"
			: setup.items.length === 0
				? "not needed"
				: outstanding
					? `${outstanding} to do`
					: "no action needed";
	return (
		<Button
			size="sm"
			variant="ghost"
			className={
				failed || outstanding ? "text-kumo-warning" : "text-kumo-subtle"
			}
			render={
				<Link
					href={`/team/${encodeURIComponent(tediId)}#setup`}
					variant="plain"
				/>
			}
		>
			Setup · {label}
		</Button>
	);
}

export function TediSetupChip({ tediId }: { tediId: string }) {
	const query = useQuery(tediSetupQueryOptions(tediId));
	if (query.isPending) return null;
	return (
		<SetupChip tediId={tediId} setup={query.data} failed={query.isError} />
	);
}

function SetupItems({ items }: { items: TediSetup["items"] }) {
	return (
		<Collection>
			{items.map((item) => (
				<li key={item.id} className="grid min-w-0 gap-1 break-words px-4 py-3">
					<div className="flex flex-wrap items-center gap-2">
						<Link
							className="inline-flex min-h-11 items-center break-all"
							href={item.href}
						>
							{item.label}
						</Link>
						<Badge
							variant={
								item.state === "ready"
									? "success"
									: item.state === "missing"
										? "error"
										: "warning"
							}
						>
							{item.state === "needs_you"
								? "Needs you"
								: item.state === "missing"
									? "Missing"
									: "Ready"}
						</Badge>
					</div>
					<Text role="label" tone="secondary">
						{item.detail}
					</Text>
					<Text role="label" tone="secondary" className="break-all">
						Requirement ID: {item.id}
					</Text>
					<ConnectionCapabilities capabilities={item.capabilities} />
				</li>
			))}
		</Collection>
	);
}

function SetupGroups({ groups }: { groups: TediSetup["items"][] }) {
	return (
		<Collection>
			{groups.map((items) => {
				const first = items[0]!;
				const skill = first.href.startsWith("/skills/");
				const app = first.href.startsWith("/apps/");
				// The checklist contract has no owner title; use the service's explanatory text.
				const title = skill
					? (items
							.map(
								(item) =>
									item.detail.match(
										/^(?:Required by |Prerequisite declared by )(.+);/s,
									)?.[1],
							)
							.find(Boolean) ?? "Skill requirements")
					: app && items.length > 1
						? "App tools"
						: first.label;
				const missing = items.filter((item) => item.state === "missing").length;
				const needsYou = items.filter(
					(item) => item.state === "needs_you",
				).length;
				return (
					<li
						key={first.href}
						className="grid min-w-0 gap-2 break-words px-4 py-3"
					>
						<Text>{title}</Text>
						<div className="flex flex-wrap gap-2">
							{missing > 0 && <Badge variant="error">{missing} missing</Badge>}
							{needsYou > 0 && (
								<Badge variant="warning">{needsYou} need you</Badge>
							)}
						</div>
						<Text role="label" tone="secondary">
							{items.some((item) => item.kind === "build")
								? "Review this skill’s unregistered tools with its maintainer."
								: first.detail}
						</Text>
						<Link
							href={first.href}
							className="inline-flex min-h-11 items-center"
							aria-label={`${skill ? "Review skill" : app ? "Review app tools" : "Review setup"}: ${title}`}
						>
							{skill
								? "Review skill"
								: app
									? "Review app tools"
									: "Review setup"}
						</Link>
						{items.map((item) => (
							<ConnectionCapabilities
								key={item.id}
								capabilities={item.capabilities}
							/>
						))}
						<Collapsible>
							<CollapsibleDefaultTrigger>
								View {items.length}{" "}
								{items.length === 1 ? "requirement" : "requirements"} in
								diagnostics
							</CollapsibleDefaultTrigger>
							<CollapsibleDefaultContent>
								<SetupItems items={items} />
							</CollapsibleDefaultContent>
						</Collapsible>
					</li>
				);
			})}
		</Collection>
	);
}

export function SetupChecklist({ setup }: { setup: TediSetup }) {
	const outstanding = setup.items.filter(needsSetupAction);
	const diagnostics = setup.items.filter((item) => !needsSetupAction(item));
	// Keep exact destinations (including credential scope and instance) separate.
	const byDestination = new Map<string, TediSetup["items"]>();
	for (const item of outstanding) {
		const group = byDestination.get(item.href) ?? [];
		group.push(item);
		byDestination.set(item.href, group);
	}
	const groups = [...byDestination.values()];
	return (
		<div className="grid gap-3">
			{setup.items.length === 0 ? (
				<Text>No setup requirements are configured.</Text>
			) : outstanding.length > 0 ? (
				<>
					<Text>
						{groups.length} setup {groups.length === 1 ? "action" : "actions"}{" "}
						to review.
					</Text>
					<SetupGroups groups={groups.slice(0, 3)} />
					{groups.length > 3 && (
						<Collapsible>
							<CollapsibleDefaultTrigger>
								{groups.length - 3} more setup{" "}
								{groups.length === 4 ? "group" : "groups"}
							</CollapsibleDefaultTrigger>
							<CollapsibleDefaultContent>
								<SetupGroups groups={groups.slice(3)} />
							</CollapsibleDefaultContent>
						</Collapsible>
					)}
				</>
			) : (
				<Text>No setup actions to review.</Text>
			)}
			{diagnostics.length > 0 && (
				<Collapsible>
					<CollapsibleDefaultTrigger>
						View setup diagnostics
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<SetupItems items={diagnostics} />
					</CollapsibleDefaultContent>
				</Collapsible>
			)}
			<Text role="label" tone="secondary">
				Checked{" "}
				<time dateTime={setup.observedAt}>
					{formatDateTime(new Date(setup.observedAt))}
				</time>
				. Setup readiness does not grant execution permission or confirm service
				health.
			</Text>
		</div>
	);
}

export function TediSetupChecklist({ tediId }: { tediId: string }) {
	const query = useQuery(tediSetupQueryOptions(tediId));
	return (
		<PageSection id="setup" className="scroll-mt-6">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Setup</SectionTitle>
					<SectionDescription>
						Configured apps, tools, and skills.
					</SectionDescription>
				</SectionHeading>
				<Button
					variant="outline"
					size="sm"
					onClick={() => void query.refetch()}
					disabled={query.isFetching}
				>
					Check again
				</Button>
			</SectionHeader>
			{query.isPending ? (
				<ListSkeleton rows={3} />
			) : query.isError ? (
				<LoadError
					title="Setup is unavailable"
					error={query.error}
					onRetry={() => {
						void query.refetch();
					}}
					retrying={query.isFetching}
					help="The configured requirements could not be checked. Try again to refresh the checklist."
				/>
			) : (
				<SetupChecklist setup={query.data} />
			)}
		</PageSection>
	);
}
