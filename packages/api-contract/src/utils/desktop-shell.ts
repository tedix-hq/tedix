/** Wire action and step name shared with already-installed Desktop versions. */
export const DESKTOP_LINK_TOOL = "connect";

/**
 * `tedix supervise` exits with this code after it installed a newer CLI, so
 * the Tedix app that started it starts it again on the new binary at once.
 */
export const SUPERVISOR_RELOAD_EXIT_CODE = 75;
