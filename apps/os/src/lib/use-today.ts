import { useEffect, useState } from "react";
import { dayKey } from "@/lib/time";

const today = () => dayKey(new Date().toISOString());

/** The person's calendar day. A tab left open overnight moves on by itself. */
export function useToday(): string {
	const [day, setDay] = useState(today);
	useEffect(() => {
		const timer = setInterval(() => setDay(today()), 30_000);
		return () => clearInterval(timer);
	}, []);
	return day;
}
