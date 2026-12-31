import { germanCopy } from "@/shared/os-copy-de";
import { FormInput } from "@/components/forms/form-input";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { Text } from "@/components/kumo/text";
import type { RowInUseDependent } from "@/lib/orpc-error";
import type { OsOutputLibraryItem } from "@tedix/api-contract/schemas/os-workspaces";
import { useEffect, useRef } from "react";
import * as z from "zod";

const renameOutputSchema = z.object({
	title: z.string().trim().min(1, "Enter an output title.").max(120),
});

export function RenameDialog(props: {
	item: OsOutputLibraryItem | null;
	busy: boolean;
	finalFocus: () => HTMLElement | true;
	onClose: () => void;
	onSave: (title: string) => void;
}) {
	const title = props.item?.output.title ?? "";
	const titleInput = useRef<HTMLInputElement>(null);
	const form = useZodForm({
		schema: renameOutputSchema,
		defaultValues: { title },
		onSubmit: ({ value }) => props.onSave(value.title),
	});
	useEffect(() => form.reset({ title }), [form, title]);
	return (
		<Dialog
			open={props.item !== null}
			onOpenChange={(open) => {
				if (!open && !props.busy) props.onClose();
			}}
		>
			<DialogContent initialFocus={titleInput} finalFocus={props.finalFocus}>
				<form
					className="grid gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						void form.handleSubmit();
					}}
				>
					<DialogHeader>
						<DialogTitle>
							{germanCopy("Rename file", "Datei umbenennen")}
						</DialogTitle>
						<DialogDescription>
							{germanCopy(
								"Everyone who can open this file sees the new name. Earlier versions keep theirs.",
								"Alle mit Zugriff auf die Datei sehen den neuen Namen. Frühere Versionen behalten ihren Namen.",
							)}
						</DialogDescription>
					</DialogHeader>
					<FormField
						form={form}
						name="title"
						label={germanCopy("File title", "Dateiname")}
					>
						{(field, meta) => (
							<FormInput
								field={field}
								{...meta}
								ref={titleInput}
								maxLength={120}
							/>
						)}
					</FormField>
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							disabled={props.busy}
							onClick={props.onClose}
						>
							{germanCopy("Cancel", "Abbrechen")}
						</Button>
						<Button type="submit" loading={props.busy} disabled={props.busy}>
							{germanCopy("Save", "Speichern")}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
/**
 * Asks before a permanent delete. When the server refuses because something
 * still uses the file, the same dialog lists those uses and a second confirm
 * sends them back as acknowledgeDependents.
 */
export function DeleteOutputDialog(props: {
	item: OsOutputLibraryItem | null;
	dependents: RowInUseDependent[];
	busy: boolean;
	onClose: () => void;
	onConfirm: () => void;
}) {
	const { item, ...dialog } = props;
	return (
		<OutputRemovalDialog
			{...dialog}
			open={item !== null}
			title={item?.output.title ?? ""}
			action="delete"
		/>
	);
}

export function OutputRemovalDialog(props: {
	open: boolean;
	title: string;
	action: "archive" | "delete";
	dependents: RowInUseDependent[];
	busy?: boolean;
	onClose: () => void;
	onConfirm: () => void;
}) {
	const archiving = props.action === "archive";
	const inUse = props.dependents.length > 0;
	return (
		<Dialog
			open={props.open}
			onOpenChange={(open) => {
				if (!open && !props.busy) props.onClose();
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>
						{archiving
							? `Archive “${props.title}”?`
							: `Delete “${props.title}” permanently?`}
					</DialogTitle>
					<DialogDescription>
						{archiving
							? germanCopy(
									"This file is still in use. Archiving it stops these uses from working:",
									"Diese Datei wird noch verwendet. Durch Archivieren werden diese Verwendungen unterbrochen:",
								)
							: inUse
								? germanCopy(
										"This file is still in use. Deleting it stops these uses from working:",
										"Diese Datei wird noch verwendet. Durch Löschen werden diese Verwendungen unterbrochen:",
									)
								: germanCopy(
										"The file and all its versions are removed for everyone in the organization. This cannot be undone.",
										"Die Datei und alle Versionen werden für alle in der Organisation gelöscht. Das lässt sich nicht rückgängig machen.",
									)}
					</DialogDescription>
				</DialogHeader>
				{inUse ? (
					<ul className="m-0 grid list-disc gap-1 pl-5">
						{props.dependents.map((dependent) => (
							<li key={dependent.key}>
								<Text as="span" role="body">
									{dependent.label}
								</Text>
							</li>
						))}
					</ul>
				) : null}
				<DialogFooter>
					<Button
						type="button"
						variant="outline"
						disabled={props.busy}
						onClick={props.onClose}
					>
						{germanCopy("Cancel", "Abbrechen")}
					</Button>
					<Button
						type="button"
						variant="destructive"
						loading={props.busy}
						disabled={props.busy}
						onClick={props.onConfirm}
					>
						{archiving
							? germanCopy("Archive anyway", "Trotzdem archivieren")
							: inUse
								? germanCopy("Delete anyway", "Trotzdem löschen")
								: germanCopy("Delete permanently", "Endgültig löschen")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
