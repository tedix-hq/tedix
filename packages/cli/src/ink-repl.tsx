/**
 * ink-based interactive REPL for the tedix CLI.
 *
 * Architecture:
 *   <Static items={transcript}> — committed turns, written once to scrollback
 *   <Box> (dynamic area)
 *     <InkLivePanel>   — in-flight run panel (spinner + live data)
 *     <TextInput>      — prompt line
 *
 * ALL business logic (client, auth, inflight registry, backgroundSettle,
 * dispatchNonBlockingLine, commands) is wired in externally via the
 * ReplController — this file is presentation + React state only.
 *
 * This file is the screen shell. Sibling modules hold its parts:
 *   ink-repl-types.ts       — controller and state types
 *   ink-repl-transcript.tsx — committed transcript rendering
 *   ink-repl-history.ts     — command history and reverse search state
 *   ink-repl-keyboard.ts    — key routing
 *   ink-repl-submit.ts      — composer submission and the follow-up queue
 *   ink-repl-slash-menu.tsx — slash-command and @file typeahead menu
 *   ink-repl-status.tsx     — live activity, queue and connection rows
 *   ink-repl-modals.tsx     — queue inspector, /sessions picker, decisions
 */

import {
	Box,
	useBoxMetrics,
	type DOMElement,
	Static,
	Text,
	useApp,
	useIsScreenReaderEnabled,
	useStdout,
	useWindowSize,
} from "ink";
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import TextInput from "./composer-input";
import { useReplHistory } from "./ink-repl-history";
import { useReplKeyboard } from "./ink-repl-keyboard";
import {
	DecisionPrompt,
	QueueDetail,
	SessionPickerView,
	useModalInteraction,
} from "./ink-repl-modals";
import {
	SlashMenu,
	type SlashCommandOption,
	useSlashMenu,
} from "./ink-repl-slash-menu";
import {
	ConnectionIndicator,
	LiveActivity,
	QueueStatus,
	ReverseSearchStatus,
} from "./ink-repl-status";
import { useReplSubmit } from "./ink-repl-submit";
import { TranscriptEntry } from "./ink-repl-transcript";
import type {
	ReplController,
	ReplRenderState,
	ReplState,
	TranscriptItem,
} from "./ink-repl-types";
import { MessageQueue } from "./message-queue";
import { THEME_HEX } from "./theme";

// ── REPL component ────────────────────────────────────────────────────────────

interface ReplProps {
	controller: ReplController;
	greeting: string[];
	/** Slash commands for the typeahead menu, including their displayed signature. */
	slashCommands?: SlashCommandOption[];
	/**
	 * Keystrokes captured while ink was still loading/mounting (see the early
	 * stdin buffer in `runInteractiveInk`) — seeded as the composer's initial
	 * value so typing during startup is never lost.
	 */
	initialInput?: string;
}

