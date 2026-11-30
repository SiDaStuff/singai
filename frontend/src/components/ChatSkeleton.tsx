import { SingAIMark } from './SingAILogo'

/** A single directional-shimmer skeleton bar. */
export function SkeletonBar({ className = '' }: { className?: string }) {
  return (
    <div
      aria-hidden="true"
      className={`skeleton-shimmer rounded-md ${className}`.trim()}
    />
  )
}

/**
 * Shown inside a pending assistant bubble before the first token or activity
 * arrives. Replaces bare "Working…" text with a Claude/ChatGPT-grade shimmer
 * preview while preserving accessible status semantics.
 */
export function AssistantThinkingSkeleton({ label = 'Thinking…' }: { label?: string }) {
  return (
    <div className="flex flex-col gap-2.5 py-0.5" data-testid="assistant-skeleton">
      <div className="text-[12.5px] font-medium">
        <span className="thinking-shimmer-text">{label}</span>
      </div>
      <div className="flex flex-col gap-2 pt-0.5">
        <SkeletonBar className="h-3 w-56 max-w-full" />
        <SkeletonBar className="h-3 w-44 max-w-full" />
        <SkeletonBar className="h-3 w-32 max-w-full" />
      </div>
    </div>
  )
}

/**
 * Shown in the message viewport while switching conversations and hydrating
 * messages from local storage, preventing a jarring empty-state flash.
 */
export function MessageListSkeleton() {
  return (
    <div
      className="mx-auto flex max-w-3xl flex-col gap-7 px-4 py-8"
      role="status"
      aria-label="Loading conversation"
      data-testid="message-list-skeleton"
    >
      {/* Simulated user turn */}
      <div className="flex justify-end px-2">
        <SkeletonBar className="h-10 w-56 rounded-2xl rounded-br-md" />
      </div>
      {/* Simulated assistant turn */}
      <div className="flex items-start gap-3 px-2">
        <SkeletonBar className="h-7 w-7 shrink-0 rounded-full" />
        <div className="flex flex-1 flex-col gap-2.5 pt-1">
          <SkeletonBar className="h-3.5 w-[88%]" />
          <SkeletonBar className="h-3.5 w-[74%]" />
          <SkeletonBar className="h-3.5 w-[52%]" />
        </div>
      </div>
      {/* Second simulated user turn */}
      <div className="flex justify-end px-2">
        <SkeletonBar className="h-10 w-44 rounded-2xl rounded-br-md" />
      </div>
      {/* Second simulated assistant turn */}
      <div className="flex items-start gap-3 px-2">
        <SkeletonBar className="h-7 w-7 shrink-0 rounded-full" />
        <div className="flex flex-1 flex-col gap-2.5 pt-1">
          <SkeletonBar className="h-3.5 w-[82%]" />
          <SkeletonBar className="h-3.5 w-[64%]" />
        </div>
      </div>
    </div>
  )
}

/** Shown in the sidebar while conversations are hydrating from local storage. */
export function SidebarSkeleton({ rows = 5 }: { rows?: number }) {
  const widths = ['w-[78%]', 'w-[62%]', 'w-[85%]', 'w-[54%]', 'w-[70%]']
  return (
    <div className="flex flex-col gap-1.5 px-2 py-1" role="status" aria-label="Loading conversations" data-testid="sidebar-skeleton">
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="flex items-center gap-2 rounded-lg px-2.5 py-2">
          <SkeletonBar className={`h-3.5 ${widths[i % widths.length]}`} />
        </div>
      ))}
    </div>
  )
}

/** Shimmering frame shown while an image generation/edit tool is running. */
export function ImageGeneratingSkeleton() {
  return (
    <div
      className="skeleton-shimmer relative mb-2.5 flex h-52 w-52 flex-col items-center justify-center gap-3 overflow-hidden rounded-2xl border border-surface-3/80"
      role="status"
      aria-label="Generating image"
      data-testid="image-generating-skeleton"
    >
      <SingAIMark size={34} variant="generating" />
      <span className="text-[12px] font-medium text-ink-500">Generating image…</span>
    </div>
  )
}
