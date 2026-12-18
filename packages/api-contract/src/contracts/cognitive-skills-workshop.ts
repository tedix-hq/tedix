import "../utils/mcp-route-meta";
import "@orpc/openapi/extensions/route";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { CognitiveVisibilitySchema } from "@tedix/api-contract/schemas/knowledge-entry";
import {
	SkillEntrySchema,
	WorkspaceSkillDraftTargetSchema,
	WorkspaceSkillDraftGrantReadInputSchema,
	WorkspaceSkillDraftGrantSchema,
	WorkspaceSkillDraftGrantInputSchema,
	WorkspaceSkillDraftInputSchema,
	WorkspaceSkillDraftResultSchema,
	WorkspaceSkillDraftProposalRefSchema,
	WorkspaceSkillDraftListSchema,
} from "@tedix/api-contract/schemas/cognitive";
import {
	SkillLifecycleStateSchema,
	SkillPromotionCandidateSchema,
	RequestSkillDraftPromotionInputSchema,
	SkillDraftPromotionRequestSchema,
} from "@tedix/api-contract/schemas/skill-lifecycle-schemas";
import {
	ProposeWorkflowImprovementInputSchema,
	SkillPremortemGateShape,
	SkillWorkshopProposalRefSchema,
	SkillWorkshopProposeInputSchema,
	SkillsMineCandidatesInputSchema,
	SkillsMineCandidatesOutputSchema,
	SkillWorkshopReviseInputSchema,
	SkillWorkshopReviewSchema,
	SkillWorkflowImprovementGovernanceSchema,
	SkillWorkflowImprovementValidationSchema,
} from "@tedix/api-contract/schemas/cognitive-skills";

