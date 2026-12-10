import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";

export function TediSessions({ tediId }: { tediId: string }) {
	const queryClient = useQueryClient();
	const list = useQuery(
		osQuery.tedis.listSessionStates.queryOptions({ input: { tediId } }),
	);
	const [target, setTarget] = useState<{
		sessionKey: string;
		label: string;
	} | null>(null);
	const remove = useMutation({
		mutationFn: (sessionKey: string) =>
			osApi.tedis.deleteSession({ tediId, sessionKey }),
		onSuccess: () => setTarget(null),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() }),
	});
	const sessions = list.data?.states.filter((state) => !state.deletedAt) ?? [];

	return (
		<section className="grid min-w-0 gap-3" aria-label="Sessions">
			<Text role="body" weight="semibold">
				Sessions
			</Text>
			{list.isPending && <Text role="label">Loading sessions…</Text>}
			{list.isError && (
				<LoadError
					title="Sessions could not be loaded"
					error={list.error}
					onRetry={() => void list.refetch()}
				/>
			)}
			{list.data && sessions.length === 0 && (
				<Text role="label" tone="secondary">
					No sessions yet.
				</Text>
			)}
			<ul className="grid gap-2">
				{sessions.map((state) => {
					const label = state.title ?? state.sessionKey;
					return (
						<li
							key={state.sessionKey}
							className="flex flex-wrap items-center gap-2"
						>
							<Text role="label" className="break-all">
								{label}
							</Text>
							<Button
								variant="outline"
								size="sm"
								aria-label={`Delete session ${label}`}
								onClick={() => {
									remove.reset();
									setTarget({ sessionKey: state.sessionKey, label });
								}}
							>
								Delete
							</Button>
						</li>
					);
				})}
			</ul>
			<ConfirmDialog
				open={target !== null}
				onOpenChange={(open) => {
					if (!open) setTarget(null);
				}}
				title="Delete this session?"
				description={`“${target?.label ?? ""}” is removed from this tedi's session list.`}
				confirmLabel="Delete session"
				pendingLabel="Deleting…"
				retryLabel="Try again"
				destructive
				isPending={remove.isPending}
				error={remove.error}
				onConfirm={() => target && remove.mutate(target.sessionKey)}
			/>
		</section>
	);
}
