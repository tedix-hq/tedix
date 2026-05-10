"use client";

import {
	BarChart3,
	BookOpen,
	Bot,
	BrainCircuit,
	Braces,
	Building2,
	Cloud,
	Code2,
	Database,
	Eye,
	FileSpreadsheet,
	Landmark,
	Megaphone,
	MessageCircle,
	MonitorCheck,
	Network,
	Shield,
	ShieldCheck,
	TrendingUp,
	UserCheck,
	Users,
	Workflow,
	type LucideIcon,
} from "lucide-react";
import { motion } from "motion/react";
import { Marquee } from "../magicui/Marquee";

type FlowItem = {
	label: string;
	icon: LucideIcon;
};

type SystemPair = {
	source: FlowItem;
	target: FlowItem;
};

const departments: FlowItem[] = [
	{ label: "Business\nDevelopment", icon: Building2 },
	{ label: "Marketing", icon: Megaphone },
	{ label: "Customer\nSuccess", icon: UserCheck },
	{ label: "Engineering", icon: Code2 },
	{ label: "Sales", icon: TrendingUp },
	{ label: "Security", icon: Shield },
];

const systems: SystemPair[] = [
	{
		source: { label: "Analytics", icon: BarChart3 },
		target: { label: "Databases", icon: Database },
	},
	{
		source: { label: "Knowledge", icon: BookOpen },
		target: { label: "Legacy", icon: Landmark },
	},
	{
		source: { label: "SAAS", icon: Cloud },
		target: { label: "Sheets / CSV", icon: FileSpreadsheet },
	},
	{
		source: { label: "Cloud", icon: Cloud },
		target: { label: "Workspace", icon: Users },
	},
	{
		source: { label: "Observability", icon: Eye },
		target: { label: "Chat Interface", icon: MessageCircle },
	},
	{
		source: { label: "API's", icon: Braces },
		target: { label: "AI/ML tools", icon: BrainCircuit },
	},
];

const capabilities: FlowItem[] = [
	{ label: "Analyze\nInfrastructure", icon: Network },
	{ label: "Identify\nCritical Integration", icon: Workflow },
	{ label: "Connect\nSecurely", icon: ShieldCheck },
	{ label: "Orchestrate\nIntelligently", icon: Bot },
	{ label: "Monitor\nContinuously", icon: MonitorCheck },
];

const logos = [
	{ src: "/images/apps/slack.svg", alt: "Slack" },
	{ src: "/images/apps/notion.svg", alt: "Notion" },
	{ src: "/images/apps/discord.svg", alt: "Discord" },
	{ src: "/images/apps/jira.svg", alt: "Jira" },
	{ src: "/images/apps/figma.svg", alt: "Figma" },
	{ src: "/images/apps/intercom.svg", alt: "Intercom" },
	{ src: "/images/apps/calendly.svg", alt: "Calendly" },
	{ src: "/images/apps/stripe.svg", alt: "Stripe" },
	{ src: "/images/apps/shopify.svg", alt: "Shopify" },
	{ src: "/images/apps/klarna.svg", alt: "Klarna" },
];

const leftPaths = [
	"M 190 82 C 296 82 310 178 414 205",
	"M 190 170 C 300 170 318 218 414 232",
	"M 190 258 C 300 258 324 258 414 259",
	"M 190 346 C 300 346 324 300 414 286",
	"M 190 434 C 306 434 318 340 414 313",
	"M 190 522 C 310 522 310 388 414 340",
];

const rightPaths = [
	"M 692 205 C 770 205 738 81 780 81",
	"M 692 232 C 762 232 740 169 780 169",
	"M 692 259 C 750 259 748 257 780 257",
	"M 692 286 C 762 286 740 345 780 345",
	"M 692 313 C 768 313 738 433 780 433",
	"M 692 340 C 780 340 732 521 780 521",
];

const centerNodeYs = [47, 74, 101, 128, 155, 182];

