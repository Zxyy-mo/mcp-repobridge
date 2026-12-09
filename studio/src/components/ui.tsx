import * as React from "react";
import { ChevronDown, X } from "lucide-react";
import { CopyButton } from "./CopyButton";
import { cn } from "@/lib/utils";

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "default" | "secondary" | "outline" | "ghost" | "destructive";
  size?: "default" | "sm" | "xs" | "lg" | "icon" | "icon-sm";
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant = "default", size = "default", type = "button", ...props }, ref) => {
    const variantClasses: Record<NonNullable<ButtonProps["variant"]>, string> = {
      default: "bg-primary text-primary-foreground shadow-xs hover:opacity-90",
      secondary: "border border-border bg-secondary text-secondary-foreground hover:bg-selected",
      outline: "border border-border bg-card text-foreground shadow-xs hover:bg-hover",
      ghost: "text-foreground hover:bg-hover",
      destructive: "bg-destructive text-destructive-foreground shadow-xs hover:opacity-90"
    };
    const sizeClasses: Record<NonNullable<ButtonProps["size"]>, string> = {
      default: "h-9 px-3.5 py-2 text-sm",
      sm: "h-8 px-2.5 text-xs",
      xs: "h-6.5 px-2 text-[11px]",
      lg: "h-10 px-5 text-sm",
      icon: "size-8 p-0",
      "icon-sm": "size-7 p-0"
    };
    return (
      <button
        ref={ref}
        type={type}
        className={cn(
          "inline-flex items-center justify-center gap-1.5 rounded-md font-medium transition-colors cursor-pointer whitespace-nowrap",
          "[&_svg]:shrink-0",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
          "disabled:pointer-events-none disabled:opacity-45",
          variantClasses[variant],
          sizeClasses[size],
          className
        )}
        {...props}
      />
    );
  }
);
Button.displayName = "Button";

export function Card({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn("rounded-[10px] border border-border bg-card text-card-foreground", className)}
      {...props}
    />
  );
}

export function CardHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("flex flex-col space-y-1 p-5 pb-3", className)} {...props} />;
}

export function CardTitle({ className, ...props }: React.HTMLAttributes<HTMLHeadingElement>) {
  return <h2 className={cn("text-sm font-semibold tracking-tight text-foreground", className)} {...props} />;
}

export function CardDescription({ className, ...props }: React.HTMLAttributes<HTMLParagraphElement>) {
  return <p className={cn("text-xs text-muted-foreground leading-relaxed", className)} {...props} />;
}

export function CardContent({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("p-5 pt-2", className)} {...props} />;
}

type ToneVariant = "success" | "warning" | "info" | "destructive";

const TONE_TOKEN_PREFIX: Record<ToneVariant, string> = {
  success: "success",
  warning: "warning",
  info: "info",
  destructive: "danger"
};

function toneTokenStyle(variant: string): React.CSSProperties | undefined {
  const prefix = TONE_TOKEN_PREFIX[variant as ToneVariant];
  if (!prefix) return undefined;
  return {
    backgroundColor: `var(--badge-${prefix}-bg)`,
    color: `var(--badge-${prefix}-fg)`,
    borderColor: `var(--badge-${prefix}-border)`
  };
}

export type BadgeVariant = "default" | "secondary" | "outline" | "success" | "warning" | "destructive" | "info";

export function Badge({
  className,
  variant = "secondary",
  style,
  ...props
}: React.HTMLAttributes<HTMLSpanElement> & { variant?: BadgeVariant }) {
  const baseClass: Record<BadgeVariant, string> = {
    default: "border-transparent bg-primary text-primary-foreground",
    secondary: "border-transparent bg-secondary text-secondary-foreground",
    outline: "border-border bg-transparent text-muted-foreground",
    success: "",
    warning: "",
    info: "",
    destructive: ""
  };

  return (
    <span
      style={{ ...toneTokenStyle(variant), ...style }}
      className={cn(
        "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium leading-tight whitespace-nowrap",
        baseClass[variant],
        className
      )}
      {...props}
    />
  );
}

export type StatusTone = "success" | "warning" | "danger" | "neutral";

const STATUS_TONE_CLASS: Record<StatusTone, string> = {
  success: "bg-status-success",
  warning: "bg-status-warning",
  danger: "bg-status-danger",
  neutral: "bg-status-neutral"
};

