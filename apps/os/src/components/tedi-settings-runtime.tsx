import { ArrowsClockwise } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { SettingsSection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { getAuthenticatedOsApi, osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import { tediRuntimeStatusQueryOptions } from "@/lib/query-options/tedis";
import { useStepUpAuth } from "@/lib/step-up-auth";
import {
	TEDIS_CREATE_DENIED_REASON,
	TEDIS_DELETE_DENIED_REASON,
	TEDIS_MANAGE_DENIED_REASON,
	useCanCreateTedis,
	useCanDeleteTedis,
} from "@/lib/tedi-permissions";
import type { TediSettingsDetails } from "./tedi-settings-update";

type RuntimeActionsProps = {
	tediId: string;
	canManage: boolean;
	invalidateTedi: () => Promise<unknown>;
};

export function TediRuntimeActions({
	tediId,
	canManage,
	invalidateTedi,
	runtimeStatus,
}: RuntimeActionsProps & Pick<TediSettingsDetails, "runtimeStatus">) {
	const runtime = useQuery(tediRuntimeStatusQueryOptions(tediId));
	const run = useMutation({
		mutationFn: async (action: "wake" | "repair" | "sync") => {
			if (action === "wake") return osApi.tedis.wake({ tediId });
			if (action === "repair") return osApi.tedis.repair({ tediId });
			return osApi.tedis.syncConfig({ tediId, force: true });
		},
		onSuccess: async (_data, action) => {
			await invalidateTedi();
			toast.success(
				action === "wake"
					? "Wake requested"
					: action === "repair"
						? "Repair completed"
						: "Configuration synced",
			);
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Runtime action failed")),
	});

	return (
		<>
			<div className="flex flex-wrap gap-2">
				<Button
					size="sm"
					variant="outline"
					disabled={!canManage || run.isPending}
					onClick={() => run.mutate("wake")}
				>
					Wake
				</Button>
				<Button
					size="sm"
					variant="outline"
					disabled={!canManage || run.isPending}
					onClick={() => run.mutate("sync")}
					icon={<ArrowsClockwise className="size-4" />}
				>
					Sync settings
				</Button>
				<Button
					size="sm"
					variant="outline"
					disabled={!canManage || run.isPending}
					onClick={() => run.mutate("repair")}
				>
					Repair credentials
				</Button>
			</div>
			{runtime.isError ? (
				<LoadError
					title="Runtime status could not be loaded"
					error={runtime.error}
					onRetry={() => runtime.refetch()}
					retrying={runtime.isFetching}
				/>
			) : (
				<Text role="label" tone="secondary">
					Status: {runtime.data?.runtimeStatus ?? runtimeStatus ?? "unknown"}.
				</Text>
			)}
		</>
	);
}

export function TediLifecycleSettings({
	tediId,
	canManage,
	invalidateTedi,
}: RuntimeActionsProps) {
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const canDelete = useCanDeleteTedis();
	const canCreateTedis = useCanCreateTedis();
	const [retireOpen, setRetireOpen] = useState(false);
	const {
		requireStepUp: requireRotateStepUp,
		StepUpDialog: RotateStepUpDialog,
	} = useStepUpAuth({
		title: "Confirm access-key rotation",
		description:
			"Rotating replaces the tedi identity credential and requests a runtime configuration refresh.",
		onFailure: (message) => toast.error(message),
	});
	const rotateAccessKey = useMutation({
		mutationFn: (token: string) =>
			getAuthenticatedOsApi(token).tedis.rotateAccessKey({ tediId }),
		onSuccess: async ({ message }) => {
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() }),
				queryClient.invalidateQueries({ queryKey: osQueryKeys.tediSecrets() }),
			]);
			toast.success(message);
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Failed to rotate tedi access key")),
	});
	const retire = useMutation({
		mutationFn: () => osApi.tedis.delete({ tediId }),
		onSuccess: async () => {
			await invalidateTedi();
			setRetireOpen(false);
			toast.success(
				"Tedi retired. Its memory and past decisions are still available.",
			);
			navigate({ to: "/team", search: { tab: "tedis", page: 1 } });
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Failed to retire tedi")),
	});

	return (
		<SettingsSection heading="Lifecycle">
			<Button
				variant="outline"
				disabled={!canManage || rotateAccessKey.isPending}
				title={!canManage ? TEDIS_MANAGE_DENIED_REASON : undefined}
				onClick={() =>
					requireRotateStepUp((token) => rotateAccessKey.mutate(token))
				}
			>
				Rotate identity access key
			</Button>
			<Button
				variant="outline"
				disabled={!canCreateTedis}
				title={!canCreateTedis ? TEDIS_CREATE_DENIED_REASON : undefined}
				onClick={() =>
					void navigate({
						to: "/team/new",
						search: { channel: "none", mode: "basic", from: tediId },
					})
				}
			>
				Duplicate
			</Button>
			<Button
				variant="destructive"
				disabled={!canDelete || retire.isPending}
				title={!canDelete ? TEDIS_DELETE_DENIED_REASON : undefined}
				onClick={() => {
					retire.reset();
					setRetireOpen(true);
				}}
			>
				Retire tedi
			</Button>
			<ConfirmDialog
				open={retireOpen}
				onOpenChange={setRetireOpen}
				title="Retire this tedi?"
				description="The worker identity and runtime stop immediately. Memory, rationale, skills, artifacts, growth history, and audit records are kept."
				confirmLabel="Retire tedi"
				pendingLabel="Retiring…"
				destructive
				isPending={retire.isPending}
				error={retire.error}
				onConfirm={() => retire.mutate()}
			/>
			<RotateStepUpDialog />
		</SettingsSection>
	);
}