function HoverSheen({
	tone = "violet",
}: {
	tone?: "violet" | "pink" | "white";
}) {
	const colors = {
		violet: "from-transparent via-violet-200/35 to-transparent",
		pink: "from-transparent via-pink-100/40 to-transparent",
		white: "from-transparent via-white/45 to-transparent",
	};

	return (
		<span
			className={`pointer-events-none absolute inset-y-[-35%] left-[-70%] z-0 w-1/2 rotate-12 bg-gradient-to-r ${colors[tone]} blur-sm transition-transform duration-700 ease-out group-hover:translate-x-[360%]`}
		/>
	);
}

function NeonPath({
	d,
	color,
	delay,
	phase = "in",
}: {
	d: string;
	color: "violet" | "pink";
	delay: number;
	phase?: "in" | "out";
}) {
	const gradientId = `workflow-${color}-${delay.toString().replace(".", "-")}`;
	const shadow = color === "violet" ? "#7c3aed" : "#ec4899";
	const start = color === "violet" ? "#6d28d9" : "#d946ef";
	const end = color === "violet" ? "#c084fc" : "#fb3fb3";
	const pulse = color === "violet" ? "#a78bfa" : "#ff4fba";
	const dotScale = phase === "in" ? [0.9, 1.35, 0.9] : [0.8, 1.25, 0.8];

	return (
		<>
			<defs>
				<filter
					id={`glow-${gradientId}`}
					x="-20%"
					y="-40%"
					width="140%"
					height="180%"
				>
					<feGaussianBlur stdDeviation="4" result="coloredBlur" />
					<feMerge>
						<feMergeNode in="coloredBlur" />
						<feMergeNode in="SourceGraphic" />
					</feMerge>
				</filter>
				<linearGradient id={gradientId} x1="0" x2="1" y1="0" y2="0">
					<stop stopColor={start} />
					<stop offset="1" stopColor={end} />
				</linearGradient>
			</defs>
			<path
				d={d}
				fill="none"
				stroke={shadow}
				strokeLinecap="round"
				strokeOpacity="0.22"
				strokeWidth="16"
				filter={`url(#glow-${gradientId})`}
			/>
			<path
				d={d}
				fill="none"
				stroke="white"
				strokeLinecap="round"
				strokeOpacity="0.9"
				strokeWidth="7"
			/>
			<motion.path
				d={d}
				fill="none"
				stroke={`url(#${gradientId})`}
				strokeLinecap="round"
				strokeWidth="5"
				filter={`url(#glow-${gradientId})`}
				initial={{ pathLength: 0, opacity: 0.55 }}
				whileInView={{ pathLength: 1, opacity: 1 }}
				viewport={{ once: true, amount: 0.35 }}
				transition={{ delay, duration: 0.9, ease: "easeOut" }}
			/>
			<motion.path
				d={d}
				fill="none"
				stroke="white"
				strokeDasharray="14 42"
				strokeLinecap="round"
				strokeOpacity="0.85"
				strokeWidth="3"
				animate={{ strokeDashoffset: [0, -112] }}
				transition={{ delay, duration: 2.8, ease: "linear", repeat: Infinity }}
			/>
			<motion.path
				d={d}
				fill="none"
				stroke={pulse}
				strokeDasharray="4 210"
				strokeLinecap="round"
				strokeWidth="10"
				filter={`url(#glow-${gradientId})`}
				animate={{ strokeDashoffset: [0, -420] }}
				transition={{
					delay: delay + (phase === "in" ? 0 : 1.35),
					duration: 3.4,
					ease: "linear",
					repeat: Infinity,
				}}
			/>
			<motion.circle
				r="6"
				fill={pulse}
				filter={`url(#glow-${gradientId})`}
				initial={{ offsetDistance: "0%", opacity: 0 }}
				animate={{
					offsetDistance: ["0%", "100%"],
					opacity: [0, 0, 1, 1, 0, 0],
					scale: dotScale,
				}}
				transition={{
					delay: delay + (phase === "in" ? 0.05 : 1.4),
					duration: 3.4,
					ease: "easeInOut",
					repeat: Infinity,
				}}
				style={{
					offsetPath: `path("${d}")`,
					offsetRotate: "0deg",
				}}
			/>
		</>
	);
}

