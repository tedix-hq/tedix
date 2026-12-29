import "../utils/mcp-route-meta";
import "@orpc/openapi/extensions/route";
import { oc } from "@orpc/contract";
import { baseErrors } from "../errors";
import {
	ClaimSharedBrowserCallsInputSchema,
	ClaimMachineToolCallsInputSchema,
	ClaimMachineToolCallsResultSchema,
	ListMachineToolCallsInputSchema,
	ListMachineToolCallsResultSchema,
	MachineToolCallSchema,
	ReadMachineCallReceiptsInputSchema,
	ReadMachineCallReceiptsResultSchema,
	ReadMachineToolCallInputSchema,
	RequestMachineToolCallInputSchema,
	RequestMachineToolCallResultSchema,
} from "../schemas/machine-tool-calls";
import {
	LinkMachineDeviceInputSchema,
	LinkMachineDeviceResultSchema,
	ListMachineDevicesResultSchema,
	ListMachinesResultSchema,
	RevokeMachineDeviceInputSchema,
	RevokeMachineDeviceResultSchema,
} from "../schemas/machines";
import {
	MachineStateSnapshotSchema,
	RestoreMachineStateInputSchema,
	RestoreMachineStateResultSchema,
} from "../schemas/machine-state-snapshot";
import {
	ReadBrowserChatResultSchema,
	ReadBrowserChatInputSchema,
} from "../schemas/machine-tool-inputs";
import {
	CreateMachineToolGrantInputSchema,
	CreateMachineToolGrantsResultSchema,
	ListMachineToolGrantsInputSchema,
	ListMachineToolGrantsResultSchema,
	MachineToolGrantSchema,
	RevokeMachineToolGrantInputSchema,
} from "../schemas/machine-grants";

