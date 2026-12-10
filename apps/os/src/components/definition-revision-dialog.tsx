/**
 * Create-or-publish dialog shared by Admin › Policy packs and Admin › Runtime
 * profiles.
 *
 * Create asks for a name, slug, optional description and the JSON body.
 * Publish starts from the current version's values and sends the version it
 * was opened on, so the API refuses it if someone published in between. It
 * can also archive the row with the new version; when tedis still use it, the
 * server names them and the admin confirms before it is sent again with
 * `acknowledgeDependents`. Server refusals stay in the dialog with their
 * reasons.
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Textarea } from "@/components/kumo/textarea";
import { formatCount } from "@/lib/format";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	errorDetails,
	errorMessage,
	rowInUseDependents,
} from "@/lib/orpc-error";

/** A JSON object typed into the editor, or why it is not one. */
export function parseDefinitionJson(
	text: string,
):
	| { ok: true; value: Record<string, unknown> }
	| { ok: false; message: string } {
	let value: unknown;
	try {
		value = JSON.parse(text.trim() === "" ? "{}" : text);
	} catch (error) {
		return { ok: false, message: `Not valid JSON: ${errorMessage(error)}` };
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return { ok: false, message: "Must be a JSON object, like { }." };
	}
	return { ok: true, value: value as Record<string, unknown> };
}

