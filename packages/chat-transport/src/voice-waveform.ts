export const VOICE_WAVE_BAR_COUNT = 96;
/**
 * Advance the visible waveform at 10Hz, independent of display refresh rate.
 * At 96 bars this keeps almost ten seconds of speaking visible instead of
 * replacing the complete history every ~1.6 seconds on a 60Hz display.
 */
export const VOICE_WAVE_SAMPLE_INTERVAL_MS = 100;

export function voiceWaveBarHeight(audioLevel: number): number {
	const strength = Math.min(
		1,
		Math.sqrt(Math.max(0, Number(audioLevel) || 0)) * 1.35,
	);
	return 4 + strength * 28;
}
