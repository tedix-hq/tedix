import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { baseErrors } from "../errors";
import {
	GuestChatAddressSchema,
	GuestChatDecideSchema,
	GuestChatStateSchema,
} from "@tedix/api-contract/schemas/os-guest-chat";
import {
	OsClientShareDraftSchema,
	OsClientShareFileSchema,
	OsClientSharePlanSchema,
	OsClientShareReviewSchema,
	OsShareAccessSchema,
	OsShareAudienceSchema,
	OsShareFileRoleSchema,
	OsShareChangeSchema,
	osShareEditRefusal,
	osShareFolderRefusal,
	OsShareInviteeSchema,
	OsShareReceivedSchema,
	OsShareLinkSchema,
	OsSharePasswordSchema,
	OsShareResourceTypeSchema,
	OsShareRevisionModeSchema,
	OsShareRoleSchema,
} from "@tedix/api-contract/schemas/os-share-links";
import { OsOutputFolderPathSchema } from "@tedix/api-contract/schemas/os-output-folder";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import { OsShareGuestRefusalSchema } from "@tedix/api-contract/schemas/os-share-open";
import {
	OsClientShareResponseSchema,
	OsReviewBatchSchema,
	OsReviewCardSchema,
	OsReviewFeedbackSchema,
} from "@tedix/api-contract/schemas/os-share-reviews";

const reviewSessionInput = z.object({
	shareId: z.string().uuid(),
	sessionToken: z.string().min(20).max(128),
});
const reviewGadgetInput = z.object({
	workspaceId: z.string().uuid().describe("Workspace that contains the app"),
	gadgetId: z
		.string()
		.uuid()
		.describe("App whose active review link binds the batch"),
});
const reviewFeedbackFields = {
	batchId: z.string().uuid(),
	cardId: z.string().min(1).max(100),
	expectedRevision: z.number().int().nonnegative(),
	decision: OsReviewFeedbackSchema.shape.decision,
	editedReply: z.string().max(8000),
	reason: z.string().max(4000),
};

const createShareInput = z
	.object({
		resourceType: OsShareResourceTypeSchema.describe(
			"Resource kind for governed App, workspace, or output sharing",
		),
		resourceId: z
			.string()
			.uuid()
			.describe(
				"Resource UUID paired with resourceType; for a folder, its workspace",
			),
		folderPath: OsOutputFolderPathSchema.optional().describe(
			"Folder to share; required for a folder and only for a folder",
		),
		role: OsShareRoleSchema.default("viewer"),
		guestReview: z
			.literal(true)
			.optional()
			.describe(
				"Create a review-only app link. It opens only after the owner approves its review points.",
			),
		access: OsShareAccessSchema.default("anyone_with_link"),
		revisionMode: OsShareRevisionModeSchema.default("living"),
		pinnedRevisionId: z
			.string()
			.uuid()
			.optional()
			.describe(
				"Required only for pinned app/output links; Workspace pins capture a safe snapshot",
			),
		note: z
			.string()
			.trim()
			.max(240)
			.optional()
			.describe("Optional recipient-facing reason for granting this access"),
		expiresAt: z
			.string()
			.datetime({ offset: true })
			.optional()
			.describe(
				"Optional ISO-8601 expiry after which the link and every redemption session stop working",
			),
	})
	.superRefine((input, context) => {
		const resourceType = input.resourceType;
		if (resourceType === "output" && input.role !== "viewer") {
			context.addIssue({
				code: "custom",
				path: ["role"],
				message: "Output shares are read-only viewer links",
			});
		}
		if ((resourceType === "folder") !== (input.folderPath !== undefined))
			context.addIssue({
				code: "custom",
				path: ["folderPath"],
				message: "Give a folder path for a folder, and only for a folder",
			});
		const folderRefusal =
			osShareFolderRefusal(input) ??
			(resourceType === "folder" && input.revisionMode === "pinned"
				? "A folder link always shows the latest files"
				: null);
		if (folderRefusal)
			context.addIssue({
				code: "custom",
				path: ["resourceType"],
				message: folderRefusal,
			});
		const reviewLink = resourceType === "gadget" && input.role === "viewer";
		if (
			input.guestReview
				? !reviewLink ||
					input.access !== "anyone_with_link" ||
					input.revisionMode !== "living"
				: reviewLink ||
					(resourceType === "workspace" && input.role === "viewer")
		) {
			context.addIssue({
				code: "custom",
				path: ["role"],
				message: input.guestReview
					? "A guest review requires a review-only app link open to anyone with the link"
					: "App and workspace shares use the use, edit or build role",
			});
		}
		const editRefusal = osShareEditRefusal(input);
		if (editRefusal)
			context.addIssue({
				code: "custom",
				path: ["role"],
				message: editRefusal,
			});
		if (
			input.revisionMode === "pinned" &&
			resourceType !== "workspace" &&
			!input.pinnedRevisionId
		) {
			context.addIssue({
				code: "custom",
				path: ["pinnedRevisionId"],
				message: "Pinned App and output shares require a revision id",
			});
		}
		if (input.revisionMode === "living" && input.pinnedRevisionId) {
			context.addIssue({
				code: "custom",
				path: ["pinnedRevisionId"],
				message: "Living shares cannot name a pinned revision",
			});
		}
	});

