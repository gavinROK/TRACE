import type { ReactNode } from "react";
import { cn } from "./cn";

/** The top of a view: what it is, a line about it, and what can be done here. */
export function PageHeader({ title, description, actions, className }: { title: string; description?: ReactNode; actions?: ReactNode; className?: string }) {
  return (
    <header className={cn("flex min-h-13 shrink-0 items-center gap-4 border-b border-line px-5 py-2.5", className)}>
      <div className="min-w-0 flex-1">
        <h1 className="truncate text-base font-semibold text-fg">{title}</h1>
        {description && <p className="truncate text-xs text-faint">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </header>
  );
}

/** A titled group inside a view. A hairline and a heading — not a card around everything. */
export function Section({ title, description, actions, children, className }: { title: string; description?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn("space-y-2.5", className)}>
      <div className="flex items-end gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-xs font-semibold tracking-wide text-muted uppercase">{title}</h2>
          {description && <p className="mt-0.5 text-xs text-faint">{description}</p>}
        </div>
        {actions}
      </div>
      {children}
    </section>
  );
}

/** A bordered surface for one thing that stands on its own. */
export function Panel({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("rounded-lg border border-line bg-panel", className)}>{children}</div>;
}

/** What a view says when there is nothing in it yet: why, and the one thing to do about it. */
export function EmptyState({ icon, title, children, action, className }: { icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <div className={cn("flex flex-col items-center justify-center px-6 py-12 text-center", className)}>
      {icon && <div className="mb-3 text-faint">{icon}</div>}
      <p className="text-sm font-medium text-fg">{title}</p>
      {children && <div className="mt-1 max-w-sm text-xs text-faint">{children}</div>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

/** A label and its value, for facts about one thing. */
export function Fact({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div className={cn("flex items-baseline gap-3 py-1 text-xs", className)}>
      <dt className="w-28 shrink-0 text-faint">{label}</dt>
      <dd className="min-w-0 flex-1 break-words text-fg">{children}</dd>
    </div>
  );
}

/** A placeholder with the shape of what is coming, while it loads. */
export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden className={cn("animate-pulse rounded-sm bg-raised", className)} />;
}

export function Loading({ label = "Loading…", className }: { label?: string; className?: string }) {
  return (
    <div role="status" className={cn("flex h-full items-center justify-center text-xs text-faint", className)}>
      {label}
    </div>
  );
}

/** A key, as it is printed on one. */
export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="rounded-sm border border-line-strong bg-raised px-1 font-mono text-2xs text-muted">{children}</kbd>;
}
