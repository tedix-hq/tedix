import { RelativeTime } from "@/components/work-ledger-row";
import type { Project } from "@tedix/api-contract/contracts/projects";
import { useContext } from "react";
import { Badge } from "@/components/kumo/badge";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Link } from "@/components/kumo/link";
import { Collection } from "@/components/kumo/page";
import { Meter } from "@/components/kumo/meter";
import { Text } from "@/components/kumo/text";
import {
	WorkActorAvatar,
	WorkActorDirectoryContext,
} from "@/components/work-actor-avatar";
import { ProjectRowMenu } from "@/components/project-row-menu";
import { sentenceCase, formatPercentPoints } from "@/lib/format";
import {
	isProjectOverdue,
	projectTargetLabel,
} from "@/lib/project-target-date";
import { workHref } from "@/lib/work-home-search";
import { resolveOsTenant } from "@/shared/os-tenant";
import { buildSurfaceUrl } from "@tedix/tenant-directory";
import type { ProjectListEntry } from "@/components/work-portfolio-projects";
import { PHONE_INLINE_LINK } from "@/components/work-portfolio-shared";

const HEALTH_VARIANT = {
	on_track: "success",
	at_risk: "warning",
	off_track: "error",
	paused: "secondary",
} as const;

/**
 * The Projects tab on another organization's OS (`https://<slug>.os.tedix.dev`),
 * on the platform domain this OS runs under. Null when the slug is not a valid
 * tenant hostname label.
 */
function crossOrgPortfolioUrl(slug: string): string | null {
	const hostname =
		typeof window === "undefined" ? "" : window.location.hostname;
	const platformDomain =
		hostname === "os.tedix.tech" || hostname.endsWith(".os.tedix.tech")
			? "tedix.tech"
			: undefined;
	const origin = buildSurfaceUrl(
		"os",
		slug,
		platformDomain ? { platformDomain } : {},
	);
	if (!origin) return null;
	try {
		const url = new URL(workHref({ tab: "planned", plan: "projects" }), origin);
		return resolveOsTenant(url.hostname).kind === "tenant"
			? url.toString()
			: null;
	} catch {
		return null;
	}
}

function CrossOrgLink({ slug }: { slug: string }) {
	const href = crossOrgPortfolioUrl(slug);
	return href ? (
		<Link href={href} className={`type-tedix-label ${PHONE_INLINE_LINK}`}>
			in {slug}
		</Link>
	) : (
		<Text as="span" role="label" tone="secondary">
			in {slug}
		</Text>
	);
}

function ProjectOwner({
	project,
	leadTediName,
}: {
	project: Project;
	leadTediName: string | null;
}) {
	const directory = useContext(WorkActorDirectoryContext);
	const actor = project.ownerUserId
		? { type: "user", id: project.ownerUserId }
		: project.leadTediId
			? { type: "tedi", id: project.leadTediId }
			: null;
	if (!actor) return <span data-project-owner="" />;
	const name =
		directory.get(`${actor.type}:${actor.id}`)?.name ??
		(actor.type === "tedi" ? leadTediName : null);
	// A raw id is never a name: an owner we cannot name is left out.
	if (!name) return <span data-project-owner="" />;
	return (
		<span
			className="inline-flex min-w-0 items-center gap-2"
			data-project-owner={name}
		>
			<WorkActorAvatar actor={actor} name={name} className="shrink-0" />
			<Text as="span" role="label" className="truncate">
				{name}
			</Text>
		</span>
	);
}

function ProjectProgress({ open, done }: { open: number; done: number }) {
	const total = open + done;
	if (total === 0)
		return (
			<Text as="span" role="label" tone="secondary" data-project-progress="">
				No tasks yet
			</Text>
		);
	const percent = Math.round((done / total) * 100);
	return (
		<span className="grid min-w-0 gap-1" data-project-progress={percent}>
			<Text as="span" role="label" className="tabular-nums">
				{open} open · {done} done
			</Text>
			<Meter
				value={percent}
				label={`${formatPercentPoints(percent)} of tasks done`}
				hideLabel
				className="w-full max-w-40"
				trackClassName="h-1"
			/>
		</span>
	);
}

