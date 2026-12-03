import * as React from "react";
import { ArrowUp, ChevronDown, ChevronUp, RefreshCw, Search, X } from "lucide-react";
import type { AuditLogEntry, AuditStats } from "@/lib/api";
import { formatBytes } from "@/lib/presets";
import { cn } from "@/lib/utils";
import { CopyButton } from "./CopyButton";
import {
  Button,
  Input,
  SegmentedControl,
  Select,
  StatusDot,
  useVerticalOverflow,
  type SegmentedOption
} from "./ui";

type ActionFilter = "all" | "allow" | "deny";
type DetailView = "overview" | "raw";
type KeyedAuditEntry = { entry: AuditLogEntry; key: string };

const WIDE_LAYOUT_QUERY = "(min-width: 80rem)";
const SCROLLED_AWAY_THRESHOLD_PX = 24;

const DETAIL_VIEW_OPTIONS: ReadonlyArray<SegmentedOption<DetailView>> = [
  { value: "overview", label: "概览" },
  { value: "raw", label: "原始 JSON" }
];

function baseAuditFingerprint(entry: AuditLogEntry): string {
  return [
    entry.timestamp,
    entry.tool,
    entry.action,
    entry.durationMs ?? "",
    entry.exitCode ?? "",
    entry.stdoutBytes ?? "",
    entry.stderrBytes ?? "",
    JSON.stringify(entry.summary ?? null),
    JSON.stringify(entry.resultSummary ?? null)
  ].join("::");
}

function useMediaQuery(query: string): boolean {
  const subscribe = React.useCallback(
    (onChange: () => void) => {
      const media = window.matchMedia(query);
      media.addEventListener("change", onChange);
      return () => media.removeEventListener("change", onChange);
    },
    [query]
  );
  return React.useSyncExternalStore(
    subscribe,
    () => window.matchMedia(query).matches,
    () => false
  );
}

