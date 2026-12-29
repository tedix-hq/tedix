import { ArrowsClockwise } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { SettingsSection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { getAuthenticatedOsApi, osApi } from "@/lib/api";
import { errorMessage, rowInUseDependents } from "@/lib/orpc-error";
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

const RUNNING_LABELS: Record<string, string> = {
	running: "This tedi is running.",
	sleeping: "This tedi is asleep. It wakes up when there is something to do.",
	starting: "This tedi is starting.",
	error: "This tedi has a problem. Try “Repair credentials”.",
};

function runningLabel(status: string | null | undefined): string {
	return (
		RUNNING_LABELS[status ?? ""] ??
		"We do not know whether this tedi is running."
	);
}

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
					? "The tedi is waking up"
					: action === "repair"
						? "Credentials repaired"
						: "Settings sent to the tedi",
			);
		},
		onError: (error) =>
			toast.error(errorMessage(error, "That did not work. Try again.")),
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
					Wake up
				</Button>
				<Button
					size="sm"
					variant="outline"
					disabled={!canManage || run.isPending}
					onClick={() => run.mutate("sync")}
					icon={<ArrowsClockwise className="size-4" />}
				>
					Send settings again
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
					title="Could not check whether the tedi is running"
					error={runtime.error}
					onRetry={() => runtime.refetch()}
					retrying={runtime.isFetching}
				/>
			) : (
				<Text role="label" tone="secondary">
					{runningLabel(runtime.data?.runtimeStatus ?? runtimeStatus)}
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
		title: "Replace the access key?",
		description:
			"This replaces the tedi’s access key and asks it to reload its settings.",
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
			toast.error(errorMessage(error, "Could not replace the access key")),
	});
	const retire = useMutation({
		mutationFn: (acknowledgeDependents?: string[]) =>
			osApi.tedis.delete({
				tediId,
				...(acknowledgeDependents ? { acknowledgeDependents } : {}),
			}),
		onSuccess: async () => {
			await invalidateTedi();
			setRetireOpen(false);
			toast.success(
				"Tedi retired. Its memory and past decisions are still available.",
			);
			navigate({ to: "/team", search: { tab: "tedis", page: 1 } });
		},
	});
	const dependents = rowInUseDependents(retire.error);
	const inUse = dependents.length > 0;

	return (
		<SettingsSection heading="Replace key, duplicate or retire">
			<Button
				variant="outline"
				disabled={!canManage || rotateAccessKey.isPending}
				title={!canManage ? TEDIS_MANAGE_DENIED_REASON : undefined}
				onClick={() =>
					requireRotateStepUp((token) => rotateAccessKey.mutate(token))
				}
			>
				Replace access key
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
				description={
					inUse
						? "This tedi is still in use. Retiring it will end the uses listed below. Its memory, skills, files and history are kept."
						: "The tedi stops working right away. Its memory, skills, files and history are kept."
				}
				confirmLabel={inUse ? "Retire anyway" : "Retire tedi"}
				pendingLabel="Retiring…"
				retryLabel="Try again"
				destructive
				isPending={retire.isPending}
				error={inUse ? undefined : retire.error}
				onConfirm={() =>
					retire.mutate(
						inUse
							? [...(retire.variables ?? []), ...dependents.map((d) => d.key)]
							: retire.variables,
					)
				}
			>
				{inUse && (
					<ul className="list-disc space-y-1 pl-5 text-kumo-subtle type-tedix-body">
						{dependents.map(({ key, label }) => (
							<li key={key}>
								{key.startsWith("project:") ? (
									<Link
										href={`/work/projects/${encodeURIComponent(key.slice("project:".length))}`}
										variant="prose"
										target="_blank"
										rel="noopener noreferrer"
									>
										{label}
									</Link>
								) : (
									label
								)}
							</li>
						))}
					</ul>
				)}
			</ConfirmDialog>
			<RotateStepUpDialog />
		</SettingsSection>
	);
}