function DepartmentCard({ item, index }: { item: FlowItem; index: number }) {
	const Icon = item.icon;

	return (
		<motion.div
			className="group absolute left-0 flex h-[68px] w-[190px] items-center gap-4 rounded-lg border border-violet-300/20 bg-gradient-to-br from-[#2a106a] via-[#1a0748] to-[#0e0328] px-5 text-white shadow-[0_18px_38px_rgba(40,16,98,0.22),0_0_24px_rgba(124,58,237,0.22)] transition-shadow hover:shadow-[0_20px_42px_rgba(40,16,98,0.28),0_0_34px_rgba(139,92,246,0.42)]"
			style={{ top: 48 + index * 88 }}
			whileHover={{ x: 4, scale: 1.02 }}
			transition={{ duration: 0.2, ease: "easeOut" }}
		>
			<HoverSheen tone="white" />
			<Icon className="relative z-10 h-7 w-7 shrink-0" strokeWidth={2.1} />
			<span className="relative z-10 whitespace-pre-line font-bold text-base leading-tight">
				{item.label}
			</span>
			<span className="-right-2 absolute top-1/2 h-4 w-4 -translate-y-1/2 rounded-full border-[3px] border-white bg-violet-500 shadow-[0_0_18px_rgba(139,92,246,0.95)]" />
		</motion.div>
	);
}

function SystemPairRow({ pair, index }: { pair: SystemPair; index: number }) {
	const SourceIcon = pair.source.icon;
	const TargetIcon = pair.target.icon;

	return (
		<motion.div
			className="absolute flex h-[58px] items-center gap-6"
			style={{ left: 780, top: 57 + index * 88 }}
			whileHover={{ x: -4, scale: 1.01 }}
			transition={{ duration: 0.2, ease: "easeOut" }}
		>
			<div className="group relative flex h-12 w-[140px] items-center gap-3 rounded-lg border border-violet-300/35 bg-white px-4 text-[#201043] shadow-[0_14px_28px_rgba(236,72,153,0.12)] transition-shadow hover:shadow-[0_14px_30px_rgba(124,58,237,0.2),0_0_22px_rgba(236,72,153,0.22)]">
				<HoverSheen tone="violet" />
				<span className="-left-2 absolute top-1/2 h-4 w-4 -translate-y-1/2 rounded-full border-[3px] border-white bg-pink-500 shadow-[0_0_18px_rgba(236,72,153,0.95)]" />
				<SourceIcon className="relative z-10 h-5 w-5 shrink-0 text-violet-600" />
				<span className="relative z-10 font-bold text-sm">
					{pair.source.label}
				</span>
				<span className="-right-[31px] absolute top-1/2 h-[3px] w-8 -translate-y-1/2 bg-pink-400 shadow-[0_0_14px_rgba(236,72,153,0.8)]" />
				<span className="-right-[39px] absolute top-1/2 h-4 w-4 -translate-y-1/2 rounded-full border-[3px] border-white bg-pink-500 shadow-[0_0_18px_rgba(236,72,153,0.95)]" />
			</div>
			<div className="group relative flex h-[64px] w-[168px] items-center gap-4 overflow-hidden rounded-lg border border-pink-200/20 bg-gradient-to-br from-[#c30062] via-[#9d004e] to-[#62032f] px-5 text-white shadow-[0_18px_38px_rgba(128,0,64,0.24),0_0_24px_rgba(236,72,153,0.22)] transition-shadow hover:shadow-[0_20px_42px_rgba(128,0,64,0.3),0_0_34px_rgba(236,72,153,0.42)]">
				<HoverSheen tone="white" />
				<TargetIcon
					className="relative z-10 h-7 w-7 shrink-0"
					strokeWidth={2}
				/>
				<span className="relative z-10 font-bold text-base leading-tight">
					{pair.target.label}
				</span>
			</div>
		</motion.div>
	);
}