/** A slug suggested from a name: lowercase words joined by dashes. */
export function slugFromName(name: string): string {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

export type DefinitionDraft = {
	name: string;
	slug: string;
	description: string;
	body: Record<string, unknown>;
	changeSummary: string;
	archive: boolean;
	acknowledgeDependents?: string[];
};

type Current = {
	name: string;
	description: string | null;
	version: number;
	body: Record<string, unknown>;
};

function DefinitionRevisionForm({
	noun,
	bodyLabel,
	current,
	submit,
	onClose,
}: {
	noun: "policy pack" | "runtime profile";
	bodyLabel: string;
	current?: Current;
	submit: (draft: DefinitionDraft) => Promise<unknown>;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const formId = useId();
	const [name, setName] = useState(current?.name ?? "");
	const [slug, setSlug] = useState("");
	const [slugEdited, setSlugEdited] = useState(false);
	const [description, setDescription] = useState(current?.description ?? "");
	const [bodyText, setBodyText] = useState(
		JSON.stringify(current?.body ?? {}, null, 2),
	);
	const [changeSummary, setChangeSummary] = useState("");
	const [archive, setArchive] = useState(false);

	const parsed = parseDefinitionJson(bodyText);
	const effectiveSlug = slugEdited ? slug : slugFromName(name);
	const mutation = useMutation({
		mutationFn: submit,
		onSuccess: onClose,
		onSettled: () =>
			Promise.all([
				queryClient.invalidateQueries({ queryKey: osQueryKeys.controlPlane() }),
				queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() }),
			]),
	});
	const dependents = rowInUseDependents(mutation.error);
	const inUse = dependents.length > 0;
	const details = errorDetails(mutation.error);
	const busy = mutation.isPending;
	const missing =
		name.trim() === ""
			? "Add a name first."
			: !current && effectiveSlug.trim() === ""
				? "Add a slug first."
				: !parsed.ok
					? `Fix the ${bodyLabel.toLowerCase()} first.`
					: null;
	const edited = () => {
		if (!busy) mutation.reset();
	};
	const send = () => {
		if (missing || !parsed.ok) return;
		mutation.mutate({
			name: name.trim(),
			slug: effectiveSlug.trim(),
			description: description.trim(),
			body: parsed.value,
			changeSummary: changeSummary.trim(),
			archive,
			acknowledgeDependents: inUse
				? dependents.map((dependent) => dependent.key)
				: undefined,
		});
	};

	const title = current
		? `Publish version ${formatCount(current.version + 1)}`
		: `New ${noun}`;
	const action = current ? "Publish" : "Create";

	return (
		<Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
			<DialogContent size="base" showCloseButton={!busy}>
				<DialogHeader>
					<DialogTitle>{title}</DialogTitle>
					<DialogDescription>
						{current
							? `Edit what should change. Earlier versions stay as they are, and tedis keep the version they use until someone activates or restores another one. If someone else publishes first, Tedix refuses this one so nothing is overwritten.`
							: `Name the ${noun} and enter its ${bodyLabel.toLowerCase()} as JSON. It starts as version 1.`}
					</DialogDescription>
				</DialogHeader>
				<form
					id={formId}
					className="grid gap-3"
					onSubmit={(event) => {
						event.preventDefault();
						send();
					}}
				>
					<Input
						label="Name"
							autoFocus
							maxLength={200}
							value={name}
							disabled={busy}
							onChange={(event) => {
								setName(event.target.value);
								edited();
							}}
											/>
					{!current && (
						<Input
							label="Slug"
								maxLength={200}
								value={effectiveSlug}
								disabled={busy}
								onChange={(event) => {
									setSlug(event.target.value);
									setSlugEdited(true);
									edited();
								}}
													/>
					)}
					<Input
						label="Description (optional)"
							maxLength={500}
							value={description}
							disabled={busy}
							onChange={(event) => {
								setDescription(event.target.value);
								edited();
							}}
											/>
					<Textarea
						label={`${bodyLabel} (JSON)`}
							rows={10}
							spellCheck={false}
							className="font-mono"
							aria-invalid={!parsed.ok}
							value={bodyText}
							disabled={busy}
							onChange={(event) => {
								setBodyText(event.target.value);
								edited();
							}}
											/>
					{current && (
						<>
							<Input
								label="What changed (optional)"
									maxLength={500}
									value={changeSummary}
									disabled={busy}
									onChange={(event) => {
										setChangeSummary(event.target.value);
										edited();
									}}
															/>
							<Checkbox
								label={`Archive this ${noun} with the new version`}
								checked={archive}
								disabled={busy}
								onCheckedChange={(checked) => {
									setArchive(checked === true);
									edited();
								}}
							/>
						</>
					)}
				</form>
				{!parsed.ok && (
					<Alert variant="destructive">
						<AlertDescription>{parsed.message}</AlertDescription>
					</Alert>
				)}
				{inUse ? (
					<Alert variant="destructive" data-definition-dependents>
						<AlertTitle>This {noun} is still in use</AlertTitle>
						<AlertDescription>
							<ul className="list-disc pl-4">
								{dependents.map((dependent) => (
									<li key={dependent.key}>{dependent.label}</li>
								))}
							</ul>
							<p>Archiving it will stop these uses.</p>
						</AlertDescription>
					</Alert>
				) : (
					mutation.isError && (
						<Alert variant="destructive" data-definition-error>
							<AlertTitle>
								{current
									? "The version was not published"
									: `The ${noun} was not created`}
							</AlertTitle>
							<AlertDescription>
								{errorMessage(mutation.error)}
								{details.length > 0 && (
									<ul className="list-disc pl-4">
										{details.map((detail) => (
											<li key={detail}>{detail}</li>
										))}
									</ul>
								)}
							</AlertDescription>
						</Alert>
					)
				)}
				<DialogFooter>
					<Button variant="outline" disabled={busy} onClick={onClose}>
						Cancel
					</Button>
					<Button
						type="submit"
						form={formId}
						variant={inUse ? "destructive" : "default"}
						loading={busy}
						disabled={busy || missing !== null}
						title={missing ?? undefined}
					>
						{busy
							? current
								? "Publishing…"
								: "Creating…"
							: inUse
								? `${action} anyway`
								: action}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

/**
 * Opens the shared form. Without `current` it creates a new row; with it, it
 * publishes a new version of that row. Mounted only while open, so each
 * opening starts from the current values.
 */
export function DefinitionRevisionDialog({
	open,
	...props
}: {
	open: boolean;
	noun: "policy pack" | "runtime profile";
	bodyLabel: string;
	current?: Current;
	submit: (draft: DefinitionDraft) => Promise<unknown>;
	onClose: () => void;
}) {
	return open ? <DefinitionRevisionForm {...props} /> : null;
}