export const machinesContract = oc
	.route({ tags: ["machines"], prefix: "/machines" })
	.errors(baseErrors)
	.router({
		list: oc
			.route({
				mcp: { tool: "list_machines", kind: "read" },
				method: "GET",
				path: "" as `/${string}`,
				summary: "List machines",
				description:
					"List the machines whose runners report to this organization, with the agents each one runs, the tools it accepts and whether it is online.",
			})
			.output(ListMachinesResultSchema),
		requestToolCall: oc
			.route({
				mcp: { tool: "request_machine_tool", kind: "write" },
				method: "POST",
				path: "/tool-calls",
				summary: "Queue a tool call for a machine",
				description:
					"Queue one tool call for a named machine: read a file, search code, list or read commits, read CI runs or a CI job log, read the state of its runners, or wake a runner to check one Work Item. A machine whose owner switched the write tools on also accepts: open or close a workspace (its own checkout of the repository), write or edit a file in it, run a command in it, and on a Mac keep a live terminal open between calls. Refused when the machine is unknown, offline or does not accept the tool. Read the result with read_machine_tool_call.",
			})
			.errors({
				PRECONDITION_FAILED: {
					message:
						"Tedix could not identify the computer's owner, so it cannot request write approval.",
				},
			})
			.input(RequestMachineToolCallInputSchema)
			.output(RequestMachineToolCallResultSchema),
		readToolCall: oc
			.route({
				mcp: { tool: "read_machine_tool_call", kind: "read" },
				method: "GET",
				path: "/tool-calls/{callId}",
				summary: "Read a machine tool call",
				description:
					"Read the state and result of a tool call queued for a machine. Only the one who queued it, or an organization admin, may read it.",
			})
			.input(ReadMachineToolCallInputSchema)
			.output(MachineToolCallSchema),
		readCallReceipts: oc
			.route({
				mcp: { tool: "read_machine_call_receipts", kind: "read" },
				method: "POST",
				path: "/call-receipts",
				summary: "Read receipts for the machine calls a reviewed Work cites",
				description:
					"For an independent Check with a current Attempt: confirm the tool, machine, runner, outcome and times of the machine calls that the Work under review cites as `machine-call:<id>` evidence. Returns no input, output or error text, and nothing about a call that Work does not cite.",
			})
			.input(ReadMachineCallReceiptsInputSchema)
			.output(ReadMachineCallReceiptsResultSchema),
		browserChat: oc
			.route({
				mcp: { hidden: true },
				method: "GET",
				path: "/browser-chat",
				summary: "Read the key of a chat for a shared browser tab",
				description:
					"Names the open chat's tedi and tab key for a signed-in person. Returns null when unavailable. A shared-only key cannot reach agent-opened tabs. Refused for agents.",
			})
			.input(ReadBrowserChatInputSchema)
			.output(ReadBrowserChatResultSchema),
		listDevices: oc
			.route({
				mcp: { tool: "list_machine_devices", kind: "read" },
				method: "GET",
				path: "/devices",
				summary: "List linked Macs",
				description:
					"List the Macs members linked to this organization from the Tedix Desktop app, with who linked each one and when. A revoked Mac is not listed.",
			})
			.output(ListMachineDevicesResultSchema),
		linkDevice: oc
			.route({
				mcp: { tool: "link_machine_device", kind: "write" },
				method: "POST",
				path: "/devices",
				summary: "Link this Mac",
				description:
					"Called by the signed-in Tedix Desktop app. Links the Mac it runs on to the organization and returns its device key once; the Mac's runner then claims tool calls only with that key. A name another linked Mac already uses gets a number added, so the two stay separate.",
			})
			.input(LinkMachineDeviceInputSchema)
			.output(LinkMachineDeviceResultSchema),
		revokeDevice: oc
			.route({
				mcp: { tool: "revoke_machine_device", kind: "write" },
				method: "POST",
				path: "/devices/{deviceId}/revoke",
				summary: "Revoke a linked Mac",
				description:
					"Remove a linked Mac. From then on Tedix refuses its runner's claims and queues no calls for it. The person who linked it, or an organization owner or admin, may revoke it.",
			})
			.input(RevokeMachineDeviceInputSchema)
			.output(RevokeMachineDeviceResultSchema),
		listToolCalls: oc
			.route({
				mcp: { tool: "list_machine_tool_calls", kind: "read" },
				method: "GET",
				path: "/tool-calls",
				summary: "List machine tool calls with their input",
				description:
					"List the tool calls that members and agents asked this organization's machines to make, oldest first by default, with each call's input: the command, file path or file content sent to the machine. By default it lists only calls that change a workspace or run a command, made in the last 24 hours; a range may cover at most 7 days. The machine's answer is never listed, only its length. Follow nextCursor with the same filters to read the next page. To check a call against the change record, hash its input: it equals the argsHash of the record whose traceId is the call id. Only an active owner or admin of the organization can call it.",
			})
			.input(ListMachineToolCallsInputSchema)
			.output(ListMachineToolCallsResultSchema),
		claimSharedBrowserCalls: oc
			.route({
				mcp: { tool: "claim_shared_browser_calls", kind: "write" },
				method: "POST",
				path: "/tool-calls/shared-browser",
				summary: "Collect requests for a shared browser tab",
				description:
					"Tedix Desktop checks for browser requests in the shared chat and returns results for those tabs only.",
			})
			.input(ClaimSharedBrowserCallsInputSchema)
			.output(ClaimMachineToolCallsResultSchema),
		claimToolCalls: oc
			.route({
				mcp: { tool: "claim_machine_tool_calls", kind: "write" },
				method: "POST",
				path: "/tool-calls/claim",
				summary: "Claim tool calls for a machine",
				description:
					"Called by the runner on a machine. Stores the results of calls it claimed earlier, then hands over the next waiting calls for that machine, oldest first.",
			})
			.input(ClaimMachineToolCallsInputSchema)
			.output(ClaimMachineToolCallsResultSchema),
		exportState: oc
			.route({
				mcp: { tool: "export_machine_state", kind: "read" },
				method: "GET",
				path: "/state",
				summary: "Export the machine state",
				description:
					"Export the organization's queued machine calls with their input and results, workstation lease payloads and connection lease epochs from its own store. Only an active owner or admin can call it, and only for an organization that keeps this state in its own store.",
			})
			.output(MachineStateSnapshotSchema),
		restoreState: oc
			.route({
				mcp: { tool: "restore_machine_state", kind: "write" },
				method: "POST",
				path: "/state/restore",
				summary: "Restore the machine state",
				description:
					"Restore an exported machine state into the organization's own store. It only fills gaps: a finished call is never reopened and a connection lease epoch never moves back. Sending the same restoreId again changes nothing. Only an active owner or admin can call it.",
			})
			.input(RestoreMachineStateInputSchema)
			.output(RestoreMachineStateResultSchema),
		listGrants: oc
			.route({
				mcp: { tool: "list_machine_grants", kind: "read" },
				method: "GET",
				path: "/grants",
				summary: "List machine grants",
				description:
					"List the standing grants that let a tedi use a tool on a machine without asking each time, such as run_command(git status:*), with when each one ends. A machine's owner sees the grants for their machines; an organization owner or admin sees every grant.",
			})
			.input(ListMachineToolGrantsInputSchema)
			.output(ListMachineToolGrantsResultSchema),
		createGrant: oc
			.route({
				mcp: { tool: "grant_machine_tool", kind: "write" },
				method: "POST",
				path: "/grants",
				summary: "Grant a tedi a machine tool",
				description:
					"Let one tedi use one tool on one machine for a limited time, two hours unless another duration is given and at most 30 days. Narrow it to one approved folder and, for run_command, one command or up to 20 commands at once: `git status` runs only that, `git status:*` also takes arguments, and never a command with ; & | ` $ < > ( ). Each command becomes its own grant, listed and revoked apart, and each call it covers is recorded with the grant's id. Live terminals need their own terminal_open grant; a run_command or write_tools grant never covers them. Only the machine's signed-in owner can grant. The machine must still accept the tool.",
			})
			.input(CreateMachineToolGrantInputSchema)
			.output(CreateMachineToolGrantsResultSchema),
		revokeGrant: oc
			.route({
				mcp: { tool: "revoke_machine_grant", kind: "write" },
				method: "POST",
				path: "/grants/{grantId}/revoke",
				summary: "Revoke a machine grant",
				description:
					"End a machine grant now. The machine's owner, or an organization owner or admin, can revoke it. Calls already queued still run.",
			})
			.input(RevokeMachineToolGrantInputSchema)
			.output(MachineToolGrantSchema),
	});
