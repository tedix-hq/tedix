import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { DocumentContent } from "@tedix/api-contract/schemas/os-output-content";
import { blocksFromRichText } from "@tedix/api-contract/utils/os-document";
import { applyOutputPatch } from "@tedix/api-contract/utils/output-patch";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import VersionChanges, {
	VersionChangeText,
} from "@/components/output-version-changes";
import { ComparisonQuestionForm } from "@/components/comparison-question-form";
import { requestHref } from "@/components/request-rows";
import { osApi } from "@/lib/api";
import { fileActionRefusal } from "@/lib/file-action-refusal";
import { isConflictError } from "@/lib/orpc-error";
import { canEditOutputs } from "@/lib/output-navigation";
import { osQuery } from "@/lib/os-query-options";
import { sheetSourceHref } from "@/lib/sheet-source-link";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import type { DocumentVersionChange } from "@/lib/version-changes";

type Revision = { id: string; revision: number; content: DocumentContent };
type Decision =
	| { kind: "accepted" }
	| { kind: "refused"; reason: string }
	| { kind: "asked"; requestId: string; recipient: string };

type Comparison = {
	base: Revision;
	earlier: Revision;
	parts: DocumentVersionChange[];
};

function decisionNote(
	comparison: Comparison,
	decisions: Record<number, Decision>,
) {
	const decided: string[] = [];
	const outstanding: string[] = [];
	for (const [index] of comparison.parts.entries()) {
		const decision = decisions[index];
		if (!decision) continue;
		const part = `Part ${index + 1}`;
		switch (decision.kind) {
			case "accepted":
				decided.push(`${part}: Accepted`);
				break;
			case "refused":
				decided.push(`${part}: Refused — ${decision.reason}`);
				break;
			case "asked":
				outstanding.push(
					`${part}: Asked ${decision.recipient}; kept current value. ${requestHref(decision.requestId)}`,
				);
				break;
		}
	}
	return [
		`Comparison review: version ${comparison.earlier.revision} against version ${comparison.base.revision}`,
		...decided,
		...(outstanding.length ? ["", "Outstanding at save", ...outstanding] : []),
	].join("\n");
}

/** Decision notes are stored with the saved revision, outside the document body. */
export function ComparisonDecisionNote({
	note,
	outputId,
}: {
	note: string;
	outputId: string;
}) {
	const [header, ...lines] = note.split("\n");
	const versions =
		/^Comparison review: version (\d+) against version (\d+)$/.exec(
			header ?? "",
		);
	if (!versions)
		return <p className="whitespace-pre-wrap wrap-anywhere">{note}</p>;
	const versionLink = (revision: string) => (
		<Link href={sheetSourceHref({ outputId, revision: Number(revision) })}>
			version {revision}
		</Link>
	);
	return (
		<div className="min-w-0 whitespace-pre-wrap wrap-anywhere type-tedix-body">
			<p>
				Comparison review: {versionLink(versions[1]!)} against{" "}
				{versionLink(versions[2]!)}
			</p>
			{lines
				.join("\n")
				.split(/(\/work\/interactions\/[0-9a-f-]{36})(?=\n|$)/gi)
				.map((text, index) =>
					index % 2 ? (
						<Link key={index} href={text}>
							Open question
						</Link>
					) : (
						text
					),
				)}
		</div>
	);
}

export default function DocumentComparisonReview({
	outputId,
	workspaceId,
	base,
	earlier,
	onRestorePart,
}: {
	outputId: string;
	workspaceId: string;
	base: Revision;
	earlier: Revision;
	onRestorePart: (part: DocumentVersionChange) => void;
}) {
	const permissions = useOsOperationalContext().data?.authority.permissions;
	const [review, setReview] = useState<Comparison>();
	return review ? (
		<Review
			comparison={review}
			outputId={outputId}
			workspaceId={workspaceId}
			baseChanged={review.base.id !== base.id}
			onClose={() => setReview(undefined)}
		/>
	) : (
		<VersionChanges
			current={base.content}
			earlier={earlier.content}
			onRestorePart={onRestorePart}
			onReview={
				canEditOutputs(permissions)
					? (parts) => setReview({ base, earlier, parts })
					: undefined
			}
		/>
	);
}