export function createSkillWorkshopProcedures() {
	return {
		listWorkspaceDraftProposals: oc
			.route({
				mcp: { kind: "read", endpointScope: "mcp:apps.read" },
				method: "POST",
				path: "/skills/workspace-drafts/list",
				tags: ["cognitive"],
				summary:
					"List your pending workspace skill proposals; administrators see all",
			})
			.input(WorkspaceSkillDraftTargetSchema)
			.output(WorkspaceSkillDraftListSchema),
		getWorkspaceDraftProposal: oc
			.route({
				mcp: { kind: "read", endpointScope: "mcp:apps.read" },
				method: "POST",
				path: "/skills/workspace-drafts/get",
				tags: ["cognitive"],
				summary: "Read a saved workspace skill proposal for review",
			})
			.input(WorkspaceSkillDraftProposalRefSchema)
			.output(WorkspaceSkillDraftResultSchema),
		withdrawWorkspaceDraftProposal: oc
			.route({
				mcp: { kind: "write", endpointScope: "mcp:skills.write" },
				method: "POST",
				path: "/skills/workspace-drafts/withdraw",
				tags: ["cognitive"],
				summary: "Withdraw your own pending draft while retaining its history",
			})
			.input(WorkspaceSkillDraftProposalRefSchema)
			.output(WorkspaceSkillDraftResultSchema),
		getWorkspaceDraftGrant: oc
			.route({
				mcp: { kind: "read", endpointScope: "mcp:apps.read" },
				method: "POST",
				path: "/skills/workspace-drafts/access",
				tags: ["cognitive"],
				summary:
					"Check draft access; human administrators may inspect another member",
			})
			.input(WorkspaceSkillDraftGrantReadInputSchema)
			.output(
				z.object({
					grant: WorkspaceSkillDraftGrantSchema.nullable(),
					effective: z.boolean(),
				}),
			),
		setWorkspaceDraftGrant: oc
			.route({
				mcp: { kind: "destructive", endpointScope: "mcp:settings.admin" },
				method: "POST",
				path: "/skills/workspace-drafts/grant",
				tags: ["cognitive"],
				summary:
					"Grant or revoke one member's draft-only access to a linked skill",
			})
			.input(WorkspaceSkillDraftGrantInputSchema)
			.output(z.object({ grant: WorkspaceSkillDraftGrantSchema })),
		proposeWorkspaceRevision: oc
			.route({
				mcp: { kind: "write", endpointScope: "mcp:skills.write" },
				method: "POST",
				path: "/skills/workspace-drafts/propose",
				tags: ["cognitive"],
				summary:
					"Propose a separate draft revision of one workspace-linked skill",
				description:
					"Requires an unexpired administrator grant for this member, workspace and resource. Never edits the live skill, changes its schedule, runs code or activates the proposal.",
			})
			.input(WorkspaceSkillDraftInputSchema)
			.output(WorkspaceSkillDraftResultSchema),
		proposeWorkshop: oc
			.route({
				method: "POST",
				path: "/skills/workshop/propose",
				tags: ["cognitive"],
				summary: "Create a tedi-scoped Skill Workshop proposal",
				description:
					"Creates a tedi-scoped draft skill proposal. The proposal is not active org guidance until applyWorkshop promotes it into the baseline skill library.",
			})
			.input(SkillWorkshopProposeInputSchema)
			.output(z.object({ entry: SkillEntrySchema })),

		mineCandidates: oc
			.route({
				mcp: { tool: "mine_skill_candidates", kind: "write" },
				method: "POST",
				path: "/skills/mine-candidates",
				tags: ["cognitive"],
				summary:
					"Mine recurring tool-call routines into Skill Workshop proposals",
				description:
					"Deterministic trajectory miner (WS2): extracts recurring successful tool-call sequences from WS1 evidence-linked rationale episodes and creates tedi-scoped draft Skill Workshop proposals (with toolIds and run evidence) for routines that recur in >=3 distinct proof-carrying runs. Never auto-applies; apply_skill_proposal remains the disposer gate (human/apikey, or a tedi distinct from the proposal author).",
			})
			.input(SkillsMineCandidatesInputSchema)
			.output(SkillsMineCandidatesOutputSchema),

		proposeWorkflowImprovement: oc
			.route({
				mcp: { tool: "propose_skill_workflow_improvement", kind: "write" },
				method: "POST",
				path: "/skills/workflow-improvements/propose",
				tags: ["cognitive"],
				summary:
					"Propose a validated workflow revision from observed run evidence",
				description:
					"Creates a tedi-owned draft against the exact skill revision observed by baselineRunId. It cannot activate itself.",
			})
			.input(ProposeWorkflowImprovementInputSchema)
			.output(
				z.object({
					proposal: SkillEntrySchema,
					validation: SkillWorkflowImprovementValidationSchema,
					governance: SkillWorkflowImprovementGovernanceSchema,
				}),
			),

		inspectWorkflowImprovement: oc
			.route({
				mcp: { tool: "inspect_skill_workflow_improvement", kind: "read" },
				method: "GET",
				path: "/skills/workflow-improvements/inspect",
				tags: ["cognitive"],
				summary: "Inspect a workflow improvement proposal and its baseline",
			})
			.input(z.object({ id: z.string().min(1), tediId: z.string().optional() }))
			.output(
				z.object({
					proposal: SkillEntrySchema,
					baseline: SkillEntrySchema,
					validation: SkillWorkflowImprovementValidationSchema,
					stale: z.boolean(),
					governance: SkillWorkflowImprovementGovernanceSchema,
				}),
			),

		activateWorkflowImprovement: oc
			.route({
				mcp: { tool: "activate_skill_workflow_improvement", kind: "write" },
				method: "POST",
				path: "/skills/workflow-improvements/activate",
				tags: ["cognitive"],
				summary: "Activate a certified workflow improvement",
				description:
					"Updates the canonical baseline in place only when the baseline revision is unchanged and a completed run of this proposal reports passing correctness certification. Any authorized caller, human or agent, may activate; the activation is recorded in the revision reasoning.",
			})
			.input(
				z.object({
					id: z.string().min(1),
					certificationRunId: z.string().min(1),
					reason: z.string().min(1).max(4000),
				}),
			)
			.output(
				z.object({
					baseline: SkillEntrySchema,
					proposal: SkillEntrySchema,
					governance: SkillWorkflowImprovementGovernanceSchema,
				}),
			),

		inspectWorkshop: oc
			.route({
				method: "GET",
				path: "/skills/workshop/inspect",
				tags: ["cognitive"],
				summary: "Inspect a Skill Workshop proposal without mutation",
			})
			.input(SkillWorkshopProposalRefSchema)
			.output(
				z.object({
					entry: SkillEntrySchema,
					validation: z.object({
						valid: z.boolean(),
						errors: z.array(
							z.object({
								code: z.string(),
								message: z.string(),
								path: z.string().optional(),
							}),
						),
						warnings: z.array(
							z.object({
								code: z.string(),
								message: z.string(),
								path: z.string().optional(),
							}),
						),
					}),
					promotion: SkillWorkshopReviewSchema,
				}),
			),

		reviseWorkshop: oc
			.route({
				method: "PATCH",
				path: "/skills/workshop/revise",
				tags: ["cognitive"],
				summary: "Revise a pending Skill Workshop proposal",
			})
			.input(
				SkillWorkshopReviseInputSchema.omit({
					lifecycleState: true,
					// Revise always resets to draft (a demotion); the premortem gate
					// belongs to promote/apply/improve/crystallize.
					premortem: true,
					skipPremortemReason: true,
				}),
			)
			.output(z.object({ entry: SkillEntrySchema })),

		applyWorkshop: oc
			.route({
				method: "POST",
				path: "/skills/workshop/apply",
				tags: ["cognitive"],
				summary: "Apply a Skill Workshop proposal into the org skill library",
			})
			.input(
				SkillWorkshopProposalRefSchema.extend({
					visibility: CognitiveVisibilitySchema.optional().default("org"),
					lifecycleState: SkillLifecycleStateSchema.optional().describe(
						"Target lifecycle state. Defaults to active, while preserving proven/crystallized proposals.",
					),
					supersedesId: z.string().nullable().optional(),
					revisionReasoning: z
						.string()
						.optional()
						.describe("Reason this proposal is accepted into the org library"),
					...SkillPremortemGateShape,
				}),
			)
			.output(SkillWorkshopReviewSchema),

		rejectWorkshop: oc
			.route({
				method: "POST",
				path: "/skills/workshop/reject",
				tags: ["cognitive"],
				summary: "Reject a pending Skill Workshop proposal",
			})
			.input(
				z.object({
					id: z.string(),
					reason: z.string().min(1),
				}),
			)
			.output(
				z.object({
					entry: SkillEntrySchema.nullable(),
					removedId: z.string().optional(),
				}),
			),

		quarantineWorkshop: oc
			.route({
				method: "POST",
				path: "/skills/workshop/quarantine",
				tags: ["cognitive"],
				summary: "Quarantine a risky Skill Workshop proposal",
			})
			.input(
				z.object({
					id: z.string(),
					reason: z.string().min(1),
				}),
			)
			.output(z.object({ entry: SkillEntrySchema })),

		requestDraftPromotion: oc
			.route({
				method: "POST",
				path: "/skills/request-draft-promotion",
				tags: ["cognitive"],
				summary: "Ask organization owners to keep a flow draft as a skill",
				description:
					"Opens one approval request for a flow-ephemeral draft after it has completed enough runs, with those completed runs as evidence. A repeat call returns the same request. Approving it makes the draft active so it no longer auto-archives.",
			})
			.input(RequestSkillDraftPromotionInputSchema)
			.output(SkillDraftPromotionRequestSchema),

		listPromotionCandidates: oc
			.route({
				method: "GET",
				path: "/skills/list-promotion-candidates",
				tags: ["cognitive"],
				summary:
					"List tedi-scoped skills that are eligible for org-library promotion review.",
			})
			.input(
				z.strictObject({
					tediId: z
						.string()
						.optional()
						.describe(
							"Optional tedi ID. Omit to list candidates across the org.",
						),
					appId: z.string().optional(),
					appSlug: z.string().optional().describe("Human-friendly app slug"),
					lifecycleStates: z
						.array(SkillLifecycleStateSchema)
						.optional()
						.default(["active", "proven"])
						.describe("Candidate lifecycle states to include."),
					minSuccessCount: z
						.number()
						.min(0)
						.optional()
						.default(1)
						.describe("Minimum successful uses required for candidacy."),
					limit: z.number().min(1).max(200).optional().default(50),
					offset: z.number().min(0).optional().default(0),
				}),
			)
			.output(
				z.object({
					entries: z.array(SkillPromotionCandidateSchema),
					total: z.number(),
					limit: z.number(),
					offset: z.number(),
					minSuccessCount: z.number(),
					lifecycleStates: z.array(SkillLifecycleStateSchema),
				}),
			),

		promote: oc
			.route({
				method: "POST",
				path: "/skills/promote",
				tags: ["cognitive"],
				summary:
					"Promote a tedi-scoped candidate skill into a baseline org-library skill.",
			})
			.input(
				z.object({
					id: z.string().optional(),
					slug: z.string().optional(),
					dryRun: z.boolean().optional().default(true),
					visibility: CognitiveVisibilitySchema.optional().default("org"),
					lifecycleState: SkillLifecycleStateSchema.optional().describe(
						"Target lifecycle state. Defaults to active, while preserving proven/crystallized candidates.",
					),
					supersedesId: z
						.string()
						.nullable()
						.optional()
						.describe(
							"Optional baseline skill id that this promotion supersedes",
						),
					revisionReasoning: z
						.string()
						.optional()
						.describe("Reason this candidate is accepted into the org library"),
					force: z
						.boolean()
						.optional()
						.describe(
							"Human/operator override for execute-to-promote lifecycle gating. Requires user or API-key auth; rejected for agent-authenticated callers.",
						),
					...SkillPremortemGateShape,
				}),
			)
			.output(
				z.object({
					id: z.string(),
					applied: z.boolean(),
					changes: z.array(
						z.object({
							code: z.string(),
							field: z.string(),
							before: z.unknown().optional(),
							after: z.unknown().optional(),
							note: z.string().optional(),
						}),
					),
					entry: SkillEntrySchema.nullable(),
				}),
			),
	};
}
