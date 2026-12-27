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
import { type RefObject, useId, useRef, useState } from "react";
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
		return {
			ok: false,
			message:
				"Write this as a JSON object, which starts with { and ends with }.",
		};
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

type DefinitionRevisionFormProps = {
	noun: "rule set" | "agent settings profile";
	bodyLabel: string;
	current?: Current;
	submit: (draft: DefinitionDraft) => Promise<unknown>;
	onClose: () => void;
};

function DefinitionRevisionForm({
	noun,
	bodyLabel,
	current,
	submit,
	onClose,
	formKey,
	pendingFormKey,
}: DefinitionRevisionFormProps & {
	formKey: number;
	pendingFormKey: RefObject<number | null>;
}) {
	const queryClient = useQueryClient();
	const formId = useId();
	const nameInput = useRef<HTMLInputElement>(null);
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
				? "Enter a short name."
				: !parsed.ok
					? `Fix the ${bodyLabel.toLowerCase()} first.`
					: null;
	const edited = () => {
		if (!busy) mutation.reset();
	};
	const send = async () => {
		if (pendingFormKey.current === formKey || missing || !parsed.ok) return;
		pendingFormKey.current = formKey;
		try {
			await mutation.mutateAsync({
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
		} catch {
			// The mutation displays the error in this form.
		} finally {
			if (pendingFormKey.current === formKey) pendingFormKey.current = null;
		}
	};

	const title = current
		? `Publish version ${formatCount(current.version + 1)}`
		: `New ${noun}`;
	const action = current ? "Publish" : "Create";

	return (
		<DialogContent size="base" showCloseButton={!busy} initialFocus={nameInput}>
			<DialogHeader>
				<DialogTitle>{title}</DialogTitle>
				<DialogDescription>
					{current
						? `Change what should be different. Earlier versions stay as they are, and each tedi keeps the version it uses until someone chooses another one for it. If someone else publishes a version first, Tedix refuses this one so nothing is overwritten.`
						: `Enter a name and write the ${bodyLabel.toLowerCase()} as JSON. Tedix suggests a short name, which you can change.`}
				</DialogDescription>
			</DialogHeader>
			<form
				id={formId}
				className="grid gap-3"
				onSubmit={(event) => {
					event.preventDefault();
					void send();
				}}
			>
				<Input
					label="Name"
					ref={nameInput}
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
						label="Short name"
						placeholder="team-defaults"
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
	);
}

/**
 * Opens the shared form. Without `current` it creates a new row; with it, it
 * publishes a new version of that row.
 */
export function DefinitionRevisionDialog({
	open,
	...props
}: DefinitionRevisionFormProps & { open: boolean }) {
	const pendingFormKey = useRef<number | null>(null);
	const [opening, setOpening] = useState({ open, formKey: 0 });
	// Reset on the next opening; the outgoing form stays intact during the exit.
	if (open !== opening.open) {
		setOpening({ open, formKey: opening.formKey + Number(open) });
	}
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!next && pendingFormKey.current !== opening.formKey) {
					props.onClose();
				}
			}}
		>
			<DefinitionRevisionForm
				key={opening.formKey}
				formKey={opening.formKey}
				pendingFormKey={pendingFormKey}
				{...props}
			/>
		</Dialog>
	);
}
