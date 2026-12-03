type Node6 = { lines: string[]; d: string };
type NodeL = { label: string; d: string };

const LEFT_NODES: Node6[] = [
  { lines: ["Business", "Development"], d: "M3 9l9-7 9 7v11a2 2 0 01-2 2H5a2 2 0 01-2-2z" },
  { lines: ["Marketing"], d: "M11 5L6 9H2v6h4l5 4V5zM19.07 4.93a10 10 0 010 14.14M15.54 8.46a5 5 0 010 7.07" },
  { lines: ["Customer", "Success"], d: "M20 21v-2a4 4 0 00-4-4H8a4 4 0 00-4 4v2M12 3a4 4 0 100 8 4 4 0 000-8z" },
  { lines: ["Engineering"], d: "M16 18l6-6-6-6M8 6l-6 6 6 6" },
  { lines: ["Sales"], d: "M23 6l-9.5 9.5-5-5L1 18M17 6h6v6" },
  { lines: ["Security"], d: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" },
];

const RIGHT_L_NODES: NodeL[] = [
  { label: "Analytics", d: "M18 20V10M12 20V4M6 20v-6" },
  { label: "Knowledge", d: "M2 3h6a4 4 0 014 4v14a3 3 0 00-3-3H2zM22 3h-6a4 4 0 00-4 4v14a3 3 0 013-3h7z" },
  { label: "SAAS", d: "M18 10h-1.26A8 8 0 109 20h9a5 5 0 000-10z" },
  { label: "Cloud", d: "M17.5 19H9a7 7 0 117-7c0 3.87-3.13 7-7 7z" },
  { label: "Observability", d: "M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8zM12 9a3 3 0 100 6 3 3 0 000-6z" },
  { label: "API's", d: "M7 8h10M7 12h10M7 16h10" },
];

const RIGHT_R_NODES: NodeL[] = [
  { label: "Databases", d: "M12 2C6.48 2 2 4.48 2 7s4.48 5 10 5 10-2.48 10-5-4.48-5-10-5zM2 12v5c0 2.52 4.48 5 10 5s10-2.48 10-5v-5c0 2.52-4.48 5-10 5S2 14.52 2 12z" },
  { label: "Legacy", d: "M2 20h20M6 20V8l6-6 6 6v12" },
  { label: "Sheets / CSV", d: "M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8zM14 2v6h6M8 13h8M8 17h8" },
  { label: "Workspace", d: "M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2M23 21v-2a4 4 0 00-3-3.87M9 7a4 4 0 100-8 4 4 0 000 8zM16 3.13a4 4 0 010 7.75" },
  { label: "Chat Interface", d: "M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z" },
  { label: "AI/ML tools", d: "M9.5 2A2.5 2.5 0 0112 4.5v15a2.5 2.5 0 01-4.96.44 2.5 2.5 0 01-2.96-3.08 3 3 0 01-.34-5.58 2.5 2.5 0 013.32-3.97A2.5 2.5 0 019.5 2z" },
];

const STEPS = [
  "Analyze Infrastructure",
  "Identify Critical Integration",
  "Connect Securely",
  "Orchestrate Intelligently",
  "Monitor Continuously",
];

export function IntegrationWorkflow() {
  const CY = [40, 114, 188, 262, 336, 410];
  const FAN = [108, 157, 205, 252, 300, 348];

  const lPaths = CY.map((cy, i) => `M175,${cy} C285,${cy} 385,${FAN[i]} 385,${FAN[i]}`);
  const rPaths = CY.map((cy, i) => `M584,${FAN[i]} C605,${FAN[i]} 606,${cy} 606,${cy}`);

  return (
    <div className="my-10 w-full overflow-x-auto">
      <svg viewBox="0 0 960 454" className="w-full min-w-[580px]" aria-hidden="true">
        <defs>
          <style>{`
            @keyframes ifl{from{stroke-dashoffset:24}to{stroke-dashoffset:0}}
            @keyframes ifr{from{stroke-dashoffset:-24}to{stroke-dashoffset:0}}
            @keyframes icp{0%,100%{filter:drop-shadow(0 0 8px rgba(124,58,237,.35))}50%{filter:drop-shadow(0 0 22px rgba(124,58,237,.7))}}
          `}</style>
          <filter id="igw" x="-40%" y="-40%" width="180%" height="180%">
            <feGaussianBlur stdDeviation="2.5" result="b" />
            <feMerge><feMergeNode in="b" /><feMergeNode in="SourceGraphic" /></feMerge>
          </filter>
          <linearGradient id="icg" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#2D1B69" />
            <stop offset="100%" stopColor="#5B21B6" />
          </linearGradient>
          <linearGradient id="icg2" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#3B0764" />
            <stop offset="100%" stopColor="#6D28D9" />
          </linearGradient>
        </defs>

        {/* Left → Center animated paths */}
        {lPaths.map((d, i) => (
          <g key={`lp${i}`}>
            <path d={d} stroke="#4C1D95" strokeWidth="1.5" fill="none" opacity="0.2" />
            <path d={d} stroke={i < 3 ? "#F97316" : "#EC4899"} strokeWidth="2.5" fill="none"
              strokeDasharray="10 6" filter="url(#igw)"
              style={{ animation: `ifl ${2.2 + i * 0.22}s linear infinite` }} />
          </g>
        ))}

        {/* Center → Right animated paths */}
        {rPaths.map((d, i) => (
          <g key={`rp${i}`}>
            <path d={d} stroke="#6D28D9" strokeWidth="1.5" fill="none" opacity="0.2" />
            <path d={d} stroke="#A855F7" strokeWidth="2.5" fill="none"
              strokeDasharray="10 6" filter="url(#igw)"
              style={{ animation: `ifr ${2.2 + i * 0.22}s linear infinite`, animationDelay: `${i * 0.15}s` }} />
          </g>
        ))}

        {/* Right-left → Right-right connectors */}
        {CY.map((cy, i) => (
          <g key={`cn${i}`}>
            <line x1="754" y1={cy} x2="770" y2={cy} stroke="#8B1A4A" strokeWidth="1.5" opacity="0.7" />
            <circle cx="754" cy={cy} r="3.5" fill="white" stroke="#7C3AED" strokeWidth="1.5" />
          </g>
        ))}

        {/* LEFT NODES */}
        {LEFT_NODES.map((n, i) => {
          const ny = CY[i] - 29;
          const dbl = n.lines.length > 1;
          return (
            <g key={`ln${i}`}>
              <rect x="5" y={ny} width="170" height="58" rx="10" fill="url(#icg)" />
              <svg x="16" y={ny + (dbl ? 15 : 18)} width="22" height="22" viewBox="0 0 24 24"
                fill="none" stroke="rgba(255,255,255,0.9)" strokeWidth="1.8"
                strokeLinecap="round" strokeLinejoin="round">
                <path d={n.d} />
              </svg>
              {n.lines.map((line, j) => (
                <text key={j} x="46" y={ny + (dbl ? 22 + j * 16 : 33)}
                  fill="white" fontSize="11.5" fontWeight="600" fontFamily="system-ui,sans-serif">
                  {line}
                </text>
              ))}
              <circle cx="175" cy={CY[i]} r="4" fill="#7C3AED" />
            </g>
          );
        })}

        {/* CENTER BOX */}
        <rect x="376" y="88" width="213" height="278" rx="20" fill="#7C3AED" opacity="0.12" />
        <rect x="381" y="93" width="203" height="268" rx="18" fill="url(#icg2)"
          style={{ animation: "icp 3s ease-in-out infinite" }} />
        {/* Stacked layers icon */}
        <rect x="458" y="148" width="48" height="10" rx="3" fill="#C4B5FD" opacity="0.6" />
        <rect x="462" y="139" width="40" height="10" rx="3" fill="#DDD6FE" opacity="0.75" />
        <rect x="466" y="130" width="32" height="10" rx="3" fill="#EDE9FE" />
        <text x="482" y="183" textAnchor="middle" fill="white" fontSize="12" fontWeight="800"
          fontFamily="system-ui,sans-serif" letterSpacing="0.06em">AI INTEGRATION</text>
        <text x="482" y="199" textAnchor="middle" fill="white" fontSize="12" fontWeight="800"
          fontFamily="system-ui,sans-serif" letterSpacing="0.06em">LAYER</text>
        {STEPS.map((s, i) => (
          <g key={`st${i}`}>
            <circle cx="396" cy={222 + i * 26} r="7" fill="#4C1D95" opacity="0.7" />
            <circle cx="396" cy={222 + i * 26} r="3" fill="#C4B5FD" />
            <text x="409" y={222 + i * 26 + 4} fill="#E9D5FF" fontSize="9.5" fontFamily="system-ui,sans-serif">{s}</text>
          </g>
        ))}
        <text x="482" y="78" textAnchor="middle" fill="#4C1D95" fontSize="20" fontWeight="800"
          fontFamily="system-ui,sans-serif">tedix</text>

        {/* RIGHT-LEFT NODES */}
        {RIGHT_L_NODES.map((n, i) => {
          const ny = CY[i] - 22;
          return (
            <g key={`rln${i}`}>
              <rect x="606" y={ny} width="148" height="44" rx="8" fill="white" stroke="#7C3AED" strokeWidth="1.5" />
              <svg x="617" y={ny + 10} width="20" height="20" viewBox="0 0 24 24"
                fill="none" stroke="#7C3AED" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d={n.d} />
              </svg>
              <text x="643" y={ny + 26} fill="#3B0764" fontSize="11" fontWeight="600" fontFamily="system-ui,sans-serif">
                {n.label}
              </text>
            </g>
          );
        })}

        {/* RIGHT-RIGHT NODES */}
        {RIGHT_R_NODES.map((n, i) => {
          const ny = CY[i] - 22;
          return (
            <g key={`rrn${i}`}>
              <rect x="770" y={ny} width="172" height="44" rx="8" fill="#6B0B3E" />
              <svg x="783" y={ny + 10} width="20" height="20" viewBox="0 0 24 24"
                fill="none" stroke="white" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d={n.d} />
              </svg>
              <text x="810" y={ny + 26} fill="white" fontSize="11" fontWeight="600" fontFamily="system-ui,sans-serif">
                {n.label}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
