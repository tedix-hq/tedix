import { useInfiniteQuery, useMutation } from "@tanstack/react-query";
import type { DocumentContent } from "@tedix/api-contract/schemas/os-output-content";
import { officeFileFormat } from "@tedix/api-contract/utils/office-file-format";
import { readOfficeFile } from "@tedix/api-contract/utils/office-file-read";
import { wordCopyContent } from "@tedix/document-model/office-file-copy";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { KumoSelect } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { DocumentComparison } from "@/components/output-version-changes";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime } from "@/lib/time";

type DocumentChoice = { id: string; title: string; folderPath?: string | null };
type VersionChoice = { outputId: string; revisionId: string };

const documentName = (document: DocumentChoice) =>
	document.folderPath
		? `${document.folderPath} / ${document.title}`
		: document.title;

function DocumentSourcePicker({
	label,
	documents,
	outputId,
	revisionId,
	onDocument,
	onVersion,
}: {
	label: string;
	documents: DocumentChoice[];
	outputId: string;
	revisionId: string | null;
	onDocument: (id: string) => void;
	onVersion: (id: string) => void;
}) {
	const history = useInfiniteQuery(
		osQuery.osWorkspaces.outputs.history.infiniteOptions({
			input: (beforeRevision: number | undefined) => ({
				outputId,
				beforeRevision,
			}),
			initialPageParam: undefined,
			getNextPageParam: (page) => page.nextBeforeRevision ?? undefined,
		}),
	);
	const versions = history.data?.pages.flatMap((page) => page.revisions) ?? [];
	return (
		<fieldset className="grid min-w-0 content-start gap-2">
			<legend className="mb-1 type-tedix-label font-semibold">{label}</legend>
			<KumoSelect<string>
				aria-label={`${label} document`}
				value={outputId}
				items={documents.map((document) => ({
					value: document.id,
					label: documentName(document),
				}))}
				onValueChange={(id) => id && onDocument(id)}
			/>
			{history.isError ? (
				<LoadError
					title="Could not load versions for this document"
					onRetry={() => history.refetch()}
					retrying={history.isFetching}
				/>
			) : (
				<KumoSelect<string>
					aria-label={`${label} version`}
					value={revisionId}
					placeholder={
						history.isPending ? "Loading versions…" : "Choose a version"
					}
					disabled={!versions.length}
					items={versions.map((version) => ({
						value: version.id,
						label: `${version.versionName ?? `Version ${version.revision}`} · ${absoluteTime(version.createdAt)}`,
					}))}
					onValueChange={(id) => id && onVersion(id)}
				/>
			)}
			{history.hasNextPage && (
				<Button
					size="sm"
					variant="ghost"
					className="justify-self-start"
					loading={history.isFetchingNextPage}
					onClick={() => void history.fetchNextPage()}
				>
					Show older {label.toLowerCase()} versions
				</Button>
			)}
		</fieldset>
	);
}

async function readDocument(
	source: VersionChoice,
	label: string,
): Promise<DocumentContent> {
	const cannotRead = `The ${label} is unavailable or you no longer have access.`;
	const { revisions } = await osApi.osWorkspaces.outputs
		.history(source)
		.catch(() => {
			throw new Error(cannotRead);
		});
	const content = revisions.find(({ id }) => id === source.revisionId)?.content;
	if (content?.kind !== "document") throw new Error(cannotRead);
	if (!content.file) return content;

	// The extract stored on a file revision is only a preview. Read the pinned
	// upload itself, through its own workspace and file access checks.
	const { workspaceId, resourceId } = content.file;
	const file = await osApi.osWorkspaces.resources
		.getFile({ workspaceId, resourceId })
		.catch(() => {
			throw new Error(cannotRead);
		});
	if (officeFileFormat(file.filename, file.mimeType) !== "docx")
		throw new Error(
			`Choose a Word upload or a saved Tedix document for the ${label}.`,
		);
	if (file.size > 20 * 1024 * 1024)
		throw new Error(`The ${label} is too large to compare.`);
	const response = await fetch(file.url);
	if (!response.ok) throw new Error(cannotRead);
	const parsed = await readOfficeFile(
		new Uint8Array(await response.arrayBuffer()),
		"docx",
		{
			includeWordFormatting: true,
			reviewWordChanges: true,
		},
	).catch(() => {
		throw new Error(`The ${label} could not be read as a Word document.`);
	});
	if (parsed.kind !== "document" || parsed.wordRevisions === "requiresWord")
		throw new Error(`Word is needed to read all changes in the ${label}.`);
	if (parsed.truncated)
		throw new Error(`The ${label} is too large to compare.`);
	return wordCopyContent(parsed, parsed.blocks);
}