export function AuditTab({
  entries,
  stats,
  loading,
  livePolling,
  onTogglePolling,
  onRefresh
}: {
  entries: AuditLogEntry[];
  stats?: AuditStats;
  loading: boolean;
  livePolling: boolean;
  onTogglePolling: () => void;
  onRefresh: () => void;
}) {
  const [actionFilter, setActionFilter] = React.useState<ActionFilter>("all");
  const [toolFilter, setToolFilter] = React.useState<string>("all");
  const [query, setQuery] = React.useState("");
  const [selectedKey, setSelectedKey] = React.useState<string | null>(null);
  const [detailView, setDetailView] = React.useState<DetailView>("overview");
  const [sheetOpen, setSheetOpen] = React.useState(false);
  const [pendingNewCount, setPendingNewCount] = React.useState(0);
  const isWideLayout = useMediaQuery(WIDE_LAYOUT_QUERY);
  const listScrollRef = React.useRef<HTMLDivElement>(null);
  const rowRefs = React.useRef(new Map<string, HTMLTableRowElement>());
  const knownKeysRef = React.useRef<Set<string> | null>(null);
  const sheetTitleId = React.useId();

  const uniqueTools = React.useMemo(() => {
    const set = new Set<string>();
    for (const item of entries) set.add(item.tool);
    return [...set].sort();
  }, [entries]);

  // Assign stable content-based keys counting duplicates from oldest to newest,
  // so live polling prepending new entries never shifts existing rows' keys.
  const keyedEntries = React.useMemo<KeyedAuditEntry[]>(() => {
    const counts = new Map<string, number>();
    const keys = new Array<string>(entries.length);
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const fingerprint = baseAuditFingerprint(entries[index]);
      const occurrence = counts.get(fingerprint) ?? 0;
      counts.set(fingerprint, occurrence + 1);
      keys[index] = `${fingerprint}#${occurrence}`;
    }
    return entries.map((entry, index) => ({ entry, key: keys[index] }));
  }, [entries]);

  const filtered = React.useMemo(() => {
    const needle = query.trim().toLowerCase();
    return keyedEntries.filter(({ entry }) => {
      if (actionFilter === "allow" && entry.action !== "allow") return false;
      if (actionFilter === "deny" && entry.action === "allow") return false;
      if (toolFilter !== "all" && entry.tool !== toolFilter) return false;
      if (!needle) return true;
      const haystack = `${entry.tool} ${entry.action} ${JSON.stringify(entry.summary ?? {})} ${JSON.stringify(entry.resultSummary ?? {})}`.toLowerCase();
      return haystack.includes(needle);
    });
  }, [keyedEntries, actionFilter, toolFilter, query]);

  const selectedIndex = React.useMemo(() => {
    if (filtered.length === 0) return -1;
    const matchIndex = selectedKey ? filtered.findIndex((item) => item.key === selectedKey) : -1;
    return matchIndex >= 0 ? matchIndex : 0;
  }, [filtered, selectedKey]);
  const selectedItem = selectedIndex >= 0 ? filtered[selectedIndex] : null;

  React.useEffect(() => {
    if (selectedItem && selectedItem.key !== selectedKey) {
      setSelectedKey(selectedItem.key);
    }
  }, [selectedItem, selectedKey]);

  React.useEffect(() => {
    const currentKeys = new Set(keyedEntries.map((item) => item.key));
    const previousKeys = knownKeysRef.current;
    knownKeysRef.current = currentKeys;
    if (!previousKeys || previousKeys.size === 0) return;
    let addedCount = 0;
    for (const key of currentKeys) {
      if (!previousKeys.has(key)) addedCount += 1;
    }
    const list = listScrollRef.current;
    if (addedCount > 0 && list && list.scrollTop > SCROLLED_AWAY_THRESHOLD_PX) {
      setPendingNewCount((prev) => prev + addedCount);
    }
  }, [keyedEntries]);

  React.useEffect(() => {
    if (isWideLayout) setSheetOpen(false);
  }, [isWideLayout]);

  const computedStats = React.useMemo<AuditStats>(() => {
    if (stats) return stats;
    let allowed = 0;
    let denied = 0;
    let durationTotal = 0;
    let durationCount = 0;
    for (const item of entries) {
      if (item.action === "allow") allowed += 1;
      else denied += 1;
      if (typeof item.durationMs === "number") {
        durationTotal += item.durationMs;
        durationCount += 1;
      }
    }
    return {
      total: entries.length,
      allowed,
      denied,
      avgDurationMs: durationCount > 0 ? Math.round(durationTotal / durationCount) : undefined
    };
  }, [entries, stats]);

  const actionFilterOptions: ReadonlyArray<SegmentedOption<ActionFilter>> = [
    { value: "all", label: <FilterLabel text="全部" count={computedStats.total} /> },
    { value: "allow", label: <FilterLabel text="允许" count={computedStats.allowed} /> },
    {
      value: "deny",
      label: <FilterLabel text="拦截" count={computedStats.denied} danger={computedStats.denied > 0} />
    }
  ];

  function revealRow(key: string, moveFocus: boolean) {
    const row = rowRefs.current.get(key);
    if (!row) return;
    if (moveFocus) row.focus({ preventScroll: true });
    row.scrollIntoView({ block: "nearest" });
  }

  function selectByIndex(index: number, moveFocus: boolean) {
    const target = filtered[index];
    if (!target) return;
    setSelectedKey(target.key);
    revealRow(target.key, moveFocus);
  }

  function openDetailIfNarrow() {
    if (!isWideLayout) setSheetOpen(true);
  }

  function handleRowKeyDown(event: React.KeyboardEvent<HTMLTableRowElement>, index: number) {
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        selectByIndex(Math.min(filtered.length - 1, index + 1), true);
        break;
      case "ArrowUp":
        event.preventDefault();
        selectByIndex(Math.max(0, index - 1), true);
        break;
      case "Home":
        event.preventDefault();
        selectByIndex(0, true);
        break;
      case "End":
        event.preventDefault();
        selectByIndex(filtered.length - 1, true);
        break;
      case "Enter":
      case " ":
        event.preventDefault();
        openDetailIfNarrow();
        break;
      default:
        break;
    }
  }

  function handleListScroll(event: React.UIEvent<HTMLDivElement>) {
    if (pendingNewCount > 0 && event.currentTarget.scrollTop <= SCROLLED_AWAY_THRESHOLD_PX) {
      setPendingNewCount(0);
    }
  }

  function jumpToNewest() {
    listScrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
    setPendingNewCount(0);
  }

  const detailPanelProps = selectedItem
    ? {
        entry: selectedItem.entry,
        entryKey: selectedItem.key,
        index: selectedIndex,
        total: filtered.length,
        view: detailView,
        onViewChange: setDetailView,
        onPrevious: () => selectByIndex(selectedIndex - 1, false),
        onNext: () => selectByIndex(selectedIndex + 1, false)
      }
    : null;

  return (
    <div className="flex flex-col lg:min-h-0 lg:flex-1">
      {/* Filter & Live Controls Toolbar */}
      <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-4 py-2 lg:h-11 lg:flex-nowrap lg:py-0">
        <SegmentedControl
          ariaLabel="按决策筛选"
          value={actionFilter}
          onChange={setActionFilter}
          options={actionFilterOptions}
        />
        <span
          className="hidden whitespace-nowrap font-mono text-[11px] tabular-nums text-muted-foreground sm:inline lg:hidden xl:inline"
          title="平均耗时"
        >
          均 {computedStats.avgDurationMs !== undefined ? `${computedStats.avgDurationMs}ms` : "—"}
        </span>

        <div className="relative min-w-[140px] flex-1 lg:max-w-sm">
          <Search
            className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            id="audit-search"
            name="auditSearch"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索路径、正则、工具名或拦截原因..."
            className="h-7 pl-8 text-xs"
            aria-label="搜索审计日志"
          />
        </div>

        <Select
          id="audit-tool-filter"
          name="auditToolFilter"
          aria-label="按工具筛选"
          controlSize="sm"
          wrapperClassName="w-auto max-w-40"
          value={toolFilter}
          onChange={(e) => setToolFilter(e.target.value)}
        >
          <option value="all">全部工具</option>
          {uniqueTools.map((tool) => (
            <option key={tool} value={tool}>
              {tool}
            </option>
          ))}
        </Select>

        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2"
            aria-pressed={livePolling}
            title={livePolling ? "关闭 2 秒实时轮询" : "开启 2 秒实时轮询"}
            onClick={onTogglePolling}
          >
            <StatusDot tone={livePolling ? "success" : "neutral"} className={livePolling ? "animate-pulse" : undefined} />
            {livePolling ? "实时 · 2s" : "实时轮询"}
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="刷新审计记录"
            title="刷新"
            onClick={onRefresh}
            disabled={loading}
          >
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} aria-hidden="true" />
          </Button>
        </div>
      </div>

      {/* Master-Detail Split */}
      {filtered.length === 0 ? (
        <div className="flex flex-col items-center justify-center px-6 py-16 text-center lg:flex-1">
          <p className="text-sm font-medium text-foreground">暂无匹配的审计记录</p>
          <p className="mt-1 max-w-md text-xs leading-relaxed text-muted-foreground">
            {entries.length === 0
              ? "项目启用审计后，MCP 工具调用的放行与拦截明细会保存在本机服务目录并显示在此处。"
              : "尝试清空搜索词或切换上方筛选条件。"}
          </p>
        </div>
      ) : (
        <div className="lg:flex lg:min-h-0 lg:flex-1 lg:flex-col xl:grid xl:grid-cols-[minmax(0,1fr)_clamp(360px,34%,460px)] xl:grid-rows-[minmax(0,1fr)]">
          {/* Left Table */}
          <section aria-label="审计调用列表" className="relative flex min-w-0 flex-col lg:min-h-0 lg:flex-1">
            {pendingNewCount > 0 && (
              <button
                type="button"
                onClick={jumpToNewest}
                className="absolute left-1/2 top-10 z-10 inline-flex -translate-x-1/2 cursor-pointer items-center gap-1 rounded-full border border-border bg-surface-elevated px-3 py-1 text-[11px] font-medium text-foreground shadow-md transition-colors hover:bg-selected focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ArrowUp className="size-3" aria-hidden="true" />
                {pendingNewCount} 条新记录
              </button>
            )}
            <div
              ref={listScrollRef}
              onScroll={handleListScroll}
              className="audit-table-wrapper scroll-area lg:min-h-0 lg:flex-1"
            >
              <table aria-label="安全审计调用明细表" className="table-fixed text-xs">
                <colgroup>
                  <col className="w-[76px]" />
                  <col className="w-16" />
                  <col className="w-[clamp(120px,24%,184px)]" />
                  <col />
                  <col className="w-[72px]" />
                </colgroup>
                <thead>
                  <tr className="text-left text-[11px] text-muted-foreground [&>th]:h-8 [&>th]:border-b [&>th]:border-border [&>th]:font-medium">
                    <th scope="col" className="pl-4 pr-1.5">
                      时间
                    </th>
                    <th scope="col" className="px-2">
                      决策
                    </th>
                    <th scope="col" className="px-2">
                      工具
                    </th>
                    <th scope="col" className="px-2">
                      摘要
                    </th>
                    <th scope="col" className="pl-2 pr-4 text-right">
                      耗时
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map(({ entry, key }, index) => {
                    const isSelected = selectedItem?.key === key;
                    const isAllowed = entry.action === "allow";
                    const summary = summarizeRow(entry);
                    return (
                      <tr
                        key={key}
                        ref={(element) => {
                          if (element) rowRefs.current.set(key, element);
                          else rowRefs.current.delete(key);
                        }}
                        aria-current={isSelected ? "true" : undefined}
                        tabIndex={isSelected ? 0 : -1}
                        onClick={() => {
                          setSelectedKey(key);
                          openDetailIfNarrow();
                        }}
                        onKeyDown={(event) => handleRowKeyDown(event, index)}
                        className={cn(
                          "h-8 scroll-mt-8 cursor-pointer transition-colors [&>td]:border-b [&>td]:border-border",
                          "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                          isSelected ? "bg-selected" : "hover:bg-hover"
                        )}
                      >
                        <td
                          data-col="time"
                          className="truncate pl-4 pr-1.5 font-mono text-[11px] tabular-nums text-muted-foreground"
                        >
                          <time dateTime={entry.timestamp}>{formatShortTime(entry.timestamp)}</time>
                        </td>
                        <td data-col="decision" className="px-2">
                          <span
                            className={cn(
                              "inline-flex items-center gap-1.5",
                              isAllowed ? "text-foreground" : "font-medium text-status-danger"
                            )}
                          >
                            <StatusDot tone={isAllowed ? "success" : "danger"} />
                            {isAllowed ? "允许" : "拦截"}
                          </span>
                        </td>
                        <td data-col="tool" className="truncate px-2 font-mono font-medium text-foreground" title={entry.tool}>
                          {entry.tool}
                        </td>
                        <td data-col="summary" className="truncate px-2 text-muted-foreground" title={summary}>
                          {summary}
                        </td>
                        <td
                          data-col="duration"
                          className="truncate pl-2 pr-4 text-right font-mono text-[11px] tabular-nums text-muted-foreground"
                        >
                          {entry.durationMs !== undefined ? `${entry.durationMs}ms` : "—"}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          {/* Right Full Detail Inspector */}
          <aside aria-label="审计记录详情" className="hidden min-h-0 min-w-0 border-l border-border xl:flex xl:flex-col">
            {detailPanelProps && isWideLayout && <AuditDetailPanel {...detailPanelProps} />}
          </aside>
        </div>
      )}

      <AuditDetailSheet
        open={sheetOpen && !isWideLayout && detailPanelProps !== null}
        labelledBy={sheetTitleId}
        onClose={() => setSheetOpen(false)}
      >
        {detailPanelProps && (
          <AuditDetailPanel
            {...detailPanelProps}
            titleId={sheetTitleId}
            trailingAction={
              <Button variant="ghost" size="icon-sm" aria-label="关闭详情" onClick={() => setSheetOpen(false)}>
                <X className="size-4" aria-hidden="true" />
              </Button>
            }
          />
        )}
      </AuditDetailSheet>
    </div>
  );
}

function FilterLabel({ text, count, danger = false }: { text: string; count: number; danger?: boolean }) {
  return (
    <>
      {text}
      <span className={cn("font-mono text-[11px] tabular-nums", danger ? "text-status-danger" : "text-muted-foreground")}>
        {count}
      </span>
    </>
  );
}

function AuditDetailSheet({
  open,
  labelledBy,
  onClose,
  children
}: {
  open: boolean;
  labelledBy: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const dialogRef = React.useRef<HTMLDialogElement>(null);

  React.useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={labelledBy}
      onClose={onClose}
      onClick={(event) => {
        const dialog = dialogRef.current;
        if (!dialog || event.target !== dialog) return;
        const rect = dialog.getBoundingClientRect();
        const clickedOutside =
          event.clientX < rect.left ||
          event.clientX > rect.right ||
          event.clientY < rect.top ||
          event.clientY > rect.bottom;
        if (clickedOutside) dialog.close();
      }}
      className="studio-sheet"
    >
      {open && children}
    </dialog>
  );
}

function AuditDetailPanel({
  entry,
  entryKey,
  index,
  total,
  view,
  onViewChange,
  onPrevious,
  onNext,
  titleId,
  trailingAction
}: {
  entry: AuditLogEntry;
  entryKey: string;
  index: number;
  total: number;
  view: DetailView;
  onViewChange: (next: DetailView) => void;
  onPrevious: () => void;
  onNext: () => void;
  titleId?: string;
  trailingAction?: React.ReactNode;
}) {
  const isAllowed = entry.action === "allow";
  const reason = typeof entry.summary?.reason === "string" ? entry.summary.reason : undefined;
  const requestEntries = Object.entries(entry.summary ?? {}).filter(([k]) => k !== "reason");
  const resultEntries = Object.entries(entry.resultSummary ?? {});
  const formattedJson = JSON.stringify(entry, null, 2);

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <div className="shrink-0 space-y-2 border-b border-border px-4 py-2.5">
        <div className="flex items-center gap-2">
          <StatusDot tone={isAllowed ? "success" : "danger"} />
          <h2 id={titleId} className="min-w-0 truncate font-mono text-[13px] font-semibold text-foreground" title={entry.tool}>
            {entry.tool}
          </h2>
          <span className={cn("shrink-0 text-xs", isAllowed ? "text-muted-foreground" : "font-medium text-status-danger")}>
            {isAllowed ? "策略允许" : "策略拦截"}
          </span>
          <div className="ml-auto flex shrink-0 items-center gap-0.5">
            <span className="relative mr-1 font-mono text-[11px] tabular-nums text-muted-foreground">
              <span aria-hidden="true">
                {index + 1}/{total}
              </span>
              <span className="sr-only">{`第 ${index + 1} 条，共 ${total} 条`}</span>
            </span>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="上一条记录"
              title="上一条（↑）"
              disabled={index <= 0}
              onClick={onPrevious}
            >
              <ChevronUp className="size-4" aria-hidden="true" />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="下一条记录"
              title="下一条（↓）"
              disabled={index >= total - 1}
              onClick={onNext}
            >
              <ChevronDown className="size-4" aria-hidden="true" />
            </Button>
            <CopyButton
              value={formattedJson}
              label="复制 JSON"
              size="icon"
              className="[&_button]:size-7 [&_button]:border-transparent [&_button]:bg-transparent [&_button]:shadow-none"
            />
            {trailingAction}
          </div>
        </div>
        <div className="flex items-center justify-between gap-2">
          <time
            dateTime={entry.timestamp}
            title={entry.timestamp}
            className="min-w-0 truncate font-mono text-[11px] tabular-nums text-muted-foreground"
          >
            {formatFullTime(entry.timestamp)}
          </time>
          <SegmentedControl ariaLabel="详情视图" value={view} onChange={onViewChange} options={DETAIL_VIEW_OPTIONS} />
        </div>
      </div>

      <div
        key={`${entryKey}::${view}`}
        className={cn("scroll-area min-h-0 flex-1 overflow-y-auto", view === "raw" && "bg-code text-code-foreground")}
      >
        {view === "raw" ? (
          <pre className="min-h-full whitespace-pre-wrap px-4 py-3 font-mono text-[11.5px] leading-5 [overflow-wrap:anywhere]">
            <code>{formattedJson}</code>
          </pre>
        ) : (
          <div className="space-y-5 px-4 py-4 text-xs">
            {reason && (
              <div
                role="note"
                className="rounded-r-sm border-l-2 border-status-danger py-2 pl-3 pr-2"
                style={{ backgroundColor: "var(--badge-danger-bg)" }}
              >
                <div className="mb-0.5 text-[11px] font-medium text-status-danger">策略拦截原因</div>
                <div className="font-mono text-[11.5px] leading-[18px] text-foreground [overflow-wrap:anywhere]">{reason}</div>
              </div>
            )}

            {/* Metrics Row */}
            <dl className="grid grid-cols-3 gap-3">
              <MetricItem label="耗时" value={entry.durationMs !== undefined ? `${entry.durationMs} ms` : "—"} />
              <MetricItem label="输出大小" value={formatBytes(entry.stdoutBytes)} />
              <MetricItem
                label="退出码"
                value={entry.exitCode !== undefined && entry.exitCode !== null ? String(entry.exitCode) : "—"}
              />
            </dl>

            {/* Request Parameters */}
            <DetailGroup title="请求参数细则" entries={requestEntries} emptyText="无显式输入参数" />

            {/* Execution / Result Metadata */}
            {resultEntries.length > 0 && <DetailGroup title="返回与执行细则（已脱敏）" entries={resultEntries} />}
          </div>
        )}
      </div>
    </div>
  );
}