const listShareInput = z.strictObject({
	resourceType: OsShareResourceTypeSchema.describe("Resource kind"),
	resourceId: z
		.string()
		.uuid()
		.describe(
			"Resource UUID paired with resourceType; for folders, the workspace whose shared folders to list",
		),
});

const invitationNote = z
	.string()
	.trim()
	.max(500)
	.optional()
	.describe(
		"Optional note for this person's Inbox when first invited (up to 500 characters).",
	);

const sharePersonInput = z.strictObject({
	resourceType: z
		.enum(["output", "gadget", "folder"])
		.describe("What to share: a file (output), an app (gadget) or a folder"),
	resourceId: z
		.string()
		.uuid()
		.describe("Id of the file or app; for a folder, its workspace"),
	folderPath: OsOutputFolderPathSchema.optional().describe(
		"Folder to share; required for a folder and only for a folder",
	),
	person: z
		.string()
		.trim()
		.min(1)
		.max(320)
		.describe("The person's name or email address"),
});
const folderPathFits = (input: z.infer<typeof sharePersonInput>) =>
	(input.resourceType === "folder") === (input.folderPath !== undefined);
const FOLDER_PATH_REFUSAL = {
	path: ["folderPath"],
	message: "Give a folder path for a folder, and only for a folder",
};
/** More than one person matches, or only nearly: ask which one is meant. */
const whichPersonOutput = z.object({
	status: z.literal("which_person"),
	people: z.array(z.object({ name: z.string().nullable(), email: z.string() })),
});

const inviteeScopeInput = z.object({ shareId: z.string().uuid() });

