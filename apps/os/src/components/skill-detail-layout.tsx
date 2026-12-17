import { SegmentedControl } from "@/components/kumo/segmented-control";
import { DetailUnavailable } from "@/components/detail-unavailable";
import { Text } from "@/components/kumo/text";
import {
	Archive,
	ArrowCounterClockwise,
	Copy,
	FolderOpen,
	Play,
	Power,
} from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	Link,
	Outlet,
	useNavigate,
	useParams,
	useRouterState,
	useSearch,
} from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import * as z from "zod";
import { FormSelect } from "@/components/forms/form-select";
import { FormTextarea } from "@/components/forms/form-textarea";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/kumo/alert-dialog";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { Empty } from "@/components/kumo/empty";
import { FormField } from "@/components/kumo/forms/form-field";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { jsonTextSchema } from "@/components/kumo/forms/json-text-schema";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { PageBack } from "@/components/kumo/page";
import {
	DetailFact,
	DetailFacts,
	DetailLayout,
} from "@/components/kumo/page-shell";
import { SelectItem } from "@/components/kumo/select";
import { KumoTabs } from "@/components/kumo/tabs";
import type { SkillRunSummary } from "@tedix/api-contract/schemas/skill-run-schemas";
import { RunAgainContext } from "@/components/skill-runs-page";
import { SkillRunFields } from "@/components/skill-run-fields";
import { SkillDuplicateDialog } from "@/components/skill-duplicate-dialog";
import { useSkillsWebMcpTools } from "@/components/skills-webmcp-tools";
import { osApi } from "@/lib/api";
import { errorMessage, isNotFoundError } from "@/lib/orpc-error";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	skillCatalogQueryOptions,
	skillDetailQueryOptions,
	skillRunsQueryOptions,
	skillRunStatusQueryOptions,
	skillSpecificSchedulesQueryOptions,
	workflowDefinitionHealthQueryOptions,
	WORKFLOW_DEFINITIONS_LIMIT,
} from "@/lib/query-options/skills";
import { tediRosterQueryOptions } from "@/lib/query-options/tedis";
import { skillDraftReason } from "@/lib/skill-draft-reason";
import { skillFolderPaths } from "@/lib/skill-folders";
import {
	initialSkillRunFieldValues,
	type SkillRunFieldValues,
	skillRunFields,
	skillRunParams,
} from "@/lib/skill-run-fields";
import { skillStatus } from "@/lib/skill-status";
import { absoluteTime } from "@/lib/time";
import { useTediNames } from "@/lib/use-tedi-names";
import {
	TEDIS_MANAGE_DENIED_REASON,
	useCanManageTedis,
} from "@/lib/tedi-permissions";

function parseRunParams(value: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(value);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("Run parameters must be a JSON object.");
	}
	return parsed as Record<string, unknown>;
}

const skillRunSchema = z.object({
	tediId: z.string().min(1, "Select a tedi."),
	paramsText: jsonTextSchema(parseRunParams),
});

const SKILL_TABS = [
	{ value: "overview", label: "Overview" },
	{ value: "runs", label: "Runs" },
	{ value: "versions", label: "Versions" },
	{ value: "settings", label: "Settings" },
	{ value: "source", label: "Files" },
] as const;

const skillBack = (
	<PageBack render={<Link to="/skills" />}>All skills</PageBack>
);

export function SkillDetailPending() {
	return <DetailLayout back={skillBack} isPending />;
}

