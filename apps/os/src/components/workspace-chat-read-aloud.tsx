import { Pause, Play, SpeakerHigh, Stop } from "@phosphor-icons/react";
import { useEffect, useSyncExternalStore } from "react";
import { Button } from "@/components/kumo/button";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import {
	canReadAloud,
	loadReadAloudVoices,
	READ_ALOUD_SPEEDS,
	readAloud,
} from "@/lib/read-aloud";
import { formatNumber } from "@/lib/format";

function useReadAloud() {
	return useSyncExternalStore(readAloud.subscribe, readAloud.getSnapshot);
}

/** Beside a finished reply: read it with the device's voice, or stop. */
export function ReadAloudButton({ id, text }: { id: string; text: string }) {
	const reading = useReadAloud().id === id;
	useEffect(loadReadAloudVoices, []);
	if (!canReadAloud()) return null;
	const label = reading ? "Stop reading" : "Read aloud";
	return (
		<Button
			aria-label={label}
			aria-pressed={reading}
			icon={
				reading ? <Stop size={16} weight="fill" /> : <SpeakerHigh size={16} />
			}
			onClick={() => (reading ? readAloud.stop(id) : readAloud.start(id, text))}
			size="icon-sm"
			title={label}
			variant="ghost"
		/>
	);
}

/**
 * The player above the message box, for a reply of this chat. Leaving the
 * chat takes the reply out of `replyIds` or unmounts the player, and either
 * stops the reading.
 */
export function ReadAloudBar({ replyIds }: { replyIds: readonly string[] }) {
	const state = useReadAloud();
	const reading = state.id && replyIds.includes(state.id) ? state.id : null;
	useEffect(() => {
		if (!reading) return;
		// Media events do not bubble: only a capture listener hears a video start.
		const pause = () => readAloud.pause();
		document.addEventListener("play", pause, true);
		return () => {
			document.removeEventListener("play", pause, true);
		};
	}, [reading]);
	useEffect(() => {
		if (reading) return () => readAloud.stop(reading);
	}, [reading]);
	if (!reading) return null;
	const toggle = state.paused ? "Resume reading" : "Pause reading";
	return (
		<div
			aria-label="Read aloud"
			className="workspace-chat-read-aloud"
			data-testid="workspace-chat-read-aloud"
			role="toolbar"
		>
			<Button
				aria-label={toggle}
				icon={
					state.paused ? (
						<Play size={16} weight="fill" />
					) : (
						<Pause size={16} weight="fill" />
					)
				}
				onClick={() => (state.paused ? readAloud.resume() : readAloud.pause())}
				size="icon-sm"
				title={toggle}
				variant="ghost"
			/>
			<Text
				as="span"
				role="control"
				className="workspace-chat-read-aloud-label"
			>
				{state.paused ? "Paused" : "Reading aloud"}
			</Text>
			<Select
				value={String(state.speed)}
				onValueChange={(value) => readAloud.setSpeed(Number(value))}
			>
				<SelectTrigger aria-label="Read-aloud speed" size="sm">
					<SelectValue>{formatNumber(state.speed)}×</SelectValue>
				</SelectTrigger>
				<SelectContent>
					{READ_ALOUD_SPEEDS.map((speed) => (
						<SelectItem key={speed} value={String(speed)}>
							{formatNumber(speed)}×
						</SelectItem>
					))}
				</SelectContent>
			</Select>
			<Button
				aria-label="Stop reading"
				icon={<Stop size={16} weight="fill" />}
				onClick={() => readAloud.stop()}
				size="icon-sm"
				title="Stop reading"
				variant="ghost"
			/>
		</div>
	);
}