/** Internal and MCP projection only; no REST publication. */
export const osSharesContract = oc
	.route({ tags: ["os-shares"], prefix: "/os-shares" })
	.errors(baseErrors)
	.router({
		reviews: oc.router({
			create: oc
				.route({
					mcp: {
						tool: "create_os_review_batch",
						renameFrom: "reviews_create",
						endpointScope: "mcp:apps.write",
					},
					method: "POST",
					path: "/reviews",
					summary: "Approve an immutable review batch",
				})
				.input(
					z
						.object({
							shareId: z.string().uuid(),
							sourceOutputId: z.string().uuid(),
							sourceRevisionId: z.string().uuid(),
							title: z.string().trim().min(1).max(240),
							cards: z.array(OsReviewCardSchema).min(1).max(50),
							guestComments: z
								.boolean()
								.optional()
								.describe(
									"Publish only these review points to anyone with this app link and allow them to leave comments without signing in",
								),
						})
						.superRefine((v, c) => {
							if (
								new Set(v.cards.map((card) => card.id)).size !== v.cards.length
							)
								c.addIssue({
									code: "custom",
									path: ["cards"],
									message: "Card ids must be unique",
								});
						}),
				)
				.output(z.object({ batch: OsReviewBatchSchema })),
			listFeedback: oc
				.route({
					mcp: {
						tool: "list_os_review_feedback",
						renameFrom: "reviews_list_feedback",
						endpointScope: "mcp:apps.write",
					},
					method: "GET",
					path: "/reviews/feedback",
					summary: "Read saved feedback for an owner-approved batch",
				})
				.input(
					z
						.object({
							shareId: z.string().uuid(),
							batchId: z
								.string()
								.uuid()
								.optional()
								.describe(
									"An earlier round on this link; omitted reads the current (newest) round",
								),
						})
						.strict(),
				)
				.output(
					z.object({
						batch: OsReviewBatchSchema,
						feedback: z.array(OsReviewFeedbackSchema),
						rounds: z
							.array(
								z.object({
									id: z.string().uuid(),
									title: z.string(),
									createdAt: z.string(),
								}),
							)
							.describe("Every review round on this link, newest first"),
					}),
				),
			get: oc
				.route({
					mcp: {
						tool: "get_os_review_batch",
						renameFrom: "reviews_get",
						endpointScope: "mcp:apps.read",
					},
					method: "GET",
					path: "/reviews",
					summary: "Read a shared review batch",
				})
				.input(reviewSessionInput)
				.output(
					z.object({
						batch: OsReviewBatchSchema.nullable(),
						feedback: z.array(OsReviewFeedbackSchema),
					}),
				),
			saveFeedback: oc
				.route({
					mcp: {
						tool: "save_os_review_feedback",
						renameFrom: "reviews_save_feedback",
						endpointScope: "mcp:apps.write",
					},
					method: "POST",
					path: "/reviews/feedback",
					summary: "Save your review feedback",
				})
				.input(reviewSessionInput.extend(reviewFeedbackFields))
				.output(z.object({ feedback: OsReviewFeedbackSchema })),
			getForGadget: oc
				.route({
					method: "GET",
					path: "/reviews/gadgets/{gadgetId}",
					summary: "Read your review of an app's active batch",
					description:
						"Workspace members see the same immutable batch an app's active review link shows recipients, with only their own saved feedback. Returns a null batch when no active review link is bound.",
					mcp: {
						tool: "get_os_app_review",
						renameFrom: "reviews_get_for_gadget",
						scope: "mcp:apps.read",
					},
				})
				.input(reviewGadgetInput.strict())
				.output(
					z.object({
						batch: OsReviewBatchSchema.nullable(),
						feedback: z.array(OsReviewFeedbackSchema),
					}),
				),
			saveGadgetFeedback: oc
				.route({
					method: "POST",
					path: "/reviews/gadgets/{gadgetId}/feedback",
					summary: "Save your review feedback from the workspace",
					description:
						"Writes the same per-reviewer, conflict-checked feedback record as the shared review link. Requires workspace access to the app and an active review link; never changes the source output.",
					mcp: {
						tool: "save_os_app_review_feedback",
						renameFrom: "reviews_save_gadget_feedback",
						scope: "mcp:apps.write",
					},
				})
				.input(reviewGadgetInput.extend(reviewFeedbackFields))
				.output(z.object({ feedback: OsReviewFeedbackSchema })),
		}),
		shares: oc.router({
			client: oc.router({
				list: oc
					.route({
						method: "GET",
						path: "/client",
						summary:
							"List files available for a client share, existing client shares and what each client commented or approved",
						mcp: { tool: "list_os_client_shares", scope: "mcp:apps.read" },
					})
					.input(z.strictObject({ workspaceId: z.uuid() }))
					.output(
						z.object({
							files: z.array(OsClientShareFileSchema),
							shares: z.array(
								z.object({
									share: OsShareLinkSchema,
									plan: OsClientSharePlanSchema,
									/** What the client wrote or approved, each for one file version. */
									responses: z.array(OsClientShareResponseSchema),
								}),
							),
						}),
					),
				preview: oc
					.route({
						method: "POST",
						path: "/client/preview",
						summary:
							"Preview a named client's exact read-only file selection without granting access",
						mcp: { tool: "preview_os_client_share", scope: "mcp:apps.read" },
					})
					.input(OsClientShareDraftSchema)
					.output(OsClientShareReviewSchema),
				previewFile: oc
					.route({
						method: "POST",
						path: "/client/preview-file",
						summary:
							"Read one file using the same projection as a client share",
						mcp: {
							tool: "preview_os_client_share_file",
							scope: "mcp:apps.read",
						},
					})
					.input(
						z.strictObject({
							workspaceId: z.uuid(),
							outputId: z.uuid(),
							revisionId: z.uuid(),
						}),
					)
					.output(z.object({ content: z.unknown() })),
				create: oc
					.route({
						method: "POST",
						path: "/client",
						summary:
							"Grant one named client read-only access to only the reviewed file versions",
						mcp: {
							tool: "create_os_client_share",
							kind: "write",
							scope: "mcp:apps.write",
						},
					})
					.input(
						z.strictObject({
							workspaceId: z.uuid(),
							review: OsClientShareReviewSchema,
						}),
					)
					.output(z.object({ share: OsShareLinkSchema })),
			}),
			chats: oc.router({
				get: oc
					.route({
						method: "GET",
						path: "/chats",
						mcp: { hidden: true },
						summary: "Read one chat's guest link and waiting messages",
					})
					.input(GuestChatAddressSchema)
					.output(GuestChatStateSchema),
				create: oc
					.route({
						method: "POST",
						path: "/chats",
						mcp: { hidden: true },
						summary: "Share one chat with a guest for 24 hours",
					})
					.input(GuestChatAddressSchema)
					.output(
						z.object({
							shareId: z.string().uuid(),
							url: z.string().url(),
							expiresAt: z.string(),
						}),
					),
				stop: oc
					.route({
						method: "POST",
						path: "/chats/stop",
						mcp: { hidden: true },
						summary: "Stop sharing a chat",
					})
					.input(GuestChatAddressSchema)
					.output(
						z.object({
							stopped: z.boolean(),
							shareId: z.string().uuid().nullable(),
						}),
					),
				decide: oc
					.route({
						method: "POST",
						path: "/chats/decide",
						mcp: { hidden: true },
						summary: "Approve or dismiss a guest's message",
					})
					.input(GuestChatDecideSchema)
					.output(
						z.object({
							shareId: z.string().uuid(),
							decision: z.enum(["send", "dismiss"]),
							text: z
								.string()
								.nullable()
								.describe("The approved message; null when dismissed"),
						}),
					),
			}),
			create: oc
				.route({
					method: "POST",
					path: "/resources/{resourceType}/{resourceId}/shares",
					summary: "Create a governed Tedix OS share link",
					description:
						"Mints a role-aware living or pinned link. The returned token is the link's reusable secret, returned only in this answer; only its sha-256 hash persists. Outputs are viewer-only. A folder link needs the workspace id and folderPath, is viewer-only and opens only for people invited to it. App and workspace links use use/build roles without transferring owner credentials or connections. An App link that admits only invited people may use the edit role: an invited person whose email was checked can then change the App's files.",
					mcp: {
						tool: "create_os_share_link",
						kind: "write",
						scope: "mcp:apps.write",
					},
				})
				.input(createShareInput)
				.output(
					z.object({
						share: OsShareLinkSchema,
						/** The link's plaintext secret, returned only here; never retrievable again. */
						token: z.string(),
					}),
				),
			createProtected: oc
				.route({
					method: "POST",
					path: "/resources/{resourceType}/{resourceId}/protected-shares",
					summary: "Create a public file link that asks for a password",
					description:
						"For the OS share dialog only. A password is typed by the person and never passes through an agent tool call.",
					mcp: { hidden: true, scope: "mcp:apps.write" },
				})
				.input(createShareInput.safeExtend({ password: OsSharePasswordSchema }))
				.output(z.object({ share: OsShareLinkSchema, token: z.string() })),
			setPassword: oc
				.route({
					method: "PUT",
					path: "/shares/{shareId}/password",
					summary: "Set, change or remove a public file link's password",
					description:
						"For the OS share dialog only. Setting a password ends open sessions; null removes it.",
					mcp: { hidden: true, scope: "mcp:apps.write" },
				})
				.input(
					z.strictObject({
						shareId: z.string().uuid(),
						password: OsSharePasswordSchema.nullable(),
					}),
				)
				.output(
					z.object({
						share: OsShareLinkSchema,
						revokedSessionCount: z.number().int().nonnegative(),
					}),
				),
			publicLinks: oc
				.route({
					method: "GET",
					path: "/public-links",
					summary: "List your active public file links",
					description:
						"Every file link you made that anyone with the address can still open, newest first, with its end date, whether it asks for a password and when it was last opened. To set a password, tell the person to open the file, choose Share, then Edit settings on the link.",
					mcp: {
						tool: "list_my_public_file_links",
						kind: "read",
						scope: "mcp:apps.read",
					},
				})
				.input(z.strictObject({}))
				.output(
					z.object({
						items: z.array(
							z.object({
								share: OsShareLinkSchema,
								title: z.string(),
								lastOpenedAt: z.string().nullable(),
							}),
						),
					}),
				),
			openFile: oc
				.route({
					method: "GET",
					path: "/files/{outputId}/editor",
					summary: "Open the editor of one file shared with you",
					description:
						"For a file a colleague let you comment on or edit without its workspace. Returns what you may do and the editor's page code. Read and change the file itself with the usual file operations.",
					mcp: { hidden: true, scope: "mcp:apps.read" },
				})
				.input(z.strictObject({ outputId: z.string().uuid() }))
				.output(
					z.object({
						fileRole: OsShareFileRoleSchema.exclude(["view"]),
						workspaceId: z.string().uuid(),
						slot: z.string(),
						manifest: OsGadgetManifestSchema,
						files: z.record(z.string(), z.string()),
					}),
				),
			received: oc
				.route({
					method: "GET",
					path: "/received",
					summary: "List files, folders and apps shared with you by name",
					description:
						"What other people shared with the signed-in person through a link that admits only invited people, newest first. Only links that open right now are listed; each path opens the file, folder or app alone, without its workspace.",
					mcp: {
						tool: "list_files_shared_with_me",
						kind: "read",
						scope: "mcp:apps.read",
					},
				})
				.input(
					z.strictObject({
						excludeArchivedWorkspaceFiles: z
							.boolean()
							.optional()
							.describe("Skip files from archived workspaces in active Files."),
					}),
				)
				.output(z.object({ items: z.array(OsShareReceivedSchema) })),
			list: oc
				.route({
					method: "GET",
					path: "/resources/{resourceType}/{resourceId}/shares",
					summary: "List share links for a Tedix OS resource",
					description:
						"Returns every link minted for the output, newest first, including revoked and expired ones — the state fields say which still redeem. For how often a link was opened, call list_os_share_invitees with its id.",
					mcp: {
						tool: "list_os_share_links",
						kind: "read",
						scope: "mcp:apps.read",
					},
				})
				.input(listShareInput)
				.output(
					z.object({
						items: z.array(OsShareLinkSchema),
						publicFileSenderName: z
							.string()
							.nullable()
							.optional()
							.describe(
								"For files: the name a public link shows, or null when it shows the organization instead.",
							),
						guestRefusal: OsShareGuestRefusalSchema.nullable()
							.optional()
							.describe(
								"For an app: why people without a Tedix account cannot open it through a link, or null when they can. Absent for other resources.",
							),
						recipientAccounts: z.array(z.string()).optional(),
						guestLimits: z
							.object({
								hiddenFiles: z.number().int().nonnegative(),
								appsNeedingSignIn: z.number().int().nonnegative(),
							})
							.optional()
							.describe(
								"For a workspace: what an Anyone-with-the-link link leaves out. Files holding data from connected accounts are not shown, and apps that need sign-in are listed but do not open. Absent for other resources.",
							),
						connectedData: z
							.array(
								z.object({
									id: z.string(),
									name: z
										.string()
										.nullable()
										.describe(
											"Null once the source was removed from the workspace",
										),
									providerId: z.string(),
									personal: z
										.boolean()
										.describe(
											"True for one person's own account, false for an account the organization shares",
										),
									files: z.number().int().nonnegative(),
									apps: z.number().int().nonnegative(),
								}),
							)
							.optional()
							.describe(
								"For a workspace: the connected accounts and items its current files were made from and its apps may reach. Absent for other resources.",
							),
					}),
				),
			update: oc
				.route({
					method: "PATCH",
					path: "/shares/{shareId}",
					summary: "Change a share link's note, expiry, role or access",
					description:
						"Edits an active link in place: the link keeps working at the same permanent URL. Requires os:admin, or running the private workspace the link's file is in. Narrowing the role, tightening access, or bringing the expiry forward ends live redemption sessions; recipients reopen the same link at the new settings.",
					mcp: {
						tool: "update_os_share_link",
						renameFrom: "shares_update",
						scope: "mcp:apps.write",
						endpointScope: true,
						approvedMachineScopes: ["apps:write"],
					},
				})
				.input(
					z
						.object({
							shareId: z.string().uuid(),
							role: OsShareRoleSchema.optional().describe(
								"New authored role; outputs stay viewer, App and workspace links use or build; edit only on an invite-only App link",
							),
							guestSkillReadSlots: z
								.array(
									z
										.string()
										.regex(/^[a-z][a-z0-9_]*$/)
										.max(120),
								)
								.max(25)
								.optional()
								.describe(
									"Owner/admin approval for only these existing skills.read slots on this share and exact app revision. An empty list revokes previous approvals; changing app revisions or resource bindings requires approval again.",
								),
							access: OsShareAccessSchema.optional().describe(
								"Who may open the link; tightening ends live sessions",
							),
							note: z
								.string()
								.trim()
								.max(240)
								.nullable()
								.optional()
								.describe("New recipient-facing note; null or empty clears it"),
							expiresAt: z
								.string()
								.datetime({ offset: true })
								.nullable()
								.optional()
								.describe(
									"New future ISO-8601 expiry; null makes the link never expire",
								),
						})
						.strict(),
				)
				.output(
					z.object({
						share: OsShareLinkSchema,
						revokedSessionCount: z.number().int().nonnegative(),
					}),
				),
			previewRevoke: oc
				.route({
					method: "GET",
					path: "/shares/{shareId}/revocation-impact",
					summary: "Preview live sessions affected by share-link revocation",
					mcp: {
						tool: "preview_os_share_revocation",
						kind: "read",
						scope: "mcp:apps.read",
					},
				})
				.input(z.object({ shareId: z.string().uuid() }))
				.output(
					z.object({
						share: OsShareLinkSchema,
						activeSessionCount: z.number().int().nonnegative(),
					}),
				),
			previewChange: oc
				.route({
					method: "POST",
					path: "/shares/{shareId}/change-impact",
					summary: "Preview who loses or gains access before a share change",
					description:
						"Changes nothing. Says who would no longer be able to open the shared file or app, and who newly could, if the link's audience changed, an invited person were removed, or the link were turned off or on. Invited people who still reach it through the workspace are counted apart.",
					mcp: {
						tool: "preview_os_share_change",
						kind: "read",
						scope: "mcp:apps.write",
						endpointScope: true,
						approvedMachineScopes: ["apps:write"],
					},
				})
				.input(
					z
						.object({ shareId: z.string().uuid(), change: OsShareChangeSchema })
						.strict(),
				)
				.output(
					z.object({
						loses: OsShareAudienceSchema,
						gains: OsShareAudienceSchema,
						remaining: OsShareAudienceSchema.describe(
							"Who the link reaches once the change is made",
						),
						keepThroughWorkspace: z
							.number()
							.int()
							.nonnegative()
							.describe(
								"Invited people the link would drop who still open it as members of the workspace",
							),
						openNow: z
							.number()
							.int()
							.nonnegative()
							.describe(
								"Pages showing it within the last minute that the change would close; zero when it closes none",
							),
					}),
				),
			revoke: oc
				.route({
					method: "POST",
					path: "/shares/{shareId}/revoke",
					summary: "Revoke a Tedix OS share link",
					description:
						"Stamps revokedAt so the link never redeems again. Idempotent: revoking an already-revoked link keeps the original timestamp.",
					mcp: {
						tool: "revoke_os_share_link",
						writeRisk: "high",
						kind: "write",
						scope: "mcp:apps.admin",
					},
				})
				.input(z.object({ shareId: z.string().uuid() }))
				.output(
					z.object({
						share: OsShareLinkSchema,
						revokedSessionCount: z.number().int().nonnegative(),
					}),
				),
			setDisabled: oc
				.route({
					method: "POST",
					path: "/shares/{shareId}/disabled",
					summary: "Turn a share link off or back on, keeping its address",
					description:
						"Unlike revocation, turning a link off is reversible: it stops redeeming and ends live sessions, but the address stays reserved and turning it back on revives the same address with no new id.",
					mcp: {
						hidden: true,
						retired: true,
						tool: "set_os_share_link_disabled",
						kind: "write",
						scope: "mcp:apps.admin",
					},
				})
				.input(
					z
						.object({
							shareId: z.string().uuid(),
							disabled: z
								.boolean()
								.describe(
									"true turns the link off; false turns it back on at the same address",
								),
						})
						.strict(),
				)
				.output(
					z.object({
						share: OsShareLinkSchema,
						revokedSessionCount: z.number().int().nonnegative(),
					}),
				),
			restrict: oc
				.route({
					method: "POST",
					path: "/shares/{shareId}/policy",
					summary: "Narrow a share link after a policy observation",
					description:
						"Sets a monotonic policy maximum role. The effective role may stay unchanged or tighten, but an existing ceiling can never be cleared or widened. Tightening revokes existing redemption sessions.",
					mcp: {
						hidden: true,
						retired: true,
						tool: "restrict_os_share_link",
						kind: "write",
						scope: "mcp:apps.write",
					},
				})
				.input(
					z.object({
						shareId: z.string().uuid(),
						maxRole: OsShareRoleSchema.describe(
							"New policy ceiling; it must be at or below both the authored role and any existing ceiling",
						),
						reason: z
							.string()
							.trim()
							.min(1)
							.max(1000)
							.describe(
								"Auditable reason for setting or reaffirming the ceiling",
							),
					}),
				)
				.output(
					z.object({
						share: OsShareLinkSchema,
						revokedSessionCount: z.number().int().nonnegative(),
					}),
				),
			delete: oc
				.route({
					method: "DELETE",
					path: "/shares/{shareId}",
					summary: "Permanently delete a Tedix OS share link",
					description:
						"Requires os:admin, or running the private workspace the link's file is in. Revokes the link if needed — the permanent-forever counterpart to turning it off — then deletes its row, so a new link mints a new address.",
					mcp: {
						hidden: true,
						retired: true,
						tool: "delete_os_share_link",
						kind: "destructive",
						scope: "mcp:apps.admin",
					},
				})
				.input(z.object({ shareId: z.string().uuid() }))
				.output(z.object({ deleted: z.literal(true) })),
			people: oc.router({
				add: oc
					.route({
						method: "POST",
						path: "/people",
						summary: "Share a file, app or folder with a person by name",
						description:
							"Gives one member of your organization access to one file, app or folder, and tells them. It uses the newest link that admits only invited people and makes one when there is none. For a file, `fileRole` says what they may do; adding someone again with another `fileRole` changes it. When the name fits more than one person it changes nothing and returns `which_person`: ask which one is meant, then call again with that email address.",
						mcp: {
							tool: "add_person_to_share",
							kind: "write",
							scope: "mcp:apps.write",
							endpointScope: true,
							approvedMachineScopes: ["apps:write"],
						},
					})
					.input(
						sharePersonInput
							.extend({
								note: invitationNote,
								fileRole: OsShareFileRoleSchema.optional().describe(
									"For a file: view, comment or edit. Leave out to let them view, or to keep what they have.",
								),
							})
							.refine(folderPathFits, FOLDER_PATH_REFUSAL)
							.refine(
								(input) => input.resourceType === "output" || !input.fileRole,
								{
									path: ["fileRole"],
									message: "Only a file has the levels view, comment and edit",
								},
							),
					)
					.output(
						z.discriminatedUnion("status", [
							z.object({
								status: z.literal("added"),
								shareId: z.string().uuid(),
								url: z.string(),
								invitee: OsShareInviteeSchema,
							}),
							whichPersonOutput,
						]),
					),
				remove: oc
					.route({
						method: "POST",
						path: "/people/remove",
						summary: "Stop sharing a file, app or folder with a person",
						description:
							"Takes one person off the links that admit only invited people to this file, app or folder. `stillOpensThrough` names other ways they can still open it: the workspace, a shared folder, or a link for a wider group. When the name fits more than one invited person it changes nothing and returns `which_person`.",
						mcp: {
							tool: "remove_person_from_share",
							kind: "destructive",
							scope: "mcp:apps.write",
							endpointScope: true,
							approvedMachineScopes: ["apps:write"],
						},
					})
					.input(sharePersonInput.refine(folderPathFits, FOLDER_PATH_REFUSAL))
					.output(
						z.discriminatedUnion("status", [
							z.object({
								status: z.literal("removed"),
								name: z.string().nullable(),
								email: z.string().nullable(),
								stillOpensThrough: z.array(
									z.enum(["workspace", "folder", "link"]),
								),
							}),
							whichPersonOutput,
						]),
					),
			}),
			invitees: oc.router({
				list: oc
					.route({
						method: "GET",
						path: "/shares/{shareId}/invitees",
						summary: "List who a share link admits and how often it was opened",
						description:
							"`openHistory` says how many times the link was opened and when last. For an organization link it also names the colleagues who opened it; a visitor through a link for anyone is never identified. For an invited link `items` is the invite list and `opens` says who opened it and when.",
						mcp: {
							tool: "list_os_share_invitees",
							kind: "read",
							scope: "mcp:apps.write",
							endpointScope: true,
							approvedMachineScopes: ["apps:write"],
						},
					})
					.input(inviteeScopeInput.strict())
					.output(
						z.object({
							items: z.array(OsShareInviteeSchema),
							opens: z
								.array(
									z.object({
										email: z.string().nullable(),
										openedAt: z.string(),
									}),
								)
								.optional(),
							openHistory: z
								.object({
									count: z.number().int().nonnegative(),
									lastOpenedAt: z.string().nullable(),
									colleagues: z
										.array(
											z.object({
												name: z.string().nullable(),
												email: z.string(),
												count: z.number().int().positive(),
												lastOpenedAt: z.string(),
											}),
										)
										.optional(),
								})
								.optional(),
						}),
					),
				add: oc
					.route({
						method: "POST",
						path: "/shares/{shareId}/invitees",
						summary: "Invite a person to a share link",
						description:
							"Adds an email to the link's invite list. A matching Tedix account is bound by user id as well, so the person is admitted whichever identity their session carries. Adding the same email twice returns the existing row, with `fileRole` changed when it is given.",
						mcp: {
							hidden: true,
							retired: true,
							tool: "add_os_share_invitee",
							kind: "write",
							scope: "mcp:apps.admin",
						},
					})
					.input(
						inviteeScopeInput
							.extend({
								email: z.string().trim().toLowerCase().email().max(320),
								note: invitationNote,
								fileRole: OsShareFileRoleSchema.optional().describe(
									"For a file: what this person may do. Comment and edit need a member of the same organization. Leave out to keep what they have.",
								),
							})
							.strict(),
					)
					.output(z.object({ invitee: OsShareInviteeSchema })),
				remove: oc
					.route({
						method: "DELETE",
						path: "/shares/{shareId}/invitees/{inviteeId}",
						summary: "Remove a person from a share link",
						description:
							"Every session read rechecks the invite list, so removal takes effect on the person's next read.",
						mcp: {
							hidden: true,
							retired: true,
							tool: "remove_os_share_invitee",
							kind: "write",
							scope: "mcp:apps.admin",
						},
					})
					.input(
						inviteeScopeInput.extend({ inviteeId: z.string().uuid() }).strict(),
					)
					.output(z.object({ removed: z.boolean() })),
			}),
		}),
	});