/** Read two immutable versions and show their differences without saving a file. */
export default function OutputDocumentComparison({
	outputId,
	title,
	onBack,
}: {
	outputId: string;
	title: string;
	onBack: () => void;
}) {
	const documents = useInfiniteQuery(
		osQuery.osWorkspaces.outputs.list.infiniteOptions({
			input: (offset: number) => ({
				offset,
				kind: "document",
				status: "active",
				limit: 50,
			}),
			initialPageParam: 0,
			getNextPageParam: (page) => page.nextOffset ?? undefined,
		}),
	);
	const choices = [
		{ id: outputId, title },
		...(documents.data?.pages.flatMap(({ items }) => items) ?? []).filter(
			(item) => item.id !== outputId,
		),
	];
	const [original, setOriginal] = useState({
		outputId,
		revisionId: null as string | null,
	});
	const [returned, setReturned] = useState(original);
	const comparison = useMutation({
		gcTime: 0,
		mutationFn: async ([before, after]: [VersionChoice, VersionChoice]) => {
			const [original, returned] = await Promise.all([
				readDocument(before, "original"),
				readDocument(after, "returned copy"),
			]);
			return { original, returned };
		},
	});
	const compare = () => {
		if (!original.revisionId || !returned.revisionId) return;
		comparison.mutate([
			{ ...original, revisionId: original.revisionId },
			{ ...returned, revisionId: returned.revisionId },
		]);
	};
	return (
		<>
			<Button
				variant="outline"
				size="sm"
				className="justify-self-start"
				onClick={onBack}
			>
				Back to version history
			</Button>
			<div className="grid min-w-0 gap-4 sm:grid-cols-2">
				<DocumentSourcePicker
					label="Original"
					documents={choices}
					{...original}
					onDocument={(id) => {
						comparison.reset();
						setOriginal({ outputId: id, revisionId: null });
					}}
					onVersion={(id) => {
						comparison.reset();
						setOriginal({ ...original, revisionId: id });
					}}
				/>
				<DocumentSourcePicker
					label="Returned copy"
					documents={choices}
					{...returned}
					onDocument={(id) => {
						comparison.reset();
						setReturned({ outputId: id, revisionId: null });
					}}
					onVersion={(id) => {
						comparison.reset();
						setReturned({ ...returned, revisionId: id });
					}}
				/>
			</div>
			{documents.isError && (
				<LoadError
					title="Could not load other documents"
					onRetry={() => documents.refetch()}
					retrying={documents.isFetching}
				/>
			)}
			<div className="flex flex-wrap items-center gap-2">
				<Button
					disabled={
						comparison.isPending ||
						!original.revisionId ||
						!returned.revisionId ||
						original.revisionId === returned.revisionId
					}
					loading={comparison.isPending}
					onClick={compare}
				>
					Compare selected versions
				</Button>
				{documents.hasNextPage && (
					<Button
						variant="ghost"
						loading={documents.isFetchingNextPage}
						onClick={() => void documents.fetchNextPage()}
					>
						Show more documents
					</Button>
				)}
			</div>
			{comparison.error && (
				<LoadError
					title="Could not compare these documents"
					help={comparison.error.message}
				/>
			)}
			{comparison.data && <DocumentComparison {...comparison.data} />}
			{original.revisionId && original.revisionId === returned.revisionId && (
				<Text as="p" role="body" tone="secondary">
					Choose two different versions or documents.
				</Text>
			)}
		</>
	);
}
