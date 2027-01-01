import * as z from "zod";
import { RUNTIME_ENTRY } from "./app-entries";
import { JsonValueSchema } from "./common";
import { ToolJsonSchemaSchema } from "./tools";
import { WorkDueDaysSchema } from "./work-item-list-input";
import { nextSkillScheduleFireAt } from "../utils/cron-schedule";
import { stableStringify } from "../utils/stable-json";

/**
 * A workspace app that runs its own code. The manifest entry
 * `tedix:runtime/v1` says "this gadget is a program": a `server.js` that runs
 * as an isolated server-side instance with its own storage, and a `client.js`
 * that renders inside the OS sandbox. The files are stored per gadget revision
 * in `os_gadget_code`, never in the manifest. Every tenant choice (which sheet,
 * which columns, who reviews) is data in the manifest's `config` or in
 * `resourceGrants`; the code is the same for every tenant.
 */
export const APP_RUNTIME_ENTRY = RUNTIME_ENTRY;

/** Self-reported attribution, never a verified member identity. */
export const AppRuntimeGuestNameSchema = z
	.string()
	.trim()
	.min(1)
	.max(80)
	.refine(
		(name) => !/[\p{Cc}\p{Cf}]/u.test(name),
		"Use a name without control characters",
	);

export const APP_RUNTIME_SERVER_MODULE = "server.js";
export const APP_RUNTIME_SERVER_TS_MODULE = "server.ts";
export const APP_RUNTIME_CLIENT_MODULE = "client.js";
export const APP_RUNTIME_CLIENT_TS_MODULE = "client.ts";
export const APP_RUNTIME_CLIENT_TSX_MODULE = "client.tsx";
/** A runtime app needs one file from each list. */
export const APP_RUNTIME_SERVER_ENTRIES = [
	APP_RUNTIME_SERVER_MODULE,
	APP_RUNTIME_SERVER_TS_MODULE,
] as const;
export const APP_RUNTIME_CLIENT_ENTRIES = [
	APP_RUNTIME_CLIENT_MODULE,
	APP_RUNTIME_CLIENT_TS_MODULE,
	APP_RUNTIME_CLIENT_TSX_MODULE,
] as const;
/**
 * Upper bound for all files of one revision together, as UTF-8 bytes of the
 * JSON text that stores them. The files are kept as one database value, and
 * the database holds at most 2,000,000 bytes per value; a draft keeps the
 * same files inside a slightly larger value, so this leaves it room. There is
 * no separate limit on the number of files or on one file.
 */
export const APP_RUNTIME_MAX_FILES_BYTES = 1_800_000;

/** The size of a set of files as it is stored: UTF-8 bytes of its JSON text. */
export function appRuntimeFilesBytes(files: Record<string, string>): number {
	return new TextEncoder().encode(JSON.stringify(files)).length;
}

const appRuntimeFilePath = z
	.string()
	.regex(
		/^(README\.md|[a-z0-9][a-z0-9._-]{0,78}\.(js|ts|tsx|json|txt))$/,
		"file names are README.md or lowercase, one segment, ending in .js, .ts, .tsx, .json or .txt",
	);

/** The source files of one app revision, keyed by file name. */
export const AppRuntimeFilesSchema = z
	.record(appRuntimeFilePath, z.string())
	.refine((files) => APP_RUNTIME_SERVER_ENTRIES.some((name) => name in files), {
		message: `${APP_RUNTIME_SERVER_MODULE} (or ${APP_RUNTIME_SERVER_TS_MODULE}) is required`,
	})
	.refine((files) => APP_RUNTIME_CLIENT_ENTRIES.some((name) => name in files), {
		message: `${APP_RUNTIME_CLIENT_MODULE} (or ${APP_RUNTIME_CLIENT_TSX_MODULE} / ${APP_RUNTIME_CLIENT_TS_MODULE}) is required`,
	})
	.refine(
		(files) => appRuntimeFilesBytes(files) <= APP_RUNTIME_MAX_FILES_BYTES,
		{
			message: `all files together must stay under ${APP_RUNTIME_MAX_FILES_BYTES} bytes`,
		},
	);
export type AppRuntimeFiles = z.infer<typeof AppRuntimeFilesSchema>;

export const APP_SOURCE_VALIDATION_VERSION = 1;
export const APP_SOURCE_VALIDATION_VERSION_HEADER =
	"X-Tedix-App-Source-Validation";

