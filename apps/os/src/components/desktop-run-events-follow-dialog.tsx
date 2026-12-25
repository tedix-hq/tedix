import { MCP_EVENTS_DEFAULT_MAX_WAKES_PER_HOUR } from "@tedix/api-contract/schemas/provider-events";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { KumoSelect } from "@/components/kumo/select";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { tediRosterQueryOptions } from "@/lib/query-options/tedis";

/** Choose the tedi that hears about every finished run in one app. */
export function FollowRunsDialog({
	open,
	onClose,
	name,
	source,
	currentTediId,
	currentName,
	stopped = false,
}: {
	open: boolean;
	onClose: () => void;
	name: string;
	source: {
		providerId: string;
		connectionInstanceId: string;
		eventName: string;
	};
	currentTediId?: string;
	currentName?: string;
	/** The current follower stopped on an error, so the same tedi can restart. */
	stopped?: boolean;
}) {
	const queryClient = useQueryClient();
	const [tediId, setTediId] = useState<string | null>(null);
	const roster = useQuery({
		...tediRosterQueryOptions(100, { status: "active" }),
		enabled: open,
	});
	const follow = useMutation({
		mutationFn: (chosen: string) =>
			osApi.providerEvents.follow({ ...source, tediId: chosen }),
		onSuccess: () => close(),
		onSettled: () =>
			queryClient.invalidateQueries({
				queryKey: osQuery.providerEvents.key(),
			}),
	});
	const close = () => {
		setTediId(null);
		follow.reset();
		onClose();
	};
	const tedis = roster.data?.data ?? [];
	const chosen = tediId ?? currentTediId ?? null;
	return (
		<ConfirmDialog
			open={open}
			onOpenChange={(next) => {
				if (!next) close();
			}}
			title={`Which tedi should follow finished runs in ${name}?`}
			description={`It gets a message each time a run ends, up to ${MCP_EVENTS_DEFAULT_MAX_WAKES_PER_HOUR} an hour, for every run the connected account can see. It answers in a new chat that everyone in your organization can open.${currentName ? ` This replaces ${currentName}.` : ""}`}
			confirmLabel="Follow runs"
			pendingLabel="Setting up…"
			retryLabel="Try again"
			isPending={follow.isPending}
			confirmDisabled={!chosen || (chosen === currentTediId && !stopped)}
			error={follow.error}
			onConfirm={() => {
				if (chosen) follow.mutate(chosen);
			}}
		>
			{roster.isError ? (
				<LoadError
					title="Could not load your tedis"
					error={roster.error}
					onRetry={() => void roster.refetch()}
					retrying={roster.isFetching}
				/>
			) : (
				<KumoSelect
					label="Tedi"
					placeholder={
						roster.data && !tedis.length
							? "No active tedi yet"
							: "Choose a tedi"
					}
					loading={roster.isPending}
					disabled={follow.isPending || !tedis.length}
					items={Object.fromEntries(tedis.map(({ id, name }) => [id, name]))}
					value={chosen}
					onValueChange={(value) => setTediId(value ? String(value) : null)}
				/>
			)}
		</ConfirmDialog>
	);
}