export function InkRepl({
	controller,
	greeting,
	slashCommands,
	initialInput,
}: ReplProps) {
	const { exit } = useApp();
	const { write: writeStdout } = useStdout();
	const { rows } = useWindowSize();
	const screenReader = useIsScreenReaderEnabled();
	const dynamicRows = Math.max(1, rows - 1);
	const pickerVisibleRows = Math.max(1, Math.min(10, rows - 8));

	const initialTranscript = (): TranscriptItem[] => {
		// Greeting lines committed as the first item.
		if (greeting.length === 0) return [];
		return [{ id: "greeting", speaker: "banner", lines: greeting }];
	};

	// Transcript and live state share one React snapshot. Controller callbacks
	// originate outside React events, so separate setters can flush as adjacent
	// terminal frames even when their logical update is atomic. Terminals that
	// miss the intervening erase then show a duplicated answer/composer.
	const [renderState, setRenderState] = useState<ReplRenderState>(() => ({
		transcript: initialTranscript(),
		live: {
			panelStates: [],
			frameIndex: 0,
			now: Date.now(),
			thinkingSince: null,
			thinkingLabel: "Thinking",
			lifecycle: "idle",
			liveness: "live",
			livenessElapsedMs: 0,
			connection: "connected",
			sessionPicker: null,
			approvalPrompt: null,
			questionPrompt: null,
			activityMode: "compact",
		},
	}));
	const { transcript, live } = renderState;
	const {
		panelStates,
		frameIndex,
		now,
		thinkingSince,
		thinkingLabel,
		liveness,
		livenessElapsedMs,
		connection,
		sessionPicker,
		approvalPrompt,
		questionPrompt,
		activityMode,
	} = live;

	// Input state — seeded with any keystrokes buffered during startup.
	const [inputValue, setInputValue] = useState(initialInput ?? "");
	const inputValueRef = useRef(inputValue);
	useLayoutEffect(() => {
		inputValueRef.current = inputValue;
	}, [inputValue]);
	const [contentRows, setContentRows] = useState(1);
	const contentRowsRef = useRef(1);
	const handleContentRowsChange = useCallback((totalRows: number) => {
		contentRowsRef.current = Math.max(1, totalRows);
		setContentRows(contentRowsRef.current);
	}, []);
	const [prompt, setPrompt] = useState(() => controller.buildPrompt());
	// Prevent a second submit while a blocking slash command is resolving, but
	// do not turn that guard into a render state. Replacing the composer with an
	// ellipsis produced two unnecessary full-width frames around every command.
	const submittingRef = useRef(false);
	const [exitPending, setExitPending] = useState(false);
	const queueRef = useRef(new MessageQueue());
	const [queuedMessages, setQueuedMessages] = useState<string[]>([]);
	const refreshQueue = useCallback(
		() => setQueuedMessages(queueRef.current.list()),
		[],
	);
	const modal = useModalInteraction({
		approvalPrompt,
		questionPrompt,
		sessionPicker,
	});
	const { currentOwner, interactionMode, owner } = modal;
	const liveContentRef = useRef<DOMElement>(null);
	const [liveOffset, setLiveOffset] = useState(0);
	const { height: liveHeight } = useBoxMetrics(liveContentRef);

	// Continuation buffer for line-ending-with-backslash
	const continuationRef = useRef<string[]>([]);
	// Sequential counter for transcript ids
	const seqRef = useRef(0);
	const nextId = () => `t${(seqRef.current++).toString()}`;

	const history = useReplHistory();
	const { resetReverseSearch, reverseSearchStatus } = history;
	const handleInputChange = useCallback(
		(value: string) => {
			if (currentOwner() !== "composer") return;
			resetReverseSearch();
			if (value !== inputValue) {
				queueRef.current.disarmCancel();
				refreshQueue();
			}
			inputValueRef.current = value;
			setInputValue(value);
		},
		[inputValue, refreshQueue, resetReverseSearch],
	);

	const menu = useSlashMenu(inputValue, slashCommands);
	const { menuItems, menuOpen, menuSelIdx } = menu;

	// Last applied clear-screen request (see ReplState.clearScreenSeq).
	const clearSeqRef = useRef(0);
	const clearAndBanner = `\x1b[2J\x1b[3J\x1b[H${
		greeting.length > 0 ? `${greeting.join("\n")}\n` : ""
	}`;

	// Subscribe to controller state updates
	useEffect(() => {
		const unsubscribe = controller.onUpdate((state: ReplState) => {
			const { pendingCommits, clearScreenLines, clearScreenSeq, ...nextLive } =
				state;
			const clearRequested = clearScreenSeq > clearSeqRef.current;
			// A clear-only publication must not schedule a second React frame after
			// writeStdout has already restored the composer. The bridge does not
			// mutate live panel/stream state in clearTranscript(), so retaining the
			// current snapshot is exact and keeps the clear to one terminal frame.
			setRenderState((previous) => ({
				live: clearRequested ? previous.live : nextLive,
				transcript:
					pendingCommits.length > 0
						? [...previous.transcript, ...pendingCommits]
						: previous.transcript,
			}));
			setPrompt(controller.buildPrompt());

			// /new: wipe the terminal and redraw the banner in the SAME
			// Ink-owned write. Writing the clear first and appending a new <Static>
			// banner in a later React render sends the composer twice (once restored
			// by write(), once after the Static append), which recreates the stacked
			// frame failure on terminals that miss an erase sequence.
			if (clearRequested) {
				clearSeqRef.current = clearScreenSeq;
				// Ink must remain the sole owner of its cursor bookkeeping. useStdout
				// clears/restores the dynamic frame around the write; writing directly
				// to process.stdout strands composers in some terminal emulators.
				writeStdout(
					`${clearAndBanner}${
						clearScreenLines.length > 0
							? `${clearScreenLines.join("\n")}\n`
							: ""
					}`,
				);
			}
		});
		return unsubscribe;
	}, [clearAndBanner, controller, writeStdout]);

	const modalOpen = owner !== "composer";
	const composerRows = Math.max(1, Math.min(contentRows, 4, dynamicRows - 2));
	const statusRows =
		Number(connection !== "connected") + Number(Boolean(reverseSearchStatus));
	const menuRows = modalOpen
		? 0
		: Math.min(
				menuItems.length,
				Math.max(0, dynamicRows - composerRows - 2 - statusRows),
			);
	const auxiliaryRows = modalOpen
		? 0
		: Math.max(
				0,
				dynamicRows - composerRows - 2 - statusRows - (menuOpen ? menuRows : 0),
			);
	const queueRows =
		queuedMessages.length > 0 || queueRef.current.cancelArmed
			? Math.min(auxiliaryRows, 4)
			: 0;
	const liveRows = Math.max(0, auxiliaryRows - queueRows);
	const decisionRows = Math.max(1, dynamicRows - 2);

	useReplKeyboard({
		approvalPrompt,
		clearAndBanner,
		contentRowsRef,
		continuationRef,
		controller,
		history,
		inputValue,
		inputValueRef,
		liveHeight,
		liveRows,
		menu,
		modal,
		nextId,
		pickerVisibleRows,
		questionPrompt,
		queueRef,
		refreshQueue,
		sessionPicker,
		setExitPending,
		setInputValue,
		setLiveOffset,
		setRenderState,
		writeStdout,
	});

	// Exit when flagged
	useEffect(() => {
		if (!exitPending) return;
		const run = async () => {
			if (controller.shouldExit()) {
				exit();
				return;
			}
			// Wait for in-flight runs before exiting
			await controller.waitAll().catch(() => {});
			exit();
		};
		void run();
	}, [exitPending, controller, exit]);

	const handleSubmit = useReplSubmit({
		approvalPrompt,
		continuationRef,
		controller,
		currentOwner,
		history,
		interactionMode,
		menu,
		nextId,
		panelStates,
		questionPrompt,
		queueRef,
		refreshQueue,
		setExitPending,
		setInputValue,
		setPrompt,
		setRenderState,
		submittingRef,
		thinkingSince,
	});

	useLayoutEffect(() => {
		setLiveOffset((previous) =>
			Math.min(previous, Math.max(0, liveHeight - liveRows)),
		);
	}, [liveHeight, liveRows]);

	return (
		<Box flexDirection="column">
			{/* Committed transcript — ink writes these ONCE to stdout scrollback. */}
			<Static items={transcript}>
				{(item: TranscriptItem, index: number) => (
					<TranscriptEntry
						key={item.id}
						item={item}
						previousSpeaker={transcript[index - 1]?.speaker}
						screenReader={screenReader}
					/>
				)}
			</Static>

			{/* Reserve the active interaction before allocating live/queued activity. */}
			<Box
				flexDirection="column"
				maxHeight={screenReader ? undefined : dynamicRows}
				overflow={screenReader ? undefined : "hidden"}
			>
				<Box
					flexDirection="column"
					maxHeight={screenReader ? undefined : auxiliaryRows}
					overflow={screenReader ? undefined : "hidden"}
					flexShrink={0}
				>
					{panelStates.length > 0 || thinkingSince !== null ? (
						<LiveActivity
							activityMode={activityMode}
							contentRef={liveContentRef}
							frameIndex={frameIndex}
							liveness={liveness}
							livenessElapsedMs={livenessElapsedMs}
							liveOffset={liveOffset}
							liveRows={liveRows}
							now={now}
							panelStates={panelStates}
							screenReader={screenReader}
							thinkingLabel={thinkingLabel}
							thinkingSince={thinkingSince}
						/>
					) : null}

					{queuedMessages.length > 0 || queueRef.current.cancelArmed ? (
						<QueueStatus
							cancelArmed={queueRef.current.cancelArmed}
							queueRows={queueRows}
							queuedMessages={queuedMessages}
							screenReader={screenReader}
						/>
					) : null}
				</Box>

				{owner === "queue_detail" ? (
					<QueueDetail
						decisionRows={decisionRows}
						interactionMode={interactionMode}
						screenReader={screenReader}
					/>
				) : null}

				{sessionPicker ? (
					<SessionPickerView
						pickerVisibleRows={pickerVisibleRows}
						sessionPicker={sessionPicker}
						sessionPickerSel={modal.sessionPickerSel}
					/>
				) : null}

				{questionPrompt || approvalPrompt ? (
					<DecisionPrompt
						approvalPrompt={approvalPrompt}
						controller={controller}
						decisionRows={decisionRows}
						modal={modal}
						questionPrompt={questionPrompt}
						screenReader={screenReader}
					/>
				) : null}

				{/* Slash-command and @file typeahead menu */}
				{menuOpen && !modalOpen ? (
					<SlashMenu
						menuItems={menuItems}
						menuRows={menuRows}
						menuSelIdx={menuSelIdx}
						screenReader={screenReader}
					/>
				) : null}

				<ConnectionIndicator connection={connection} />
				<ReverseSearchStatus status={reverseSearchStatus} />

				{/* Keep the controlled composer as the final dynamic rows. Decorative
				    status text below it forced every keystroke to traverse and repaint a
				    full-width footer on terminals without synchronized-output support.
				    Workspace/gateway identity already lives in the write-once banner;
				    connection failures remain visible immediately above the composer. */}
				{!modalOpen ? (
					<Box borderStyle="round" borderColor={THEME_HEX.faint} paddingX={1}>
						<Text color={THEME_HEX.accent} wrap="truncate">
							{prompt}
						</Text>
						<TextInput
							maxRows={Math.max(1, Math.min(4, dynamicRows - 2))}
							onContentRowsChange={handleContentRowsChange}
							isInputActive={() => currentOwner() === "composer"}
							value={inputValue}
							onChange={handleInputChange}
							onSubmit={handleSubmit}
							placeholder="Send a message  ·  /help  ·  @path"
						/>
					</Box>
				) : null}
			</Box>
		</Box>
	);
}