export function StatusDot({ tone = "neutral", className }: { tone?: StatusTone; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn("inline-block size-1.5 shrink-0 rounded-full", STATUS_TONE_CLASS[tone], className)}
    />
  );
}

export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  ({ className, ...props }, ref) => (
    <input
      ref={ref}
      className={cn(
        "flex h-9 w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground",
        "placeholder:text-muted-foreground/75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        "disabled:cursor-not-allowed disabled:opacity-50",
        className
      )}
      {...props}
    />
  )
);
Input.displayName = "Input";

export interface SelectProps extends React.SelectHTMLAttributes<HTMLSelectElement> {
  controlSize?: "default" | "sm";
  wrapperClassName?: string;
}

export const Select = React.forwardRef<HTMLSelectElement, SelectProps>(
  ({ className, wrapperClassName, controlSize = "default", children, ...props }, ref) => (
    <span className={cn("relative inline-flex w-full min-w-0", wrapperClassName)}>
      <select
        ref={ref}
        className={cn(
          "w-full min-w-0 cursor-pointer appearance-none truncate rounded-md border border-input bg-background pl-3 pr-8 text-foreground",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          "disabled:cursor-not-allowed disabled:opacity-50",
          controlSize === "sm" ? "h-7 text-xs" : "h-9 text-sm",
          className
        )}
        {...props}
      >
        {children}
      </select>
      <ChevronDown
        aria-hidden="true"
        className="pointer-events-none absolute right-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
      />
    </span>
  )
);
Select.displayName = "Select";

