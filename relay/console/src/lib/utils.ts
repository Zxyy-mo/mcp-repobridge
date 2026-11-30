import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

// Standard shadcn/ui helper: merge conditional class lists, then let
// tailwind-merge resolve conflicting Tailwind utility classes (so a caller
// can override e.g. a component's default padding without !important).
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
