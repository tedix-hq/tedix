import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
	ResourceNewsChoice,
	ResourceNewsTarget,
} from "@tedix/api-contract/schemas/workspace-unread";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import { osQuery } from "@/lib/os-query-options";
import { useOsLocale } from "@/lib/use-os-locale";
import { germanCopy } from "@/shared/os-copy-de";

type ResourceTarget = Exclude<ResourceNewsTarget, { type: "inbox_kind" }>;

export function ResourceNewsDialog({
	target,
	open,
	onOpenChange,
}: {
	target: ResourceTarget;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	useOsLocale();
	const task = target.type === "task";
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent size="sm">
				<DialogHeader>
					<DialogTitle>
						{task
							? germanCopy("Task updates", "Aufgabenmeldungen")
							: germanCopy("File updates", "Dateimeldungen")}
					</DialogTitle>
					<DialogDescription>
						{task
							? germanCopy(
									"Mentions and review requests still reach you, whatever you choose.",
									"Erwähnungen und Prüfanfragen erhältst du unabhängig von deiner Auswahl.",
								)
							: germanCopy(
									"Following a file brings its changes to Inbox even when its workspace is muted.",
									"Wenn du einer Datei folgst, erscheinen ihre Änderungen im Posteingang, auch wenn der Arbeitsbereich stummgeschaltet ist.",
								)}
					</DialogDescription>
				</DialogHeader>
				<ResourceNewsChoices target={target} open={open} />
				<DialogFooter>
					<Button variant="outline" onClick={() => onOpenChange(false)}>
						{germanCopy("Done", "Fertig")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function ResourceNewsChoices({
	target,
	open,
}: {
	target: ResourceTarget;
	open: boolean;
}) {
	const client = useQueryClient();
	const options = osQuery.workspaceUnread.resourceNews.queryOptions({
		input: target,
	});
	const settings = useQuery({
		...options,
		enabled: open,
		meta: open ? LIVE_QUERY_META : undefined,
	});
	const save = useMutation({
		...osQuery.workspaceUnread.setResourceNews.mutationOptions(),
		onSuccess: (result) => {
			client.setQueryData(options.queryKey, result);
			void client.invalidateQueries({
				queryKey: osQuery.workspaceUnread.key(),
			});
		},
		onError: () =>
			toast.error(
				germanCopy(
					"Could not change update settings.",
					"Die Einstellungen für Meldungen konnten nicht geändert werden.",
				),
			),
	});
	const task = target.type === "task";
	const choices: { choice: ResourceNewsChoice; label: string }[] = [
		{
			choice: "follow",
			label: germanCopy(
				`Follow ${target.type}`,
				task ? "Aufgabe folgen" : "Datei folgen",
			),
		},
		{
			choice: "mute",
			label: germanCopy(
				`Mute ${target.type}`,
				task ? "Aufgabe stummschalten" : "Datei stummschalten",
			),
		},
		...(!task
			? [
					{
						choice: "default" as const,
						label: germanCopy(
							"Use workspace setting",
							"Einstellung des Arbeitsbereichs verwenden",
						),
					},
				]
			: []),
	];
	if (!settings.data)
		return settings.isError ? (
			<LoadError
				title={germanCopy(
					"Update settings could not be loaded.",
					"Die Einstellungen für Meldungen konnten nicht geladen werden.",
				)}
				onRetry={() => settings.refetch()}
			/>
		) : (
			<Text as="p" role="body" aria-live="polite">
				{germanCopy(
					"Loading update settings…",
					"Einstellungen für Meldungen werden geladen …",
				)}
			</Text>
		);
	return (
		<>
			<Text as="p" role="body" aria-live="polite">
				{settings.data.getsUpdates
					? task
						? germanCopy(
								"Completion and cancellation appear in Inbox. Your Inbox settings decide whether comments appear too.",
								"Abschluss und Abbruch erscheinen im Posteingang. Deine Posteingangseinstellungen bestimmen, ob dort auch Kommentare erscheinen.",
							)
						: germanCopy(
								"While you’re away, new changes to this file appear in Inbox.",
								"In deiner Abwesenheit erscheinen Änderungen an dieser Datei im Posteingang.",
							)
					: germanCopy(
							`While you’re away, this ${target.type} won’t add updates to Inbox.`,
							task
								? "In deiner Abwesenheit erscheinen keine Meldungen zu dieser Aufgabe im Posteingang."
								: "In deiner Abwesenheit erscheinen keine Meldungen zu dieser Datei im Posteingang.",
						)}
			</Text>
			<div
				className="grid gap-1"
				role="group"
				aria-label={germanCopy("Updates", "Meldungen")}
			>
				{choices.map(({ choice, label }) => {
					const selected = settings.data?.choice === choice;
					return (
						<Button
							className="h-auto whitespace-normal"
							key={choice}
							aria-pressed={selected}
							variant={selected ? "secondary" : "outline"}
							disabled={save.isPending || selected}
							onClick={() => save.mutate({ target, choice })}
						>
							{label}
						</Button>
					);
				})}
			</div>
		</>
	);
}
