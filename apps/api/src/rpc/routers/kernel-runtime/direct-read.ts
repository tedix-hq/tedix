/**
 * Explicit operator MCP reads.
 *
 * This is intentionally outside the Home planner: the caller supplies the
 * app, exact tool, and arguments, and the server re-checks the live MCP
 * catalog before execution. The MCP edge remains the authority for scopes,
 * connection credentials, and telemetry. We retain only a bounded durable
 * request/receipt in the Home transcript.
 */
import {
	askedConversation,
	showInAskedChat,
} from "../../../services/asked-chat";
import type {
	ExecuteHomeReadOnlyToolOutput,
	HomeReadOnlyApp,
} from "@tedix/api-contract/schemas/kernel-runtime";
import {
	BILLING_FIGURES_PATH,
	endpointReturnsBillingFigures,
} from "@tedix/api-contract/utils/billing-figure-tools";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import { homeRuntimeEventId } from "@tedix/api-contract/utils/runtime-events";
import { getAppsBySlugsWithTools } from "@tedix/db/queries/app-records";
import { getAppsByOrganization } from "@tedix/db/queries/apps";
import { getKernelRuntimeEventById } from "@tedix/db/queries/kernel-runtime-events/single-run-reads";
import type { BoundedMcpList } from "@tedix/mcp-shared/bounded-list";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { auditActor } from "../../audit-helpers";
import { retainKernelToolResult } from "../../../services/kernel-tool-result-retention";
import { AUTHZ } from "../../orpc-authorization";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { ensureHomeConversationAccess } from "../kernel/kernel-event-rows";
import {
	insertKernelRuntimeEvent,
	insertKernelRuntimeEventWithStatus,
} from "../kernel/kernel-event-writes";
import {
	nowIso,
	offsetIso,
	resolveOrganizationId,
} from "../kernel/runtime-shared";
import {
	appConnectionState,
	type DirectReadConnectionRequirement,
	directReadConnectionRequirement,
	reconcileLiveReadOnlyTools,
	resolveDirectReadConnectionState,
	storedReadOnly,
	type ToolConnectionState,
} from "./direct-read-catalog";
import {
	callDirectReadMcp,
	listLiveTools,
	type McpTool,
	type McpToolResult,
} from "./direct-read-mcp";
import {
	boundedStructured,
	boundedText,
	classifiedDirectReadFailure,
	directReadFenceIsStale,
	DirectReadFailure,
	messageFromDirectReadEvent,
	ownedHomeReadObservation,
	unwrapDirectReadToolResult,
	widgetMetadata,
} from "./direct-read-receipt";
import { authed } from "./procedures";

export const listReadOnlyToolsRoute = authed.listReadOnlyTools
	.use(AUTHZ.appsRead)
	.handler(async ({ context, input }): Promise<{ apps: HomeReadOnlyApp[] }> => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		const actingUserId = context.descopeUserId ?? context.user?.sub ?? null;
		const connectionStates = new Map<string, Promise<ToolConnectionState>>();
		const connectionState = (
			requirement: DirectReadConnectionRequirement | null,
		) => {
			const key = requirement
				? JSON.stringify([
						requirement.providerId,
						requirement.tokenScope,
						[...requirement.scopes].sort(),
					])
				: "none";
			const existing = connectionStates.get(key);
			if (existing) return existing;
			const pending = resolveDirectReadConnectionState({
				context,
				organizationId,
				actingUserId,
				requirement,
			});
			connectionStates.set(key, pending);
			return pending;
		};
		const apps = await getAppsByOrganization(context.db, organizationId);
		const surfaces = await getAppsBySlugsWithTools(
			context.db,
			apps.map((app) => ({
				slug: app.slug,
				hostOrganizationId: organizationId,
			})),
		);
		const resolvedApps = await Promise.all(
			surfaces.map(async (surface) => {
				if (!surface || surface.app.organizationId !== organizationId)
					return null;
				const storedTools: HomeReadOnlyApp["tools"] = await Promise.all(
					surface.tools
						.filter((tool) => storedReadOnly(tool.annotations))
						.map(async (tool) => ({
							name: tool.toolId,
							title: tool.title || tool.toolId,
							description: tool.description,
							inputSchema: tool.inputSchema,
							...(await connectionState(
								directReadConnectionRequirement({
									appMetadata: surface.app.metadata,
									toolConfig: tool.config,
								}),
							)),
						})),
				);
				let liveTools: BoundedMcpList<McpTool> | null = null;
				if (storedTools.some((tool) => tool.connectionState === "connected")) {
					try {
						// The aggregate surface pages at 200 tools; reading only the first
						// page would report every later read-only tool "unavailable".
						liveTools = await listLiveTools({
							context,
							organizationId,
							appSlug: surface.app.slug,
							actingUserId: actingUserId ?? undefined,
						});
					} catch (error) {
						// Discovery fails closed per tool; other apps remain usable.
						console.warn({
							event: "direct_read_live_tools_failed",
							appSlug: surface.app.slug,
							exception: safeExceptionTopology(error),
						});
					}
				}
				const tools = reconcileLiveReadOnlyTools(storedTools, liveTools);
				if (tools.length === 0) return null;
				return {
					slug: surface.app.slug,
					name: surface.app.name,
					logoUrl: surface.app.logoUrl,
					connectionState: appConnectionState(tools),
					tools,
				} satisfies HomeReadOnlyApp;
			}),
		);
		return {
			apps: resolvedApps
				.filter((app) => app !== null)
				.sort((a, b) => {
					const rank = { connected: 0, connection_required: 1, unavailable: 2 };
					return (
						rank[a.connectionState] - rank[b.connectionState] ||
						a.name.localeCompare(b.name)
					);
				}) as HomeReadOnlyApp[],
		};
	});

