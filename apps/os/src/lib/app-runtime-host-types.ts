import type { AppRuntimeRole } from "@tedix/api-contract/schemas/os-app-runtime";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import type {
	OsOutputContent,
	OsOutputContentInput,
	OsOutputExportFormat,
} from "@tedix/api-contract/schemas/os-output-content";
import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { PresentationAppearance } from "@tedix/api-contract/utils/presentation-style";
import type { OsOutputContentPatch } from "@tedix/api-contract/schemas/os-output-patch";
import type { OsPresentationDeck } from "@tedix/api-contract/schemas/os-output-presentation";
import type { CreateWorkInteractionInputSchema } from "@tedix/api-contract/schemas/work-interactions";
import type { CreateWorkItemInput } from "@tedix/api-contract/schemas/work-item-input";
import type { output } from "zod";
import type { LinkedTaskEdit } from "./app-runtime-document-tasks";
import type { Objective } from "@tedix/api-contract/contracts/tedi-objectives";
import type { GoalMetricChange } from "@tedix/api-contract/schemas/goal-metric";

type CheckInGoal = Pick<Objective, "id" | "title" | "metric">;

export interface AppRuntimeContext {
	workspaceId: string;
	gadget: { id: string; name: string; revision: number };
	role: AppRuntimeRole;
	/** The organization's name, logo link and theme, so slides look as they do elsewhere. */
	appearance?: PresentationAppearance;
	/** `config.settings` from the manifest: the tenant's data, never code. */
	settings: Record<string, JsonValue>;
	/** Opaque visitor-supplied input from an opted-in app share link. */
	shareInput?: string;
	/** Slots the app may read or write, with the operations each allows. */
	grants: ReadonlyArray<{ slot: string; operations: readonly string[] }>;
	/** Tedix capabilities the manifest declares, such as `agent.ask`. */
	capabilities?: readonly string[];
}

export type AppRuntimeDraft = {
	revision: number;
	content: OsOutputContent;
	/** Edits the workspace's room has not confirmed, as the editor wrote them. */
	unsent?: Record<string, unknown>;
	/** The saves the editor had no answer to when this was kept. */
	sent?: Record<string, unknown>;
	/** Who is suggesting these changes, when they may do no more than that. */
	suggesting?: Record<string, unknown>;
};

