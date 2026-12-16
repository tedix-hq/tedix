import { useEffect, useRef, useState } from "react";

/** A whole run replays in this long, however long it really took. */
const REPLAY_MS = 15_000;

/**
 * Playhead for the timeline replay, as a percentage of the run. `null` shows
 * the whole run; playing advances it over REPLAY_MS and stops at the end.
 */
export function useReplay() {
	const [progress, setProgress] = useState<number | null>(null);
	const [playing, setPlaying] = useState(false);
	const position = useRef<number>(0);
	useEffect(() => {
		if (!playing) return;
		let frame = 0;
		let last = performance.now();
		const tick = (now: number) => {
			position.current = Math.min(
				100,
				position.current + ((now - last) / REPLAY_MS) * 100,
			);
			last = now;
			setProgress(position.current);
			if (position.current >= 100) setPlaying(false);
			else frame = requestAnimationFrame(tick);
		};
		frame = requestAnimationFrame(tick);
		return () => cancelAnimationFrame(frame);
	}, [playing]);
	return {
		progress,
		playing,
		toggle() {
			if (playing) return setPlaying(false);
			if (progress === null || progress >= 100) position.current = 0;
			setProgress(position.current);
			setPlaying(true);
		},
		seek(value: number) {
			setPlaying(false);
			position.current = value;
			setProgress(value);
		},
		reset() {
			setPlaying(false);
			setProgress(null);
		},
	};
}
