import type { ReactNode, TdHTMLAttributes, ThHTMLAttributes } from "react";
import { cn } from "./cn";

/** A dense table. Rows are 36px; the header stays put while the body scrolls. */
export function Table({ children, className, label }: { children: ReactNode; className?: string; label?: string }) {
  return (
    <table aria-label={label} className={cn("w-full border-collapse text-left text-xs", className)}>
      {children}
    </table>
  );
}

export function Th({ className, children, ...rest }: ThHTMLAttributes<HTMLTableCellElement>) {
  return (
    <th scope="col" className={cn("sticky top-0 z-10 h-8 border-b border-line bg-canvas px-3 text-2xs font-medium tracking-wide whitespace-nowrap text-faint uppercase first:pl-5 last:pr-5", className)} {...rest}>
      {children}
    </th>
  );
}

export function Td({ className, children, ...rest }: TdHTMLAttributes<HTMLTableCellElement>) {
  return (
    <td className={cn("h-9 border-b border-line px-3 whitespace-nowrap text-muted first:pl-5 last:pr-5", className)} {...rest}>
      {children}
    </td>
  );
}

/**
 * A row. When it opens something, it is a real control: focusable,
 * activated with Enter or Space, and announced as selected.
 */
export function Tr({ children, onOpen, selected, className, label }: { children: ReactNode; onOpen?: () => void; selected?: boolean; className?: string; label?: string }) {
  if (!onOpen) return <tr className={className}>{children}</tr>;
  return (
    <tr
      tabIndex={0}
      aria-selected={selected}
      aria-label={label}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen();
        }
      }}
      className={cn("cursor-pointer transition-colors hover:bg-panel focus-visible:bg-panel focus-visible:outline-offset-[-2px]", selected && "bg-raised hover:bg-raised", className)}
    >
      {children}
    </tr>
  );
}