export const AppRuntimeMethodSchema = z
	.string()
	.regex(/^[a-zA-Z][a-zA-Z0-9]{0,79}$/)
	.refine(
		(name) =>
			![
				"constructor",
				"alarm",
				"webSocketMessage",
				"webSocketClose",
				"webSocketError",
			].includes(name),
		"App lifecycle methods are private",
	);
export const AppRuntimeArgumentsSchema = z
	.array(JsonValueSchema)
	.max(50)
	.refine(
		(args) => new TextEncoder().encode(JSON.stringify(args)).length <= 65536,
		"App arguments exceed 64 KiB",
	);
/** Public app methods take one named-parameter object, passed as args[0]. */
export const AppRuntimePublicOperationSchema = z.strictObject({
	name: AppRuntimeMethodSchema,
	description: z.string().trim().min(1).max(1000),
	input: ToolJsonSchemaSchema.extend({ type: z.literal("object") }).superRefine(
		(schema, ctx) => {
			if (JSON.stringify(schema).length > 16000) {
				ctx.addIssue({
					code: "custom",
					message: "Operation input schema exceeds 16,000 characters",
				});
				return;
			}
			try {
				z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
			} catch {
				ctx.addIssue({
					code: "custom",
					message: "Operation input must be a supported JSON Schema",
				});
			}
		},
	),
	effect: z
		.enum(["read", "write", "destructive"])
		.describe(
			"Author-declared effect for planning; never grants authority or proves behavior",
		),
	outputSlot: z
		.string()
		.min(1)
		.max(160)
		.optional()
		.describe(
			"Output resource slot read or changed by this operation; must have an Output grant",
		),
});

export const AppRuntimePublicOperationsSchema = z
	.array(AppRuntimePublicOperationSchema)
	.max(50)
	.refine(
		(operations) =>
			new Set(operations.map((operation) => operation.name)).size ===
			operations.length,
		"Operation names must be unique",
	);

/** One app method a trigger calls, with optional leading arguments. */
const appRuntimeTriggerBase = {
	id: z
		.string()
		.regex(/^[a-z][a-z0-9-]{0,39}$/)
		.describe("Stable trigger name; part of the webhook address"),
	method: AppRuntimeMethodSchema,
	args: AppRuntimeArgumentsSchema.optional().describe(
		"Arguments passed before the trigger event; omitted means only the event",
	),
};

/** The Work states a `work` trigger can wait for. */
export const APP_RUNTIME_WORK_TRIGGER_STATES = [
	"stuck",
	"needs_you",
	"landed_unchecked",
] as const;

/**
 * Something that runs an app method without anyone clicking. The method is
 * called with `args` followed by one event object
 * (`{trigger, kind, firedAt, ...}`), under a machine session that carries the
 * app's grants and the live access of the person who saved the revision.
 */
export const AppRuntimeTriggerSchema = z.discriminatedUnion("kind", [
	z.strictObject({
		kind: z.literal("schedule"),
		cron: z
			.string()
			.min(9)
			.max(120)
			.refine((cron) => {
				try {
					nextSkillScheduleFireAt(cron, new Date(0).toISOString());
					return true;
				} catch {
					return false;
				}
			}, "cron must be a valid five-field UTC cron expression")
			.describe("Five-field UTC cron; checked every two minutes"),
		...appRuntimeTriggerBase,
	}),
	z.strictObject({
		kind: z.literal("webhook"),
		...appRuntimeTriggerBase,
	}),
	z.strictObject({
		kind: z.literal("interaction"),
		methods: z
			.array(AppRuntimeMethodSchema)
			.min(1)
			.max(20)
			.describe(
				"Successful live app methods that immediately start this background trigger; previews and triggers do not emit interactions",
			),
		...appRuntimeTriggerBase,
	}),
	z.strictObject({
		kind: z.literal("skill"),
		slot: z
			.string()
			.min(1)
			.max(160)
			.describe(
				"Workspace resource slot bound to the skill whose finished runs fire this trigger",
			),
		...appRuntimeTriggerBase,
	}),
	z.strictObject({
		kind: z.literal("work"),
		slot: z
			.string()
			.min(1)
			.max(160)
			.describe(
				"Workspace resource slot bound to the Tedix project whose Work fires this trigger; the app needs a work.read grant on it",
			),
		when: z
			.array(z.enum(APP_RUNTIME_WORK_TRIGGER_STATES))
			.min(1)
			.max(APP_RUNTIME_WORK_TRIGGER_STATES.length)
			.refine(
				(states) => new Set(states).size === states.length,
				"when must not repeat a state",
			)
			.describe(
				"Which Work states fire it: stuck, needs_you (waiting on a person) or landed_unchecked; each item and state fires once",
			),
		...appRuntimeTriggerBase,
	}),
]);
export type AppRuntimeTrigger = z.infer<typeof AppRuntimeTriggerSchema>;