/** Runs one tool the live catalog declares read-only, on the caller's connections. */
export async function callReadOnlyTool(
	context: BaseContext,
	organizationId: string,
	input: {
		appSlug: string;
		toolName: string;
		arguments: Record<string, unknown>;
	},
): Promise<McpToolResult> {
	const actingUserId = context.descopeUserId ?? context.user?.sub;
	const [storedSurface] = await getAppsBySlugsWithTools(context.db, [
		{
			slug: input.appSlug,
			hostOrganizationId: organizationId,
			toolIds: [input.toolName],
		},
	]);
	if (!storedSurface || storedSurface.app.organizationId !== organizationId) {
		throw new DirectReadFailure(
			`App "${input.appSlug}" is unavailable`,
			"policy",
			false,
		);
	}
	const storedTool = storedSurface.tools.find(
		(tool) => tool.toolId === input.toolName,
	);
	if (!storedTool || !storedReadOnly(storedTool.annotations)) {
		throw new DirectReadFailure(
			`Tool "${input.toolName}" is not declared read-only`,
			"policy",
			false,
		);
	}
	// The result stays in a conversation, which others may open.
	if (endpointReturnsBillingFigures(asRecord(storedTool.config)?.endpoint)) {
		throw new DirectReadFailure(
			`Billing figures are not saved in a conversation. Open ${BILLING_FIGURES_PATH} to see them.`,
			"policy",
			false,
		);
	}
	const connection = await resolveDirectReadConnectionState({
		context,
		organizationId,
		actingUserId: actingUserId ?? null,
		requirement: directReadConnectionRequirement({
			appMetadata: storedSurface.app.metadata,
			toolConfig: storedTool.config,
		}),
	});
	if (connection.connectionState !== "connected") {
		throw new DirectReadFailure(
			connection.connectionReason ?? "The app connection is unavailable",
			connection.connectionState === "connection_required"
				? "connection_required"
				: "connection_unavailable",
			false,
			connection.connectProviderId,
		);
	}
	const listed = await listLiveTools({
		context,
		organizationId,
		appSlug: input.appSlug,
		actingUserId,
	});
	const tool = listed.items.find(
		(candidate) => candidate.name === input.toolName,
	);
	if (tool?.annotations?.readOnlyHint !== true) {
		// A tool absent from a truncated catalog was never judged: refusing it
		// as "not declared read-only" would blame the provider for our bound.
		// Still fails closed — the read does not run — but as a retryable
		// upstream fault instead of a permanent policy verdict.
		if (!tool && listed.truncated) {
			throw new DirectReadFailure(
				`The live MCP catalog for "${input.appSlug}" exceeded its pagination bound before "${input.toolName}" was verified`,
				"upstream",
				true,
			);
		}
		if (!tool) {
			throw new DirectReadFailure(
				`"${input.appSlug}" does not offer "${input.toolName}" for direct reads`,
				"policy",
				false,
			);
		}
		throw createError(
			ErrorCodes.FORBIDDEN,
			`Tool "${input.toolName}" is not declared read-only`,
		);
	}
	return (await callDirectReadMcp({
		context,
		organizationId,
		appSlug: input.appSlug,
		actingUserId,
		method: "tools/call",
		params: { name: input.toolName, arguments: input.arguments },
	})) as McpToolResult;
}

