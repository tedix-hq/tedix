import { useMutation, useQueryClient } from "@tanstack/react-query";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { workspaceResourcesQueryOptions } from "@/lib/query-options/workspaces";
import { calendarResourceSelection } from "./calendar-resource-picker";
import {
	buildCalendarConfigurationRequest,
	buildCalendarDelegationRequest,
} from "./calendar-coordinator-action-requests";
import {
	compensationCandidates,
	grantCoversCalendar,
	type CalendarAction,
	type Configuration,
	type Plan,
} from "./calendar-coordinator-readiness";
import type { useCalendarCoordinatorData } from "./use-calendar-coordinator-data";

type CoordinatorData = ReturnType<typeof useCalendarCoordinatorData>;

export function useCalendarCoordinatorActions({
	workspaceId,
	data,
	configuration,
	workerId,
	skillId,
	reviewedRevision,
	actions,
	expires,
	windowDays,
	deliveryModes,
	acknowledged,
	dirty,
	plan,
	undoReviewed,
	setAddCalendar,
	setDirty,
	setPlan,
	setConfiguration,
	setUndoReviewed,
}: {
	workspaceId: string;
	data: CoordinatorData;
	configuration: Configuration | null;
	workerId: string;
	skillId: string;
	reviewedRevision: number | null;
	actions: CalendarAction[];
	expires: Date | null;
	windowDays: string;
	deliveryModes: Record<string, "push" | "poll">;
	acknowledged: boolean;
	dirty: boolean;
	plan: Plan | null;
	undoReviewed: boolean;
	setAddCalendar: (value: boolean) => void;
	setDirty: (value: boolean) => void;
	setPlan: (value: Plan | null) => void;
	setConfiguration: (value: Configuration) => void;
	setUndoReviewed: (value: boolean) => void;
}) {
	const queryClient = useQueryClient();
	const {
		grants,
		status,
		selected,
		allAccounts,
		calendarsReady,
		tools,
		executable,
		revisionValid,
		owned,
		bound,
		accessGranted,
	} = data;
	const refresh = async () => {
		await Promise.all([
			queryClient.invalidateQueries({
				queryKey: osQuery.calendarCoordinator.list.key({
					input: { workspaceId },
				}),
			}),
			queryClient.invalidateQueries({
				queryKey: osQuery.calendarCoordinator.status.key(),
			}),
			queryClient.invalidateQueries({
				queryKey: osQuery.personalResourceDelegations.list.key(),
			}),
		]);
	};
	const attach = useMutation({
		mutationFn: async (
			choice: Parameters<typeof calendarResourceSelection>[0],
		) =>
			osApi.osWorkspaces.resources.create({
				workspaceId,
				selection: calendarResourceSelection(choice),
			}),
		onSuccess: async () => {
			setAddCalendar(false);
			await queryClient.invalidateQueries({
				queryKey: workspaceResourcesQueryOptions(workspaceId).queryKey,
			});
		},
	});
	const consent = useMutation({
		mutationFn: async () => {
			if (
				!acknowledged ||
				!bound ||
				!revisionValid ||
				!executable ||
				!tools.length ||
				!actions.length
			)
				throw new Error(
					"Review the selected calendars, worker, skill revision and actions first.",
				);
			if (!expires || expires.getTime() <= Date.now())
				throw new Error("Choose a future access expiry.");
			const expiresAt = expires.toISOString();
			for (const resource of owned) {
				if (
					(grants.data ?? []).some((grant) =>
						grantCoversCalendar(
							grant,
							resource,
							workerId,
							skillId,
							actions,
							tools,
						),
					)
				)
					continue;
				await osApi.personalResourceDelegations.create(
					buildCalendarDelegationRequest({
						workspaceId,
						resource,
						workerId,
						skillId,
						skillRevision: reviewedRevision!,
						actions,
						tools,
						expiresAt,
					}),
				);
			}
		},
		onSuccess: () => {
			setDirty(true);
			setPlan(null);
		},
		onSettled: refresh,
	});
	const configure = useMutation({
		mutationFn: async () => {
			if (!bound || !workerId || !revisionValid || !executable)
				throw new Error(
					"Choose at least two bound calendars, an active worker and a reviewed executable skill.",
				);
			const start = new Date();
			const days = Number(windowDays);
			if (!Number.isInteger(days) || days < 1 || days > 90)
				throw new Error("Preview between 1 and 90 days.");
			return osApi.calendarCoordinator.configure(
				buildCalendarConfigurationRequest({
					workspaceId,
					configuration,
					workerId,
					skillId,
					skillRevision: reviewedRevision!,
					timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
					start,
					days,
					selected,
					accounts: allAccounts,
					deliveryModes,
					grants: grants.data ?? [],
					actions,
					tools,
					now: Date.now(),
				}),
			);
		},
		onSuccess: async (result) => {
			setConfiguration(result);
			setDirty(false);
			setPlan(null);
			await refresh();
		},
	});
	const preview = useMutation({
		mutationFn: async () => {
			if (!configuration || dirty)
				throw new Error("Save the current setup first.");
			return osApi.calendarCoordinator.preview({
				id: configuration.id,
				expectedRevision: configuration.revision,
			});
		},
		onSuccess: setPlan,
	});
	const enable = useMutation({
		mutationFn: async () => {
			if (
				!calendarsReady ||
				!configuration ||
				dirty ||
				!plan?.complete ||
				plan.purpose !== "reconcile" ||
				!actions.length ||
				plan.conflicts.length ||
				plan.configurationRevision !== configuration.revision ||
				!accessGranted ||
				!acknowledged
			)
				throw new Error(
					"Review a complete current preview and grant access first.",
				);
			return osApi.calendarCoordinator.activate({
				id: configuration.id,
				expectedRevision: configuration.revision,
				actions,
			});
		},
		onSuccess: async (result) => {
			setConfiguration(result);
			setDirty(false);
			setPlan(null);
			await refresh();
		},
	});
	const enableMonitoring = useMutation({
		mutationFn: (saved: Configuration) =>
			osApi.calendarCoordinator.activate({
				id: saved.id,
				expectedRevision: saved.revision,
				actions: saved.actions,
			}),
		onSuccess: async (result) => {
			setConfiguration(result);
			setPlan(null);
			setUndoReviewed(false);
			await refresh();
		},
	});
	const apply = useMutation({
		mutationFn: async () => {
			if (
				!configuration ||
				configuration.mode !== "active" ||
				dirty ||
				!plan?.complete ||
				plan.purpose !== "reconcile" ||
				!actions.length ||
				plan.conflicts.length ||
				plan.configurationRevision !== configuration.revision ||
				!acknowledged ||
				!accessGranted
			)
				throw new Error(
					"Review a complete current preview and access before applying changes.",
				);
			return osApi.calendarCoordinator.apply({
				id: configuration.id,
				expectedRevision: configuration.revision,
				planId: plan.id,
			});
		},
		onSuccess: async () => {
			setPlan(null);
			await refresh();
		},
	});
	const disable = useMutation({
		mutationFn: async () => {
			if (!configuration) throw new Error("No setup to disable.");
			return osApi.calendarCoordinator.deactivate({
				id: configuration.id,
				expectedRevision: configuration.revision,
			});
		},
		onSuccess: async (result) => {
			setConfiguration(result);
			setDirty(false);
			setPlan(null);
			await refresh();
		},
	});
	const revoke = useMutation({
		mutationFn: async (id: string) =>
			osApi.personalResourceDelegations.revoke({ id }),
		onSuccess: refresh,
	});
	const recover = useMutation({
		mutationFn: async () => {
			if (!configuration || !status.data?.lastReceipt)
				throw new Error("Load the latest result first.");
			return osApi.calendarCoordinator.recover({
				id: configuration.id,
				expectedRevision: configuration.revision,
				planId: status.data.lastReceipt.planId,
			});
		},
		onSuccess: refresh,
	});
	const undoPreview = useMutation({
		mutationFn: async () => {
			if (!configuration || dirty || !status.data?.lastReceipt)
				throw new Error(
					"Save or restore this setup and load its latest result first.",
				);
			const receipt = status.data.lastReceipt;
			return osApi.calendarCoordinator.previewCompensation({
				id: configuration.id,
				expectedRevision: configuration.revision,
				planId: receipt.planId,
				actionIds: compensationCandidates(receipt.mutations),
			});
		},
		onSuccess: (result) => {
			setPlan(result);
			setUndoReviewed(false);
		},
	});
	const undo = useMutation({
		mutationFn: async () => {
			if (
				!configuration ||
				dirty ||
				!undoReviewed ||
				!plan?.complete ||
				plan.purpose !== "compensate" ||
				plan.configurationRevision !== configuration.revision ||
				plan.conflicts.length
			)
				throw new Error("Review a complete current undo preview first.");
			return osApi.calendarCoordinator.compensate({
				id: configuration.id,
				expectedRevision: configuration.revision,
				planId: plan.id,
			});
		},
		onSuccess: async () => {
			setPlan(null);
			setUndoReviewed(false);
			if (configuration) {
				const latest = await osApi.calendarCoordinator.status({
					id: configuration.id,
				});
				setConfiguration(latest.configuration);
			}
			await refresh();
		},
	});
	const busy =
		attach.isPending ||
		consent.isPending ||
		configure.isPending ||
		preview.isPending ||
		enable.isPending ||
		enableMonitoring.isPending ||
		disable.isPending ||
		revoke.isPending ||
		apply.isPending ||
		recover.isPending ||
		undoPreview.isPending ||
		undo.isPending;
	const error = [
		attach,
		consent,
		configure,
		preview,
		enable,
		enableMonitoring,
		apply,
		recover,
		undoPreview,
		undo,
		disable,
		revoke,
	].find((mutation) => mutation.isError)?.error;
	return {
		attach,
		consent,
		configure,
		preview,
		enable,
		enableMonitoring,
		apply,
		disable,
		revoke,
		recover,
		undoPreview,
		undo,
		busy,
		error,
	};
}