function LayerIcon() {
	return (
		<div className="relative mx-auto mb-7 flex h-[110px] w-[150px] items-center justify-center">
			<motion.svg
				viewBox="0 0 180 140"
				className="h-full w-full overflow-visible"
				aria-hidden="true"
				animate={{ y: [0, -4, 0] }}
				transition={{ duration: 3.6, repeat: Infinity, ease: "easeInOut" }}
			>
				<defs>
					<filter
						id="layer-stack-glow"
						x="-30%"
						y="-30%"
						width="160%"
						height="170%"
					>
						<feGaussianBlur stdDeviation="7" result="blur" />
						<feColorMatrix
							in="blur"
							type="matrix"
							values="1 0 0 0 0.48 0 1 0 0 0.16 0 0 1 0 0.95 0 0 0 0.45 0"
						/>
						<feMerge>
							<feMergeNode />
							<feMergeNode in="SourceGraphic" />
						</feMerge>
					</filter>
					<linearGradient id="layer-top" x1="36" x2="145" y1="20" y2="78">
						<stop stopColor="#b150ff" />
						<stop offset="0.56" stopColor="#8b5cf6" />
						<stop offset="1" stopColor="#7c3aed" />
					</linearGradient>
					<linearGradient id="layer-mid" x1="34" x2="148" y1="42" y2="100">
						<stop stopColor="#7c3aed" />
						<stop offset="0.52" stopColor="#4f46e5" />
						<stop offset="1" stopColor="#4338ca" />
					</linearGradient>
					<linearGradient id="layer-bottom" x1="31" x2="151" y1="66" y2="124">
						<stop stopColor="#312e81" />
						<stop offset="0.5" stopColor="#1e1b4b" />
						<stop offset="1" stopColor="#111827" />
					</linearGradient>
					<linearGradient id="layer-side" x1="45" x2="145" y1="86" y2="122">
						<stop stopColor="#1e1b4b" />
						<stop offset="1" stopColor="#111827" />
					</linearGradient>
				</defs>
				<ellipse
					cx="90"
					cy="117"
					rx="54"
					ry="14"
					fill="#6d28d9"
					opacity="0.18"
				/>
				{[
					{ y: 55, fill: "url(#layer-bottom)", side: "#111827" },
					{ y: 37, fill: "url(#layer-bottom)", side: "#18154d" },
					{ y: 19, fill: "url(#layer-mid)", side: "url(#layer-side)" },
					{ y: 1, fill: "url(#layer-top)", side: "#4c1d95" },
				].map((layer, index) => (
					<g
						key={layer.y}
						filter={index === 3 ? "url(#layer-stack-glow)" : undefined}
						transform={`translate(0 ${layer.y})`}
					>
						<path
							d="M91 19 C96 16 102 16 107 19 L150 44 C158 49 158 57 150 62 L101 91 C95 95 85 95 79 91 L30 62 C22 57 22 49 30 44 L73 19 C78 16 86 16 91 19Z"
							fill={layer.side}
							opacity="0.95"
							transform="translate(0 9)"
						/>
						<path
							d="M91 19 C96 16 102 16 107 19 L150 44 C158 49 158 57 150 62 L101 91 C95 95 85 95 79 91 L30 62 C22 57 22 49 30 44 L73 19 C78 16 86 16 91 19Z"
							fill={layer.fill}
							stroke="rgba(255,255,255,0.32)"
							strokeWidth="1.4"
						/>
					</g>
				))}
				<path
					d="M58 45 C76 35 105 26 128 43"
					fill="none"
					stroke="rgba(255,255,255,0.38)"
					strokeLinecap="round"
					strokeWidth="2"
				/>
			</motion.svg>
		</div>
	);
}

