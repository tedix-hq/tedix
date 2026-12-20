import { isRecord } from "@tedix/api-contract/utils/is-record";

import type { TerminalOutput } from "./format";
import { statusColor } from "./format-colors";
import {
	arrayValue,
	metadataRouteKind,
	numberValue,
	printUnknownPayload,
	snippet,
} from "./format-payload-values";
import type { HomeRunSummary } from "./home-payload";
import { stringValue } from "./home-payload-string";
import type { ColorMode } from "./terminal";

export {
	arrayValue,
	formatSummary,
	metadataRouteKind,
	numberValue,
	printSummary,
	printUnknownPayload,
	snippet,
} from "./format-payload-values";

export function printRunSetPayload(
	payload: unknown,
	json: boolean,
	mode: ColorMode = { enabled: false },
	sink: TerminalOutput = console,
): boolean {
	if (json || !isRecord(payload) || !isRecord(payload.runSet)) return false;
	const runSet = payload.runSet;
	const runs = arrayValue(runSet.runs);
	const activeRunIds = Array.isArray(runSet.activeRunIds)
		? runSet.activeRunIds.filter((id): id is string => typeof id === "string")
		: [];
	sink.log(
		`\nconversation=${stringValue(runSet.conversationId) ?? "unknown"} runs=${runs.length} active=${activeRunIds.length}`,
	);
	for (const run of runs) {
		const progress = isRecord(run.progress) ? run.progress : {};
		const route = metadataRouteKind(run);
		const runStatus = stringValue(run.status);
		const line = [
			stringValue(run.id),
			runStatus ? `status=${statusColor(runStatus, mode)}` : null,
			route ? `route=${route}` : null,
			stringValue(run.delegatedTediId)
				? `delegated=${stringValue(run.delegatedTediId)}`
				: null,
			stringValue(run.childRunId)
				? `child=${stringValue(run.childRunId)}`
				: null,
			stringValue(progress.label)
				? `progress=${stringValue(progress.label)}`
				: null,
		]
			.filter(Boolean)
			.join(" ");
		sink.log(line);
		const detail = snippet(progress.detail, 180);
		if (detail) sink.log(`  ${detail}`);
	}
	if (activeRunIds.length > 0)
		sink.log(`activeRunIds=${activeRunIds.join(",")}`);
	sink.log("");
	return true;
}

export function printMessagesPayload(
	payload: unknown,
	json: boolean,
	sink: TerminalOutput = console,
): boolean {
	if (json || !isRecord(payload)) return false;
	const messages = arrayValue(payload.messages);
	if (messages.length === 0 && !("messages" in payload)) return false;
	sink.log(`\nmessages=${messages.length}`);
	for (const message of messages) {
		const line = [
			stringValue(message.createdAt),
			stringValue(message.role) ?? "message",
			stringValue(message.status)
				? `status=${stringValue(message.status)}`
				: null,
			stringValue(message.runId) ? `run=${stringValue(message.runId)}` : null,
			stringValue(message.id),
		]
			.filter(Boolean)
			.join(" ");
		sink.log(line);
		const text = snippet(message.content, 220);
		if (text) sink.log(`  ${text}`);
	}
	const nextCursor = stringValue(payload.nextCursor);
	if (nextCursor) sink.log(`nextCursor=${nextCursor}`);
	sink.log("");
	return true;
}

export function printConversationsPayload(
	payload: unknown,
	json: boolean,
	sink: TerminalOutput = console,
): boolean {
	if (json || !isRecord(payload)) return false;
	const conversations = arrayValue(payload.conversations);
	if (conversations.length === 0 && !("conversations" in payload)) return false;
	sink.log(`\nconversations=${conversations.length}`);
	for (const conversation of conversations) {
		const line = [
			stringValue(conversation.id),
			stringValue(conversation.status)
				? `status=${stringValue(conversation.status)}`
				: null,
			stringValue(conversation.channel)
				? `channel=${stringValue(conversation.channel)}`
				: null,
			numberValue(conversation.messageCount) !== undefined
				? `messages=${numberValue(conversation.messageCount)}`
				: null,
			stringValue(conversation.pinnedAt) ? "pinned" : null,
			stringValue(conversation.lastMessageAt)
				? `last=${stringValue(conversation.lastMessageAt)}`
				: null,
		]
			.filter(Boolean)
			.join(" ");
		sink.log(line);
		const title = snippet(conversation.title, 180);
		if (title) sink.log(`  ${title}`);
	}
	const nextCursor = stringValue(payload.nextCursor);
	if (nextCursor) sink.log(`nextCursor=${nextCursor}`);
	sink.log("");
	return true;
}

