import { CallNotApplied } from "../call-failure";
import type {
	DiscardAppDraft,
	PublishAppDraft,
} from "@tedix/api-contract/schemas/workspace-app-draft";
import type {
	ListAppOperations,
	RunAppOperation,
} from "@tedix/api-contract/schemas/workspace-app-operation";
import type {
	AllowAppReadInput,
	RegisterAppScheduleInput,
} from "@tedix/api-contract/schemas/os-app-runtime";
import { wrapBinding } from "@tedix/agent-governance/wrap-binding";
import type { AppChangeOperations } from "../app-change-operations";
import type { BindingDeps } from "../bindings";
import type { CreateAppInput } from "../data-port";
import { fileActionWrite } from "../file-actions";
import { FILE_TEXT_PART_CHARS, matchChars, matchExcerpt } from "../file-text";
import { findToolImages } from "../tool-images";
import { bindingCommon, fileActionFor } from "./common";

export function buildAppsBinding(deps: BindingDeps) {
	const common = bindingCommon(deps);
	const data = deps.data;
	const fileAction = fileActionFor(deps);

	// App creation and file read grants are bounded workspace changes. Validate
	// the app and file access before asking for approval or applying the change.
	const appCreateGate = wrapBinding(
		{
			create: (input: CreateAppInput) =>
				data.createApp({ ...input, actorId: deps.actor.id }),
			allowRead: (input: AllowAppReadInput) =>
				data.allowAppRead({ ...input, actorId: deps.actor.id }),
		},
		{
			...common,
			resource: "app",
			methods: {
				create: { riskTier: "bounded_write", blastRadius: "single_resource" },
				allowRead: {
					riskTier: "bounded_write",
					blastRadius: "single_resource",
				},
			},
		},
	);
	// An app step's effect is known only once its declaration is read, so a
	// step that only reads runs, and any other follows the approval mode.
	// Pictures a step returns are shown under the answer; the model still gets the result.
	const runAppStep = async (input: RunAppOperation) => {
		const run = await data.runAppOperation(input);
		const images = findToolImages(run?.result);
		if (images.length) deps.showToolImages?.(images);
		return run;
	};
	const appStepGate = wrapBinding(
		{
			read: runAppStep,
			write: runAppStep,
		},
		{
			...common,
			resource: "app_operation",
			methods: {
				read: { riskTier: "read", blastRadius: "none" },
				write: { riskTier: "bounded_write", blastRadius: "single_resource" },
			},
		},
	);
	const apps = {
		rename: fileAction("apps", "rename"),
		archive: fileAction("apps", "archive"),
		restore: fileAction("apps", "restore"),
		list: (options?: { status?: "active" | "archived" }) =>
			data.listApps(options),
		operations: (input: ListAppOperations) => data.listAppOperations(input),
		run: async (input: RunAppOperation) => {
			const { operations } = await data.listAppOperations({
				appId: input?.appId,
			});
			const step = operations.find((item) => item.name === input?.name);
			if (!step)
				throw new CallNotApplied(
					"This app has no such step. Call apps.operations({ appId }) for its steps.",
				);
			return step.effect === "read"
				? appStepGate.read(input)
				: appStepGate.write(input);
		},
		create: async (input: CreateAppInput) => {
			await data.checkNewApp(input);
			return appCreateGate.create(input);
		},
		allowRead: async (input: AllowAppReadInput) => {
			if (!(await data.readableFileTitles(input?.reads)).length)
				throw new CallNotApplied("Name the files in reads: { name: outputId }");
			return appCreateGate.allowRead(input);
		},
		registerSchedule: async (input: RegisterAppScheduleInput) => {
			const run = await data.registerAppSchedule({
				...input,
				actorId: deps.actor.id,
			});
			deps.scheduleRegistered?.(run);
			return {
				...run,
				enabled: false,
				message: "The schedule is off until a person turns it on.",
			};
		},
		access: (input: { appId: string }) => data.getAppAccess(input),
		getCode: (input: { appId: string; revisionId?: string }) =>
			data.getAppCode(input),
		versions: (input: { appId: string }) => data.listAppVersions(input),
		readFile: async (input: { appId: string; path: string }) => {
			const app = await data.getAppCode({ appId: input.appId });
			if (!Object.hasOwn(app.files, input.path))
				throw new CallNotApplied("App file not found");
			return {
				appId: app.id,
				path: input.path,
				revisionId: app.revisionId,
				proposalId: app.proposalId,
				sequence: app.sequence,
				otherDraftCount: app.otherDraftCount,
				content: app.files[input.path],
			};
		},
		grep: async (input: { appId: string; query: string; offset?: number }) => {
			if (typeof input.query !== "string" || !input.query)
				throw new CallNotApplied("A search needs text");
			const offset = input.offset ?? 0;
			if (!Number.isSafeInteger(offset) || offset < 0)
				throw new CallNotApplied("offset must be a nonnegative whole number");
			const app = await data.getAppCode({ appId: input.appId });
			const matches: Array<{ path: string; line: number; text: string }> = [];
			const page = {
				revisionId: app.revisionId,
				otherDraftCount: app.otherDraftCount,
				matches,
			};
			let remaining = FILE_TEXT_PART_CHARS;
			let seen = 0;
			for (const [path, text] of Object.entries(app.files)) {
				for (const [line, value] of text.split("\n").entries()) {
					const at = value.indexOf(input.query);
					if (at < 0) continue;
					if (seen++ < offset) continue;
					const match = {
						path,
						line: line + 1,
						text: matchExcerpt(value, at, input.query.length, 2000),
					};
					remaining -= matchChars(match);
					if (remaining < 0 || matches.length === 200)
						return {
							...page,
							truncated: true,
							nextOffset: offset + matches.length,
						};
					matches.push(match);
				}
			}
			return { ...page, truncated: false, nextOffset: null };
		},
		publishDraft: (input: PublishAppDraft) => data.publishAppDraft(input),
		discardDraft: (input: DiscardAppDraft) => data.discardAppDraft(input),
		waitingChanges: (input?: { appId?: string }) =>
			data.listWaitingAppChanges(input ?? {}),
		takeOver: (input: {
			appId: string;
			proposalId: string;
			expectedSequence: number;
		}) => data.takeOverAppChange(input),
		editFile: (input: {
			appId: string;
			path: string;
			expectedRevisionId: string;
			proposalId?: string;
			expectedSequence?: number;
			before: string;
			after: string;
			operations?: AppChangeOperations;
		}) =>
			data.editAppFiles({
				appId: input.appId,
				expectedRevisionId: input.expectedRevisionId,
				proposalId: input.proposalId,
				expectedSequence: input.expectedSequence,
				edits: [{ path: input.path, before: input.before, after: input.after }],
				operations: input.operations,
				actorId: deps.actor.id,
			}),
		writeFile: (input: {
			appId: string;
			path: string;
			expectedRevisionId: string;
			proposalId?: string;
			expectedSequence?: number;
			content: string;
			operations?: AppChangeOperations;
		}) =>
			data.editAppFiles({
				appId: input.appId,
				expectedRevisionId: input.expectedRevisionId,
				proposalId: input.proposalId,
				expectedSequence: input.expectedSequence,
				edits: [{ path: input.path, after: input.content }],
				operations: input.operations,
				actorId: deps.actor.id,
			}),
		restoreVersion: (input: {
			appId: string;
			revisionId: string;
			expectedRevisionId: string;
			proposalId?: string;
			expectedSequence?: number;
		}) =>
			data.editAppFiles({
				appId: input.appId,
				expectedRevisionId: input.expectedRevisionId,
				proposalId: input.proposalId,
				expectedSequence: input.expectedSequence,
				edits: [],
				restoreRevisionId: input.revisionId,
				actorId: deps.actor.id,
			}),
	};

	return wrapBinding(apps, {
		...common,
		resource: "app",
		methods: {
			rename: fileActionWrite,
			archive: fileActionWrite,
			restore: fileActionWrite,
			registerSchedule: {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			list: { riskTier: "read", blastRadius: "none" },
			operations: { riskTier: "read", blastRadius: "none" },
			// The step lookup; running it is the gate above.
			run: { resource: "app_check", riskTier: "read", blastRadius: "none" },
			access: { riskTier: "read", blastRadius: "none" },
			getCode: { riskTier: "read", blastRadius: "none" },
			versions: { riskTier: "read", blastRadius: "none" },
			readFile: { riskTier: "read", blastRadius: "none" },
			grep: { riskTier: "read", blastRadius: "none" },
			waitingChanges: { riskTier: "read", blastRadius: "none" },
			// The name and source check; the save itself is the gate above.
			create: {
				resource: "app_check",
				riskTier: "read",
				blastRadius: "none",
			},
			allowRead: {
				resource: "app_check",
				riskTier: "read",
				blastRadius: "none",
			},
			publishDraft: {
				resource: "app_draft",
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			// File writes stage; publication has its own approval policy.
			editFile: {
				resource: "app_draft",
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			writeFile: {
				resource: "app_draft",
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			restoreVersion: {
				resource: "app_draft",
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			// Moves a waiting change into this chat's draft; publishing it is decided as usual.
			takeOver: {
				resource: "app_draft",
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			// Only this chat's own unpublished draft, at its person's request.
			discardDraft: {
				resource: "app_draft",
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
		},
	});
}
