import { z } from "zod";

/** Shorter requests keep the usual limit. */
export const MIN_TEDI_TURN_MINUTES = 10;

/** The longest a tedi turn may ask for; the Mac runner waits this long. */
export const MAX_TEDI_TURN_MINUTES = 60;

/** Minutes a caller waits for one tedi turn. Without it the usual limit applies. */
export const TediTurnTimeLimitMinutesSchema = z
	.number()
	.int()
	.min(MIN_TEDI_TURN_MINUTES)
	.max(MAX_TEDI_TURN_MINUTES);
