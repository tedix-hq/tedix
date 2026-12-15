export const FLOW_CATALOG_TOOLS = {
	run: {
		name: "Run Ephemeral Flow Workflow",
		description:
			"Record source as an EPHEMERAL draft skill automation (a scripts/workflow.ts file) and start it in one call. Use for ~10+ step jobs (sweeps, watches, migrations, fan-out judging): the steps run in a durable Cloudflare Workflow OFF your context window; only the bounded return value comes back. Returns { skillId, runId } immediately — poll flow.status later, never busy-wait in the same execution.",
		parameters: {
			type: "object",
			properties: {
				source: {
					type: "string",
					description:
						"Workflow module: export default { async run(event, step, env) { ... } } using step.do/sleep and env.MCP.<ns>.<tool>(args) for capabilities declared below.",
				},
				skillId: {
					type: "string",
					description:
						"Existing skill id to rerun without recording a new draft.",
				},
				name: {
					type: "string",
					description:
						"With source: the new draft's name. Alone (no source or skillId): the saved flow to start; params are checked against its inputs schema.",
				},
				description: { type: "string" },
				skillDoc: {
					type: "string",
					description:
						"Complete SKILL.md content, including frontmatter. Use when the caller already has a manifest that must be preserved verbatim; otherwise capabilities is rendered into a minimal document.",
				},
				capabilities: {
					type: "object",
					description:
						'Capability manifest, e.g. { "mcp": { "firecrawl": ["firecrawl_scrape"] }, "reason": { "maxCalls": 4 } }. Undeclared namespaces throw CAPABILITY_NOT_DECLARED at runtime.',
				},
				params: { type: "object" },
				workItemId: {
					type: "string",
					description:
						"Canonical Work Item to pin at admission and propagate to every flow tool call and artifact receipt.",
				},
				tediSlug: {
					type: "string",
					description: "Tedi namespace that owns the run (default cto).",
				},
				reason: { type: "string" },
			},
			required: [],
		},
	},
	save: {
		name: "Save Flow Workflow As Draft Skill",
		description:
			"Save an explicit workflow module (export default { async run(event, step, env) { ... } }) as a draft skill tagged code-saved without running it, with an optional inputs schema for its params. Returns { skillId, revision }; run it later with flow.run({ name, params }).",
		parameters: {
			type: "object",
			properties: {
				source: {
					type: "string",
					description:
						"Workflow module in the flow.run source shape. Sandbox code is not accepted or translated.",
				},
				name: { type: "string" },
				description: { type: "string" },
				inputs: {
					type: "object",
					description:
						'JSON Schema (type "object") for the run params, e.g. { type: "object", properties: { day: { type: "string" } }, required: ["day"] }. flow.run({ name }) checks params against it.',
				},
				skillDoc: { type: "string" },
				capabilities: { type: "object" },
			},
			required: ["source", "name"],
		},
	},
	saved: {
		name: "List Saved Flows",
		description:
			"List saved flows (flow.save drafts) the caller can read, newest first, with each one's inputs schema. Start one with flow.run({ name, params }).",
		parameters: {
			type: "object",
			properties: {
				query: {
					type: "string",
					description: "Optional text to match in the name or description.",
				},
				limit: {
					type: "integer",
					minimum: 1,
					maximum: 50,
					description: "Default 20.",
				},
			},
		},
	},
	remove: {
		name: "Remove Saved Flow",
		description:
			"Archive a saved flow by name or skillId. Organization owners and admins only; it can be restored.",
		parameters: {
			type: "object",
			properties: {
				name: { type: "string" },
				skillId: { type: "string" },
				acknowledgeUsedBy: {
					type: "array",
					items: { type: "string" },
					description:
						"Names of users the archive affects, when the skill is still used.",
				},
			},
		},
	},
	status: {
		name: "Poll Flow Run Status",
		description:
			"Compact lifecycle poll for a flow run: { status, output, error, durationMs }. Terminal: completed | failed | canceled.",
		parameters: {
			type: "object",
			properties: {
				runId: { type: "string" },
				tediSlug: { type: "string" },
			},
			required: ["runId"],
		},
	},
	inspect: {
		name: "Inspect Flow Run Evidence",
		description:
			"Full evidence view of a flow run (steps, receipts, artifacts, warnings). Use on FAILURE, not per poll.",
		parameters: {
			type: "object",
			properties: {
				runId: { type: "string" },
				tediSlug: { type: "string" },
			},
			required: ["runId"],
		},
	},
	watch: {
		name: "Watch Work Item Status",
		description:
			"Durable status watch off your context: checks one Work Item's status every N seconds (>= 15 s) until an until rule matches, maxChecks (<= 100) is used or the deadline (<= 24 h) passes. Returns { runId } at once; read the outcome with flow.status.",
		parameters: {
			type: "object",
			properties: {
				check: {
					type: "object",
					description:
						'{ callable: "work.item_status", args: { workItemId } }. No other checks are supported yet.',
				},
				until: {
					type: "object",
					description:
						"JSON rule on the status { workItemId, disposition, updatedAt }: { path, in } | { path, eq } | { path, gte }.",
				},
				every: {
					type: ["number", "string"],
					description: 'Seconds, or e.g. "30 s", "5 minutes". At least 15 s.',
				},
				maxChecks: { type: "number", description: "1 to 100 (default 100)." },
				deadline: {
					type: ["number", "string"],
					description: "Up to 24 hours (default every x maxChecks).",
				},
				tediSlug: { type: "string" },
				reason: { type: "string" },
			},
			required: ["check", "until", "every"],
		},
	},
	promote: {
		name: "Ask Owners To Keep Flow",
		description:
			"Ask organization owners to keep a flow draft as a skill. Needs at least 3 completed runs; opens one approval request with those runs as evidence, and a repeat call returns the same request. Approving makes the draft active so it stops auto-archiving.",
		parameters: {
			type: "object",
			properties: {
				skillId: {
					type: "string",
					description: "The flow draft's skillId, as returned by flow.run.",
				},
				reason: {
					type: "string",
					description: "Optional note for the owners: why it is worth keeping.",
				},
				tediSlug: { type: "string" },
			},
			required: ["skillId"],
		},
	},
	cancel: {
		name: "Cancel Flow Run",
		description: "Stop a flow run (a watch or a flow.run job).",
		parameters: {
			type: "object",
			properties: {
				runId: { type: "string" },
				tediSlug: { type: "string" },
				reason: { type: "string" },
			},
			required: ["runId"],
		},
	},
	list: {
		name: "List Flow Runs",
		description: "List recent automation runs for the selected tedi.",
		parameters: {
			type: "object",
			properties: {
				limit: {
					type: "integer",
					minimum: 1,
					maximum: 100,
					description: "Default 15.",
				},
				tediSlug: { type: "string" },
			},
		},
	},
} satisfies Record<
	string,
	{
		name: string;
		description: string;
		parameters: Record<string, unknown>;
	}
>;
