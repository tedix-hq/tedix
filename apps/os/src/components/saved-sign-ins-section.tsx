import { germanCopy } from "@/shared/os-copy-de";
import type { BrowserSignIn } from "@tedix/api-contract/schemas/browser-sign-ins";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Collection, SettingsSection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { LoadingArea } from "@/components/loading-area";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime } from "@/lib/time";

/** The site sign-ins this person kept in the cloud browser. */
export function SavedSignInsSection() {
	const [target, setTarget] = useState<BrowserSignIn | null>(null);
	const [open, setOpen] = useState(false);
	const queryClient = useQueryClient();
	const query = useQuery(osQuery.browserSignIns.list.queryOptions());
	const refresh = () =>
		queryClient.invalidateQueries({
			queryKey: osQuery.browserSignIns.list.key(),
		});
	const remove = useMutation({
		mutationFn: ({ id }: BrowserSignIn) => osApi.browserSignIns.remove({ id }),
		onSuccess: async (_result, { site }) => {
			setOpen(false);
			toast.success(`Removed your sign-in to ${site}`);
			await refresh();
		},
	});
	const stop = useMutation({
		mutationFn: (input: { id: string; tediId: string }) =>
			osApi.browserSignIns.stopTedi(input),
		onSuccess: refresh,
		onError: (error) => toast.error(errorMessage(error)),
	});
	return (
		<SettingsSection
			heading={germanCopy("Saved sign-ins", "Gespeicherte Anmeldungen")}
			headingId="saved-sign-ins"
			description={germanCopy(
				"Sites you chose to stay signed in to in the cloud browser. Only you can use them, and only the Tedis you allow.",
				"Websites, bei denen du im Cloud-Browser angemeldet bleibst. Nur du und von dir zugelassene Tedis können die Anmeldungen nutzen.",
			)}
		>
			{query.isPending ? <LoadingArea label="Loading saved sign-ins" /> : null}
			{query.isError ? (
				<LoadError
					title="Could not load your saved sign-ins"
					error={query.error}
					onRetry={() => void query.refetch()}
					retrying={query.isFetching}
				/>
			) : null}
			{query.data?.length === 0 ? (
				<Text tone="secondary">
					{germanCopy(
						"No saved sign-ins. In a chat with a Tedi, open the Browser tab, sign in to a site and choose Keep me signed in.",
						"Keine gespeicherten Anmeldungen. Öffne in einem Chat mit einem Tedi den Tab „Browser“, melde dich auf einer Website an und wähle „Angemeldet bleiben“.",
					)}
				</Text>
			) : null}
			{query.data?.length ? (
				<Collection
					aria-label={germanCopy("Saved sign-ins", "Gespeicherte Anmeldungen")}
					className="[&>li]:px-4 [&>li]:py-3"
				>
					{query.data.map((signIn) => (
						<li key={signIn.id}>
							<div className="flex flex-wrap items-start justify-between gap-3">
								<div className="grid min-w-0 gap-1">
									<Text weight="medium" className="break-words">
										{signIn.site}
									</Text>
									<Text role="caption" tone="secondary">
										{signIn.lastUsedAt
											? `${signIn.lastUsedTediName ?? "A deleted Tedi"} last used it ${absoluteTime(signIn.lastUsedAt)}`
											: "Not used by a Tedi yet"}{" "}
										· Kept until {absoluteTime(signIn.expiresAt)}
									</Text>
									{signIn.tedis.map((tedi) => (
										<div
											key={tedi.id}
											className="flex flex-wrap items-center gap-x-2"
										>
											<Text role="caption">{tedi.name} may use it</Text>
											<Button
												size="sm"
												variant="ghost"
												disabled={stop.isPending}
												aria-label={`Stop ${tedi.name} using ${signIn.site}`}
												onClick={() =>
													stop.mutate({ id: signIn.id, tediId: tedi.id })
												}
											>
												Stop
											</Button>
										</div>
									))}
								</div>
								<Button
									size="sm"
									variant="secondary"
									disabled={remove.isPending}
									aria-label={`Remove your sign-in to ${signIn.site}`}
									onClick={() => {
										remove.reset();
										setTarget(signIn);
										setOpen(true);
									}}
								>
									Remove
								</Button>
							</div>
						</li>
					))}
				</Collection>
			) : null}
			<ConfirmDialog
				open={open}
				onOpenChange={setOpen}
				title={`Remove your sign-in to ${target?.site ?? "this site"}?`}
				description="Tedix deletes the stored sign-in, and no Tedi can open the site as you. The site itself may still count that session as signed in; sign out there to end it."
				confirmLabel="Remove sign-in"
				pendingLabel="Removing…"
				retryLabel={germanCopy("Try again", "Erneut versuchen")}
				destructive
				isPending={remove.isPending}
				error={remove.error}
				onConfirm={() => target && remove.mutate(target)}
			/>
		</SettingsSection>
	);
}