function CapabilityRail() {
	return (
		<div className="absolute top-[410px] left-[425px] flex gap-7">
			<div className="relative w-1">
				<div className="absolute left-1/2 top-0 h-[230px] w-px -translate-x-1/2 bg-gradient-to-b from-violet-300 via-violet-400 to-transparent" />
				{[0, 1, 2, 3, 4].map((index) => (
					<span
						key={index}
						className="absolute left-1/2 h-1.5 w-1.5 -translate-x-1/2 rounded-full bg-violet-600 shadow-[0_0_10px_rgba(124,58,237,0.8)]"
						style={{ top: index * 55 }}
					/>
				))}
			</div>
			<div className="flex flex-col gap-3">
				{capabilities.map((item, index) => {
					const Icon = item.icon;

					return (
						<motion.div
							key={item.label}
							className="flex items-center gap-4"
							whileHover={{ x: 3 }}
							transition={{ duration: 0.2 }}
						>
							<span className="flex h-11 w-11 items-center justify-center rounded-full border border-violet-200 bg-white text-violet-600 shadow-[0_10px_24px_rgba(124,58,237,0.18),0_0_18px_rgba(236,72,153,0.16)]">
								<Icon className="h-5 w-5" />
							</span>
							<span className="whitespace-pre-line font-semibold text-[#111827] text-sm leading-tight">
								{item.label}
							</span>
						</motion.div>
					);
				})}
			</div>
		</div>
	);
}

function LogoBelt() {
	return (
		<div className="relative mx-auto mt-8 max-w-5xl opacity-70">
			<Marquee
				pauseOnHover
				className="[--duration:32s] [--gap:2rem] py-0"
				repeat={3}
			>
				{logos.map((logo) => (
					<div
						key={logo.alt}
						className="flex shrink-0 flex-col items-center gap-1"
					>
						<div className="flex h-9 w-9 items-center justify-center">
							<img
								src={logo.src}
								alt={logo.alt}
								className="max-h-6 max-w-7 object-contain opacity-55 grayscale transition-all hover:opacity-100 hover:grayscale-0"
								loading="lazy"
							/>
						</div>
						<span className="text-[10px] font-medium text-muted-foreground/55">
							{logo.alt}
						</span>
					</div>
				))}
			</Marquee>
			<div className="pointer-events-none absolute inset-y-0 left-0 w-28 bg-gradient-to-r from-background to-transparent" />
			<div className="pointer-events-none absolute inset-y-0 right-0 w-28 bg-gradient-to-l from-background to-transparent" />
		</div>
	);
}

function DesktopWorkflow() {
	return (
		<div className="relative mx-auto hidden h-[700px] max-w-[1120px] xl:block">
			<svg
				className="pointer-events-none absolute inset-x-0 top-0 h-[620px] w-full"
				viewBox="0 0 1120 620"
				aria-hidden="true"
			>
				{leftPaths.map((d, index) => (
					<NeonPath
						key={d}
						d={d}
						color="violet"
						delay={0.12 + index * 0.05}
						phase="in"
					/>
				))}
				{rightPaths.map((d, index) => (
					<NeonPath
						key={d}
						d={d}
						color="pink"
						delay={0.22 + index * 0.05}
						phase="out"
					/>
				))}
			</svg>

			{departments.map((item, index) => (
				<DepartmentCard key={item.label} item={item} index={index} />
			))}

			<motion.div className="absolute top-[8px] left-[358px] flex items-center gap-5">
				<img
					src="/images/tedi-astronaut-waving.png"
					alt=""
					className="h-[112px] w-[112px] object-contain drop-shadow-[0_16px_22px_rgba(60,30,130,0.24)]"
					loading="lazy"
				/>
				<span className="font-display text-[76px] leading-none tracking-tight text-[#161616]">
					tedix
				</span>
			</motion.div>

			<motion.div
				className="group absolute top-[158px] left-[412px] h-[254px] w-[280px] rounded-[28px] border border-violet-300/70 bg-white/96 px-8 pt-8 text-center shadow-[0_22px_60px_rgba(124,58,237,0.22),0_0_34px_rgba(236,72,153,0.36)]"
				whileHover={{ scale: 1.015 }}
				transition={{ duration: 0.2, ease: "easeOut" }}
			>
				<HoverSheen tone="violet" />
				{centerNodeYs.map((top) => (
					<span
						key={`left-${top}`}
						className="-left-2 absolute h-5 w-5 rounded-full border-4 border-white bg-violet-500 shadow-[0_0_22px_rgba(139,92,246,0.95)]"
						style={{ top: top - 10 }}
					/>
				))}
				{centerNodeYs.map((top) => (
					<span
						key={`right-${top}`}
						className="-right-2 absolute h-5 w-5 rounded-full border-4 border-white bg-pink-500 shadow-[0_0_22px_rgba(236,72,153,0.95)]"
						style={{ top: top - 10 }}
					/>
				))}
				<div className="relative z-10">
					<LayerIcon />
				</div>
				<h3 className="relative z-10 font-black text-[#111827] text-2xl leading-tight tracking-tight">
					AI INTEGRATION
					<br />
					LAYER
				</h3>
			</motion.div>

			<CapabilityRail />

			{systems.map((pair, index) => (
				<SystemPairRow key={pair.target.label} pair={pair} index={index} />
			))}
		</div>
	);
}

