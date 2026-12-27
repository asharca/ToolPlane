import { cn } from "@/lib/utils";

export interface LogoProps {
  svgSize?: number;
  wordmarkClass?: string;
}

export function ToolPlaneMark({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 96 96" aria-hidden="true">
      <defs>
        <linearGradient id="fbody" x2="1" y2="1">
          <stop stopColor="#27ebff" />
          <stop offset="0.333" stopColor="#745aff" />
          <stop offset="0.667" stopColor="#ef17fa" />
          <stop offset="1" stopColor="#ff4f46" />
        </linearGradient>
        <linearGradient id="ftips" x2="1" y2="1">
          <stop stopColor="#11caff" />
          <stop offset="1" stopColor="#6248ff" />
        </linearGradient>
      </defs>
      <g transform="rotate(-8 48 48)">
        <rect
          x="22.5"
          y="5"
          width="13"
          height="26"
          rx="6.5"
          fill="url(#ftips)"
        />
        <rect
          x="60.5"
          y="5"
          width="13"
          height="26"
          rx="6.5"
          fill="url(#ftips)"
        />
        <path
          d="M19 23H77Q86 23 86 32V47C86 66 75 76 55 78V85Q55 92 48 92Q41 92 41 85V78C21 76 10 66 10 47V32Q10 23 19 23Z"
          fill="url(#fbody)"
        />
        <path
          d="M18 34Q18 31 23 31H73Q78 31 78 36V48Q78 70 48 70Q18 70 18 48Z"
          fill="#10112b"
        />
        <g fill="none" strokeWidth="6" strokeLinecap="round">
          <path d="M30 42V50M66 42V50" stroke="#58fff1" />
          <path d="M41 53Q48 62 55 53" stroke="#ffea31" />
        </g>
      </g>
    </svg>
  );
}

export function Logo({ svgSize = 32, wordmarkClass }: LogoProps) {
  return (
    <span className="inline-flex items-center gap-2 text-foreground">
      <ToolPlaneMark size={svgSize} />
      <span
        className={cn("text-xl font-semibold tracking-tight", wordmarkClass)}
      >
        ToolPlane
      </span>
    </span>
  );
}
