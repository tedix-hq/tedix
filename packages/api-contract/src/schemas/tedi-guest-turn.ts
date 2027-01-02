import * as z from "zod";
import { JsonValueSchema } from "./common";

/**
 * What a workspace chat service sends to a tedi's own object when that tedi
 * answers one message as a guest, and what it gets back. Three calls sit next
 * to `guestProfile`: `guestToolCatalog`, `guestToolRun` and `guestTurnLearn`.
 * None of them throws for a refusal; each returns a reason the chat can show.
 */

/** Who sent the message and where. Every guest call carries it. */
export const GuestTurnScopeSchema = z.object({
	tediId: z.string().min(1),
	organizationId: z.string().min(1),
	/**
	 * `trusted` only when a signed-in person who is allowed to pick this tedi
	 * sent the message. A scheduled, share-link, app-triggered or embedded
	 * turn is `untrusted`: it gets no tools and is never learned from.
	 */
	trust: z.enum(["trusted", "untrusted"]),
	/** The signed-in sender. Required on a trusted turn. */
	senderUserId: z.string().min(1).nullable(),
	/** The owner of a personal tedi; null for an organization tedi. */
	tediOwnerUserId: z.string().min(1).nullable(),
	workspaceId: z.string().min(1),
	conversationId: z.string().min(1),
	/** True when anyone other than the sender can open the workspace. */
	othersCanOpen: z.boolean(),
});
export type GuestTurnScope = z.infer<typeof GuestTurnScopeSchema>;

export const GuestToolCatalogInputSchema = GuestTurnScopeSchema.extend({
	/** Search the tedi's connected tools; returns up to ten one-line rows. */
	query: z.string().min(1).max(200).optional(),
	/** One exact `namespace.tool` name; returns that tool with its input schema. */
	describe: z.string().min(1).max(200).optional(),
});
export type GuestToolCatalogInput = z.infer<typeof GuestToolCatalogInputSchema>;

export interface GuestToolRow {
	/** Pass this as `tool` to `guestToolRun`. */
	name: string;
	description: string;
	readOnly?: boolean;
	destructive?: boolean;
	/** Only on a `describe` answer. */
	inputSchema?: unknown;
}

export interface GuestToolCatalog {
	/** Read one with `guestToolRun({ tool: "read_skill", args: { slug } })`. */
	skills: Array<{ slug: string; title: string; summary: string }>;
	/** The tedi's connected tool groups; search one with `query`. */
	namespaces: Array<{ name: string; tools: number }>;
	/** Rows for a `query` or `describe` call; empty otherwise. */
	tools: GuestToolRow[];
	/** One sentence saying what was held back, when something was. */
	refusal?: string;
}

/** The name `guestToolRun` uses for reading one of the tedi's skills. */
export const GUEST_READ_SKILL_TOOL = "read_skill";
export const GUEST_BROWSER_TOOL = "browser_execute";
export const GUEST_BROWSER_SCRAPE_TOOL = "browser_scrape";
export const GUEST_SIGNED_IN_SITE_TOOL = "use_signed_in_site";
export const GUEST_BROWSER_TOOLS: readonly string[] = [
	GUEST_BROWSER_TOOL,
	GUEST_BROWSER_SCRAPE_TOOL,
	GUEST_SIGNED_IN_SITE_TOOL,
	"browser_open",
	"browser_click",
	"browser_type",
	"request_browser_takeover",
	"get_browser_takeover_status",
];
export const GUEST_CRON_TOOL = "cron";

/** The CMS tool that makes a private, short-lived link to a website draft. */
export const DRAFT_PREVIEW_TOOL = "content_preview_url";

/** A checked draft link for the sender's own Browser panel. Never shown to a model. */
export interface PrivateDraftPreview {
	/** The CMS site the gateway called, not one the result named. */
	site: string;
	url: string;
	/** Unix seconds. */
	expiresAt: number;
}

const signedInSite = z.string().trim().min(1).max(253);
const signedInSelector = z.string().min(1).max(1_000);
export const SignedInSiteInputSchema = z.discriminatedUnion("action", [
	z.object({ action: z.literal("list") }),
	z.object({
		action: z.literal("open"),
		url: z.url({ protocol: /^https$/ }).max(2_000),
	}),
	z.object({
		action: z.literal("read"),
		site: signedInSite,
		from: z.number().int().min(0).max(1_000_000).optional(),
	}),
	z.object({
		action: z.literal("click"),
		site: signedInSite,
		selector: signedInSelector,
	}),
	z.object({
		action: z.literal("type"),
		site: signedInSite,
		selector: signedInSelector,
		text: z.string().min(1).max(10_000),
	}),
	z.object({ action: z.literal("close"), site: signedInSite }),
]);
export type SignedInSiteInput = z.infer<typeof SignedInSiteInputSchema>;

