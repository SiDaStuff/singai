// Ambient type declarations for deep lucide-react per-icon imports.
//
// `lucide-react`'s type metadata only covers the barrel (`lucide-react`), not
// the `dist/esm/icons/*.js` submodule paths that src/lib/icons.ts re-exports to
// keep the bundle to the ~62 icons this app actually uses. Without these,
// TypeScript reports TS7016 for each deep import. Each icon is a forwardRef
// FunctionComponent of the canonical `lucide` icon, so the props are the lucide
// icon props (size, color, strokeWidth, ...). Keep the list in sync with
// src/lib/icons.ts.
declare module 'lucide-react/dist/esm/icons/*.js' {
  import type { LucideIcon } from 'lucide-react'
  const Icon: LucideIcon
  export default Icon
}