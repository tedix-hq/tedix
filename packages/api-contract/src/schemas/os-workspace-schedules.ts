import { ConnectionAccessListSchema } from "./connection-credentials";
import * as z from "zod";
import { JsonValueSchema } from "./common";
import { OsTimeZoneSchema } from "./user-settings";

/**
 * Optional `runsAt` metadata on a skill resource mirrors the local slots
 * in the skill frontmatter. The scheduler follows these slots across daylight
 * saving changes instead of dispatching extra UTC cron fires.
 */
const localSlots = z
	.object({
		timeZone: z.string().trim().min(1).max(64),
		times: z
			.array(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM"))
			.min(1)
			.max(24),
	})
	.strict();

function isNamedTimeZone(timeZone: string): boolean {
	try {
		new Intl.DateTimeFormat("en", { timeZone });
		return !/^[+-]/.test(timeZone);
	} catch {
		return false;
	}
}

const validZone = { path: ["timeZone"], message: "Use an IANA time zone" };
export const FactoryRunsAtSchema = localSlots.refine(
	({ timeZone }) => isNamedTimeZone(timeZone),
	validZone,
);
export const WorkspaceSkillRunsAtSchema = localSlots
	.extend({
		days: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional(),
		startDate: z.iso.date().optional(),
	})
	.refine(({ timeZone }) => isNamedTimeZone(timeZone), validZone);
export type WorkspaceSkillRunsAt = z.infer<typeof WorkspaceSkillRunsAtSchema>;

export const SkillReportDeliverySchema = z.strictObject({
	workspaceId: z.uuid(),
	recipientIds: z.array(z.string().trim().min(1).max(128)).max(20),
});
export type SkillReportDelivery = z.infer<typeof SkillReportDeliverySchema>;

export type AuthorizedSkillReportDelivery = SkillReportDelivery & {
	authorizedBy: string;
	authorizedAt: string;
};

export const SCHEDULES_APP_ENTRY = "tedix:app/schedules";
export const SchedulesAppConfigSchema = z.strictObject({
	version: z.literal(1),
});

export const OsScheduleListInputSchema = z.strictObject({
	page: z.number().int().nonnegative().max(100_000).default(0),
});

const scheduleRow = {
	id: z.string(),
	name: z.string(),
	source: z.string(),
	enabled: z.boolean(),
	pausedTediName: z.string().optional(),
	cron: z.string().nullable(),
	nextRunAt: z.string().nullable(),
	canManage: z.boolean(),
	usage: z
		.strictObject({
			runsFor: z.string().nullable(),
			recentRuns: z.array(
				z.strictObject({
					at: z.string().nullable(),
					cost: z
						.union([
							z.strictObject({ credits: z.number().nonnegative() }),
							z.strictObject({ providerUsd: z.number().nonnegative() }),
						])
						.nullable(),
				}),
			),
		})
		.optional(),
	lastResult: z
		.strictObject({
			status: z.enum([
				"queued",
				"running",
				"paused",
				"completed",
				"failed",
				"canceled",
				"skipped",
				"denied",
				"awaiting_approval",
				"budget_blocked",
				"delivered",
				"reminder_posted",
			]),
			at: z.string().nullable(),
			skillRunId: z.string().optional(),
			reason: z.string().optional(),
		})
		.nullable()
		.optional(),
};

const chatScheduleTime = z
	.string()
	.regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM");
export const ChatCalendarRepeatSchema = z.discriminatedUnion("frequency", [
	z.strictObject({
		frequency: z.literal("weekly"),
		days: z
			.array(z.int().min(0).max(6))
			.min(1)
			.max(7)
			.refine(
				(days) => new Set(days).size === days.length,
				"Choose each day only once.",
			),
		time: chatScheduleTime,
	}),
	z.strictObject({
		frequency: z.literal("monthly"),
		day: z.int().min(1).max(31),
		time: chatScheduleTime,
	}),
]);
export type ChatCalendarRepeat = z.infer<typeof ChatCalendarRepeatSchema>;

const chatScheduleDetails = z.strictObject({
	createdBy: z.string().nullable(),
	conversationTitle: z.string().nullable(),
});

export const OsScheduleRowSchema = z.discriminatedUnion("kind", [
	z.strictObject({
		...scheduleRow,
		kind: z.literal("tedi"),
		tediId: z.uuid(),
		// Where `cron` was named; without it the time is UTC.
		timeZone: z.string().optional(),
		// Set for a job that runs at a fixed gap; it has no `cron`.
		repeatMinutes: z.number().positive().optional(),
		canControl: z.literal(true).optional(),
		edit: z.strictObject({ message: z.string() }).optional(),
		expiresAt: z.iso.datetime().optional(),
		canExtend: z.boolean().optional(),
	}),
	z.strictObject({
		...scheduleRow,
		kind: z.literal("skill"),
		runsAt: WorkspaceSkillRunsAtSchema.optional(),
		// Who hears of failures for now, instead of the usual person.
		cover: z
			.strictObject({ name: z.string(), until: z.iso.datetime() })
			.optional(),
	}),
	// A provider event trigger: runs when the event arrives, not on a clock.
	// `filter` is what it watches (a repository, INBOX or a channel ID).
	z.strictObject({
		...scheduleRow,
		kind: z.literal("event"),
		tediId: z.uuid(),
		filter: z.string(),
		checkInWakeAt: z.iso.datetime().optional(),
	}),
	z.strictObject({
		...scheduleRow,
		kind: z.literal("chat"),
		workspaceId: z.uuid(),
		conversationId: z.string(),
		chatDetails: chatScheduleDetails.optional(),
		// Null when there is no interval repeat.
		repeatMinutes: z.number().positive().nullable(),
		calendarRepeat: ChatCalendarRepeatSchema.nullable().optional(),
		timeZone: z.string().optional(),
		scheduledAt: z.string().optional(),
	}),
	z.strictObject({
		...scheduleRow,
		kind: z.literal("app"),
		workspaceId: z.uuid(),
		gadgetId: z.uuid(),
	}),
	// A task that repeats: `id` is the open copy, `nextRunAt` its due day.
	// `cron` is null when it follows some days after it was done. `tediId` is
	// the tedi that does it; without it, a person does.
	z.strictObject({
		...scheduleRow,
		kind: z.literal("task"),
		tediId: z.string().optional(),
		afterDoneDays: z.number().int().optional(),
		handoffFirstDue: z.iso.date().optional(),
	}),
]);
export type OsScheduleRow = z.infer<typeof OsScheduleRowSchema>;

export const OsScheduleListResultSchema = z.strictObject({
	items: z.array(OsScheduleRowSchema),
	nextPage: z.number().int().nullable(),
	warnings: z.array(z.string()),
});

export const CancelOsTediScheduleInputSchema = z.strictObject({
	tediId: z.uuid(),
	id: z.string().min(1).max(200),
});

export const CancelOsChatScheduleInputSchema = z.strictObject({
	workspaceId: z.uuid(),
	id: z.uuid(),
});

export const ControlOsTediScheduleInputSchema =
	CancelOsTediScheduleInputSchema.extend({
		action: z.enum(["pause", "resume", "run_now"]),
	});
export type OsTediScheduleAction = z.infer<
	typeof ControlOsTediScheduleInputSchema
>["action"];

export const ListOsChatSchedulesInputSchema = z.strictObject({
	workspaceId: z.uuid(),
	conversationId: z.string().min(1).max(200),
});

export const ChatScheduleCostRouteSchema = z.enum([
	"tedix_credits",
	"organization_provider",
	"credits_disabled",
	"local_model",
	"local_workers_ai",
	"private_memory",
	"own_model_unavailable",
	"model_unavailable",
	"unknown",
]);
export type ChatScheduleCostRoute = z.infer<typeof ChatScheduleCostRouteSchema>;

export const OsChatScheduleCostSchema = z.strictObject({
	route: ChatScheduleCostRouteSchema,
	/** A planning estimate, omitted for callers without billing access. */
	creditsPerRun: z.int().positive().optional(),
});
export type OsChatScheduleCost = z.infer<typeof OsChatScheduleCostSchema>;

const OsChatScheduleRunSchema = z.strictObject({
	turnId: z.string(),
	startedAt: z.string(),
	trial: z.literal(true).optional(),
	status: z.enum([
		"running",
		"completed",
		"failed",
		"canceled",
		"awaiting_approval",
	]),
	reason: z.string().optional(),
});
export type OsChatScheduleRun = z.infer<typeof OsChatScheduleRunSchema>;

export const chatScheduleEditFields = {
	text: z.string().trim().min(1).max(2_000).optional(),
	repeatMinutes: z.int().min(1).max(525_600).optional(),
	calendarRepeat: ChatCalendarRepeatSchema.optional(),
	time: chatScheduleTime.optional(),
	/** Tell the person about a task's result only when it differs from the last. */
	notifyOnlyOnChange: z.boolean().optional(),
};
export const CreateOsChatScheduleInputSchema =
	ListOsChatSchedulesInputSchema.extend({
		kind: z.enum(["reminder", "task"]),
		text: z.string().trim().min(1).max(2_000),
		at: z.iso
			.datetime({ local: true, precision: -1 })
			.refine(
				(value) => !value.endsWith("Z"),
				"Give a date and time on the local clock.",
			)
			.optional(),
		timeZone: OsTimeZoneSchema,
		repeatMinutes: chatScheduleEditFields.repeatMinutes,
		calendarRepeat: chatScheduleEditFields.calendarRepeat,
		paused: z.boolean().optional(),
		notifyOnlyOnChange: chatScheduleEditFields.notifyOnlyOnChange,
		requestId: z
			.uuid()
			.describe("Use the same ID when retrying the same submission."),
	})
		.refine(
			({ at, calendarRepeat }) =>
				(at === undefined) !== (calendarRepeat === undefined),
			"Give either a date and time or a calendar repeat.",
		)
		.refine(
			({ calendarRepeat, repeatMinutes }) =>
				calendarRepeat === undefined || repeatMinutes === undefined,
			"Give either a calendar repeat or a repeat interval.",
		);
export type NewChatSchedule = Omit<
	z.infer<typeof CreateOsChatScheduleInputSchema>,
	"workspaceId"
>;
export const CreatedChatScheduleSchema = z.strictObject({
	id: z.uuid(),
	nextAt: z.iso.datetime().nullable(),
});
export type CreatePersonScheduleResult =
	| { status: "created"; schedule: z.infer<typeof CreatedChatScheduleSchema> }
	| { status: "forbidden" | "invalid"; message: string };

/** One reminder or repeating task the signed-in person has in a chat. */
export const OsChatScheduleSchema = z.strictObject({
	id: z.uuid(),
	chatDetails: chatScheduleDetails.optional(),
	kind: z.enum(["reminder", "task"]),
	text: z.string(),
	/** Null when there is no interval repeat. */
	repeatMinutes: z.number().int().nullable(),
	calendarRepeat: ChatCalendarRepeatSchema.nullable().optional(),
	timeZone: z.string().nullable().optional(),
	/** The saved run, also while paused, so an interval's time can be edited. */
	scheduledAt: z.string().optional(),
	/** Null while paused. */
	nextRunAt: z.string().nullable(),
	paused: z.boolean(),
	notifyOnlyOnChange: z.boolean().optional(),
	lastResult: scheduleRow.lastResult,
	pastRuns: z.array(OsChatScheduleRunSchema).optional(),
});
export type OsChatSchedule = z.infer<typeof OsChatScheduleSchema>;
export type PersonChatSchedule = OsChatSchedule & {
	conversationId: string;
	conversationTitle?: string | null;
	creator?:
		| { kind: "person" }
		| { kind: "agent"; tediId: string | null }
		| null;
	nextRunAt: string;
};

/** The changes a person can make to a chat schedule, one at a time. */
export const OsChatScheduleChangeSchema = z.discriminatedUnion("action", [
	z.strictObject({
		action: z.literal("edit"),
		...chatScheduleEditFields,
	}),
	z.strictObject({ action: z.literal("pause") }),
	z.strictObject({ action: z.literal("resume") }),
	z.strictObject({
		action: z.literal("try_once"),
		requestId: z.uuid().describe("Reuse this ID when retrying the same trial."),
	}),
	z.strictObject({
		action: z.literal("run_now"),
		failedTurnId: z.string().min(1).max(200).optional(),
	}),
]);
export type OsChatScheduleChange = z.infer<typeof OsChatScheduleChangeSchema>;

export const UpdateOsChatScheduleInputSchema = z.strictObject({
	workspaceId: z.uuid(),
	id: z.uuid(),
	change: OsChatScheduleChangeSchema.refine(
		(change) =>
			change.action !== "edit" ||
			change.text !== undefined ||
			change.repeatMinutes !== undefined ||
			change.calendarRepeat !== undefined ||
			change.time !== undefined ||
			change.notifyOnlyOnChange !== undefined,
		"Give the text or timing to change.",
	),
});

const tediScheduleFields = {
	kind: z
		.enum(["cron", "every"])
		.describe("cron runs on a 5-field expression; every runs at a fixed gap"),
	expr: z
		.string()
		.trim()
		.min(1)
		.max(200)
		.optional()
		.describe(
			'Five-field cron expression for kind=cron, for example "*/30 * * * *" for every 30 minutes. Six-field (seconds) expressions are refused.',
		),
	tz: z
		.string()
		.trim()
		.min(1)
		.max(100)
		.optional()
		.describe(
			"IANA time zone for kind=cron, such as Europe/Berlin; default UTC",
		),
	everyMs: z
		.number()
		.int()
		.positive()
		.max(30 * 24 * 60 * 60 * 1000)
		.optional()
		.describe("Gap in milliseconds for kind=every; at least 60000"),
	message: z
		.string()
		.trim()
		.min(1)
		.max(4000)
		.describe("The prompt the tedi receives each time the schedule fires"),
	session: z
		.string()
		.trim()
		.min(1)
		.max(200)
		.optional()
		.describe("Session key the turn runs in; omit for the tedi's main session"),
	expiresAt: z
		.string()
		.datetime()
		.optional()
		.describe(
			"ISO-8601 time the schedule stops; defaults to 30 days from now, at most 365 days",
		),
};

export const CreateOsTediScheduleInputSchema = z.strictObject({
	tediId: z.uuid(),
	name: z
		.string()
		.trim()
		.min(1)
		.max(100)
		.describe(
			"Unique name within the tedi. Creating a schedule with an existing name replaces that schedule.",
		),
	...tediScheduleFields,
});

export const UpdateOsTediScheduleInputSchema = z.strictObject({
	tediId: z.uuid(),
	id: z.string().min(1).max(200),
	name: z.string().trim().min(1).max(100).optional(),
	...z.object(tediScheduleFields).partial().shape,
	keepGoing: z
		.literal(true)
		.optional()
		.describe(
			"Move the current stop date 30 days later, within the 365-day limit. Use on its own.",
		),
});

export const OsTediScheduleResultSchema = z.strictObject({
	schedule: z.strictObject({
		id: z.string(),
		name: z.string().nullable(),
		kind: z.enum(["cron", "every", "at"]),
		expr: z.string().nullable(),
		tz: z.string().nullable(),
		everyMs: z.number().nullable(),
		message: z.string().nullable(),
		session: z.string().nullable(),
		nextRunAt: z.string().nullable(),
		expiresAt: z.string().nullable(),
		stopNotice: z.string().optional(),
		paused: z.boolean(),
	}),
	replacedIds: z.array(z.string()),
});

/**
 * A Workspace resource with this provider and type says "this skill runs for
 * this Workspace": `providerResourceId` is the skill id and `name` is the name
 * people see. It is a link, never a credential, so it has no connection to
 * check and is not a connected source.
 */
export const WORKSPACE_SKILL_RESOURCE = {
	providerId: "tedix",
	resourceType: "skill",
} as const;

export function isWorkspaceSkillResource(resource: {
	providerId: string;
	resourceType: string;
}): boolean {
	return (
		resource.providerId === WORKSPACE_SKILL_RESOURCE.providerId &&
		resource.resourceType === WORKSPACE_SKILL_RESOURCE.resourceType
	);
}

/**
 * A Workspace resource saying "this tedi works for this Workspace":
 * `providerResourceId` is the tedi id. Linked with the skills it runs.
 */
export const WORKSPACE_TEDI_RESOURCE = {
	providerId: "tedix",
	resourceType: "tedi",
} as const;

/**
 * A Workspace resource saying "this Workspace's skills use this connection":
 * `providerResourceId` is the app slug whose tools a linked skill declares.
 * It is a reference, never a credential; the connection stays canonical.
 */
export const WORKSPACE_CONNECTION_RESOURCE = {
	providerId: "tedix",
	resourceType: "connection",
} as const;

/**
 * A tedix link row (skill, tedi or connection): a reference with no provider
 * object behind it, so it is never a connected source and needs no check.
 */
export function isWorkspaceLinkResource(resource: {
	providerId: string;
	resourceType: string;
}): boolean {
	return (
		resource.providerId === "tedix" &&
		(resource.resourceType === WORKSPACE_SKILL_RESOURCE.resourceType ||
			resource.resourceType === WORKSPACE_TEDI_RESOURCE.resourceType ||
			resource.resourceType === WORKSPACE_CONNECTION_RESOURCE.resourceType)
	);
}

export const OsWorkspaceScheduleLastRunSchema = z
	.object({
		runId: z.string(),
		status: z.enum(["completed", "failed"]),
		startedAt: z.string().nullable(),
		completedAt: z.string().nullable(),
		cards: z
			.number()
			.int()
			.nonnegative()
			.nullable()
			.describe("The run result's `cards` count, when it reports one"),
		summary: z
			.string()
			.max(300)
			.nullable()
			.describe("The run result's one-line `summary`, when it has one"),
		error: z
			.string()
			.max(300)
			.nullable()
			.describe("First line of the failure, for a failed run"),
	})
	.strict();

export const PersonalAccessLevelSchema = z
	.enum(["none", "read", "organise"])
	.describe(
		"Access to a personal account: none; read; or organise, which adds labelling, archiving, marking read and drafting replies. No level sends, trashes or deletes",
	);
export type PersonalAccessLevelValue = z.infer<
	typeof PersonalAccessLevelSchema
>;

/**
 * A scheduled skill that reads its owner's personal account: its manifest
 * declares a provider tool whose server-reviewed binding is a read of the
 * connected account (for example `google_gmail: [search_threads]`).
 */
export const OsWorkspaceSchedulePersonalReadSchema = z
	.object({
		providerId: z.string(),
		workerName: z.string().optional(),
		providerName: z
			.string()
			.describe("The account's name people know, such as Gmail"),
		toolIds: z
			.array(z.string())
			.describe("The read-only tools the skill declares for this account"),
		grantId: z
			.string()
			.uuid()
			.nullable()
			.describe(
				"The viewer's own grant for this skill and Workspace that a run can use now; null when there is none, also when an earlier one lapsed",
			),
		blockedBy: z
			.array(ConnectionAccessListSchema)
			.optional()
			.describe(
				"The owner's lists that still refuse this skill although the grant exists: app covers all accounts of this app, account only this account. The owner changes them in My accounts (/account/connections) under Who can use this account",
			),
		level: PersonalAccessLevelSchema.describe(
			"What that grant lets the skill do: none, read, or organise (read plus label, archive, mark read and draft; never send or delete)",
		),
		canAllow: z
			.boolean()
			.describe(
				"True for the Workspace's owner, the only person who can allow or stop the read",
			),
		lapsed: z
			.object({
				grantId: z
					.string()
					.uuid()
					.describe(
						"The lapsed grant; pass it as renewGrantId to allowPersonalRead when reason is reconnected",
					),
				reason: z
					.enum(["reconnected", "disconnected", "account_changed"])
					.describe(
						"reconnected: the same account was connected again or its permissions changed, so the owner can renew the grant. disconnected: the account must be connected again first. account_changed: the grant was given for an account that is not the one attached now; it cannot be renewed, only allowed anew for the attached account",
					),
				level: PersonalAccessLevelSchema.exclude(["none"]).describe(
					"What the lapsed grant let the skill do",
				),
				accountName: z
					.string()
					.nullable()
					.describe(
						"The name of the account attached to the Workspace now; null when none is attached or it has no name",
					),
			})
			.strict()
			.nullable()
			.describe(
				"Set when the viewer's grant no longer matches its account and no run can use it; null otherwise",
			),
	})
	.strict();
export type OsWorkspaceSchedulePersonalRead = z.infer<
	typeof OsWorkspaceSchedulePersonalReadSchema
>;

export const AllowWorkspaceSchedulePersonalReadResultSchema = z
	.discriminatedUnion("status", [
		z.object({
			status: z.literal("allowed"),
			grantId: z.string().uuid(),
			blockedBy: z.array(ConnectionAccessListSchema),
		}),
		z.object({
			status: z.literal("not_connected"),
			providerId: z.string(),
		}),
	])
	.describe(
		"allowed: the read-only grant now exists; while blockedBy names a list, that list still refuses this skill until the owner changes it in My accounts (/account/connections) under Who can use this account. not_connected: connect the account in My accounts (/account/connections) first",
	);

export const OsWorkspaceScheduleSchema = z
	.object({
		resourceId: z.string().uuid(),
		skillId: z.string(),
		name: z.string(),
		purpose: z.string().nullable(),
		enabled: z
			.boolean()
			.describe("False when the skill has no schedule or it is paused"),
		cron: z
			.string()
			.nullable()
			.describe(
				"The UTC cron the schedule fires on, also while paused; null when the skill has no schedule and runs only when asked",
			),
		dailyTimes: z
			.array(z.string())
			.describe(
				"For a daily schedule, the next instant of each daily run time, in order; empty otherwise",
			),
		nextRunAt: z
			.string()
			.nullable()
			.describe("Next run that does work; null when none is coming up"),
		lastRun: OsWorkspaceScheduleLastRunSchema.nullable().describe(
			"Latest finished run that did work; runs the workflow skipped because it was not one of its local times are left out",
		),
		personalRead: OsWorkspaceSchedulePersonalReadSchema.nullable().describe(
			"Set when the skill reads its owner's personal account; null otherwise",
		),
		tediName: z
			.string()
			.nullable()
			.describe("The tedi that runs the skill; null when it has no owner"),
		tediId: z
			.string()
			.nullable()
			.describe("The id of that tedi, for the model it answers with"),
		hasWorkflow: z
			.boolean()
			.describe(
				"True when the skill runs a workflow (scripts/workflow.ts); false when a tedi follows its instructions",
			),
	})
	.strict();
export type OsWorkspaceSchedule = z.infer<typeof OsWorkspaceScheduleSchema>;

export const LinkWorkspaceSkillInputSchema = z
	.object({
		workspaceId: z.string().uuid(),
		skillId: z
			.string()
			.min(1)
			.max(200)
			.describe("A skill in this organization"),
	})
	.strict();

export const LinkWorkspaceSkillResultSchema = z
	.object({
		resourceId: z.string().uuid(),
		created: z
			.boolean()
			.describe("False when the skill was already linked to the Workspace"),
	})
	.strict();

export const UnlinkWorkspaceSkillResultSchema = z
	.object({
		removed: z
			.boolean()
			.describe(
				"False when the skill was not linked; the skill and its schedule are unchanged either way",
			),
	})
	.strict();

export const WorkspaceSkillLinkReasonSchema = z
	.enum(["factory_project", "wrote_outputs"])
	.describe(
		"factory_project: the lane skill of a factory project bound or linked to the Workspace. wrote_outputs: its runs wrote the Workspace's Outputs",
	);

export const LinkWorkspaceFactorySkillsInputSchema = z
	.object({
		workspaceId: z.string().uuid(),
		dryRun: z
			.boolean()
			.default(true)
			.describe("True (the default) only reports what would be linked"),
	})
	.strict();

export const LinkWorkspaceFactorySkillsResultSchema = z
	.object({
		dryRun: z.boolean(),
		linkedTedis: z
			.number()
			.int()
			.nonnegative()
			.describe(
				"Tedis this call newly linked because a linked skill runs on them; 0 in a dry run",
			),
		linkedConnections: z
			.number()
			.int()
			.nonnegative()
			.describe(
				"Connections (apps) this call newly linked because a linked skill declares their tools; 0 in a dry run",
			),
		items: z.array(
			z
				.object({
					skillId: z.string(),
					name: z.string(),
					reason: WorkspaceSkillLinkReasonSchema,
					status: z
						.enum(["linked", "already_linked", "would_link"])
						.describe(
							"linked: this call linked it. already_linked: an active link existed. would_link: a dry run found it unlinked",
						),
				})
				.strict(),
		),
	})
	.strict();

export const SetWorkspacePersonalAccessResultSchema = z
	.object({
		level: PersonalAccessLevelSchema,
		skills: z
			.array(
				z
					.object({
						skillId: z.string(),
						grantId: z.string().uuid().nullable(),
						toolIds: z.array(z.string()),
					})
					.strict(),
			)
			.describe(
				"Each skill linked to the Workspace that uses this account, with its grant now (null: none) and the tools the grant covers",
			),
	})
	.strict();

const RUN_PARAMS_MAX_BYTES = 8_000;

export const RunWorkspaceSkillNowInputSchema = z
	.object({
		workspaceId: z.string().uuid(),
		skillId: z
			.string()
			.min(1)
			.max(200)
			.describe("A skill this Workspace links under Skills and schedules"),
		params: z
			.record(z.string(), JsonValueSchema)
			.refine(
				(value) => JSON.stringify(value).length <= RUN_PARAMS_MAX_BYTES,
				`Params must stay under ${RUN_PARAMS_MAX_BYTES} bytes`,
			)
			.optional()
			.describe(
				"A card action's params; the server adds workspaceId and tediId. Leave out or empty to run the skill exactly as its schedule would",
			),
		needs: PersonalAccessLevelSchema.exclude(["none"])
			.optional()
			.describe(
				"The access to the caller's personal account this run needs; without it the run does not start and the result is needs_access",
			),
		idempotencyKey: z
			.string()
			.uuid()
			.describe("One key per press; a repeat returns the same run"),
	})
	.strict();

export const RunWorkspaceSkillNowResultSchema = z.discriminatedUnion("status", [
	z.object({ status: z.literal("started"), runId: z.string() }).strict(),
	z
		.object({
			status: z.literal("needs_access"),
			level: PersonalAccessLevelSchema,
			providerName: z.string().nullable(),
			resourceId: z
				.string()
				.uuid()
				.nullable()
				.describe(
					"The caller's attached account to pass to setPersonalAccess; null when it is not attached to the Workspace yet",
				),
		})
		.strict()
		.describe(
			"The owner has not given this skill that access yet; they choose it on their account's row in the Workspace's Attached resources",
		),
]);