export function SkillDetailLayout() {
	const { skillId } = useParams({ from: "/_session/_tenant/skills/$skillId" });
	useSkillsWebMcpTools(skillId);
	const pathname = useRouterState({
		select: (state) => state.location.pathname,
	});
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const detail = useQuery(skillDetailQueryOptions(skillId));
	const skill = detail.data?.entry;
	const roster = useQuery(tediRosterQueryOptions(100));
	const [dialogOpen, setDialogOpen] = useState(false);
	const [testRun, setTestRun] = useState(false);
	const runFields = useMemo(
		() => skillRunFields(skill?.inputSchema),
		[skill?.inputSchema],
	);
	const [fieldValues, setFieldValues] = useState<SkillRunFieldValues>({});
	const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
	const [folderDialogOpen, setFolderDialogOpen] = useState(false);
	const [folderDraft, setFolderDraft] = useState("");
	const [duplicateOpen, setDuplicateOpen] = useState(false);
	// The folders other skills already use, offered when moving this one.
	const folderCatalog = useQuery({
		...skillCatalogQueryOptions({
			limit: 500,
			offset: 0,
			excludeArchived: true,
			excludeImprovements: true,
		}),
		enabled: folderDialogOpen,
	});
	const folders = skillFolderPaths(folderCatalog.data?.entries ?? []);
	const canRun = useCanManageTedis();
	const context = useOsOperationalContext();
	const role = context.data?.authority.role;
	const canTurnBackOn =
		skill?.lifecycleState === "draft" && (role === "owner" || role === "admin");
	const activeTab =
		SKILL_TABS.find((tab) => pathname.endsWith(`/${tab.value}`))?.value ??
		"overview";
	const executable = Boolean(skill?.files?.["scripts/workflow.ts"]);
	// A draft says why it is a draft; the reads are the ones its tabs use.
	const isDraft = skill?.lifecycleState === "draft";
	const draftRuns = useQuery({
		...skillRunsQueryOptions(skillId),
		enabled: isDraft,
	});
	const draftSchedules = useQuery(skillSpecificSchedulesQueryOptions(skillId));
	const tediNames = useTediNames();
	const [turnOffOpen, setTurnOffOpen] = useState(false);
	const [archiveOpen, setArchiveOpen] = useState(false);
	const draftBeforeError = skill
		? skillDraftReason({
				skill,
				runs: draftRuns.data?.runs,
				schedules: draftSchedules.data?.schedules,
				canTurnOn: Boolean(canTurnBackOn),
			})
		: null;
	const failedRunId = draftBeforeError?.lastFailedRunId ?? null;
	const failedRun = useQuery({
		...skillRunStatusQueryOptions(failedRunId ?? ""),
		enabled: Boolean(failedRunId),
	});
	const draft =
		skill && draftBeforeError
			? skillDraftReason({
					skill,
					runs: draftRuns.data?.runs,
					schedules: draftSchedules.data?.schedules,
					lastError: failedRun.data?.error,
					canTurnOn: Boolean(canTurnBackOn),
				})
			: null;
	const status = skill ? skillStatus(skill, draft) : null;
	const nextRun = isDraft
		? null
		: (draftSchedules.data?.schedules ?? [])
				.filter((schedule) => schedule.enabled)
				.map((schedule) => schedule.nextFireAt)
				.sort()[0];
	const owner = skill?.tediId ? tediNames[skill.tediId] : undefined;
	const canTurnOff =
		skill != null &&
		skill.lifecycleState !== "draft" &&
		skill.lifecycleState !== "archived" &&
		(role === "owner" || role === "admin");
	const isOwnerOrAdmin = role === "owner" || role === "admin";
	const canArchive =
		skill != null && skill.lifecycleState !== "archived" && isOwnerOrAdmin;
	const canRestore = skill?.lifecycleState === "archived" && isOwnerOrAdmin;
	const blockingUsers = (detail.data?.usedBy ?? []).filter(
		(user) => user.blocksArchive,
	);
	const canTest = executable && canRun && canTurnBackOn;
	// Turning on leads only once the newest run of this version completed.
	const turnOnLeads =
		!canTest || (draft != null && draft.kind !== "unknown" && !draft.testFirst);
	const runAgain = (run: SkillRunSummary) => {
		// Not reset(): the form re-applies its own defaults on every render.
		runForm.setFieldValue("tediId", run.tediId);
		runForm.setFieldValue(
			"paramsText",
			JSON.stringify(run.params ?? {}, null, 2),
		);
		setFieldValues(initialSkillRunFieldValues(runFields, run.params));
		setFieldErrors({});
		setTestRun(false);
		setDialogOpen(true);
	};
	const openRun = () => {
		setFieldValues(initialSkillRunFieldValues(runFields));
		setFieldErrors({});
		setTestRun(false);
		setDialogOpen(true);
	};
	const requestedRun = useSearch({
		from: "/_session/_tenant/skills/$skillId",
		select: (search) => search.run === true,
	});
	useEffect(() => {
		if (!requestedRun || !skill) return;
		if (executable && canRun) openRun();
		void navigate({
			to: ".",
			search: (previous) => ({ ...previous, run: undefined }),
			replace: true,
		});
		// openRun reads the latest run fields; the request is handled once.
	}, [requestedRun, skill, executable, canRun]);
	const openTest = () => {
		setFieldValues(initialSkillRunFieldValues(runFields));
		setFieldErrors({});
		setTestRun(true);
		setDialogOpen(true);
	};

	const runNow = useMutation({
		mutationFn: (input: { tediId: string; params: Record<string, unknown> }) =>
			osApi.skills.runWorkflow({
				skillId,
				...(testRun
					? { certification: true, expectedSkillRevision: skill?.revision }
					: {}),
				tediId: input.tediId,
				params: input.params,
				idempotencyKey: crypto.randomUUID(),
				confirmDestructive: true,
				reason: "Operator run-now from the Tedix OS skill detail surface",
			}),
		onSuccess: (result) => {
			setDialogOpen(false);
			queryClient.invalidateQueries({ queryKey: osQueryKeys.skillRuns() });
			queryClient.invalidateQueries({ queryKey: osQueryKeys.skills() });
			queryClient.invalidateQueries({ queryKey: osQueryKeys.skillSchedules() });
			queryClient.invalidateQueries({
				queryKey: workflowDefinitionHealthQueryOptions(
					WORKFLOW_DEFINITIONS_LIMIT,
				).queryKey,
			});
			void navigate({
				to: "/work/runs/$runId",
				params: { runId: result.runId },
			});
		},
	});
	const runForm = useZodForm({
		schema: skillRunSchema,
		defaultValues: { tediId: "", paramsText: "{}" },
		onSubmit: ({ value }) => {
			if (runFields.length === 0) {
				runNow.mutate({ tediId: value.tediId, params: value.paramsText });
				return;
			}
			const result = skillRunParams(runFields, fieldValues);
			setFieldErrors(result.ok ? {} : result.errors);
			if (result.ok)
				runNow.mutate({ tediId: value.tediId, params: result.params });
		},
	});
	const moveSkill = useMutation({
		mutationFn: (folderPath: string | null) =>
			osApi.skills.move({ id: skillId, folderPath }),
		onSuccess: () => {
			setFolderDialogOpen(false);
			queryClient.invalidateQueries({ queryKey: osQueryKeys.skills() });
		},
	});

	const turnBackOn = useMutation({
		mutationFn: () =>
			osApi.skills.improve({
				id: skillId,
				lifecycleState: "active",
				force: true,
				revisionReasoning:
					"Owner or admin turned the skill back on from its Tedix OS page.",
			}),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: osQueryKeys.skills() });
			queryClient.invalidateQueries({ queryKey: osQueryKeys.skillSchedules() });
			queryClient.invalidateQueries({
				queryKey: workflowDefinitionHealthQueryOptions(
					WORKFLOW_DEFINITIONS_LIMIT,
				).queryKey,
			});
		},
	});

	const turnOff = useMutation({
		mutationFn: () =>
			osApi.skills.improve({
				id: skillId,
				lifecycleState: "draft",
				force: true,
				revisionReasoning:
					"Owner or admin turned the skill off from its Tedix OS page.",
			}),
		onSuccess: () => {
			setTurnOffOpen(false);
			queryClient.invalidateQueries({ queryKey: osQueryKeys.skills() });
			queryClient.invalidateQueries({ queryKey: osQueryKeys.skillSchedules() });
			queryClient.invalidateQueries({
				queryKey: workflowDefinitionHealthQueryOptions(
					WORKFLOW_DEFINITIONS_LIMIT,
				).queryKey,
			});
		},
	});

	const archive = useMutation({
		mutationFn: () =>
			osApi.skills.archive({
				id: skillId,
				...(blockingUsers.length
					? { acknowledgeUsedBy: blockingUsers.map((user) => user.key) }
					: {}),
			}),
		onSuccess: () => {
			setArchiveOpen(false);
			queryClient.invalidateQueries({ queryKey: osQueryKeys.skills() });
			queryClient.invalidateQueries({ queryKey: osQueryKeys.skillSchedules() });
			queryClient.invalidateQueries({
				queryKey: workflowDefinitionHealthQueryOptions(
					WORKFLOW_DEFINITIONS_LIMIT,
				).queryKey,
			});
		},
	});

	// A flow draft can ask the owners to keep it; the request lands in their Inbox.
	const canAskToKeep =
		canRun && isDraft && Boolean(skill?.tags?.includes("flow-ephemeral"));
	const askToKeep = useMutation({
		mutationFn: () => osApi.skills.requestDraftPromotion({ skillId }),
	});

	const restore = useMutation({
		mutationFn: () => osApi.skills.restore({ id: skillId }),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: osQueryKeys.skills() });
			queryClient.invalidateQueries({ queryKey: osQueryKeys.skillSchedules() });
			queryClient.invalidateQueries({
				queryKey: workflowDefinitionHealthQueryOptions(
					WORKFLOW_DEFINITIONS_LIMIT,
				).queryKey,
			});
		},
	});

	const needsTest =
		(turnBackOn.error as { data?: { rule?: string } } | null)?.data?.rule ===
		"pace_layer_requires_eval";

	if (!skill) {
		if (detail.isPending) return <SkillDetailPending />;
		return (
			<DetailLayout
				back={skillBack}
				error={
					detail.error == null || isNotFoundError(detail.error) ? (
						<Empty
							title="Skill not found"
							description="Open All skills to find another skill."
							contents={
								<Button render={<Link to="/skills" />}>Open All skills</Button>
							}
						/>
					) : (
						<DetailUnavailable
							resource="Skill"
							error={detail.error}
							onRetry={() => detail.refetch()}
							retrying={detail.isFetching}
						/>
					)
				}
			/>
		);
	}

	const testLeads = canTest && !turnOnLeads;
	const turnOnIsPrimary = canTurnBackOn && turnOnLeads;
	const askIsPrimary = canAskToKeep && !canTurnBackOn;
	const runIsSecondary =
		executable && (canTurnBackOn || canAskToKeep || canRestore);
	const hasMenu = canRun || canTurnOff || canArchive || runIsSecondary;

	let primaryAction;
	if (testLeads) {
		primaryAction = <Button onClick={openTest}>Test run</Button>;
	} else if (turnOnIsPrimary) {
		primaryAction = (
			<Button
				disabled={turnBackOn.isPending}
				onClick={() => turnBackOn.mutate()}
			>
				{turnBackOn.isPending ? "Turning back on…" : "Turn back on"}
			</Button>
		);
	} else if (askIsPrimary) {
		primaryAction = (
			<Button
				disabled={askToKeep.isPending || askToKeep.isSuccess}
				onClick={() => askToKeep.mutate()}
			>
				{askToKeep.isPending ? "Asking…" : "Ask to keep as a skill"}
			</Button>
		);
	} else if (canRestore) {
		primaryAction = (
			<Button disabled={restore.isPending} onClick={() => restore.mutate()}>
				<ArrowCounterClockwise size={15} />
				{restore.isPending ? "Restoring…" : "Restore"}
			</Button>
		);
	} else if (executable) {
		primaryAction = (
			<Button
				disabled={!canRun}
				title={canRun ? undefined : TEDIS_MANAGE_DENIED_REASON}
				onClick={openRun}
			>
				<Play size={15} /> Run now
			</Button>
		);
	}

	return (
		<DetailLayout
			back={skillBack}
			title={skill.title}
			description={skill.description ?? skill.summary ?? "Reusable procedure"}
			status={
				status && (
					<>
						<Badge
							variant={
								status.tone === "success" || status.tone === "warning"
									? status.tone
									: "secondary"
							}
						>
							{status.label}
						</Badge>
						{status.reason ? ` ${status.reason}` : ""}
					</>
				)
			}
			actions={primaryAction}
			menuLabel="More skill actions"
			menu={
				hasMenu ? (
					<>
						{canTest && !testLeads ? (
							<DropdownMenuItem onClick={openTest}>Test run</DropdownMenuItem>
						) : null}
						{canTurnBackOn && !turnOnIsPrimary ? (
							<DropdownMenuItem
								disabled={turnBackOn.isPending}
								onClick={() => turnBackOn.mutate()}
							>
								{turnBackOn.isPending ? "Turning back on…" : "Turn back on"}
							</DropdownMenuItem>
						) : null}
						{canAskToKeep && !askIsPrimary ? (
							<DropdownMenuItem
								disabled={askToKeep.isPending || askToKeep.isSuccess}
								onClick={() => askToKeep.mutate()}
							>
								{askToKeep.isPending ? "Asking…" : "Ask to keep as a skill"}
							</DropdownMenuItem>
						) : null}
						{runIsSecondary ? (
							<DropdownMenuItem disabled={!canRun} onClick={openRun}>
								<Play size={15} /> Run now
							</DropdownMenuItem>
						) : null}
						{canRun ? (
							<>
								<DropdownMenuItem
									onClick={() => {
										setFolderDraft(skill.folderPath ?? "");
										setFolderDialogOpen(true);
									}}
								>
									<FolderOpen size={14} /> Move to folder
								</DropdownMenuItem>
								<DropdownMenuItem onClick={() => setDuplicateOpen(true)}>
									<Copy size={14} /> Duplicate skill
								</DropdownMenuItem>
							</>
						) : null}
						{canTurnOff ? (
							<DropdownMenuItem
								variant="danger"
								onClick={() => setTurnOffOpen(true)}
							>
								<Power size={14} /> Turn off
							</DropdownMenuItem>
						) : null}
						{canArchive ? (
							<DropdownMenuItem
								variant="danger"
								onClick={() => {
									archive.reset();
									setArchiveOpen(true);
								}}
							>
								<Archive size={14} /> Archive
							</DropdownMenuItem>
						) : null}
					</>
				) : undefined
			}
			tabs={
				<KumoTabs
					aria-label="Skill sections"
					variant="underline"
					value={activeTab}
					tabs={SKILL_TABS.map((tab) => ({
						value: tab.value,
						label: tab.label,
						nativeButton: false,
						render: (
							<Link
								to={
									tab.value === "overview"
										? "/skills/$skillId"
										: `/skills/$skillId/${tab.value}`
								}
								params={{ skillId }}
							/>
						),
					}))}
				/>
			}
			summary={
				<DetailFacts>
					{skill.tediId ? (
						<DetailFact label="Owner">{owner ?? "A tedi"}</DetailFact>
					) : null}
					<DetailFact label="Version">{skill.revision}</DetailFact>
					{nextRun ? (
						<DetailFact label="Next run">
							<time dateTime={nextRun}>{absoluteTime(nextRun)}</time>
						</DetailFact>
					) : null}
				</DetailFacts>
			}
		>
			{draft ? (
				<Alert
					variant={draft.kind === "failed_runs" ? "warning" : "info"}
					aria-label="Why this skill is a draft"
				>
					<AlertTitle>{draft.title}</AlertTitle>
					<AlertDescription className="grid gap-2 text-pretty">
						{draft.why.map((line) => (
							<div key={line} className="[overflow-wrap:anywhere]">
								{line}
							</div>
						))}
						{draft.lastFailedRunId ? (
							<div>
								<Link
									to="/work/runs/$runId"
									params={{ runId: draft.lastFailedRunId }}
								>
									Open the failed run
								</Link>
							</div>
						) : null}
						<div>
							<span className="font-medium">What to do next</span>
							<ol className="m-0 mt-1 grid list-decimal gap-1 pl-5">
								{draft.next.map((step) => (
									<li key={step}>{step}</li>
								))}
							</ol>
						</div>
					</AlertDescription>
				</Alert>
			) : null}
			{askToKeep.error ? (
				<div role="alert">
					<Text role="label" tone="error">
						{errorMessage(
							askToKeep.error,
							"The owners could not be asked to keep this skill.",
						)}
					</Text>
				</div>
			) : null}
			{askToKeep.data ? (
				<Alert variant="info" aria-label="Request to keep this skill">
					<AlertDescription>
						{askToKeep.data.created
							? "Asked the owners to keep this as a skill."
							: "The owners were already asked to keep this as a skill."}{" "}
						<Link to="/inbox">Open the Inbox</Link>
					</AlertDescription>
				</Alert>
			) : null}
			{restore.error ? (
				<div role="alert">
					<Text role="label" tone="error">
						{errorMessage(restore.error, "The skill could not be restored.")}
					</Text>
				</div>
			) : null}
			{turnBackOn.error ? (
				<div role="alert">
					<Text role="label" tone="error">
						{needsTest
							? "This version hasn't passed a test run yet; run a test first, then turn it back on."
							: errorMessage(
									turnBackOn.error,
									"The skill could not be turned back on.",
								)}
					</Text>
					{needsTest && executable && canRun && canTurnBackOn ? (
						<Button variant="outline" onClick={openTest}>
							Run a test first
						</Button>
					) : null}
				</div>
			) : null}
			<RunAgainContext.Provider value={executable && canRun ? runAgain : null}>
				<Outlet />
			</RunAgainContext.Provider>

			{duplicateOpen ? (
				<SkillDuplicateDialog
					skillId={skillId}
					sourceTitle={skill.title}
					onClose={() => setDuplicateOpen(false)}
				/>
			) : null}

			<AlertDialog open={turnOffOpen} onOpenChange={setTurnOffOpen}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Turn off {skill.title}?</AlertDialogTitle>
						<AlertDialogDescription>
							It stops running on its schedule. You can turn it back on later.
						</AlertDialogDescription>
					</AlertDialogHeader>
					{turnOff.error ? (
						<Text role="label" tone="error">
							{errorMessage(
								turnOff.error,
								"The skill could not be turned off.",
							)}
						</Text>
					) : null}
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction
							variant="destructive"
							disabled={turnOff.isPending}
							onClick={(event) => {
								event.preventDefault();
								turnOff.mutate();
							}}
						>
							{turnOff.isPending ? "Turning off…" : "Turn off"}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>

			<AlertDialog open={archiveOpen} onOpenChange={setArchiveOpen}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Archive {skill.title}?</AlertDialogTitle>
						<AlertDialogDescription>
							It leaves the skill list and its schedule stops. You can restore
							it later from the archived list.
						</AlertDialogDescription>
					</AlertDialogHeader>
					{blockingUsers.length > 0 ? (
						<div className="grid gap-2">
							<Text role="body">These stop working if you archive it:</Text>
							<ul
								aria-label="Stops working if archived"
								className="m-0 grid list-disc gap-1 ps-5 type-tedix-body"
							>
								{blockingUsers.map((user) => (
									<li key={user.key} className="wrap-anywhere">
										{user.label}
									</li>
								))}
							</ul>
						</div>
					) : null}
					{archive.error ? (
						<Text role="label" tone="error">
							{errorMessage(archive.error, "The skill could not be archived.")}
						</Text>
					) : null}
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction
							variant="destructive"
							disabled={archive.isPending}
							onClick={(event) => {
								event.preventDefault();
								archive.mutate();
							}}
						>
							{archive.isPending
								? "Archiving…"
								: blockingUsers.length > 0
									? "Archive anyway"
									: "Archive"}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>

			<Dialog open={folderDialogOpen} onOpenChange={setFolderDialogOpen}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Move {skill.title}</DialogTitle>
						<DialogDescription>
							Folders organize skills without changing their identity. Leave
							empty to move this skill to the root.
						</DialogDescription>
					</DialogHeader>
					<form
						className="grid gap-4"
						onSubmit={(event) => {
							event.preventDefault();
							moveSkill.mutate(folderDraft.trim() || null);
						}}
					>
						{folders.length ? (
							<fieldset className="grid gap-1.5">
								<legend className="mb-1.5 text-sm font-medium">
									Your folders
								</legend>
								<SegmentedControl
									ariaLabel="Your folders"
									value={folderDraft.trim() || ""}
									onValueChange={setFolderDraft}
									options={[
										{ value: "", label: "No folder" },
										...folders.map((folder) => ({
											value: folder,
											label: (
												<>
													<FolderOpen size={14} /> {folder}
												</>
											),
										})),
									]}
								/>
							</fieldset>
						) : null}
						<div className="grid gap-1.5">
							<Label htmlFor="skill-folder-path">
								{folders.length ? "Or type a new folder" : "Folder path"}
							</Label>
							<Input
								id="skill-folder-path"
								value={folderDraft}
								onChange={(event) => setFolderDraft(event.target.value)}
								placeholder="for example reddit/reports"
								pattern="[a-z0-9]+(?:-[a-z0-9]+)*(?:/[a-z0-9]+(?:-[a-z0-9]+)*)*"
								maxLength={255}
							/>
						</div>
						{moveSkill.error ? (
							<div role="alert">
								<Text role="label" tone="error">
									{errorMessage(
										moveSkill.error,
										"The skill could not be moved.",
									)}
								</Text>
							</div>
						) : null}
						<DialogFooter>
							<Button
								type="button"
								variant="outline"
								onClick={() => setFolderDialogOpen(false)}
							>
								Cancel
							</Button>
							<Button type="submit" disabled={moveSkill.isPending}>
								{moveSkill.isPending ? "Moving…" : "Move skill"}
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>

			<Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>
							{testRun ? `Test run of ${skill.title}` : `Run ${skill.title}`}
						</DialogTitle>
						<DialogDescription>
							{testRun
								? `Runs revision ${skill.revision} once as a test, with the selected tedi’s permissions. It does what a normal run does. The test counts only when the run finishes and reports that it passed; some skills pass only with particular parameters, which their instructions name. After a passed test you can turn the skill back on.`
								: "Runs this skill with the selected tedi’s permissions."}
						</DialogDescription>
					</DialogHeader>
					<form
						className="grid gap-4"
						onSubmit={(event) => {
							event.preventDefault();
							void runForm.handleSubmit();
						}}
					>
						<FormField form={runForm} name="tediId" label="Run as">
							{(field, meta) => (
								<FormSelect
									field={field}
									{...meta}
									placeholder="Select a tedi"
									items={(roster.data?.data ?? []).map((tedi) => ({
										value: tedi.id,
										label: tedi.name,
									}))}
								>
									{(roster.data?.data ?? []).map((tedi) => (
										<SelectItem key={tedi.id} value={tedi.id}>
											{tedi.name}
										</SelectItem>
									))}
								</FormSelect>
							)}
						</FormField>
						{runFields.length > 0 ? (
							<SkillRunFields
								fields={runFields}
								values={fieldValues}
								errors={fieldErrors}
								onChange={(name, value) =>
									setFieldValues((current) => ({ ...current, [name]: value }))
								}
							/>
						) : (
							<FormField
								form={runForm}
								name="paramsText"
								label="Parameters (JSON object)"
							>
								{(field, meta) => (
									<FormTextarea field={field} {...meta} rows={7} />
								)}
							</FormField>
						)}
						{runNow.error ? (
							<div role="alert">
								<Text role="label" tone="error">
									{testRun
										? "Couldn't start the test; check the selected tedi and try again."
										: errorMessage(
												runNow.error,
												"The run could not be started.",
											)}
								</Text>
							</div>
						) : null}
						<DialogFooter>
							<Button
								type="button"
								variant="outline"
								onClick={() => setDialogOpen(false)}
							>
								Cancel
							</Button>
							<Button type="submit" disabled={runNow.isPending}>
								{runNow.isPending
									? "Starting…"
									: testRun
										? "Run test"
										: "Run now"}
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>
		</DetailLayout>
	);
}
