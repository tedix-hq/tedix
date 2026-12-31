import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { opaqueKey } from "@tedix/api-contract/utils/person-key";
import { coreDb, coreQueryDb } from "@tedix/db/core-store/scope";
import { hasOsShareLinkToOutput } from "@tedix/db/queries/os-shares";
import { listTediDisplayNamesByIds } from "@tedix/db/queries/tedi-roster";
import type { OutputDetail } from "./data-port";
import type { TenantDataPort } from "./data-port-tenant";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import { contentDiff } from "./staged-change-review";
import type {
	DecidedInDocument,
	StagedOutputState,
	StagedRow,
} from "./staged-change-store";

type DocumentContent = Extract<OsOutputContent, { kind: "document" }>;
type Files = Pick<TenantDataPort, "getOutput" | "reviseOutput">;

// The document's schema is large, and most turns never change a document.
const model = () => import("@tedix/document-model/saved");

/** Who a staged change is on the suggestions it consists of. */
export const suggestionKey = (approvalId: string) =>
	opaqueKey(`staged-change:${approvalId}`);

export const suggestedBy = (row: StagedRow | undefined): string | undefined =>
	row?.kind === "output" && !row.creates
		? (JSON.parse(row.state) as StagedOutputState).suggestedBy
		: undefined;

/** The file as the chat that suggested changes in it reads it: with them. */
export async function withOwnSuggestions(
	output: OutputDetail,
	by: string,
): Promise<OutputDetail> {
	if (output.content?.kind !== "document") return output;
	const { textAsSuggestedBy } = await model();
	return { ...output, content: textAsSuggestedBy(output.content, by) };
}

/** The card's preview: only what is still open, in the words there now. */
export async function openPreview(content: DocumentContent, by: string) {
	const { textAsSuggestedBy } = await model();
	return contentDiff(content, textAsSuggestedBy(content, by));
}

/** What became of the suggestions people decided in the document. */
export function decidedWords(decided: DecidedInDocument | undefined): string {
	const { accepted = [], refused = [], unclear } = decided ?? {};
	const listed = (label: string, items: string[]) =>
		items.length
			? `${label}: ${items.slice(0, 6).join("; ")}${items.length > 6 ? ` and ${items.length - 6} more` : ""}.`
			: null;
	return [
		listed("Accepted", accepted),
		listed("Refused", refused),
		unclear ? "The document shows what became of the rest." : null,
	]
		.filter(Boolean)
		.join(" ");
}

/**
 * Writes the text an agent wants into the document as suggestions, in place of
 * those this change consisted of before. The document's text stays as it is.
 * Null when suggestions cannot say the change; nothing is written then.
 */
export async function suggestInDocument(
	files: Files,
	change: {
		outputId: string;
		expectedRevision: number;
		wanted: OsOutputContent | null | undefined;
		by: string;
		name: string;
		actorId: string;
	},
): Promise<OutputDetail | null> {
	const { outputId, expectedRevision, wanted, by, name, actorId } = change;
	const current = await files.getOutput(outputId);
	if (
		wanted?.kind !== "document" ||
		current?.content?.kind !== "document" ||
		current.revision !== expectedRevision ||
		// An uploaded file is shown as it is; it has no text to suggest in.
		current.content.file
	)
		return null;
	// A rewrite of settings beside the text is not a change of the text.
	const rest = ({
		richText: _richText,
		blocks: _blocks,
		suggested: _suggested,
		...settings
	}: DocumentContent) => JSON.stringify(settings);
	if (rest(current.content) !== rest(wanted)) return null;
	const { withTextSuggested } = await model();
	const content = withTextSuggested(current.content, wanted, {
		by,
		name,
		at: new Date().toISOString(),
	});
	return (
		content &&
		files.reviseOutput({ outputId, content, expectedRevision, actorId })
	);
}

/** The file with every suggestion of a staged change accepted or refused. */
export async function decidedDocument(
	files: Pick<TenantDataPort, "getOutput">,
	outputId: string,
	by: string,
	accept: boolean,
): Promise<{
	output: OutputDetail | null;
	/** Null when none of them is open any more. */
	content: DocumentContent | null;
}> {
	const output = await files.getOutput(outputId).catch(() => null);
	if (output?.content?.kind !== "document") return { output, content: null };
	const { withThoseDecided } = await model();
	return { output, content: withThoseDecided(output.content, by, accept) };
}

/** Takes the suggestions of a staged change out of the document again. */
export async function takeBackSuggestions(
	files: Files,
	change: { outputId: string; by: string; actorId: string },
): Promise<OutputDetail | null> {
	const { outputId, by, actorId } = change;
	for (let tries = 0; ; tries++) {
		const { output, content } = await decidedDocument(
			files,
			outputId,
			by,
			false,
		);
		if (!output || !content) return output;
		try {
			return await files.reviseOutput({
				outputId,
				content,
				expectedRevision: output.revision,
				actorId,
			});
		} catch (error) {
			// Someone typing in the document saved first.
			if (tries === 2) throw error;
		}
	}
}

/**
 * Whether a file can be opened by someone who cannot read the chat. They must
 * not see what an agent wrote before the person who asked for it did.
 */
export const openedByOthers = (
	env: WorkspaceEnv,
	scope: WorkspaceScope,
	outputId: string,
): Promise<boolean> =>
	hasOsShareLinkToOutput(coreQueryDb(env), { ...scope, outputId });

/** The name people see on what an agent suggests. */
export async function suggesterName(
	env: WorkspaceEnv,
	organizationId: string,
	tediId: string | null | undefined,
): Promise<string> {
	const [tedi] = tediId
		? await listTediDisplayNamesByIds(coreDb(env), {
				organizationId,
				ids: [tediId],
			}).catch(() => [])
		: [];
	return (
		tedi?.displayName ?? tedi?.name ?? (tediId ? "Tedi" : "Workspace agent")
	);
}