function CompactWorkflow() {
	return (
		<div className="xl:hidden">
			<div className="mx-auto mb-8 flex max-w-sm items-center justify-center gap-3">
				<img
					src="/images/tedi-astronaut-waving.png"
					alt=""
					className="h-20 w-20 object-contain"
					loading="lazy"
				/>
				<span className="font-display text-5xl tracking-tight text-[#161616] dark:text-white">
					tedix
				</span>
			</div>

			<div className="group relative mx-auto max-w-md overflow-hidden rounded-[28px] border border-violet-300/60 bg-white p-8 text-center shadow-[0_22px_60px_rgba(124,58,237,0.18),0_0_32px_rgba(236,72,153,0.24)]">
				<HoverSheen tone="violet" />
				<div className="relative z-10">
					<LayerIcon />
				</div>
				<h3 className="relative z-10 font-black text-[#111827] text-2xl leading-tight tracking-tight">
					AI INTEGRATION
					<br />
					LAYER
				</h3>
			</div>

			<div className="mt-8 grid gap-4 md:grid-cols-2">
				<div className="rounded-2xl border border-violet-200/50 bg-gradient-to-br from-[#281062] to-[#150638] p-5 text-white shadow-[0_18px_38px_rgba(40,16,98,0.18)]">
					<p className="mb-4 text-xs font-bold uppercase tracking-[0.18em] text-violet-200">
						Company teams
					</p>
					<div className="grid gap-3 sm:grid-cols-2 md:grid-cols-1">
						{departments.map((item) => {
							const Icon = item.icon;

							return (
								<div
									key={item.label}
									className="group relative flex items-center gap-3 overflow-hidden rounded-lg bg-white/8 px-3 py-2 transition-shadow hover:shadow-[0_0_22px_rgba(139,92,246,0.35)]"
								>
									<HoverSheen tone="white" />
									<Icon className="relative z-10 h-5 w-5 shrink-0" />
									<span className="relative z-10 whitespace-pre-line font-semibold text-sm leading-tight">
										{item.label}
									</span>
								</div>
							);
						})}
					</div>
				</div>

				<div className="rounded-2xl border border-pink-200/70 bg-white p-5 shadow-[0_18px_38px_rgba(236,72,153,0.12)] dark:bg-white">
					<p className="mb-4 text-xs font-bold uppercase tracking-[0.18em] text-pink-600">
						Connected systems
					</p>
					<div className="grid gap-3 sm:grid-cols-2 md:grid-cols-1">
						{systems.map((pair) => {
							const Icon = pair.target.icon;

							return (
								<div
									key={pair.target.label}
									className="group relative flex items-center gap-3 overflow-hidden rounded-lg bg-gradient-to-br from-[#c30062] via-[#9d004e] to-[#62032f] px-3 py-2 text-white transition-shadow hover:shadow-[0_0_24px_rgba(236,72,153,0.4)]"
								>
									<HoverSheen tone="white" />
									<Icon className="relative z-10 h-5 w-5 shrink-0" />
									<span className="relative z-10 font-semibold text-sm leading-tight">
										{pair.target.label}
									</span>
								</div>
							);
						})}
					</div>
				</div>
			</div>
		</div>
	);
}

export function IntegrationWorkflow() {
	return (
		<div className="relative">
			<div className="pointer-events-none absolute inset-x-0 top-10 mx-auto h-48 max-w-3xl rounded-full bg-fuchsia-300/20 blur-3xl" />
			<DesktopWorkflow />
			<CompactWorkflow />
			<LogoBelt />
		</div>
	);
}