function MetricItem({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 truncate font-mono text-[13px] font-semibold tabular-nums text-foreground" title={value}>
        {value}
      </dd>
    </div>
  );
}

function DetailGroup({
  title,
  entries,
  emptyText
}: {
  title: string;
  entries: Array<[string, unknown]>;
  emptyText?: string;
}) {
  return (
    <section className="space-y-1">
      <h3 className="flex items-center gap-2 text-[11px] font-medium text-muted-foreground">
        <span className="shrink-0">{title}</span>
        <span className="h-px flex-1 bg-border" aria-hidden="true" />
      </h3>
      {entries.length === 0 ? (
        <p className="py-1.5 text-muted-foreground">{emptyText}</p>
      ) : (
        <dl className="divide-y divide-border">
          {entries.map(([key, value]) => (
            <div key={key} className="grid grid-cols-[112px_minmax(0,1fr)] gap-3 py-1.5">
              <dt className="truncate font-mono text-[11px] leading-[18px] text-muted-foreground" title={key}>
                {key}
              </dt>
              <dd className="min-w-0">
                <ExpandableValue text={formatDetailValue(value)} />
              </dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

function ExpandableValue({ text }: { text: string }) {
  const valueRef = React.useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = React.useState(false);
  const clamped = useVerticalOverflow(valueRef, !expanded, text);

  return (
    <div>
      <div
        ref={valueRef}
        className={cn(
          "whitespace-pre-wrap font-mono text-[11px] leading-[18px] text-foreground [overflow-wrap:anywhere]",
          !expanded && "line-clamp-3"
        )}
      >
        {text}
      </div>
      {(clamped || expanded) && (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
          className="mt-0.5 cursor-pointer rounded text-[11px] font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {expanded ? "收起" : "展开全部"}
        </button>
      )}
    </div>
  );
}

function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString([], { hour12: false });
}

function formatFullTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString([], {
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
}

function summarizeRow(entry: AuditLogEntry): string {
  const s = entry.summary ?? {};
  if (typeof s.reason === "string") return s.reason;
  if (typeof s.path === "string") {
    if (typeof s.pattern === "string") return `${s.path} · /${s.pattern}/`;
    return s.path;
  }
  if (Array.isArray(s.paths) && s.paths.length > 0) {
    return `${s.paths.length} 文件: ${s.paths.slice(0, 3).join(", ")}`;
  }
  if (typeof s.command === "string") return s.command;
  if (typeof s.upstreamTool === "string") return `${String(s.server ?? "mcp")}.${s.upstreamTool}`;
  if (typeof s.name === "string") return s.name;
  const keys = Object.keys(s);
  return keys.length === 0 ? "（无参数）" : JSON.stringify(s);
}

function formatDetailValue(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "—";
  if (typeof value === "boolean") return value ? "是 (true)" : "否 (false)";
  if (typeof value === "string" || typeof value === "number") return String(value);
  return JSON.stringify(value);
}
