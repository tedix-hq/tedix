/** Wire action and step name shared with already-installed Desktop versions. */
export const DESKTOP_LINK_TOOL = "connect";

/**
 * `tedix supervise` exits with this code if it cannot reload the new CLI in place, so
 * the Tedix app that started it starts it again on the new binary at once.
 */
export const SUPERVISOR_RELOAD_EXIT_CODE = 75;

/**
 * The Tedix app sends this to a supervisor an earlier copy of the app left
 * running: it exits and leaves its runners for the supervisor that follows.
 */
export const SUPERVISOR_HANDOVER_SIGNAL = "SIGUSR2";

/** PID of the supervisor that watches for an upgraded binary and drains its own runners. */
export const SUPERVISOR_UPDATE_PID = "supervisor-update.pid";
