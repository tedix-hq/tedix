/**
 * Row actions for an app adapter: set its fallback priority and remove it.
 *
 * Both need `apps:update`, mirroring the server's `appsWrite` gate on
 * `appAdapters.update` and `appAdapters.delete`; without it they render
 * disabled with the reason. A settled write invalidates the adapter list.
 * Removing an adapter also deletes its secret bindings (the secrets
 * themselves stay), so that cache is refreshed too.
 */

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { toast } from "@/components/kumo/toast";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { osApi } from "@/lib/api";
import { APPS_MANAGE_DENIED_REASON } from "@/lib/app-permissions";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";

const MAX_PRIORITY = 1000;

/** The whole number a priority field holds, or null when it cannot be saved. */
export function parsePriority(value: string): number | null {
	if (!/^\d+$/.test(value.trim())) return null;
	const priority = Number(value);
	return priority <= MAX_PRIORITY ? priority : null;
}

interface AdapterActionProps {
	appId: string;
	adapterId: string;
	adapterLabel: string;
	canManage: boolean;
}

export function AdapterPriorityControl({
	appId,
	adapterId,
	adapterLabel,
	canManage,
	priority,
}: AdapterActionProps & { priority: number | null }) {
	const queryClient = useQueryClient();
	const current = priority ?? 0;
	const [draft, setDraft] = useState<string | null>(null);
	const text = draft ?? String(current);
	const next = parsePriority(text);
	const updateMutation = useMutation({
		mutationFn: (value: number) =>
			osApi.appAdapters.update({ appId, adapterId, priority: value }),
		onSuccess: (_data, value) => {
			setDraft(null);
			toast.success(`${adapterLabel} priority set to ${value}`);
		},
		onError: (error) =>
			toast.error("Could not set adapter priority", {
				description: errorMessage(error, "Try again."),
			}),
		onSettled: () => {
			queryClient.invalidateQueries({ queryKey: osQueryKeys.appAdapters() });
		},
	});

	return (
		<form
			className="flex items-center justify-end gap-2"
			onSubmit={(event) => {
				event.preventDefault();
				if (next !== null && next !== current) updateMutation.mutate(next);
			}}
		>
			<Input
				type="number"
				inputMode="numeric"
				size="sm"
				min={0}
				max={MAX_PRIORITY}
				step={1}
				className="w-20"
				aria-label={`Priority for ${adapterLabel}`}
				title={canManage ? undefined : APPS_MANAGE_DENIED_REASON}
				value={text}
				onChange={(event) => setDraft(event.target.value)}
				disabled={!canManage || updateMutation.isPending}
			/>
			<Button
				type="submit"
				size="sm"
				variant="outline"
				aria-label={`Save priority for ${adapterLabel}`}
				title={canManage ? undefined : APPS_MANAGE_DENIED_REASON}
				disabled={
					!canManage ||
					updateMutation.isPending ||
					next === null ||
					next === current
				}
			>
				Save
			</Button>
		</form>
	);
}

export function AdapterRemoveButton({
	appId,
	adapterId,
	adapterLabel,
	canManage,
}: AdapterActionProps) {
	const queryClient = useQueryClient();
	const [confirming, setConfirming] = useState(false);
	const deleteMutation = useMutation({
		mutationFn: () => osApi.appAdapters.delete({ appId, adapterId }),
		onSuccess: () => {
			setConfirming(false);
			toast.success(`${adapterLabel} removed`);
		},
		onSettled: () => {
			queryClient.invalidateQueries({ queryKey: osQueryKeys.appAdapters() });
			queryClient.invalidateQueries({
				queryKey: osQuery.adapterBindings.key({ type: "query" }),
			});
		},
	});

	return (
		<>
			<Button
				size="sm"
				variant="ghost"
				aria-label={
					canManage ? `Remove ${adapterLabel}` : APPS_MANAGE_DENIED_REASON
				}
				title={canManage ? undefined : APPS_MANAGE_DENIED_REASON}
				disabled={!canManage}
				onClick={() => {
					deleteMutation.reset();
					setConfirming(true);
				}}
			>
				Remove
			</Button>
			<ConfirmDialog
				open={confirming}
				onOpenChange={setConfirming}
				title={`Remove ${adapterLabel}?`}
				description="Tool calls can no longer be routed through this adapter, and its secret bindings are deleted. The secrets themselves are kept."
				confirmLabel="Remove adapter"
				pendingLabel="Removing…"
				retryLabel="Try again"
				destructive
				isPending={deleteMutation.isPending}
				error={deleteMutation.error}
				onConfirm={() => deleteMutation.mutate()}
			/>
		</>
	);
}