export const GuestBrowserViewSchema = z.object({
	url: z
		.url({ protocol: /^https$/, hostname: /^live\.browser\.run$/ })
		.max(4000)
		.refine((value) => {
			const url = new URL(value);
			return (
				url.pathname === "/ui/view" &&
				!url.username &&
				!url.password &&
				!url.port
			);
		}),
	host: z.string().max(253),
});
export type GuestBrowserView = z.infer<typeof GuestBrowserViewSchema>;

/** Runtime-to-workspace capability. Browser credentials never go through tool results. */
export interface GuestBrowserViewer {
	show(view: GuestBrowserView | null): Promise<void>;
	present?(revision: string): Promise<boolean>;
}

export const GuestToolRunInputSchema = GuestTurnScopeSchema.extend({
	/** `read_skill`, or one tool name from the catalog. */
	tool: z.string().min(1).max(200),
	args: z.record(z.string(), JsonValueSchema).default({}),
	/** Set by the workspace service when replaying this exact approved call. */
	browserApprovalId: z.uuid().optional(),
	/**
	 * Set by the workspace service when the sender asked in a chat only they can
	 * open: a draft preview may run without an approval, and its link comes back
	 * beside the result for their Browser panel.
	 */
	privateDraftPreview: z.literal(true).optional(),
});
export type GuestToolRunInput = z.input<typeof GuestToolRunInputSchema>;

export type GuestToolRunResult =
	| {
			status: "ok";
			result: unknown;
			/**
			 * Set when the call read the sender's own personal account: the line
			 * the chat shows. The tedi does not learn from this conversation again.
			 */
			personalRead?: string;
			/** Goes to the Browser panel only; the result no longer holds the link. */
			draftPreview?: PrivateDraftPreview;
	  }
	| { status: "browserApprovalRequired" }
	/**
	 * The call did not run. A person decides it in Tedix's approval list at
	 * `url`; approving there runs this exact call once. The chat shows the
	 * card and does not call again with the same arguments.
	 */
	| {
			status: "needsApproval";
			approvalId: string;
			description: string;
			url: string | null;
			decidedIn: "tedix_approvals";
	  }
	| { status: "refused"; reason: string }
	/**
	 * The call failed. It may still have changed something, unless
	 * `notApplied` says the tool proved it did not.
	 */
	| { status: "error"; message: string; notApplied?: true };

/** A step's result is cut to this many characters before anything else. */
export const GUEST_TURN_STEP_RESULT_CHARS = 2_000;
export const GUEST_TURN_MAX_STEPS = 32;
export const GUEST_TURN_TEXT_CHARS = 20_000;

export const GuestTurnLearnInputSchema = GuestTurnScopeSchema.extend({
	/** Stable id of the finished turn. Send each turn once. */
	turnId: z.string().min(1).max(200),
	userText: z.string(),
	replyText: z.string(),
	steps: z
		.array(
			z.object({
				tool: z.string().min(1).max(200),
				ok: z.boolean(),
				/** Kept for later use; learning reads the tool name and outcome only. */
				result: z
					.string()
					.transform((text) => text.slice(0, GUEST_TURN_STEP_RESULT_CHARS))
					.optional(),
			}),
		)
		.max(GUEST_TURN_MAX_STEPS)
		.default([]),
	/** The model that wrote the reply, as the workspace service names it. */
	model: z.string().max(200).optional(),
});
export type GuestTurnLearnInput = z.input<typeof GuestTurnLearnInputSchema>;

export type GuestTurnLearnResult =
	| { accepted: true }
	| { accepted: false; reason: string };

/** The person's own view of a browser handoff that a workspace chat started. */
export interface GuestBrowserTakeoverInput {
	tediId: string;
	organizationId: string;
	approvalRequestId: string;
}

/** The API turns a tedi's own memory tools away in a workspace chat, before they run. */
export const MEMORY_READS_BELONG_TO_CHAT =
	"Use the chat's organization memory reads. Memory reviews belong in Brain.";
