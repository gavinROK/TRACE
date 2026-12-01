"use client";

import * as RadixMenu from "@radix-ui/react-dropdown-menu";
import type { ReactNode } from "react";
import { cn } from "./cn";

export interface MenuItem {
  label: string;
  onSelect: () => void;
  icon?: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  /** A line before this item. */
  separated?: boolean;
}

/** A menu behind a button. Arrow keys, type-ahead and Escape come from Radix. */
export function Menu({ trigger, items, align = "end", label }: { trigger: ReactNode; items: MenuItem[]; align?: "start" | "end"; label?: string }) {
  return (
    <RadixMenu.Root>
      <RadixMenu.Trigger asChild>{trigger}</RadixMenu.Trigger>
      <RadixMenu.Portal>
        <RadixMenu.Content align={align} sideOffset={4} aria-label={label} className="z-50 min-w-44 rounded-md border border-line-strong bg-panel p-1 shadow-xl shadow-black/50">
          {items.map((item) => (
            <div key={item.label}>
              {item.separated && <RadixMenu.Separator className="my-1 h-px bg-line" />}
              <RadixMenu.Item
                disabled={item.disabled}
                onSelect={item.onSelect}
                className={cn(
                  "flex h-7 cursor-default items-center gap-2 rounded-sm px-2 text-xs outline-none select-none data-[disabled]:opacity-50 data-[highlighted]:bg-raised",
                  item.danger ? "text-danger" : "text-fg",
                )}
              >
                {item.icon}
                {item.label}
              </RadixMenu.Item>
            </div>
          ))}
        </RadixMenu.Content>
      </RadixMenu.Portal>
    </RadixMenu.Root>
  );
}