export const RegisterAppScheduleInputSchema = z.strictObject({
	appId: z.string().uuid(),
	expectedRevisionId: z.string().uuid(),
	schedule: AppRuntimeTriggerSchema.options[0],
});
export type RegisterAppScheduleInput = z.infer<
	typeof RegisterAppScheduleInputSchema
>;

/**
 * Files of the app's own workspace it may read: the name its code uses, then
 * the file's id. Each becomes a read-only resource grant on the manifest and
 * `settings.reads[name]` holds the slot the app passes to `outputs.read`.
 */
export const AppRuntimeReadsSchema = z
	.record(
		z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, "Use a lower snake_case name"),
		z.string().uuid(),
	)
	.refine((reads) => Object.keys(reads).length <= 10, "At most 10 files");
export type AppRuntimeReads = z.infer<typeof AppRuntimeReadsSchema>;

export const AllowAppReadInputSchema = z.strictObject({
	appId: z.string().uuid(),
	expectedRevisionId: z.string().uuid(),
	reads: AppRuntimeReadsSchema.refine(
		(reads) => Object.keys(reads).length > 0,
		"Name at least one file",
	),
});
export type AllowAppReadInput = z.infer<typeof AllowAppReadInputSchema>;

export const AppRuntimeTriggerStateSchema = z.object({
	trigger: AppRuntimeTriggerSchema,
	enabled: z.boolean(),
	lastRunAt: z.string().nullable(),
});

/**
 * A person's on/off choice for one trigger, tied to what the trigger did when
 * they chose. Stored per trigger id on the app.
 */
export type AppTriggerChoice = {
	enabled: boolean;
	definition: string;
	/** The earliest outstanding fire time for an enabled schedule. */
	nextRunAt?: string;
};

/** What a trigger does (kind, method, args, cron, ...), as stable text. */
export function appTriggerDefinition(trigger: AppRuntimeTrigger): string {
	return stableStringify(trigger);
}

/**
 * A choice applies only while the trigger still does what it did when the
 * person chose. A changed cron, method or args, or an id reused for something
 * else, falls back to the default for its kind: schedules off, others on.
 */
export function appTriggerEnabled(
	trigger: AppRuntimeTrigger,
	choices: Record<string, AppTriggerChoice>,
): boolean {
	const choice = Object.hasOwn(choices, trigger.id)
		? choices[trigger.id]
		: undefined;
	return choice?.definition === appTriggerDefinition(trigger)
		? choice.enabled
		: trigger.kind !== "schedule";
}

export const APP_RUNTIME_DOWNLOAD_EXTENSIONS = {
	"text/plain": "txt",
	"text/markdown": "md",
	"text/csv": "csv",
	"application/json": "json",
} as const;
export const AppRuntimeDownloadTypeSchema = z.enum(
	Object.keys(APP_RUNTIME_DOWNLOAD_EXTENSIONS) as Array<
		keyof typeof APP_RUNTIME_DOWNLOAD_EXTENSIONS
	>,
);
export const APP_RUNTIME_DOWNLOAD_MAX_TEXT_LENGTH = 8_000_000;

const AppRuntimeExportFormatSchema = z.strictObject({
	name: z.string().trim().min(1).max(80),
	// These Output export types can be produced as plain text in the app.
	mimeType: AppRuntimeDownloadTypeSchema.extract(["text/markdown", "text/csv"]),
	handler: AppRuntimeMethodSchema,
});
export type AppRuntimeExportFormat = z.infer<
	typeof AppRuntimeExportFormatSchema
>;