export const executeReadOnlyToolRoute = authed.executeReadOnlyTool
	.use(AUTHZ.tedisWrite)
	.handler(
		async ({ context, input }): Promise<ExecuteHomeReadOnlyToolOutput> => {
			const organizationId = resolveOrganizationId(
				context,
				input.organizationId,
			);
			const { conversationId, chat, own } = await askedConversation(context, {
				organizationId,
				conversationId: input.conversationId,
			});
			if (!own)
				await ensureHomeConversationAccess(context, {
					conversationId,
					organizationId,
					required: "edit",
				});
			const createdAt = nowIso();
			const userMessageId = `${input.idempotencyKey}:direct-read:input`;
			const receiptMessageId = `${input.idempotencyKey}:direct-read:receipt`;
			const runtimeMetadata = {
				source: "kernelRuntime.executeReadOnlyTool",
				subject: "operator_direct_read",
				appSlug: input.appSlug,
				toolName: input.toolName,
			};
			const requestInsert = await insertKernelRuntimeEventWithStatus(context, {
				id: homeRuntimeEventId({
					organizationId,
					conversationId,
					kind: "message.received",
					messageId: userMessageId,
				}),
				organizationId,
				kind: "message.received",
				conversationId,
				messageId: userMessageId,
				payload: {
					role: "user",
					content: `/read ${input.appSlug}.${input.toolName}`,
					channel: "home",
					metadata: {
						directRead: { appSlug: input.appSlug, toolName: input.toolName },
					},
				},
				runtimeMetadata,
				createdAt,
			});
			const request = requestInsert.event;
			if (!requestInsert.inserted) {
				const receiptEventId = homeRuntimeEventId({
					organizationId,
					conversationId,
					kind: "message.completed",
					messageId: receiptMessageId,
				});
				const existingReceipt = await getKernelRuntimeEventById(
					context.db,
					{ organizationId },
					receiptEventId,
				);
				if (!existingReceipt && !directReadFenceIsStale(request.createdAt)) {
					throw createError(
						ErrorCodes.CONFLICT,
						"This direct read is already in progress. Reload the conversation before retrying.",
					);
				}
				const recoveredReceipt =
					existingReceipt ??
					(
						await insertKernelRuntimeEventWithStatus(context, {
							id: receiptEventId,
							organizationId,
							kind: "message.completed",
							conversationId,
							messageId: receiptMessageId,
							payload: {
								role: "assistant",
								content:
									"Read outcome could not be confirmed before the request deadline. The provider was not invoked again.",
								channel: "home",
								metadata: {
									directRead: {
										appSlug: input.appSlug,
										toolName: input.toolName,
									},
									error: true,
									directReadError: {
										kind: "timeout",
										retryable: false,
										connectProviderId: null,
									},
								},
							},
							runtimeMetadata,
							createdAt: nowIso(),
						})
					).event;
				return {
					requestMessage: messageFromDirectReadEvent(request, "user"),
					receiptMessage: messageFromDirectReadEvent(
						recoveredReceipt,
						"assistant",
					),
				};
			}

			// No run answers a direct read, so its own message names the turn.
			const showInChat = (event: typeof request) =>
				chat
					? showInAskedChat(context, { ...event, runId: userMessageId }, chat)
					: undefined;
			await showInChat(request);
			let receiptContent: string;
			let receiptMetadata: Record<string, unknown> = {
				directRead: { appSlug: input.appSlug, toolName: input.toolName },
			};
			try {
				const actor = auditActor(context);
				const result = await callReadOnlyTool(context, organizationId, input);
				const data = unwrapDirectReadToolResult(result, input.toolName);
				const readObservation = ownedHomeReadObservation(result, {
					organizationId,
					conversationId,
					requestEventId: request.id,
					idempotencyKey: input.idempotencyKey,
					actor: { type: actor.actorType, id: actor.actorId },
					appSlug: input.appSlug,
					toolName: input.toolName,
					siteId: input.arguments.siteId,
					path: input.arguments.path,
				});
				const retainedResult = await retainKernelToolResult({
					db: context.db,
					bucket: context.env.TEDI_R2_BUCKET,
					organizationId,
					conversationId,
					sourceKind: "direct_read",
					sourceId: input.idempotencyKey,
					value: data,
				});
				const structured = boundedStructured(data);
				receiptContent = structured
					? `${input.appSlug} · ${input.toolName} returned a structured result.`
					: boundedText(data);
				receiptMetadata = {
					...receiptMetadata,
					...(readObservation ? { readObservation } : {}),
					...(retainedResult
						? { directReadResultReference: retainedResult }
						: {}),
					...(structured ? { directReadResult: structured } : {}),
					...widgetMetadata(result, input),
				};
			} catch (error) {
				const failure = classifiedDirectReadFailure(error);
				receiptContent = `Read failed: ${failure.message}`;
				receiptMetadata = {
					...receiptMetadata,
					error: true,
					directReadError: {
						kind: failure.kind,
						retryable: failure.retryable,
						connectProviderId: failure.connectProviderId,
					},
				};
			}

			const receipt = await insertKernelRuntimeEvent(context, {
				id: homeRuntimeEventId({
					organizationId,
					conversationId,
					kind: "message.completed",
					messageId: receiptMessageId,
				}),
				organizationId,
				kind: "message.completed",
				conversationId,
				messageId: receiptMessageId,
				payload: {
					role: "assistant",
					content: receiptContent,
					channel: "home",
					metadata: receiptMetadata,
				},
				runtimeMetadata,
				createdAt: offsetIso(createdAt, 1),
			});
			await showInChat(receipt);
			return {
				requestMessage: messageFromDirectReadEvent(request, "user"),
				receiptMessage: {
					id: receiptMessageId,
					organizationId,
					conversationId,
					role: "assistant",
					status: "completed",
					content: receiptContent,
					createdAt: receipt.createdAt,
					startedAt: receipt.createdAt,
					completedAt: receipt.createdAt,
					metadata: receiptMetadata,
				},
			};
		},
	);
