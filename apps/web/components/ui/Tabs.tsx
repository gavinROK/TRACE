"use client";

import * as RadixTabs from "@radix-ui/react-tabs";
import type { ReactNode } from "react";
import { cn } from "./cn";

export interface TabItem {
  id: string;
  label: string;
  /** A small count or marker after the label. */
  badge?: ReactNode;
  content: ReactNode;
}

/** Tabs: arrow keys move between them, and only the open one is rendered. */
export function Tabs({ items, value, onChange, label, className }: { items: TabItem[]; value: string; onChange: (id: string) => void; label: string; className?: string }) {
  return (
    <RadixTabs.Root value={value} onValueChange={onChange} className={cn("flex min-h-0 flex-1 flex-col", className)}>
      <RadixTabs.List aria-label={label} className="flex shrink-0 gap-4 border-b border-line px-4">
        {items.map((item) => (
          <RadixTabs.Trigger
            key={item.id}
            value={item.id}
            className="-mb-px flex h-9 items-center gap-1.5 border-b-2 border-transparent text-xs font-medium text-faint transition-colors hover:text-fg data-[state=active]:border-accent data-[state=active]:text-fg"
          >
            {item.label}
            {item.badge}
          </RadixTabs.Trigger>
        ))}
      </RadixTabs.List>
      {items.map((item) => (
        <RadixTabs.Content key={item.id} value={item.id} className="min-h-0 flex-1 overflow-y-auto focus-visible:outline-none">
          {item.content}
        </RadixTabs.Content>
      ))}
    </RadixTabs.Root>
  );
}