/** Non-secret settings of a runtime app; the code reads them as `env.CONFIG`. */
export const AppRuntimeConfigSchema = z.strictObject({
	version: z.literal(1),
	privateCallData: z
		.boolean()
		.optional()
		.describe(
			"Keep method arguments, results and error details out of app run receipts",
		),
	exports: z
		.array(AppRuntimeExportFormatSchema)
		.max(10)
		.refine(
			(formats) =>
				new Set(formats.map((format) => format.name)).size === formats.length,
			"Export names must be unique",
		)
		.optional()
		.describe("File formats offered in the app's Export menu"),
	recordsGuestInput: z
		.boolean()
		.optional()
		.describe(
			"Ask guests for a name before opening an app that records their input",
		),
	privateOutputSlots: z
		.array(z.string().min(1).max(160))
		.max(50)
		.optional()
		.describe("Output slots reserved for members and authorized app triggers"),
	privateDocumentSlots: z
		.array(z.string().min(1).max(160))
		.max(50)
		.optional()
		.describe(
			"Member-only app slots that receive blank documents on installation",
		),
	compatibilityDate: z
		.string()
		.regex(/^\d{4}-\d{2}-\d{2}$/)
		.optional()
		.describe(
			"Workers compatibility date the server code is loaded with; omitted means the host's default",
		),
	settings: z
		.record(z.string().max(80), JsonValueSchema)
		.optional()
		.describe(
			"Tenant data the app reads at run time (sheet id, column names, reviewer label); never code and never secrets",
		),
	triggers: z
		.array(AppRuntimeTriggerSchema)
		.max(10)
		.refine(
			(triggers) =>
				new Set(triggers.map((trigger) => trigger.id)).size === triggers.length,
			"trigger ids must be unique",
		)
		.optional()
		.describe(
			"Interactions, schedules, webhooks, skill results and Work states that run an app method",
		),
});

/**
 * Who is calling an app. `owner` and `build` may change the app and write what
 * it is granted; `use` may run it and read; `viewer` only looks. `edit` is a
 * share-link visitor who may also save the app's files: only the page's host
 * carries it, an app's server code never runs with it. The collaborator graph
 * or the share link resolves the role; the runtime only consumes it.
 */
export const AppRuntimeRoleSchema = z.enum([
	"owner",
	"build",
	"edit",
	"use",
	"viewer",
]);
export type AppRuntimeRole = z.infer<typeof AppRuntimeRoleSchema>;

/**
 * Manifest capability that lets an app's browser code hand the workspace
 * agent a task for the signed-in person using it (`agent.ask`, then
 * `agent.status`). The turn is that person's own chat message.
 */
export const APP_RUNTIME_AGENT_ASK_CAPABILITY = "agent.ask";
export const APP_RUNTIME_AGENT_ASK_MAX_TEXT_LENGTH = 8_000;

/**
 * Every operation an app may ask the host for. Anything else does not exist.
 * `outputs.patch` edits a granted Output in place (document blocks, slides or
 * a sheet range) against an expected revision, so an app that does not render
 * some part of the Output can never delete it; `outputs.write` replaces the
 * whole body and is for apps that own the Output's entire content.
 */
export const APP_RUNTIME_OPERATIONS = [
	"app.call",
	"outputs.read",
	"outputs.versions",
	"outputs.patch",
	"outputs.write",
	"outputs.notice",
	"outputs.signoff",
	"connections.call",
	"skills.read",
	"skills.run",
	"work.read",
	"work.setDueDate",
	"goals.read",
] as const;
export const AppRuntimeOperationSchema = z.enum(APP_RUNTIME_OPERATIONS);

const QuarterSchema = z.string().regex(/^[1-9]\d{3}-Q[1-4]$/);
export const AppRuntimeGoalReadSchema = z.discriminatedUnion("view", [
	z.strictObject({ view: z.literal("access") }),
	z.strictObject({
		view: z.literal("list"),
		quarter: QuarterSchema,
		offset: z.number().int().nonnegative().max(100_000),
	}),
	z.strictObject({
		view: z.literal("selected"),
		quarter: QuarterSchema,
		ids: z.array(z.uuid()).min(1).max(24),
	}),
]);
export type AppRuntimeOperation = z.infer<typeof AppRuntimeOperationSchema>;

const AppRuntimeOutputVersionRefsSchema = z
	.array(z.strictObject({ outputId: z.uuid(), revisionId: z.uuid() }))
	.min(1)
	.max(52);

/**
 * Metadata only, for files in the app's own workspace. No content or signed
 * URLs. `pin` also keeps the named versions from auto-save cleanup for as long
 * as the app exists; only an owner or builder of a live app may pin.
 */
