// Direct per-icon re-exports for lucide-react (Sing AI web app).
//
// `lucide-react`'s barrel index re-exports ALL ~1400 icons, which Rollup then
// bundles wholesale because the barrel is a single module evaluated eagerly.
// That made lucide the single largest JS chunk in the app (568 kB minified /
// 168 kB gzip measured in Workspace before this change).
//
// Each icon in `lucide-react/dist/esm/icons/*.js` is a tiny self-contained
// function component that re-exports the canonical `lucide` icon. Importing
// from those paths directly means the browser only ever loads the icons the
// app actually uses — a ~67-icon subset instead of all ~1400 — with identical
// component names/types and no behavior change.
//
// Vite aliases `lucide-react` to this module (see vite.config.ts) so every
// existing `import { X } from 'lucide-react'` resolves here and tree-shakes.
//
// NOTE: Keep the icon set in sync with the Workspace desktop app's
// src/lib/icons.ts; this file adds the web-only icons (Apple, LifeBuoy,
// Monitor, Moon, Smartphone, Sun, Package).
export { default as ArrowLeft } from 'lucide-react/dist/esm/icons/arrow-left.mjs'
export { default as ArrowUp } from 'lucide-react/dist/esm/icons/arrow-up.mjs'
export { default as ArrowUpRight } from 'lucide-react/dist/esm/icons/arrow-up-right.mjs'
export { default as GitBranch } from 'lucide-react/dist/esm/icons/git-branch.mjs'
export { default as AlertCircle } from 'lucide-react/dist/esm/icons/alert-circle.mjs'
export { default as AlertTriangle } from 'lucide-react/dist/esm/icons/alert-triangle.mjs'
export { default as Apple } from 'lucide-react/dist/esm/icons/apple.mjs'
export { default as Archive } from 'lucide-react/dist/esm/icons/archive.mjs'
export { default as ArchiveRestore } from 'lucide-react/dist/esm/icons/archive-restore.mjs'
export { default as Ban } from 'lucide-react/dist/esm/icons/ban.mjs'
export { default as Brain } from 'lucide-react/dist/esm/icons/brain.mjs'
export { default as BrainCircuit } from 'lucide-react/dist/esm/icons/brain-circuit.mjs'
export { default as Bug } from 'lucide-react/dist/esm/icons/bug.mjs'
export { default as Camera } from 'lucide-react/dist/esm/icons/camera.mjs'
export { default as Check } from 'lucide-react/dist/esm/icons/check.mjs'
export { default as CheckCircle2 } from 'lucide-react/dist/esm/icons/check-circle-2.mjs'
export { default as ChevronDown } from 'lucide-react/dist/esm/icons/chevron-down.mjs'
export { default as ChevronLeft } from 'lucide-react/dist/esm/icons/chevron-left.mjs'
export { default as ChevronRight } from 'lucide-react/dist/esm/icons/chevron-right.mjs'
export { default as ChevronUp } from 'lucide-react/dist/esm/icons/chevron-up.mjs'
export { default as Circle } from 'lucide-react/dist/esm/icons/circle.mjs'
export { default as Clapperboard } from 'lucide-react/dist/esm/icons/clapperboard.mjs'
export { default as Copy } from 'lucide-react/dist/esm/icons/copy.mjs'
export { default as Cpu } from 'lucide-react/dist/esm/icons/cpu.mjs'
export { default as Database } from 'lucide-react/dist/esm/icons/database.mjs'
export { default as Download } from 'lucide-react/dist/esm/icons/download.mjs'
export { default as Equal } from 'lucide-react/dist/esm/icons/equal.mjs'
export { default as ExternalLink } from 'lucide-react/dist/esm/icons/external-link.mjs'
export { default as Eye } from 'lucide-react/dist/esm/icons/eye.mjs'
export { default as FileCode2 } from 'lucide-react/dist/esm/icons/file-code-2.mjs'
export { default as FileJson } from 'lucide-react/dist/esm/icons/file-json.mjs'
export { default as FileText } from 'lucide-react/dist/esm/icons/file-text.mjs'
export { default as FolderOpen } from 'lucide-react/dist/esm/icons/folder-open.mjs'
export { default as Gauge } from 'lucide-react/dist/esm/icons/gauge.mjs'
export { default as Image } from 'lucide-react/dist/esm/icons/image.mjs'
export { default as LifeBuoy } from 'lucide-react/dist/esm/icons/life-buoy.mjs'
export { default as Link2 } from 'lucide-react/dist/esm/icons/link-2.mjs'
export { default as ListChecks } from 'lucide-react/dist/esm/icons/list-checks.mjs'
export { default as Loader2 } from 'lucide-react/dist/esm/icons/loader-2.mjs'
export { default as LogOut } from 'lucide-react/dist/esm/icons/log-out.mjs'
export { default as Menu } from 'lucide-react/dist/esm/icons/menu.mjs'
export { default as MessageSquarePlus } from 'lucide-react/dist/esm/icons/message-square-plus.mjs'
export { default as Mic } from 'lucide-react/dist/esm/icons/mic.mjs'
export { default as Monitor } from 'lucide-react/dist/esm/icons/monitor.mjs'
export { default as Moon } from 'lucide-react/dist/esm/icons/moon.mjs'
export { default as Package } from 'lucide-react/dist/esm/icons/package.mjs'
export { default as Palette } from 'lucide-react/dist/esm/icons/palette.mjs'
export { default as Paperclip } from 'lucide-react/dist/esm/icons/paperclip.mjs'
export { default as PauseCircle } from 'lucide-react/dist/esm/icons/pause-circle.mjs'
export { default as Pencil } from 'lucide-react/dist/esm/icons/pencil.mjs'
export { default as Pin } from 'lucide-react/dist/esm/icons/pin.mjs'
export { default as PinOff } from 'lucide-react/dist/esm/icons/pin-off.mjs'
export { default as Plus } from 'lucide-react/dist/esm/icons/plus.mjs'
export { default as RefreshCw } from 'lucide-react/dist/esm/icons/refresh-cw.mjs'
export { default as Save } from 'lucide-react/dist/esm/icons/save.mjs'
export { default as Search } from 'lucide-react/dist/esm/icons/search.mjs'
export { default as Send } from 'lucide-react/dist/esm/icons/send.mjs'
export { default as Settings } from 'lucide-react/dist/esm/icons/settings.mjs'
export { default as Shield } from 'lucide-react/dist/esm/icons/shield.mjs'
export { default as ShieldCheck } from 'lucide-react/dist/esm/icons/shield-check.mjs'
export { default as Smartphone } from 'lucide-react/dist/esm/icons/smartphone.mjs'
export { default as Sparkles } from 'lucide-react/dist/esm/icons/sparkles.mjs'
export { default as Square } from 'lucide-react/dist/esm/icons/square.mjs'
export { default as Sun } from 'lucide-react/dist/esm/icons/sun.mjs'
export { default as ThumbsDown } from 'lucide-react/dist/esm/icons/thumbs-down.mjs'
export { default as ThumbsUp } from 'lucide-react/dist/esm/icons/thumbs-up.mjs'
export { default as Trash2 } from 'lucide-react/dist/esm/icons/trash-2.mjs'
export { default as User } from 'lucide-react/dist/esm/icons/user.mjs'
export { default as UserCheck } from 'lucide-react/dist/esm/icons/user-check.mjs'
export { default as Wrench } from 'lucide-react/dist/esm/icons/wrench.mjs'
export { default as X } from 'lucide-react/dist/esm/icons/x.mjs'
export { default as XCircle } from 'lucide-react/dist/esm/icons/x-circle.mjs'
export { default as Zap } from 'lucide-react/dist/esm/icons/zap.mjs'
export { default as ZoomIn } from 'lucide-react/dist/esm/icons/zoom-in.mjs'
export { default as ZoomOut } from 'lucide-react/dist/esm/icons/zoom-out.mjs'
export { default as Mail } from 'lucide-react/dist/esm/icons/mail.mjs'