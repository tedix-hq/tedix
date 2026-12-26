/*
 * A 12px panel corner around a 6px inset keeps the 6px row corners concentric.
 * Kumo-owned surfaces that do not expose a popup class are styled in styles.css.
 */
export const overlayPanelClasses =
	"rounded-xl bg-kumo-control text-kumo-default shadow-tedix-floating ring ring-kumo-hairline outline-hidden";

/** The scrolling panel behind dropdown and context menus. */
export const overlayMenuClasses = `${overlayPanelClasses} max-h-[var(--available-height)] max-w-[var(--available-width,100vw)] overflow-x-hidden overflow-y-auto overscroll-contain p-1.5`;

// The 44px floor is a pointer-capability question: a touch laptop above `sm`
// still needs it, a narrow desktop window does not.
export const overlayItemClasses =
	"min-h-8 rounded-md px-2 py-1.5 type-tedix-control max-sm:min-h-11 coarse:min-h-11";

/** Names a group of rows; quieter and smaller than the rows it leads. */
export const overlayLabelClasses =
	"px-2 pt-1.5 pb-1 font-medium text-kumo-subtle type-tedix-label";
