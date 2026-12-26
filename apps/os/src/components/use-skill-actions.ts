import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import type { SkillRunSummary } from "@tedix/api-contract/schemas/skill-run-schemas";
import { useEffect, useMemo, useState } from "react";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { skillRunSchema } from "@/components/skill-detail-params";
import { osApi } from "@/lib/api";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	skillCatalogQueryOptions,
	workflowDefinitionHealthQueryOptions,
	WORKFLOW_DEFINITIONS_LIMIT,
} from "@/lib/query-options/skills";
import { tediRosterQueryOptions } from "@/lib/query-options/tedis";
import type { SkillDraftReason } from "@/lib/skill-draft-reason";
import { skillFolderPaths } from "@/lib/skill-folders";
import {
	initialSkillRunFieldValues,
	type SkillRunFieldValues,
	skillRunFields,
	skillRunParams,
} from "@/lib/skill-run-fields";
import { useCanManageTedis } from "@/lib/tedi-permissions";

type SkillUsedBy = { key: string; label: string; blocksArchive?: boolean };

export function useSkillActions({
	skillId,
	skill,
	usedBy,
	draft,
	isDraft,
	isOwnerOrAdmin,
	canTurnBackOn,
}: {
	skillId: string;
	skill: SkillEntry | null | undefined;
	usedBy: readonly SkillUsedBy[] | undefined;
	draft: SkillDraftReason | null;
	isDraft: boolean;
	isOwnerOrAdmin: boolean;
	canTurnBackOn: boolean;
}) {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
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
	const executable = Boolean(skill?.files?.["scripts/workflow.ts"]);
	const [turnOffOpen, setTurnOffOpen] = useState(false);
	const [archiveOpen, setArchiveOpen] = useState(false);
	const canTurnOff =
		skill != null &&
		skill.lifecycleState !== "draft" &&
		skill.lifecycleState !== "archived" &&
		isOwnerOrAdmin;
	const canArchive =
		skill != null && skill.lifecycleState !== "archived" && isOwnerOrAdmin;
	const canRestore = skill?.lifecycleState === "archived" && isOwnerOrAdmin;
	const blockingUsers = (usedBy ?? []).filter((user) => user.blocksArchive);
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
	const openDialog = (test: boolean) => {
		const tedis = roster.data?.data ?? [];
		const tediId =
			skill?.tediId ?? (tedis.length === 1 ? tedis[0]!.id : undefined);
		if (tediId) runForm.setFieldValue("tediId", tediId);
		runForm.setFieldValue("paramsText", "{}");
		setFieldValues(initialSkillRunFieldValues(runFields));
		setFieldErrors({});
		setTestRun(test);
		setDialogOpen(true);
	};
	const openRun = () => openDialog(false);
	const openTest = () => openDialog(true);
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

	const testLeads = canTest && !turnOnLeads;
	const turnOnIsPrimary = canTurnBackOn && turnOnLeads;
	const askIsPrimary = canAskToKeep && !canTurnBackOn;
	const runIsSecondary =
		executable && (canTurnBackOn || canAskToKeep || canRestore);
	const hasMenu = canRun || canTurnOff || canArchive || runIsSecondary;

	return {
		skillId,
		roster,
		dialogOpen,
		setDialogOpen,
		testRun,
		runFields,
		fieldValues,
		setFieldValues,
		fieldErrors,
		folderDialogOpen,
		setFolderDialogOpen,
		folderDraft,
		setFolderDraft,
		duplicateOpen,
		setDuplicateOpen,
		folders,
		canRun,
		executable,
		turnOffOpen,
		setTurnOffOpen,
		archiveOpen,
		setArchiveOpen,
		canTurnBackOn,
		canTurnOff,
		canArchive,
		canRestore,
		blockingUsers,
		canTest,
		runAgain,
		openRun,
		openTest,
		runNow,
		runForm,
		moveSkill,
		turnBackOn,
		turnOff,
		archive,
		canAskToKeep,
		askToKeep,
		restore,
		needsTest,
		testLeads,
		turnOnIsPrimary,
		askIsPrimary,
		runIsSecondary,
		hasMenu,
	};
}

export type SkillActions = ReturnType<typeof useSkillActions>;
