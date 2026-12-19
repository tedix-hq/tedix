/**
 * Status rows above the ink REPL composer: the live run panel with its
 * thinking/liveness line, the queued follow-up preview, the unhealthy-only
 * connection indicator and transient reverse-search feedback.
 */

import { Box, type DOMElement, Text } from "ink";
import type { RefObject } from "react";
import { formatDuration } from "./format-colors";
import { InkLivePanel } from "./ink-live-panel";
import { FRAMES } from "./live-panel-render";
import type { ActivityDisplayMode, RunState } from "./live-panel-types";
import { MESSAGE_QUEUE_LIMIT } from "./message-queue";
import {
	CONNECTION_STATUS_COPY,
	type ConnectionStatus,
} from "./operator/connection-status";
import {
	formatTurnDuration,
	type TurnLivenessLevel,
} from "./operator/turn-liveness";
import { THEME_HEX } from "./theme";

/**
 * Live area (panel / spinner / liveness banner): one blank line of separation
 * above the composer when visible.
 */
export function LiveActivity({
	activityMode,
	contentRef,
	frameIndex,
	liveness,
	livenessElapsedMs,
	liveOffset,
	liveRows,
	now,
	panelStates,
	screenReader,
	thinkingLabel,
	thinkingSince,
}: {
	activityMode: ActivityDisplayMode;
	contentRef: RefObject<DOMElement | null>;
	frameIndex: number;
	liveness: TurnLivenessLevel;
	livenessElapsedMs: number;
	liveOffset: number;
	liveRows: number;
	now: number;
	panelStates: RunState[];
	screenReader: boolean;
	thinkingLabel: string;
	thinkingSince: number | null;
}) {
	return (
		<Box
			flexDirection="column"
			maxHeight={screenReader ? undefined : liveRows}
			overflow={screenReader ? undefined : "hidden"}
			contentOffsetY={screenReader ? 0 : liveOffset}
			flexShrink={0}
		>
			<Box
				ref={contentRef}
				flexDirection="column"
				marginBottom={1}
				flexShrink={0}
			>
				{/* Live activity panel */}
				<InkLivePanel
					states={panelStates}
					frameIndex={frameIndex}
					now={now}
					activityMode={activityMode}
				/>

				{/* Pending "thinking" spinner — dead air between submit + first output */}
				{thinkingSince !== null && panelStates.length === 0 ? (
					screenReader ? (
						<Text>
							{liveness === "stuck"
								? "This turn looks stuck"
								: liveness === "slow"
									? "Still working"
									: `${thinkingLabel}…`}
						</Text>
					) : liveness === "stuck" ? (
						<Text color={THEME_HEX.warn} wrap="truncate">
							⚠ This turn looks stuck
							<Text color={THEME_HEX.faint}> · ↑ then Enter to resend</Text>
						</Text>
					) : liveness === "slow" ? (
						<Text color={THEME_HEX.accent} wrap="truncate">
							{`${FRAMES[frameIndex % FRAMES.length]} Still working… `}
							<Text color={THEME_HEX.faint}>
								{`(${formatTurnDuration(livenessElapsedMs)})`}
							</Text>
						</Text>
					) : (
						<Text color={THEME_HEX.accent} wrap="truncate">
							{`${FRAMES[frameIndex % FRAMES.length]} ${thinkingLabel}… `}
							<Text color={THEME_HEX.faint}>
								{`(${formatDuration(now - thinkingSince)})`}
							</Text>
						</Text>
					)
				) : null}
			</Box>
		</Box>
	);
}

/** Queued follow-up preview and the armed-cancel hint. */
export function QueueStatus({
	cancelArmed,
	queueRows,
	queuedMessages,
	screenReader,
}: {
	cancelArmed: boolean;
	queueRows: number;
	queuedMessages: string[];
	screenReader: boolean;
}) {
	const queuePreviewRows = Math.max(
		0,
		queueRows - 1 - Number(queuedMessages.length > Math.max(0, queueRows - 1)),
	);
	const queueHidden = Math.max(0, queuedMessages.length - queuePreviewRows);
	return (
		<Box
			flexDirection="column"
			maxHeight={screenReader ? undefined : queueRows}
			overflow={screenReader ? undefined : "hidden"}
			flexShrink={0}
		>
			<Box flexDirection="column" flexShrink={0}>
				{queuedMessages.length > 0 ? (
					<Text color={THEME_HEX.faint} wrap="truncate">
						{`Queued ${queuedMessages.length}/${MESSAGE_QUEUE_LIMIT} · Ctrl-Q inspect`}
					</Text>
				) : null}
				{queueHidden > 0 && !screenReader ? (
					<Text
						color={THEME_HEX.faint}
						wrap="truncate"
					>{`${queueHidden} hidden · full drafts in inspector`}</Text>
				) : null}
				{(screenReader
					? queuedMessages
					: queuedMessages.slice(0, queuePreviewRows)
				).map((message, index) => (
					<Text key={`${index}-${message}`} wrap="truncate">
						<Text color={THEME_HEX.accent}>{`  ${index + 1}. `}</Text>
						{message}
					</Text>
				))}
				{cancelArmed ? (
					<Text color={THEME_HEX.warn}>Esc again to cancel the active run</Text>
				) : null}
			</Box>
		</Box>
	);
}

/** Connection indicator — hidden while healthy, sticky on drop. */
export function ConnectionIndicator({
	connection,
}: {
	connection: ConnectionStatus;
}) {
	if (connection === "connected") return null;
	return (
		<Text
			wrap="truncate"
			color={connection === "lost" ? THEME_HEX.danger : THEME_HEX.warn}
		>
			{`● ${CONNECTION_STATUS_COPY[connection]}`}
		</Text>
	);
}

/**
 * Reverse-search feedback is transient and belongs with the active
 * interaction, not in a permanently repainted status footer.
 */
export function ReverseSearchStatus({ status }: { status: string | null }) {
	if (!status) return null;
	return (
		<Text color={THEME_HEX.faint} wrap="truncate">
			{status}
		</Text>
	);
}