function ProjectRow({
	entry,
	canRestore,
}: {
	entry: ProjectListEntry;
	canRestore: boolean;
}) {
	const { row, project, title, org, section, brief, needsYou, lastActivity } =
		entry;
	const target = projectTargetLabel(project.targetDate);
	const overdue = isProjectOverdue(project);
	return (
		<li
			data-project-row={project.id}
			className="flex flex-col gap-2 px-4 py-3 sm:grid sm:grid-cols-[minmax(0,1fr)_11rem_10rem_6.5rem_2rem] sm:items-center sm:gap-4"
		>
			<div className="grid min-w-0 gap-1">
				<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
					<Link
						variant="record"
						href={`/work/projects/${project.id}`}
						className="tap-target-y min-w-0 font-medium"
					>
						<span className="line-clamp-2 wrap-anywhere">{title}</span>
					</Link>
					{section ? <Badge variant="outline">{section.label}</Badge> : null}
					{row.health ? (
						<Badge variant={HEALTH_VARIANT[row.health]}>
							{sentenceCase(row.health)}
						</Badge>
					) : null}
					{needsYou ? (
						<Badge variant="warning">
							{needsYou === 1
								? "1 question for you"
								: `${needsYou} questions for you`}
						</Badge>
					) : null}
					{target ? (
						<Badge variant={overdue ? "error" : "secondary"}>
							{overdue ? `Was due ${target}` : `Due ${target}`}
						</Badge>
					) : null}
				</div>
				{brief || org ? (
					<Text
						as="p"
						role="label"
						tone="secondary"
						className="m-0 flex min-w-0 items-baseline gap-1"
					>
						{brief ? <span className="min-w-0 truncate">{brief}</span> : null}
						{org ? (
							<span className="shrink-0">
								{brief ? "· " : null}
								<CrossOrgLink slug={org} />
							</span>
						) : null}
					</Text>
				) : null}
			</div>
			<div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 sm:contents">
				<ProjectOwner project={project} leadTediName={row.leadTediName} />
				<ProjectProgress open={entry.open} done={entry.done} />
				<Text
					as="span"
					role="label"
					tone="secondary"
					className="tabular-nums sm:text-right"
				>
					{lastActivity ? <RelativeTime at={lastActivity} /> : null}
				</Text>
				<ProjectRowMenu
					project={project}
					title={title}
					canRestore={canRestore}
				/>
			</div>
		</li>
	);
}

export function ProjectStatusGroup({
	label,
	collapsed,
	entries,
	forceOpen,
	canRestore,
}: {
	label: string;
	collapsed: boolean;
	entries: readonly ProjectListEntry[];
	forceOpen: boolean;
	canRestore: boolean;
}) {
	const id = `projects-${label.toLowerCase()}`;
	const list = (
		<Collection aria-label={`${label} projects`}>
			{entries.map((entry) => (
				<ProjectRow
					key={entry.project.id}
					entry={entry}
					canRestore={canRestore}
				/>
			))}
		</Collection>
	);
	const heading = (
		<>
			{label}{" "}
			<Text as="span" role="label" tone="secondary" className="tabular-nums">
				{entries.length}
			</Text>
		</>
	);
	if (collapsed && !forceOpen)
		return (
			<Collapsible data-project-group={label.toLowerCase()}>
				<CollapsibleDefaultTrigger>{heading}</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<div className="pt-2">{list}</div>
				</CollapsibleDefaultContent>
			</Collapsible>
		);
	return (
		<section
			aria-labelledby={id}
			className="grid gap-2"
			data-project-group={label.toLowerCase()}
		>
			<Text as="h2" id={id} role="label" weight="medium" className="m-0">
				{heading}
			</Text>
			{list}
		</section>
	);
}
