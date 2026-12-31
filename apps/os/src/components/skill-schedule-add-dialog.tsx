import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { NOMINAL_TURN_CREDITS } from "@tedix/api-contract/schemas/billing-credits";
import { skillInstructionBody } from "@tedix/api-contract/utils/skill-frontmatter";
import {
	type SkillReportDelivery,
	WorkspaceSkillRunsAtSchema,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import { skillSlug } from "@tedix/api-contract/utils/skill-slug";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import { useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { KumoSelect } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import {
	SkillReportDeliveryFields,
	useReportRecipients,
} from "@/components/skill-report-delivery-fields";
import {
	SkillSchedulePreview,
	useUpdateSkillSchedule,
} from "@/components/skill-schedule-controls";
import { TimeZoneSelect } from "@/components/time-zone-select";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { isLocalSession } from "@/lib/local-inference";
import { formatScheduleTimestamp } from "@/lib/time";
import { formatCurrencyMinorUnits } from "@/lib/format";
import { canManageCredits } from "@/lib/credit-stop-guidance";
import { outOfCreditsLinks } from "@/lib/out-of-credits-links";
import { myCreditsQueryOptions } from "@/lib/query-options/billing";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";
import { inputLabel } from "@/lib/skill-anatomy-labels";
import {
	skillCatalogPagesQueryOptions,
	skillDetailQueryOptions,
	skillSpecificSchedulesQueryOptions,
} from "@/lib/query-options/skills";
import { workspaceWorkProjectsQueryOptions } from "@/lib/query-options/workspaces";
import { scheduledReportSkill } from "@/lib/scheduled-report-skill";
import { tediRosterQueryOptions } from "@/lib/query-options/tedis";
import { skillRunFields } from "@/lib/skill-run-fields";
import { WORKFLOW_SOURCE_PATH } from "@/lib/skill-workflow-source";
import {
	cronForLocalDays,
	localScheduleText,
	SCHEDULE_DAYS,
} from "@/lib/skill-schedule-words";

export function skillScheduleBlocker(skill: SkillEntry) {
	if (
		!["active", "proven", "crystallized"].includes(skill.lifecycleState ?? "")
	)
		return "Turn the skill on first, then add a schedule.";
	if (skill.tags?.includes("workflow-improvement"))
		return "Schedule the original skill from its settings. This copy is a proposed improvement.";
	if (
		!skill.files?.[WORKFLOW_SOURCE_PATH] &&
		!skillInstructionBody(skill.content)
	)
		return "Add instructions to the skill, then set up the schedule.";
	const needed = skillRunFields(skill.inputSchema)
		.filter((field) => field.required && field.defaultValue == null)
		.map((field) => inputLabel(field.name));
	return needed.length > 0
		? `Set default values in the skill for these required inputs before scheduling it: ${needed.join(", ")}.`
		: null;
}

/** The same setup in Schedules and on a skill's Settings page. */
export function AddSkillScheduleDialog({
	skill,
	open,
	close,
}: {
	skill?: SkillEntry;
	open: boolean;
	close: () => void;
}) {
	const [choice, setChoice] = useState(skill ? "every" : "1");
	const [time, setTime] = useState("09:00");
	const [timeZone, setTimeZone] = useState(
		() => Intl.DateTimeFormat().resolvedOptions().timeZone,
	);
	const [startDate, setStartDate] = useState("");
	const [search, setSearch] = useState("");
	const [selectedId, setSelectedId] = useState("");
	const [mode, setMode] = useState<"existing" | "write">("existing");
	const [title, setTitle] = useState("");
	const [instructions, setInstructions] = useState("");
	const [tediId, setTediId] = useState("");
	const [projectId, setProjectId] = useState("");
	const [delivery, setDelivery] = useState<SkillReportDelivery | null>(null);
	const [writtenDraftId, setWrittenDraftId] = useState<string | null>(null);
	const queryClient = useQueryClient();
	const local = isLocalSession();
	const context = useOsOperationalContext();
	const credits = useQuery({
		...myCreditsQueryOptions(),
		enabled: open && !local && context.data?.panelAccess?.myCredits === true,
		retry: false,
	});
	const writing = !skill && mode === "write";
	const workspaceId = delivery?.workspaceId ?? "";
	const catalog = useInfiniteQuery({
		...skillCatalogPagesQueryOptions(50, {
			query: search.trim() || undefined,
			excludeArchived: true,
			excludeDrafts: true,
		}),
		enabled: open && !skill && !writing,
	});
	const skillDetails = useQuery({
		...skillDetailQueryOptions(selectedId),
		enabled: open && !skill && !writing && !!selectedId,
	});
	const schedules = useQuery({
		...skillSpecificSchedulesQueryOptions(selectedId),
		enabled: open && !skill && !writing && !!selectedId,
	});
	const selected = skill ?? skillDetails.data?.entry;
	const existing = !skill && !!schedules.data?.schedules.length;
	const choosingTedi = writing || (!!selected && !selected.tediId && !existing);
	const tedis = useQuery({
		...tediRosterQueryOptions(100, choosingTedi ? { status: "active" } : {}),
		enabled: open && (writing || !!selected),
	});
	const roster = tedis.data?.data ?? [];
	const activeTedis = roster.filter((tedi) => tedi.status === "active");
	const assignedTedi = roster.find((tedi) => tedi.id === selected?.tediId);
	const recipients = useReportRecipients(
		workspaceId,
		writing ? tediId : (selected?.tediId ?? tediId),
		open,
	);
	const links = useQuery({
		...workspaceWorkProjectsQueryOptions(workspaceId),
		enabled: open && writing && !!workspaceId,
	});
	const projectIds = (links.data?.items ?? []).map((link) => link.projectId);
	const projects = useQuery({
		...osQuery.projects.list.queryOptions({
			input: {
				ids: projectIds.length ? projectIds : undefined,
				limit: 100,
				status: "active",
			},
		}),
		enabled: open && writing && projectIds.length > 0,
	});
	const ready = !!selected && !!(skill || schedules.isSuccess) && !existing;
	const blocker = selected
		? (skillScheduleBlocker(selected) ??
			(assignedTedi?.status === "paused"
				? "Resume this skill's tedi in Team before scheduling it."
				: null))
		: null;
	const catalogEntries =
		catalog.data?.pages.flatMap((page) => page.entries) ?? [];
	const add = useUpdateSkillSchedule((result) => {
		toast.success(result.scheduleEnabled ? "Schedule added" : "Saved paused", {
			description: !result.scheduleEnabled
				? "Nothing runs until you resume it. To try it once, choose Run now in Schedules."
				: result.nextFireAt
					? `Next run ${formatScheduleTimestamp(result.nextFireAt, result.runsAt?.timeZone)}${result.runsAt ? ` (${result.runsAt.timeZone})` : ""}.`
					: undefined,
		});
		close();
	});
	const days =
		SCHEDULE_DAYS.find((option) => option.value === choice)?.days ?? null;
	const slots = WorkspaceSkillRunsAtSchema.safeParse({
		timeZone,
		times: [time],
		...(days ? { days } : {}),
		...(startDate ? { startDate } : {}),
	});
	const runsAt = slots.data;
	// The manifest still has a UTC cron. The scheduler uses the local slots.
	const cron = runsAt ? cronForLocalDays(days, time, runsAt.timeZone) : null;
	const save = useMutation({
		mutationFn: async ({
			cron,
			runsAt,
			paused,
		}: {
			cron: string;
			runsAt: NonNullable<typeof slots.data>;
			paused: boolean;
		}) => {
			let id = selected?.id;
			if (writing) {
				id = writtenDraftId ?? undefined;
				if (!id) {
					const { entry } = await osApi.skills.record(
						scheduledReportSkill({
							title,
							instructions,
							tediId,
							workspaceId,
							projectId,
							cron,
						}),
					);
					id = entry.id;
					setWrittenDraftId(id);
					void queryClient.invalidateQueries({
						queryKey: osQueryKeys.skills(),
					});
				}
			}
			if (!id) throw new Error("Choose a skill first.");
			return add.mutateAsync({
				id,
				cron,
				runsAt,
				createOnly: true,
				...(paused ? { enabled: false } : {}),
				...(writing ? { activateDraft: true } : {}),
				...(!writing && !selected?.tediId ? { tediId } : {}),
				...(delivery ? { reportDelivery: delivery } : {}),
			});
		},
	});
	const saving = save.isPending;
	const deliveryReady =
		!delivery || (!!workspaceId && recipients.query.isSuccess);
	const reportReady =
		!!skillSlug(title) &&
		!!instructions.trim() &&
		!!tediId &&
		!!workspaceId &&
		projects.data?.data.some((row) => row.id === projectId);
	const canSave =
		(writing
			? reportReady
			: ready && !blocker && (!choosingTedi || !!tediId)) &&
		deliveryReady &&
		cron &&
		runsAt &&
		!saving;
	/** The first thing the form still needs, so a grey button is never a riddle. */
	const missing =
		saving || existing || blocker
			? undefined
			: (
					[
						[!writing && !selected, "Choose a skill to continue."],
						[writing && !skillSlug(title), "Enter a report name to continue."],
						[
							writing && !instructions.trim(),
							"Enter the report instructions to continue.",
						],
						[choosingTedi && !tediId, "Choose a tedi to continue."],
						[!runsAt, "Check the time, time zone and first date."],
						[
							(writing || !!delivery) && !workspaceId,
							"Choose the workspace to save the result in.",
						],
						[writing && !projectId, "Choose a source project to continue."],
					] as const
				).find(([needed]) => needed)?.[1];
	/** Written instructions always ask a model; a workflow may not. */
	const usesModel =
		writing || (!!selected && !selected.files?.[WORKFLOW_SOURCE_PATH]);
	const reportLocked = saving || !!writtenDraftId;
	const changeDelivery = (next: SkillReportDelivery | null) => {
		if (next?.workspaceId !== workspaceId) setProjectId("");
		setDelivery(next);
	};
	return (
		<Dialog
			open={open}
			onOpenChange={(open) => {
				if (!open && !saving) close();
			}}
		>
			<DialogContent showCloseButton={!saving}>
				<DialogHeader>
					<DialogTitle>
						{skill ? "Add schedule" : "Schedule a skill"}
					</DialogTitle>
					<DialogDescription>
						Choose what should run, when, and where the result should go.
					</DialogDescription>
				</DialogHeader>
				<form
					className="contents"
					onSubmit={(event) => {
						event.preventDefault();
						if (canSave) save.mutate({ cron, runsAt, paused: false });
					}}
				>
					{!skill ? (
						<KumoSelect<"existing" | "write">
							label="What should run?"
							value={mode}
							items={[
								{ value: "existing", label: "Choose an existing skill" },
								{ value: "write", label: "Write a project report skill" },
							]}
							disabled={reportLocked}
							onValueChange={(next) => {
								if (!next) return;
								setMode(next);
								setTediId("");
								changeDelivery(null);
							}}
						/>
					) : null}
					{writing ? (
						<>
							<Input
								label="Report name"
								value={title}
								maxLength={150}
								placeholder="Monday report"
								disabled={reportLocked}
								onChange={(event) => setTitle(event.target.value)}
							/>
							<Label className="grid gap-1">
								Report instructions
								<Textarea
									value={instructions}
									maxLength={12_000}
									rows={4}
									placeholder="Summarize what moved last week, what's blocked, and what needs attention."
									disabled={reportLocked}
									onChange={(event) => setInstructions(event.target.value)}
								/>
							</Label>
						</>
					) : !skill ? (
						<>
							<Input
								label="Find a skill"
								value={search}
								maxLength={120}
								onChange={(event) => setSearch(event.target.value)}
								disabled={saving}
							/>
							<KumoSelect<string>
								label="Skill"
								value={selectedId || null}
								items={catalogEntries.map((entry) => ({
									value: entry.id,
									label: entry.title,
								}))}
								placeholder="Choose an active skill"
								loading={catalog.isFetching}
								disabled={saving}
								onValueChange={(value) => {
									setSelectedId(value ?? "");
									setTediId("");
									changeDelivery(null);
								}}
							/>
							{catalog.hasNextPage ? (
								<Button
									type="button"
									variant="outline"
									disabled={saving || catalog.isFetching}
									onClick={() => void catalog.fetchNextPage()}
								>
									Load more skills
								</Button>
							) : null}
							{catalog.isSuccess && !catalogEntries.length ? (
								<Text role="label" tone="secondary">
									{search.trim()
										? "No matching skills. Try a different name."
										: "No active skills yet. Turn on a skill in Skills, or choose “Write a project report skill” above."}
								</Text>
							) : null}
							{catalog.isError || skillDetails.isError || schedules.isError ? (
								<Text role="label" tone="error">
									Could not check the skills or their schedules. Reopen the form
									to try again.
								</Text>
							) : null}
							{existing && selected ? (
								<Text role="label">
									This skill already has a schedule.{" "}
									<Link href={`/skills/${selected.id}/settings`}>
										Open its settings
									</Link>
								</Text>
							) : null}
						</>
					) : null}
					{!existing && blocker ? (
						<Text role="label" tone="secondary">
							{blocker}
						</Text>
					) : null}
					{choosingTedi ? (
						<>
							<KumoSelect<string>
								label="Tedi"
								value={tediId || null}
								items={activeTedis.map((tedi) => ({
									value: tedi.id,
									label: tedi.displayName ?? tedi.name,
								}))}
								placeholder="Choose an active tedi"
								loading={tedis.isFetching}
								disabled={writing ? reportLocked : saving}
								onValueChange={(next) => {
									setTediId(next ?? "");
									changeDelivery(null);
								}}
							/>
							{tedis.isError ? (
								<Text role="label" tone="error">
									Could not load tedis. Reopen the form to try again.
								</Text>
							) : tedis.isSuccess && !activeTedis.length ? (
								<Text role="label" tone="secondary">
									Add or resume a tedi in Team, then choose it here.
								</Text>
							) : !writing ? (
								<Text role="label" tone="secondary">
									The tedi you choose will be assigned to this skill.
								</Text>
							) : null}
						</>
					) : selected?.tediId && !existing ? (
						<Text role="label">
							Tedi:{" "}
							{assignedTedi?.displayName ??
								assignedTedi?.name ??
								"The skill’s assigned tedi"}
						</Text>
					) : null}
					{!writing &&
					selected &&
					!existing &&
					!blocker &&
					!selected.files?.[WORKFLOW_SOURCE_PATH] ? (
						<Text role="label" tone="secondary">
							The tedi follows the written instructions and saves its answer
							with the run. It can only use the text and run inputs.
						</Text>
					) : null}
					<KumoSelect<string>
						label="Days"
						value={choice}
						items={SCHEDULE_DAYS}
						disabled={saving}
						onValueChange={(value) => {
							if (value) setChoice(value);
						}}
					/>
					<Input
						label="Time"
						type="time"
						value={time}
						onChange={(event) => setTime(event.target.value)}
						disabled={saving}
					/>
					<TimeZoneSelect
						value={timeZone}
						onChange={setTimeZone}
						disabled={saving}
					/>
					<Input
						label="Run on or after (optional)"
						type="date"
						value={startDate}
						onChange={(event) => setStartDate(event.target.value)}
						disabled={saving}
					/>
					{runsAt ? (
						<Text role="label" tone="secondary">
							{localScheduleText(runsAt)}.
						</Text>
					) : null}
					<SkillSchedulePreview cron={cron ?? ""} runsAt={runsAt} />
					{writing || selected ? (
						<SkillReportDeliveryFields
							value={delivery}
							onChange={changeDelivery}
							recipients={recipients}
							open={open}
							required={writing}
							disabled={saving}
							lockWorkspace={!!writtenDraftId}
						/>
					) : null}
					{writing && workspaceId ? (
						<>
							<KumoSelect<string>
								label="Source project"
								value={projectId || null}
								items={(projects.data?.data ?? []).map((project) => ({
									value: project.id,
									label: project.name,
								}))}
								placeholder="Choose a project linked to the workspace"
								loading={links.isFetching || projects.isFetching}
								disabled={reportLocked}
								onValueChange={(id) => setProjectId(id ?? "")}
							/>
							{links.isError || projects.isError ? (
								<Text role="label" tone="error">
									Could not load linked projects.
								</Text>
							) : null}
							{links.isSuccess && !projectIds.length ? (
								<Text role="label" tone="secondary">
									This workspace has no linked Work projects.
								</Text>
							) : null}
						</>
					) : null}
					{credits.data?.organizationTooLow ? (
						<Alert variant="warning" role="status">
							<AlertTitle>Your credit balance is too low for a run</AlertTitle>
							<AlertDescription>
								A run needs about {NOMINAL_TURN_CREDITS} credits. You can save
								it paused and resume it after credits are added.{" "}
								<span className="inline-flex flex-wrap gap-x-3 gap-y-1">
									{outOfCreditsLinks({
										trial: credits.data.accountStatus === "trial",
										canManage: canManageCredits(context.data?.authority),
										forTask: true,
									}).map(({ label, href }) => (
										<Link key={href} href={href} variant="prose">
											{label}
										</Link>
									))}
								</span>
							</AlertDescription>
						</Alert>
					) : null}
					<Text role="label" tone="secondary">
						{local
							? null
							: `${usesModel ? "Each run uses your credits" : "Runs that use AI use your credits"}: plan on about ${NOMINAL_TURN_CREDITS} credits (${formatCurrencyMinorUnits(NOMINAL_TURN_CREDITS, "eur")}) a run. The exact amount depends on the model and the length. `}
						You can pause the schedule at any time.
					</Text>
					{missing ? (
						<Text role="label" aria-live="polite">
							{missing}
						</Text>
					) : null}
					{save.isError ? (
						<Alert variant="destructive">
							<AlertTitle>Schedule not added</AlertTitle>
							<AlertDescription>
								{errorMessage(save.error, "The schedule could not be saved.")}
								{writtenDraftId ? (
									<>
										{" "}
										Your{" "}
										<Link href={`/skills/${writtenDraftId}`}>
											draft skill
										</Link>{" "}
										was saved. Retry to schedule it.
									</>
								) : null}
							</AlertDescription>
						</Alert>
					) : null}
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							disabled={saving}
							onClick={close}
						>
							Cancel
						</Button>
						<Button
							type="button"
							variant="outline"
							disabled={!canSave}
							onClick={() => {
								if (canSave) save.mutate({ cron, runsAt, paused: true });
							}}
						>
							Save paused
						</Button>
						<Button type="submit" disabled={!canSave}>
							{saving
								? "Saving…"
								: writing
									? "Save report schedule"
									: "Add schedule"}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