export function printTraceBundlesPayload(
	payload: unknown,
	json: boolean,
	sink: TerminalOutput = console,
): boolean {
	if (json || !isRecord(payload)) return false;
	const bundles = arrayValue(payload.bundles);
	if (bundles.length === 0 && !("bundles" in payload)) return false;
	sink.log(`\ntraceBundles=${bundles.length}`);
	for (const bundle of bundles) {
		const outcome = isRecord(bundle.outcome) ? bundle.outcome : {};
		const line = [
			stringValue(bundle.id),
			stringValue(bundle.runId) ? `run=${stringValue(bundle.runId)}` : null,
			stringValue(bundle.harnessVersionId)
				? `harness=${stringValue(bundle.harnessVersionId)}`
				: null,
			stringValue(bundle.createdAt)
				? `created=${stringValue(bundle.createdAt)}`
				: null,
			stringValue(outcome.status)
				? `outcome=${stringValue(outcome.status)}`
				: null,
		]
			.filter(Boolean)
			.join(" ");
		sink.log(line);
		const summary = snippet(bundle.summary, 220);
		if (summary) sink.log(`  ${summary}`);
	}
	sink.log("");
	return true;
}

export function printChildEvidencePayload(
	payload: unknown,
	json: boolean,
	sink: TerminalOutput = console,
): boolean {
	if (json || !isRecord(payload)) return false;
	const evidence = isRecord(payload.evidence) ? payload.evidence : null;
	if (!evidence) return false;
	const events = arrayValue(evidence.events);
	const artifacts = Array.isArray(evidence.artifacts) ? evidence.artifacts : [];
	const line = [
		`child=${stringValue(evidence.childRunId) ?? "unknown"}`,
		stringValue(evidence.delegatedTediId)
			? `delegated=${stringValue(evidence.delegatedTediId)}`
			: null,
		stringValue(evidence.status)
			? `status=${stringValue(evidence.status)}`
			: null,
		stringValue(evidence.latestEventKind)
			? `latest=${stringValue(evidence.latestEventKind)}`
			: null,
		stringValue(evidence.terminalEventKind)
			? `terminal=${stringValue(evidence.terminalEventKind)}`
			: null,
		stringValue(evidence.workItemId)
			? `workItem=${stringValue(evidence.workItemId)}`
			: null,
		`events=${events.length}`,
		`artifacts=${artifacts.length}`,
	]
		.filter(Boolean)
		.join(" ");
	sink.log(`\n${line}`);
	const preview = snippet(evidence.preview, 260);
	if (preview) sink.log(`  ${preview}`);
	for (const event of events.slice(0, 8)) {
		const eventLine = [
			stringValue(event.createdAt),
			stringValue(event.kind) ?? "event",
			stringValue(event.id),
		]
			.filter(Boolean)
			.join(" ");
		sink.log(eventLine);
		const payloadText = snippet(event.payload, 220);
		if (payloadText) sink.log(`  ${payloadText}`);
	}
	sink.log("");
	return true;
}

export function printChildTreePayload(
	payload: unknown,
	json: boolean,
	sink: TerminalOutput = console,
): boolean {
	if (json || !isRecord(payload)) return false;
	const tree = isRecord(payload.tree) ? payload.tree : null;
	if (!tree) return false;
	const nodes = arrayValue(tree.nodes);
	sink.log(
		`\nconversation=${stringValue(tree.conversationId) ?? "unknown"} childNodes=${nodes.length}`,
	);
	const printNode = (node: Record<string, unknown>, prefix = "") => {
		const line = [
			`${prefix}${stringValue(node.label) ?? stringValue(node.id) ?? "node"}`,
			stringValue(node.status) ? `status=${stringValue(node.status)}` : null,
			node.active === true ? "active" : null,
			stringValue(node.homeRunId)
				? `home=${stringValue(node.homeRunId)}`
				: null,
			stringValue(node.delegatedTediId)
				? `delegated=${stringValue(node.delegatedTediId)}`
				: null,
			stringValue(node.childRunId)
				? `child=${stringValue(node.childRunId)}`
				: null,
		]
			.filter(Boolean)
			.join(" ");
		sink.log(line);
		for (const child of arrayValue(node.children)) {
			printNode(child, `${prefix}  `);
		}
	};
	for (const node of nodes) printNode(node);
	sink.log("");
	return true;
}

export function printReadPayload(
	payload: unknown,
	json: boolean,
	sink: TerminalOutput = console,
) {
	if (json) {
		sink.log(JSON.stringify(payload ?? null, null, 2));
		return;
	}
	if (printChildEvidencePayload(payload, json, sink)) return;
	if (printChildTreePayload(payload, json, sink)) return;
	if (printRunSetPayload(payload, json, undefined, sink)) return;
	if (printMessagesPayload(payload, json, sink)) return;
	if (printConversationsPayload(payload, json, sink)) return;
	if (printTraceBundlesPayload(payload, json, sink)) return;
	printUnknownPayload(payload, json, sink);
}

export interface InspectBundle {
	convergedTrace?: unknown;
	convergedTraceError?: string;
	childEvidence?: unknown;
	childEvidenceError?: string;
	childTree?: unknown;
	childTreeError?: string;
	homeRunId: string;
	run: unknown;
	summary: HomeRunSummary | null;
	traceBundles?: unknown;
	traceBundlesError?: string;
	/** Delegated tedi's OWN trace bundles (per-step usage, rationale/artifact
	 * ids, bundleUri) — the tedi-side half of the chain the kernel bundles
	 * don't carry. */
	tediTraceBundles?: unknown;
	tediTraceBundlesError?: string;
}

export interface InspectViewOptions {
	artifacts?: boolean;
	branch?: string;
	events?: boolean;
	trace?: boolean;
	workstations?: boolean;
}