export interface AppRuntimeHostDeps {
	context: AppRuntimeContext;
	/** Save the selected photo as a new file in this workspace. */
	uploadWorkspacePhoto?: (file: File) => Promise<string>;
	/** The API checks platform authority on every read, using the viewer's session. */
	readPlatformCostMargin?: (input: {
		from: string;
		to: string;
	}) => Promise<unknown>;
	goalCheckIn?: {
		list: (offset: number) => Promise<{
			goals: CheckInGoal[];
			previousOffset: number | null;
			nextOffset: number | null;
		}>;
		save?: (id: string, change: GoalMetricChange) => Promise<CheckInGoal>;
	};
	resources: readonly OsWorkspaceResource[];
	/**
	 * The workspace's resource rows read again, for a slot the rows above do
	 * not name yet: a file connected after they were loaded, such as one an
	 * app was approved to read moments ago.
	 */
	refreshResources?: () => Promise<readonly OsWorkspaceResource[]>;
	readOutput: (outputId: string) => Promise<OsOutputContent>;
	workspaceBrand?: {
		list: () => Promise<Array<{ id: string; title: string }>>;
		save: (title: string, deck: OsPresentationDeck) => Promise<{ id: string }>;
	};
	workspaceLooks?: {
		list: () => Promise<Array<{ id: string; title: string }>>;
		/** Keep a copy of the saved document as a look or a template. */
		save: (input: {
			outputId: string;
			title: string;
			savedAs: "look" | "template";
		}) => Promise<{ id: string }>;
	};
	/**
	 * Read a granted slot where the host cannot see the workspace's resource
	 * rows (a share-link guest): the server resolves the slot itself.
	 */
	readSlot?: (slot: string) => Promise<OsOutputContent>;
	/**
	 * True where the host cannot see the workspace's resource rows (a
	 * share-link visitor). The callbacks below then get the slot with an empty
	 * `outputId`, and the server finds the file and checks the visitor itself.
	 */
	serverResolvesSlots?: boolean;
	/**
	 * The bound Output with its current revision, or with the numbered one an
	 * editor made unsaved changes against.
	 */
	readOutputRevision?: (
		outputId: string,
		revision?: number,
		slot?: string,
		fresh?: boolean,
	) => Promise<{ output: unknown; revision: unknown }>;
	/**
	 * Save only the changed parts of the bound Output, as a patch against the
	 * revision they were made from. Resolves to the new revision and what the
	 * stored content has beyond what was sent.
	 */
	patchOutput?: (input: {
		workspaceId: string;
		outputId: string;
		slot: string;
		baseRevision: number;
		patch: OsOutputContentPatch;
		/** Someone asked for this save; otherwise the app saved by itself. */
		explicit: boolean;
		/** The live room state this content is; such a save is never merged. */
		liveSeq?: number;
		/** Only what this person suggests changed; they need not be an editor. */
		suggesting?: boolean;
	}) => Promise<unknown>;
	/**
	 * Live editing of the bound Output through the workspace room: join,
	 * send block ops, report a save, or leave. Absent or failing when the
	 * room is not connected; the editor then saves as usual.
	 */
	liveOutput?: (input: {
		outputId: string;
		action: "join" | "steps" | "saved" | "stamp" | "leave" | "place";
		args: Record<string, unknown>;
	}) => Promise<unknown>;
	/** What changed in the bound Output since a revision the app holds. */
	readOutputChanges?: (input: {
		workspaceId: string;
		outputId: string;
		slot: string;
		sinceRevision: number;
	}) => Promise<unknown>;
	callServer?: (method: string, args: JsonValue[]) => Promise<JsonValue>;
	readActivePeople?: () => Promise<
		{ value: string; label: string; signInId?: string }[]
	>;
	documentTasks?: {
		list: (sourceDocumentId: string) => Promise<{
			sourceUrl: string;
			tasks: { key: string; title: string; url: string }[];
		}>;
		create: (
			input: Partial<CreateWorkItemInput> & { title: string },
		) => Promise<{ id: string }>;
		readLinked: (
			sourceDocumentId: string,
			id?: string,
		) => Promise<
			{
				id: string;
				version: number;
				title: string;
				description: string | null;
			}[]
		>;
		updateLinked: (input: LinkedTaskEdit) => Promise<void>;
	};
	readReplyLink?: () => Promise<string | null>;
	coverageHandoff?: {
		options: () => Promise<unknown>;
		send: (
			input: output<typeof CreateWorkInteractionInputSchema>,
		) => Promise<{ id: string }>;
	};
	saveReviewFile?: (input: {
		title: string;
		content: Extract<OsOutputContentInput, { kind: "document" | "sheet" }>;
		idempotencyKey: string;
	}) => Promise<{ id: string; revisionId: string }>;
	findReviewRequest?: (input: {
		projectId: string;
		recipientId: string;
		sources: { id: string; revisionId: string }[];
	}) => Promise<string | undefined>;
	operations?: OsGadgetManifest["operations"];
	/** Something was written; `patchedOutputId` names a file saved by patch. */
	onWrite?: (patchedOutputId?: string) => void;
	appRevisionId?: string;
	drafts?: Map<string, AppRuntimeDraft> & {
		/** Brings back edits kept from before a quit or an update. */
		recover?: (key: string) => Promise<void>;
	};
	replaceOutput?: (input: {
		workspaceId: string;
		outputId: string;
		content: OsOutputContent;
		expectedRevision: number;
		expectedRevisionId?: string;
	}) => Promise<unknown>;
	exportOutput?: (input: {
		workspaceId: string;
		outputId: string;
		format: OsOutputExportFormat;
		expectedRevision: number;
		sheetId?: string;
		revisionHeader?: boolean;
		includeComments?: boolean;
		includeSuggestions?: boolean;
		downloadName?: string;
		linkedSheetView?: import("@tedix/api-contract/schemas/os-output-presentation").OsSlideSheetView;
	}) => Promise<{
		filename: string;
		revision: number;
		format: OsOutputExportFormat;
		commentCounts?: import("@tedix/api-contract/schemas/os-output-comments").WordExportCommentCounts;
	}>;
	/**
	 * One image of the bound Output as a data URL: an image stored with the
	 * file (`tedix-asset:` reference) or a link its saved revision uses. The
	 * app has no network, so the server reads it. Supply a cached reader: an
	 * app asks once per place it shows the image.
	 */
	readOutputImage?: (input: {
		workspaceId: string;
		outputId: string;
		slot: string;
		url: string;
	}) => Promise<string>;
	/**
	 * Store one image with the bound Output and return its `tedix-asset:`
	 * reference, so the app's edits and saves carry the reference only.
	 */
	uploadOutputImage?: (input: {
		workspaceId: string;
		outputId: string;
		dataUrl: string;
	}) => Promise<string>;
	/**
	 * Send a message to the workspace agent as the signed-in person, shown in
	 * the workspace chat as theirs. Resolves to the turn id, or null when no
	 * chat can send it. Only a signed-in member's page supplies it.
	 */
	askAgent?: (input: {
		text: string;
		conversation: "new" | "current";
	}) => Promise<string | null>;
	/** How a turn this app asked for is going, or null when it is not one. */
	agentStatus?: (turnId: string) => {
		status: "running" | "waiting" | "done" | "error";
		text: string;
	} | null;
}
