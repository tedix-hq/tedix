import { LinkSimple } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/kumo/dialog";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { osPublicLinksQueryOptions } from "@/lib/query-options/workspaces";
import { absoluteDate, absoluteTime, relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { germanCopy } from "@/shared/os-copy-de";

/**
 * Every file link this person made that anyone can still open, so a forgotten
 * one can be found and ended. Ending turns the link off; the file's Share
 * dialog can turn it back on.
 */
export function PublicLinksDialog() {
	const [open, setOpen] = useState(false);
	return (
		<Dialog open={open} onOpenChange={setOpen}>
			<DialogTrigger render={<Button variant="outline" />}>
				<LinkSimple size={16} aria-hidden />
				{germanCopy("Public links", "Öffentliche Links")}
			</DialogTrigger>
			<DialogContent size="lg">
				<DialogHeader>
					<DialogTitle>
						{germanCopy("Your public links", "Deine öffentlichen Links")}
					</DialogTitle>
					<Text as="p" role="label" tone="secondary" className="m-0">
						{germanCopy(
							"Anyone with one of these addresses can open the file.",
							"Alle mit einer dieser Adressen können die Datei öffnen.",
						)}
					</Text>
				</DialogHeader>
				{open ? <PublicLinks /> : null}
			</DialogContent>
		</Dialog>
	);
}

function PublicLinks() {
	const client = useQueryClient();
	const links = useQuery(osPublicLinksQueryOptions());
	const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
	const [confirming, setConfirming] = useState(false);
	const items = links.data?.items ?? [];
	const chosen = items.filter((item) => selected.has(item.share.id));
	const end = useMutation({
		mutationFn: async (shareIds: string[]) => {
			const results = await Promise.allSettled(
				shareIds.map((shareId) =>
					osApi.osShares.shares.setDisabled({ shareId, disabled: true }),
				),
			);
			return shareIds.filter(
				(_, index) => results[index]?.status !== "fulfilled",
			);
		},
		// What could not be ended stays selected, to try again.
		onSuccess: (failed) => {
			setSelected(new Set(failed));
			setConfirming(false);
		},
		onSettled: async () => {
			await Promise.all([
				client.invalidateQueries({ queryKey: osQuery.osShares.shares.key() }),
				client.invalidateQueries({
					queryKey: osQuery.osWorkspaces.outputs.library.key(),
				}),
			]);
		},
	});
	const toggle = (id: string, on: boolean) => {
		setConfirming(false);
		setSelected((current) => {
			const next = new Set(current);
			if (on) next.add(id);
			else next.delete(id);
			return next;
		});
	};

	if (links.isPending)
		return <LoadingArea className="h-24" label="Loading public links" />;
	if (links.isError)
		return (
			<LoadError
				title={germanCopy(
					"Public links could not be loaded",
					"Öffentliche Links konnten nicht geladen werden",
				)}
				error={links.error}
				onRetry={() => void links.refetch()}
				retrying={links.isFetching}
			/>
		);
	if (items.length === 0)
		return (
			<Text as="p" tone="secondary" className="m-0">
				{germanCopy(
					"You have no public links that are on. Make one with Share on a file.",
					"Du hast keine aktiven öffentlichen Links. Erstelle einen mit „Teilen“ bei einer Datei.",
				)}
			</Text>
		);
	const count = chosen.length;
	return (
		<div className="grid min-w-0 gap-3" data-public-links>
			<ul className="m-0 grid max-h-[50dvh] list-none divide-y divide-kumo-line overflow-y-auto p-0">
				{items.map(({ share, title, lastOpenedAt }) => {
					const name = sanitizeUntrustedText(title);
					return (
						<li key={share.id} className="flex min-w-0 items-start gap-3 py-2">
							<Checkbox
								aria-label={`Select ${name}`}
								checked={selected.has(share.id)}
								disabled={end.isPending}
								onCheckedChange={(on) => toggle(share.id, on === true)}
							/>
							<span className="grid min-w-0 flex-1 gap-0.5">
								<Link
									href={`/outputs/${share.resourceId}`}
									variant="record"
									className="wrap-anywhere type-tedix-body max-sm:min-h-0 coarse:min-h-0"
								>
									{name}
								</Link>
								<Text
									as="span"
									role="label"
									tone="secondary"
									className="wrap-anywhere"
								>
									{share.expiresAt ? (
										<time
											dateTime={share.expiresAt}
											title={absoluteTime(share.expiresAt)}
										>
											{germanCopy("Ends", "Endet am")}{" "}
											{absoluteDate(share.expiresAt)}
										</time>
									) : (
										germanCopy("No end date", "Ohne Ablaufdatum")
									)}
									{share.hasPassword
										? ` · ${germanCopy("Password", "Passwort")}`
										: ""}
									{" · "}
									{lastOpenedAt ? (
										<time
											dateTime={lastOpenedAt}
											title={absoluteTime(lastOpenedAt)}
										>
											{germanCopy("Last opened", "Zuletzt geöffnet")}{" "}
											{relativeTime(lastOpenedAt)}
										</time>
									) : (
										germanCopy("Never opened", "Noch nie geöffnet")
									)}
								</Text>
							</span>
						</li>
					);
				})}
			</ul>
			{end.data?.length ? (
				<Text as="p" role="label" tone="error" className="m-0">
					{germanCopy(
						"Some links could not be ended. Try again.",
						"Einige Links konnten nicht beendet werden. Versuche es noch einmal.",
					)}
				</Text>
			) : null}
			{confirming && count > 0 ? (
				<div className="grid gap-2">
					<Text as="p" role="body" className="m-0">
						{germanCopy(
							`They stop opening at once. You can turn a link back on from its file's Share dialog.`,
							"Sie lassen sich sofort nicht mehr öffnen. Im Teilen-Dialog der Datei kannst du einen Link wieder aktivieren.",
						)}
					</Text>
					<div className="flex flex-wrap gap-2">
						<Button
							variant="destructive"
							loading={end.isPending}
							onClick={() => end.mutate(chosen.map((item) => item.share.id))}
						>
							{count === 1
								? germanCopy("End 1 link", "1 Link beenden")
								: germanCopy(`End ${count} links`, `${count} Links beenden`)}
						</Button>
						<Button variant="ghost" onClick={() => setConfirming(false)}>
							{germanCopy("Keep them", "Behalten")}
						</Button>
					</div>
				</div>
			) : (
				<Button
					className="justify-self-start"
					variant="secondary"
					disabled={count === 0}
					onClick={() => setConfirming(true)}
				>
					{count === 0
						? germanCopy("End selected links", "Ausgewählte Links beenden")
						: count === 1
							? germanCopy("End 1 link…", "1 Link beenden …")
							: germanCopy(`End ${count} links…`, `${count} Links beenden …`)}
				</Button>
			)}
		</div>
	);
}
