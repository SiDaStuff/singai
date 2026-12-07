// Direct per-icon re-exports for lucide-react.
//
// `lucide-react`'s barrel index re-exports ALL ~1400 icons, which Rollup then
// bundles wholesale because the barrel is a single module evaluated eagerly.
// That made lucide the single largest JS chunk in the app (568 kB minified /
// 168 kB gzip measured before this change; visible as the "useSmartScroll"
// chunk in the Vite build output).
//
// Each icon in `lucide-react/dist/esm/icons/*.js` is a tiny self-contained
// function component that re-exports the canonical `lucide` icon. Importing
// from those paths directly means the browser only ever loads the icons the
// app actually uses — a ~62-icon subset instead of all ~1400 — with identical
// component names/types and no behavior change.
//
// Vite aliases `lucide-react` to this module (see vite.config.ts) so every
// existing `import { X } from 'lucide-react'` resolves here and tree-shakes.
export { default as ArrowUpRight } from 'lucide-react/dist/esm/icons/arrow-up-right.js'
export { default as GitBranch } from 'lucide-react/dist/esm/icons/git-branch.js'
export { default as ArrowLeft } from 'lucide-react/dist/esm/icons/arrow-left.js'
export { default as ArrowUp } from 'lucide-react/dist/esm/icons/arrow-up.js'
export { default as AlertCircle } from 'lucide-react/dist/esm/icons/alert-circle.js'
export { default as AlertTriangle } from 'lucide-react/dist/esm/icons/alert-triangle.js'
export { default as Archive } from 'lucide-react/dist/esm/icons/archive.js'
export { default as ArchiveRestore } from 'lucide-react/dist/esm/icons/archive-restore.js'
export { default as Ban } from 'lucide-react/dist/esm/icons/ban.js'
export { default as Bot } from 'lucide-react/dist/esm/icons/bot.js'
export { default as BrainCircuit } from 'lucide-react/dist/esm/icons/brain-circuit.js'
export { default as Camera } from 'lucide-react/dist/esm/icons/camera.js'
export { default as Check } from 'lucide-react/dist/esm/icons/check.js'
export { default as CheckCircle2 } from 'lucide-react/dist/esm/icons/check-circle-2.js'
export { default as ChevronDown } from 'lucide-react/dist/esm/icons/chevron-down.js'
export { default as ChevronLeft } from 'lucide-react/dist/esm/icons/chevron-left.js'
export { default as ChevronRight } from 'lucide-react/dist/esm/icons/chevron-right.js'
export { default as ChevronUp } from 'lucide-react/dist/esm/icons/chevron-up.js'
export { default as Circle } from 'lucide-react/dist/esm/icons/circle.js'
export { default as Clapperboard } from 'lucide-react/dist/esm/icons/clapperboard.js'
export { default as Copy } from 'lucide-react/dist/esm/icons/copy.js'
export { default as Cpu } from 'lucide-react/dist/esm/icons/cpu.js'
export { default as Download } from 'lucide-react/dist/esm/icons/download.js'
export { default as Equal } from 'lucide-react/dist/esm/icons/equal.js'
export { default as ExternalLink } from 'lucide-react/dist/esm/icons/external-link.js'
export { default as Eye } from 'lucide-react/dist/esm/icons/eye.js'
export { default as FileCode2 } from 'lucide-react/dist/esm/icons/file-code-2.js'
export { default as FileJson } from 'lucide-react/dist/esm/icons/file-json.js'
export { default as FileText } from 'lucide-react/dist/esm/icons/file-text.js'
export { default as FolderOpen } from 'lucide-react/dist/esm/icons/folder-open.js'
export { default as FolderTree } from 'lucide-react/dist/esm/icons/folder-tree.js'
export { default as Image } from 'lucide-react/dist/esm/icons/image.js'
export { default as Link2 } from 'lucide-react/dist/esm/icons/link-2.js'
export { default as ListChecks } from 'lucide-react/dist/esm/icons/list-checks.js'
export { default as Loader2 } from 'lucide-react/dist/esm/icons/loader-2.js'
export { default as LogOut } from 'lucide-react/dist/esm/icons/log-out.js'
export { default as Menu } from 'lucide-react/dist/esm/icons/menu.js'
export { default as MessageSquarePlus } from 'lucide-react/dist/esm/icons/message-square-plus.js'
export { default as Mic } from 'lucide-react/dist/esm/icons/mic.js'
export { default as Paperclip } from 'lucide-react/dist/esm/icons/paperclip.js'
export { default as PauseCircle } from 'lucide-react/dist/esm/icons/pause-circle.js'
export { default as Pencil } from 'lucide-react/dist/esm/icons/pencil.js'
export { default as Pin } from 'lucide-react/dist/esm/icons/pin.js'
export { default as PinOff } from 'lucide-react/dist/esm/icons/pin-off.js'
export { default as Plus } from 'lucide-react/dist/esm/icons/plus.js'
export { default as RefreshCw } from 'lucide-react/dist/esm/icons/refresh-cw.js'
export { default as Save } from 'lucide-react/dist/esm/icons/save.js'
export { default as Search } from 'lucide-react/dist/esm/icons/search.js'
export { default as Send } from 'lucide-react/dist/esm/icons/send.js'
export { default as Settings } from 'lucide-react/dist/esm/icons/settings.js'
export { default as Shield } from 'lucide-react/dist/esm/icons/shield.js'
export { default as ShieldCheck } from 'lucide-react/dist/esm/icons/shield-check.js'
export { default as Sparkles } from 'lucide-react/dist/esm/icons/sparkles.js'
export { default as Square } from 'lucide-react/dist/esm/icons/square.js'
export { default as ThumbsDown } from 'lucide-react/dist/esm/icons/thumbs-down.js'
export { default as ThumbsUp } from 'lucide-react/dist/esm/icons/thumbs-up.js'
export { default as Trash2 } from 'lucide-react/dist/esm/icons/trash-2.js'
export { default as User } from 'lucide-react/dist/esm/icons/user.js'
export { default as UserCheck } from 'lucide-react/dist/esm/icons/user-check.js'
export { default as X } from 'lucide-react/dist/esm/icons/x.js'
export { default as XCircle } from 'lucide-react/dist/esm/icons/x-circle.js'
export { default as Zap } from 'lucide-react/dist/esm/icons/zap.js'
export { default as ZoomIn } from 'lucide-react/dist/esm/icons/zoom-in.js'
export { default as ZoomOut } from 'lucide-react/dist/esm/icons/zoom-out.js'