import type { ReactNode } from "react";
import { cn } from "./cn";

export type Tone = "neutral" | "accent" | "ok" | "warn" | "danger";

const DOT: Record<Tone, string> = { neutral: "bg-faint", accent: "bg-accent", ok: "bg-ok", warn: "bg-warn", danger: "bg-danger" };
const BADGE: Record<Tone, string> = {
  neutral: "border-line-strong bg-raised text-muted",
  accent: "border-transparent bg-accent-soft text-accent-fg",
  ok: "border-transparent bg-ok-soft text-ok",
  warn: "border-transparent bg-warn-soft text-warn",
  danger: "border-transparent bg-danger-soft text-danger",
};

/** A state, as a dot and a word. Never colour alone: the word is always there. */
export function StatusDot({ tone, children, className }: { tone: Tone; children: ReactNode; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-xs text-muted", className)}>
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", DOT[tone])} />
      {children}
    </span>
  );
}

/** A short label attached to something: a role, a kind, a count. */
export function Badge({ tone = "neutral", children, className, title }: { tone?: Tone; children: ReactNode; className?: string; title?: string }) {
  return (
    <span title={title} className={cn("inline-flex h-5 items-center rounded-sm border px-1.5 text-2xs font-medium whitespace-nowrap", BADGE[tone], className)}>
      {children}
    </span>
  );
}

const BANNER: Record<Exclude<Tone, "neutral" | "accent"> | "info", string> = {
  info: "border-line-strong bg-raised text-muted",
  ok: "border-transparent bg-ok-soft text-ok",
  warn: "border-warn-line bg-warn-soft text-warn",
  danger: "border-danger-line bg-danger-soft text-danger",
};

/** Something the person needs to read before going on. `danger` and `warn` are announced. */
export function Banner({ tone = "info", title, children, action, className }: { tone?: keyof typeof BANNER; title?: string; children?: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <div role={tone === "danger" || tone === "warn" ? "alert" : "status"} className={cn("flex items-start gap-3 rounded-md border px-3 py-2 text-xs", BANNER[tone], className)}>
      <div className="min-w-0 flex-1">
        {title && <p className="font-medium">{title}</p>}
        {children && <div className={cn("text-muted", title && "mt-0.5")}>{children}</div>}
      </div>
      {action}
    </div>
  );
}