export const AppRuntimeOutputVersionsSchema = z.discriminatedUnion("view", [
	z.strictObject({
		view: z.literal("list"),
		offset: z.number().int().min(0).max(10000).default(0),
	}),
	z.strictObject({
		view: z.literal("resolve"),
		files: AppRuntimeOutputVersionRefsSchema,
	}),
	z.strictObject({
		view: z.literal("pin"),
		files: AppRuntimeOutputVersionRefsSchema,
	}),
]);

/** Read evidence only from the skill bound to the granted workspace slot. */
export const AppRuntimeSkillReadSchema = z.discriminatedUnion("view", [
	z.strictObject({ view: z.literal("run"), runId: z.string().min(1).max(200) }),
	z.strictObject({
		view: z.literal("artifacts"),
		runId: z.string().min(1).max(200),
		limit: z.number().int().min(1).max(200).default(200),
		offset: z.number().int().min(0).max(10000).default(0),
	}),
	z.strictObject({
		view: z.literal("artifact"),
		runId: z.string().min(1).max(200),
		path: z
			.string()
			.max(512)
			.regex(/^outputs\/[^/]+\.json$/),
	}),
	z.strictObject({
		view: z.literal("timeline"),
		runId: z.string().min(1).max(200),
	}),
]);

/** Page through the Work board of the project bound to the granted slot. */
const AppRuntimeWorkPageSchema = z.strictObject({
	limit: z.number().int().min(1).max(50).default(50),
	offset: z.number().int().min(0).max(10000).default(0),
	/** Optional guard: when given it must be the bound project. */
	projectId: z.string().min(1).max(200).optional(),
});

export const AppRuntimeWorkDueDateSchema = z.strictObject({
	projectId: z.uuid(),
	id: z.uuid(),
	expectedWorkItemVersion: z.number().int().positive(),
	dueDate: z.iso.date(),
});

export const AppRuntimeWorkReadSchema = z.union([
	AppRuntimeWorkPageSchema,
	AppRuntimeWorkPageSchema.extend({
		view: z.literal("prepTasks"),
		ids: z.array(z.uuid()).min(1).max(20).optional(),
	}),
	AppRuntimeWorkPageSchema.extend({
		view: z.literal("milestoneDates"),
		ids: z.array(z.uuid()).min(1).max(20).optional(),
	}),
	AppRuntimeWorkPageSchema.extend({
		view: z.literal("dueTasks"),
		dueDays: WorkDueDaysSchema,
		offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
	}),
	z.strictObject({
		view: z.literal("groups"),
		// The first picker read discovers the bound project. A supplied ID remains a guard.
		projectId: z.uuid().optional(),
		cursor: z
			.strictObject({ createdAt: z.iso.datetime(), id: z.uuid() })
			.optional(),
		limit: z.number().int().min(1).max(50).default(20),
	}),
	z.strictObject({
		view: z.literal("group"),
		projectId: z.uuid(),
		epicId: z.uuid(),
		limit: z.number().int().min(1).max(20).default(20),
		offset: z.number().int().min(0).max(10000).default(0),
		workItemIds: z
			.array(z.uuid())
			.min(1)
			.max(20)
			.optional()
			.describe(
				"Refresh these group members only. Every ID must still belong to the granted project's group.",
			),
	}),
	z.strictObject({
		view: z.literal("groupChanges"),
		projectId: z.uuid(),
		epicId: z.uuid(),
		afterSequence: z
			.number()
			.int()
			.nonnegative()
			.max(Number.MAX_SAFE_INTEGER)
			.optional()
			.describe(
				"Omit to get a cursor before loading the group snapshot, then pass the returned cursor to read changes.",
			),
		limit: z.number().int().min(1).max(100).default(50),
	}),
	z.strictObject({
		view: z.literal("areaSummary"),
		projectId: z.uuid(),
	}),
	z.strictObject({
		view: z.literal("progress"),
		projectId: z.uuid(),
		epicId: z.uuid().optional(),
	}),
	z.strictObject({
		view: z.literal("attemptOutcomes"),
	}),
	/** Recent pushes observed on the project's repository, with Ship results. */
	z.strictObject({
		view: z.literal("ship"),
		projectId: z.uuid(),
		limit: z.number().int().min(1).max(50).default(20),
	}),
	/** The commit each Tedix surface (API, OS, MCP) reports as deployed now. */
	z.strictObject({
		view: z.literal("deployment"),
	}),
	/** Runner lanes reporting now, Work in flight and hourly admissions. */
	z.strictObject({
		view: z.literal("runners"),
	}),
]);