function Review({
	comparison,
	outputId,
	workspaceId,
	baseChanged,
	onClose,
}: {
	comparison: Comparison;
	outputId: string;
	workspaceId: string;
	baseChanged: boolean;
	onClose: () => void;
}) {
	const { base, earlier, parts } = comparison;
	const client = useQueryClient();
	const [decisions, setDecisions] = useState<Record<number, Decision>>({});
	const [editing, setEditing] = useState<{
		index: number;
		kind: "refuse" | "ask";
	}>();
	const [reason, setReason] = useState("");
	const [sending, setSending] = useState(false);
	const note = decisionNote(comparison, decisions);
	const count = Object.keys(decisions).length;
	const outstanding = parts.flatMap((part, index) =>
		decisions[index]?.kind === "asked"
			? [{ index, part, decision: decisions[index] }]
			: [],
	);
	const save = useMutation({
		mutationFn: async () => {
			// Splices are against the pinned base. Applying from end to start
			// keeps an insertion or removal from shifting the next splice.
			const content = parts.reduceRight(
				(body, part, index) =>
					decisions[index]?.kind === "accepted"
						? applyOutputPatch(body, part.patch, {
								documentBlocks: blocksFromRichText,
							})
						: body,
				base.content,
			);
			const result = await osApi.osWorkspaces.outputs.revise({
				outputId,
				expectedWorkspaceId: workspaceId,
				expectedRevisionId: base.id,
				reviewedRevisionId: earlier.id,
				content,
				note,
			});
			if (result.status !== "saved")
				throw new Error("No decision note was saved.");
			return result.revision;
		},
		onSuccess: () => {
			void client.invalidateQueries({
				queryKey: osQuery.osWorkspaces.outputs.key(),
			});
		},
		onError: (error) => {
			if (isConflictError(error))
				void client.invalidateQueries({
					queryKey: osQuery.osWorkspaces.outputs.key(),
				});
		},
	});
	const stale = baseChanged || isConflictError(save.error);
	const locked = save.isPending || sending || stale;
	const record = (index: number, decision: Decision) => {
		setDecisions((current) => ({ ...current, [index]: decision }));
		setEditing(undefined);
	};
	const edit = (index: number, kind: "refuse" | "ask") => {
		const decision = decisions[index];
		setReason(decision?.kind === "refused" ? decision.reason : "");
		setEditing({ index, kind });
	};
	if (save.data) {
		return (
			<section
				aria-label="Saved comparison review"
				className="grid min-w-0 gap-3"
			>
				<Text as="h3" role="section">
					Comparison review saved
				</Text>
				<p role="status">
					Version {save.data.revision} · {count} of {parts.length} changes
					recorded.
				</p>
				<Link
					href={sheetSourceHref({ outputId, revision: save.data.revision })}
				>
					Open clean version
				</Link>
				<ComparisonDecisionNote
					note={save.data.note ?? note}
					outputId={outputId}
				/>
			</section>
		);
	}
	return (
		<section
			aria-label="Review document changes"
			className="grid min-w-0 gap-3"
		>
			<Text as="h3" role="section">
				Review version {earlier.revision} against version {base.revision}
			</Text>
			<Text as="p" role="body">
				Accept to bring text back from version {earlier.revision}. Refused
				changes and changes you ask about keep the text from version{" "}
				{base.revision}.
			</Text>
			<p role="status">
				{count} of {parts.length} changes recorded
			</p>
			<ol
				className="grid min-w-0 list-none divide-y divide-kumo-hairline p-0"
				aria-label="Changes to review"
			>
				{parts.map((part, index) => {
					const decision = decisions[index];
					if (decision?.kind === "asked") return null;
					const active = editing?.index === index ? editing.kind : undefined;
					const number = index + 1;
					return (
						<li
							key={index}
							className="grid min-w-0 gap-2 py-3"
							aria-label={`Part ${number}`}
						>
							<Text as="h4" role="label">
								Part {number}
							</Text>
							<VersionChangeText part={part} />
							{decision?.kind === "accepted" && <p>Accepted</p>}
							{decision?.kind === "refused" && (
								<p className="wrap-anywhere">Refused — {decision.reason}</p>
							)}
							<div className="flex flex-wrap gap-2">
								<Button
									size="sm"
									className="max-sm:min-h-11"
									variant="outline"
									disabled={locked || decision?.kind === "accepted"}
									onClick={() => record(index, { kind: "accepted" })}
								>
									Accept
								</Button>
								<Button
									size="sm"
									className="max-sm:min-h-11"
									variant="outline"
									disabled={locked}
									aria-expanded={active === "refuse"}
									onClick={() => edit(index, "refuse")}
								>
									Refuse
								</Button>
								<Button
									size="sm"
									className="max-sm:min-h-11"
									variant="outline"
									disabled={locked}
									aria-expanded={active === "ask"}
									onClick={() => edit(index, "ask")}
								>
									Ask a teammate
								</Button>
							</div>
							{active === "refuse" && (
								<form
									className="grid min-w-0 gap-2"
									onSubmit={(event) => {
										event.preventDefault();
										if (!locked && reason.trim())
											record(index, { kind: "refused", reason: reason.trim() });
									}}
								>
									<label
										id="comparison-refusal-label"
										htmlFor="comparison-refusal"
									>
										Reason for refusing part {number}
									</label>
									<Input
										id="comparison-refusal"
										aria-labelledby="comparison-refusal-label"
										autoFocus
										required
										maxLength={160}
										value={reason}
										onChange={(event) => setReason(event.target.value)}
									/>
									<Button
										className="w-fit"
										type="submit"
										disabled={locked || !reason.trim()}
									>
										Record refusal
									</Button>
								</form>
							)}
							{active === "ask" && (
								<ComparisonQuestionForm
									outputId={outputId}
									workspaceId={workspaceId}
									base={base.revision}
									earlier={earlier.revision}
									part={number}
									disabled={stale}
									onSending={setSending}
									onSent={(requestId, recipient) =>
										record(index, { kind: "asked", requestId, recipient })
									}
								/>
							)}
						</li>
					);
				})}
			</ol>
			{outstanding.length > 0 && (
				<section
					aria-label="Outstanding questions"
					className="grid min-w-0 gap-2 border-t border-kumo-line pt-3"
				>
					<Text as="h4" role="section">
						Outstanding questions
					</Text>
					<ul className="grid min-w-0 list-none gap-3 p-0">
						{outstanding.map(({ index, part, decision }) => (
							<li key={index} className="grid min-w-0 gap-1">
								<Link href={requestHref(decision.requestId)}>
									Part {index + 1}: Question for {decision.recipient}
								</Link>
								<p>Kept from version {base.revision}:</p>
								<p className="whitespace-pre-wrap wrap-anywhere">
									{part.current.join("\n") || "Nothing was added."}
								</p>
							</li>
						))}
					</ul>
				</section>
			)}
			{stale && (
				<p role="alert">
					This file changed during review. Return to the comparison to review
					the latest version before saving.
				</p>
			)}
			{save.isError && !stale && (
				<p role="alert">{fileActionRefusal(save.error, "save this review")}</p>
			)}
			{note.length > 2000 && (
				<p role="alert">
					The decision list is too long. Shorten your refusal reasons before
					saving.
				</p>
			)}
			<div className="flex flex-wrap gap-2">
				<Button
					disabled={
						locked || count !== parts.length || !!editing || note.length > 2000
					}
					onClick={() => save.mutate()}
				>
					Save reviewed version
				</Button>
				{editing && (
					<Button
						variant="outline"
						disabled={sending}
						onClick={() => setEditing(undefined)}
					>
						Close part form
					</Button>
				)}
				<Button
					variant="outline"
					disabled={save.isPending || sending}
					onClick={onClose}
				>
					Back to comparison
				</Button>
			</div>
		</section>
	);
}
