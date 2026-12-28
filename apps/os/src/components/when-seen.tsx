import { type ReactNode, useEffect, useRef, useState } from "react";

/**
 * Mounts `children`, and so starts their reads, once their place first comes on
 * screen. `className` reserves some height until then.
 */
export function WhenSeen({
	children,
	className,
}: {
	children: ReactNode;
	className?: string;
}) {
	const place = useRef<HTMLDivElement>(null);
	const [seen, setSeen] = useState(typeof IntersectionObserver === "undefined");
	useEffect(() => {
		if (seen || !place.current) return;
		const observer = new IntersectionObserver((entries) => {
			if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
		});
		observer.observe(place.current);
		return () => observer.disconnect();
	}, [seen]);
	return seen ? children : <div ref={place} className={className} />;
}
