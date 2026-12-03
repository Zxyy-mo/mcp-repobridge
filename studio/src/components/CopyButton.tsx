import * as React from "react";
import { Check, Copy, AlertCircle } from "lucide-react";
import { Button } from "@/components/ui";
import { cn } from "@/lib/utils";

let lastAnnouncement = "";

function legacyCopyFallback(text: string, hostElement: HTMLElement | null): boolean {
  const previousFocus = document.activeElement as HTMLElement | null;
  const mountTarget = hostElement?.closest("dialog") ?? document.body;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.cssText = "position:fixed;inset-block-start:0;opacity:0;pointer-events:none";
  mountTarget.append(textarea);
  textarea.focus({ preventScroll: true });
  textarea.select();
  try {
    return document.execCommand("copy");
  } finally {
    textarea.remove();
    previousFocus?.focus?.({ preventScroll: true });
  }
}

export function CopyButton({
  value,
  label = "复制",
  ariaLabel,
  className,
  size = "sm"
}: {
  value: string;
  label?: string;
  ariaLabel?: string;
  className?: string;
  size?: "xs" | "sm" | "default" | "icon";
}) {
  const [state, setState] = React.useState<"idle" | "copied" | "failed">("idle");
  const [statusMessage, setStatusMessage] = React.useState("");
  const buttonRef = React.useRef<HTMLButtonElement>(null);
  const timerRef = React.useRef<number | undefined>(undefined);
  const rafRef = React.useRef<number | undefined>(undefined);
  const attemptSeqRef = React.useRef(0);
  const mountedRef = React.useRef(true);

  React.useEffect(() => {
    attemptSeqRef.current += 1;
    setState("idle");
    setStatusMessage("");
  }, [value]);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      attemptSeqRef.current += 1;
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
      if (rafRef.current !== undefined) window.cancelAnimationFrame(rafRef.current);
    };
  }, []);

  async function handleCopy() {
    if (!value) return;
    const attemptSeq = ++attemptSeqRef.current;
    const capturedValue = value;
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
    if (rafRef.current !== undefined) window.cancelAnimationFrame(rafRef.current);

    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(capturedValue);
        ok = true;
      } else {
        ok = legacyCopyFallback(capturedValue, buttonRef.current);
      }
    } catch {
      if (!mountedRef.current || attemptSeq !== attemptSeqRef.current) return;
      ok = legacyCopyFallback(capturedValue, buttonRef.current);
    }

    if (!mountedRef.current || attemptSeq !== attemptSeqRef.current) return;

    let message = ok ? "已复制" : "复制失败";
    if (message === lastAnnouncement) message += "\u00A0";
    lastAnnouncement = message;

    setState(ok ? "copied" : "failed");
    setStatusMessage("");
    rafRef.current = requestAnimationFrame(() => {
      if (!mountedRef.current || attemptSeq !== attemptSeqRef.current) return;
      setStatusMessage(message);
    });

    timerRef.current = window.setTimeout(() => {
      if (!mountedRef.current || attemptSeq !== attemptSeqRef.current) return;
      setState("idle");
      setStatusMessage("");
    }, 2000);
  }

  const iconClass = size === "xs" ? "size-3 shrink-0" : "size-3.5 shrink-0";

  return (
    <span className={cn("relative inline-flex items-center gap-1.5", className)}>
      <Button
        ref={buttonRef}
        type="button"
        variant="outline"
        size={size}
        onClick={() => void handleCopy()}
        aria-label={size === "icon" ? (ariaLabel ?? label) : undefined}
        data-copied={state === "copied" ? "" : undefined}
        data-failed={state === "failed" ? "" : undefined}
      >
        {state === "copied" ? (
          <Check aria-hidden="true" className={cn(iconClass, "text-status-success")} />
        ) : state === "failed" ? (
          <AlertCircle aria-hidden="true" className={cn(iconClass, "text-status-danger")} />
        ) : (
          <Copy aria-hidden="true" className={iconClass} />
        )}
        {size !== "icon" && <span>{state === "copied" ? "已复制" : state === "failed" ? "失败" : label}</span>}
      </Button>
      <span
        role="status"
        className={cn(
          "sr-only"
        )}
      >
        {statusMessage}
      </span>
    </span>
  );
}
