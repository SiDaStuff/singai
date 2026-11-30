/**
 * Official Sing AI visual identity.
 *
 * The reference four-pointed sparkle (from `example.svg`) drawn purely as an
 * OUTLINE — the interior is transparent. The outline is split into four
 * segments, one per arm, each carrying a Sing AI brand color:
 *   green (top) · blue (right) · yellow (bottom) · red (left).
 *
 * Pure standard SVG strokes (no interior fill, no gradients, no chips) so it
 * renders reliably everywhere — React app, sidebar, message avatars, favicon —
 * at any size on light and dark surfaces.
 *
 * Brand colors: Green #27c350 · Blue #4448be · Yellow #f0ea62 · Red #cf2238.
 */

export const BRAND_GREEN = '#27c350'
export const BRAND_BLUE = '#4448be'
export const BRAND_YELLOW = '#f0ea62'
export const BRAND_RED = '#cf2238'

export type LogoVariant = 'idle' | 'generating' | 'hover'

/**
 * The reference four-pointed sparkle path (from `example.svg`), authored on a
 * 24-unit grid and split into its four arms. Each arm is one stroke segment, so
 * the outline can carry a distinct brand color per arm with no interior fill.
 */
const ARMS: { d: string; color: string }[] = [
  // top arm (N) — green
  {
    d: 'M12 3L13.4302 8.31181C13.6047 8.96 13.692 9.28409 13.8642 9.54905C14.0166 9.78349 14.2165 9.98336 14.451 10.1358C14.7159 10.308 15.04 10.3953 15.6882 10.5698L21 12',
    color: BRAND_GREEN,
  },
  // right arm (E) — blue
  {
    d: 'M21 12L15.6882 13.4302C15.04 13.6047 14.7159 13.692 14.451 13.8642C14.2165 14.0166 14.0166 14.2165 13.8642 14.451C13.692 14.7159 13.6047 15.04 13.4302 15.6882L12 21',
    color: BRAND_BLUE,
  },
  // bottom arm (S) — yellow
  {
    d: 'M12 21L10.5698 15.6882C10.3953 15.04 10.308 14.7159 10.1358 14.451C9.98336 14.2165 9.78349 14.0166 9.54905 13.8642C9.28409 13.692 8.96 13.6047 8.31181 13.4302L3 12',
    color: BRAND_YELLOW,
  },
  // left arm (W) — red
  {
    d: 'M3 12L8.31181 10.5698C8.96 10.3953 9.28409 10.308 9.54905 10.1358C9.78349 9.98336 9.98336 9.78349 10.1358 9.54905C10.308 9.28409 10.3953 8.96 10.5698 8.31181L12 3',
    color: BRAND_RED,
  },
]

interface SingAIMarkProps {
  size?: number
  className?: string
  variant?: LogoVariant
  animated?: boolean
  /** Stroke width (in viewBox units); thicker reads better at small sizes. */
  stroke?: number
}

export function SingAIMark({ size = 40, className = '', variant = 'idle', animated = true, stroke = 2.4 }: SingAIMarkProps) {
  const animClass =
    animated && variant === 'generating'
      ? 'singai-generating'
      : animated && variant === 'hover'
        ? 'singai-hover'
        : animated
          ? 'singai-idle'
          : ''

  const SCALE = 64 / 24

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`${animClass} inline-block align-middle ${className}`.trim()}
      role="img"
      aria-label="Sing AI"
    >
      {ARMS.map((a, i) => (
        <path
          key={i}
          data-arm={i}
          d={a.d}
          transform={`scale(${SCALE})`}
          fill="none"
          stroke={a.color}
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ))}
    </svg>
  )
}

/** The "Sing AI" text wordmark. Kept separate from the symbol. */
export function Wordmark({ className = '', subtitle }: { className?: string; subtitle?: string }) {
  return (
    <div className={`flex flex-col justify-center leading-none ${className}`}>
      <span className="text-lg font-semibold tracking-tight text-ink-900">Sing AI</span>
      {subtitle && <span className="mt-0.5 text-xs font-normal text-ink-400">{subtitle}</span>}
    </div>
  )
}

/** Symbol + wordmark combined (login headers, dashboards). */
export function SingAILogo({ size = 40, variant = 'idle', animated = true, className = '' }: {
  size?: number
  variant?: LogoVariant
  animated?: boolean
  className?: string
}) {
  return (
    <div className={`flex items-center gap-3 ${className}`}>
      <SingAIMark size={size} variant={variant} animated={animated} />
      <Wordmark />
    </div>
  )
}