/** Hex SHA-256 of an app revision's stored files; equal files share it. */
export const AppRuntimeFilesSha256Schema = z.string().regex(/^[a-f0-9]{64}$/);

export const AppRuntimeCodeSchema = z.object({
	revisionId: z.string().uuid(),
	revision: z.number().int().positive(),
	filesSha256: AppRuntimeFilesSha256Schema.describe(
		"Names the files' content. Files with the same hash are identical, so a reader may keep them and skip the download next time.",
	),
	files: AppRuntimeFilesSchema.optional().describe(
		"Omitted only when the request listed this hash in knownFilesSha256",
	),
	codeLength: z.number().int().nonnegative(),
	createdAt: z.string(),
});
export type AppRuntimeCode = z.infer<typeof AppRuntimeCodeSchema>;

export const AppRuntimeScopeSchema = z.object({
	workspaceId: z.uuid(),
	gadgetId: z.uuid(),
});

/** A key an app's server.js saved with `ctx.storage.kv` (Cloudflare caps keys at 2 KiB). */
export const AppServerStorageKeySchema = z.string().min(1).max(2048);

/** Values larger than this, as JSON text, are listed without their value. */
export const APP_SERVER_STORAGE_VALUE_LIMIT = 65536;

/**
 * One record from an app's server.js storage, read by the app host without
 * running the app. `size` is the length of the value as JSON text. A value
 * that is too large to list, or cannot be written as JSON (for example a
 * Map or a BigInt), comes back as null with the reason in `omitted`.
 */
export const AppServerStorageRecordSchema = z.object({
	key: AppServerStorageKeySchema,
	value: JsonValueSchema.nullable(),
	size: z.number().int().nonnegative(),
	omitted: z.enum(["too_large", "not_json"]).optional(),
});
export type AppServerStorageRecord = z.infer<
	typeof AppServerStorageRecordSchema
>;

export const AppServerStorageListInputSchema = AppRuntimeScopeSchema.extend({
	prefix: z.string().min(1).max(512).optional(),
	after: AppServerStorageKeySchema.optional(),
	limit: z.number().int().min(1).max(100).default(50),
});

export const AppServerStorageListResultSchema = z.object({
	items: z.array(AppServerStorageRecordSchema),
	nextAfter: AppServerStorageKeySchema.nullable(),
});

export const AppDraftRoomScopeSchema = AppRuntimeScopeSchema.extend({
	proposalId: z.uuid(),
	expectedRevisionId: z.uuid(),
	expectedSequence: z.number().int().nonnegative(),
}).strict();

export const AppDraftRoomSubmissionSchema = z.strictObject({
	generation: z.number().int().nonnegative(),
	revision: z.number().int().nonnegative(),
	clientId: z.string().regex(/^[0-9A-Za-z_-]{1,64}$/),
	seq: z.number().int().positive(),
	change: JsonValueSchema.describe(
		"CodeChange compact JSON: [path, {edit: ChangeSet JSON} | {set: text} | {remove: true}] entries; validated by the existing OT authority.",
	),
});

export const AppDraftRoomSnapshotSchema = z.strictObject({
	position: z.strictObject({
		generation: z.number().int().nonnegative(),
		revision: z.number().int().nonnegative(),
	}),
	canonical: z.strictObject({
		revision: z.number().int().nonnegative(),
		revisionId: z.string().nullable(),
	}),
	files: z.record(z.string(), z.string()),
});

export const AppDraftRoomSubmitResultSchema = z.discriminatedUnion("ok", [
	z.strictObject({
		ok: z.literal(true),
		duplicate: z.boolean(),
		generation: z.number().int().nonnegative(),
		revision: z.number().int().nonnegative(),
	}),
	z.strictObject({
		ok: z.literal(false),
		code: z.enum(["malformed", "sequence", "stream-gone", "capacity", "busy"]),
		message: z.string(),
	}),
]);
export const AppRuntimeSessionResultSchema = z.object({
	session: z.string(),
	expiresAt: z.number().int(),
	role: AppRuntimeRoleSchema,
	revisionId: z.uuid(),
});

/** One browser-side error an app's page reported. */
export const AppClientErrorSchema = z.strictObject({
	kind: z.enum(["error", "rejection", "console"]),
	message: z.string().max(2048),
	line: z.number().int().positive().max(999_999).optional(),
});

/** At most this many errors travel in one report. */
export const APP_CLIENT_ERRORS_PER_REPORT = 20;