export function Label({ className, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) {
  return <label className={cn("text-xs font-medium leading-none text-foreground", className)} {...props} />;
}

export type SegmentedOption<T extends string> = {
  value: T;
  label: React.ReactNode;
  title?: string;
};

export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  className
}: {
  value: T;
  options: ReadonlyArray<SegmentedOption<T>>;
  onChange: (next: T) => void;
  ariaLabel: string;
  className?: string;
}) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={cn("inline-flex shrink-0 items-center gap-0.5 rounded-md bg-secondary p-0.5", className)}
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            title={option.title}
            onClick={() => onChange(option.value)}
            className={cn(
              "inline-flex h-6 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[5px] px-2.5 text-xs font-medium transition-colors",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              active
                ? "bg-surface-elevated text-foreground shadow-xs ring-1 ring-border"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

export function Alert({
  className,
  variant = "default",
  style,
  ...props
}: React.HTMLAttributes<HTMLDivElement> & { variant?: "default" | ToneVariant }) {
  return (
    <div
      style={{ ...toneTokenStyle(variant), ...style }}
      className={cn(
        "rounded-md border px-3.5 py-2.5 text-xs leading-relaxed",
        variant === "default" && "border-border bg-secondary/60 text-foreground",
        className
      )}
      {...props}
    />
  );
}

export function useVerticalOverflow<T extends HTMLElement>(
  ref: React.RefObject<T | null>,
  active: boolean,
  contentKey: unknown
): boolean {
  const [overflowing, setOverflowing] = React.useState(false);

  React.useLayoutEffect(() => {
    const element = ref.current;
    if (!element || !active) return;
    const measure = () => setOverflowing(element.scrollHeight - element.clientHeight > 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, active, contentKey]);

  return overflowing;
}

const CODE_BLOCK_VERTICAL_PADDING = "1.25rem";

export function CodeBlock({
  title,
  code,
  wrap = true,
  collapsedLines = 8
}: {
  title: string;
  code: string;
  wrap?: boolean;
  collapsedLines?: number;
}) {
  const normalizedCode = code.replace(/^\n+|\n+$/g, "");
  const lineCount = normalizedCode ? normalizedCode.split("\n").length : 0;
  const collapsible = collapsedLines > 0;
  const [expanded, setExpanded] = React.useState(false);
  const preRef = React.useRef<HTMLPreElement>(null);
  const preId = React.useId();
  const isCollapsed = collapsible && !expanded;
  const overflowing = useVerticalOverflow(preRef, isCollapsed, `${normalizedCode}\u0000${wrap}\u0000${collapsedLines}`);
  const showToggle = collapsible && (overflowing || expanded);

  return (
    <div className="code-surface overflow-hidden rounded-md border">
      <div className="flex h-8 items-center justify-between gap-2 border-b border-code-border bg-code-header pl-3 pr-1">
        <span className="min-w-0 truncate text-[11px] font-medium text-code-muted" title={title}>
          {title}
        </span>
        <CopyButton
          value={normalizedCode}
          label="复制"
          size="xs"
          className="shrink-0 [&_button]:border-transparent [&_button]:bg-transparent [&_button]:text-code-muted [&_button]:shadow-none [&_button]:hover:bg-hover [&_button]:hover:text-code-foreground"
        />
      </div>
      <div className="relative">
        <pre
          id={preId}
          ref={preRef}
          style={isCollapsed ? { maxHeight: `calc(${collapsedLines}lh + ${CODE_BLOCK_VERTICAL_PADDING})` } : undefined}
          className={cn(
            "px-3.5 py-2.5 font-mono text-[12px] leading-5 text-code-foreground",
            wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "scroll-area overflow-x-auto whitespace-pre",
            isCollapsed && (wrap ? "overflow-hidden" : "overflow-y-hidden")
          )}
        >
          <code>{normalizedCode}</code>
        </pre>
        {isCollapsed && overflowing && (
          <div aria-hidden="true" className="code-fade pointer-events-none absolute inset-x-0 bottom-0 h-10" />
        )}
      </div>
      {showToggle && (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={preId}
          onClick={() => setExpanded((prev) => !prev)}
          className={cn(
            "flex h-7 w-full cursor-pointer items-center justify-center gap-1 border-t border-code-border text-[11px] font-medium text-code-muted transition-colors",
            "hover:bg-hover hover:text-code-foreground",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          )}
        >
          <ChevronDown className={cn("size-3 transition-transform", expanded && "rotate-180")} aria-hidden="true" />
          {expanded ? "收起" : `展开全部（${lineCount} 行）`}
        </button>
      )}
    </div>
  );
}

export function ModalDialog({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  maxWidthClass,
  preventDismiss = false
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
  maxWidthClass?: string;
  preventDismiss?: boolean;
}) {
  const dialogRef = React.useRef<HTMLDialogElement>(null);
  const titleId = React.useId();

  React.useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  function requestDismiss() {
    if (preventDismiss) return;
    dialogRef.current?.close();
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onCancel={(event) => {
        if (preventDismiss) {
          event.preventDefault();
        }
      }}
      onClose={() => {
        if (dialogRef.current) {
          dialogRef.current.returnValue = "";
        }
        onClose();
      }}
      onClick={(event) => {
        if (preventDismiss) return;
        if (event.target === dialogRef.current) {
          const rect = dialogRef.current.getBoundingClientRect();
          const clickedOutside =
            event.clientX < rect.left ||
            event.clientX > rect.right ||
            event.clientY < rect.top ||
            event.clientY > rect.bottom;
          if (clickedOutside) {
            requestDismiss();
          }
        }
      }}
      className={cn("studio-modal", maxWidthClass)}
    >
      <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border px-5 py-4">
        <div className="min-w-0">
          <h1 id={titleId} className="text-[15px] font-semibold tracking-tight text-foreground">
            {title}
          </h1>
          {description && <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{description}</p>}
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="关闭弹窗"
          disabled={preventDismiss}
          onClick={requestDismiss}
        >
          <X className="size-4" aria-hidden="true" />
        </Button>
      </div>
      <div className="scroll-area min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
      {footer && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/40 px-5 py-3">
          {footer}
        </div>
      )}
    </dialog>
  );
}

// Keeps a failing tab from blanking the whole Studio; other tabs stay usable.
export class PanelErrorBoundary extends React.Component<
  { children: React.ReactNode; resetKey?: string },
  { error?: Error }
> {
  state: { error?: Error } = {};

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidUpdate(previous: { resetKey?: string }) {
    if (previous.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: undefined });
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="p-5">
        <Alert variant="destructive" role="alert" className="flex flex-wrap items-center gap-3">
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            这个页面显示出错：{this.state.error.message}。其他标签页不受影响；刷新页面或重启 Studio 后再试。
          </span>
          <Button size="xs" variant="outline" onClick={() => this.setState({ error: undefined })}>重试</Button>
        </Alert>
      </div>
    );
  }
}
