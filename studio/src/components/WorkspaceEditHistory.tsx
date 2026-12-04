import * as React from "react";
import { getWorkspaceEdit, listWorkspaceEdits, undoWorkspaceEdit, type WorkspaceChange, type WorkspaceChangeDetail } from "@/lib/api";
import { Button } from "./ui";

const operationLabel = { create: "新增", modify: "修改", delete: "删除" };
const changeStatus = { applied: "已保存", interrupted: "部分文件需处理", rolled_back: "已恢复" };

export function WorkspaceEditHistory({ projectId }: { projectId: string }) {
  const [history, setHistory] = React.useState<WorkspaceChange[]>();
  const [detail, setDetail] = React.useState<WorkspaceChangeDetail>();
  const [pending, setPending] = React.useState(false);
  const [error, setError] = React.useState<string>();
  const [undoId, setUndoId] = React.useState<string>();
  const [confirmation, setConfirmation] = React.useState(false);

  async function perform(action: () => Promise<void>) {
    setPending(true);
    setError(undefined);
    try {
      await action();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "无法读取变更记录");
    } finally {
      setPending(false);
    }
  }

  async function refresh() {
    setHistory((await listWorkspaceEdits(projectId)).history);
  }

  return (
    <div className="mt-3 space-y-2">
      <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => void perform(refresh)}>
        {history ? "刷新变更记录" : "查看变更记录"}
      </Button>
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      {history?.length === 0 && <p className="text-xs text-muted-foreground">暂无最近变更。</p>}
      {history && history.length > 0 && (
        <ul className="space-y-1">
          {history.map((change) => (
            <li key={change.changeId}>
              <Button type="button" variant="ghost" size="sm" className="h-auto whitespace-normal text-left" disabled={pending}
                onClick={() => void perform(async () => {
                  setDetail(await getWorkspaceEdit(projectId, change.changeId));
                  setUndoId(undefined);
                  setConfirmation(false);
                })}>
                {new Date(change.createdAt * 1000).toLocaleString()} · {changeStatus[change.status]} · {change.changes.length} 个文件
              </Button>
            </li>
          ))}
        </ul>
      )}
      {detail && (
        <div className="space-y-3 rounded-md border p-3">
          {detail.change.conflicts?.map((relative) => <p key={relative} className="break-all text-xs">需要检查 {relative}</p>)}
          {detail.files.map((file, index) => (
            <details key={file.path}>
              <summary className="break-all text-xs">{operationLabel[detail.change.changes[index].action]} {file.path}</summary>
              <div className="mt-2 grid min-w-0 gap-2 sm:grid-cols-2">
                {(["before", "after"] as const).map((side) => (
                  <div key={side} className="min-w-0">
                    <p className="text-xs text-muted-foreground">
                      {side === "before" ? "修改前" : "修改后"}{file[`${side}Truncated`] ? "（节选）" : ""}
                    </p>
                    <pre className="max-h-48 overflow-auto bg-muted p-2 text-xs">{file[side] ?? "—"}</pre>
                  </div>
                ))}
              </div>
            </details>
          ))}
          {detail.change.status === "applied" && detail.change.changes.length > 0 && (
            confirmation ? (
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" size="sm" disabled={pending}
                  onClick={() => void perform(async () => {
                    const id = undoId ?? crypto.randomUUID();
                    setUndoId(id);
                    await undoWorkspaceEdit(projectId, detail.change.changeId, id);
                    setDetail(undefined);
                    setConfirmation(false);
                    await refresh();
                  })}>确认撤销</Button>
                <Button type="button" variant="ghost" size="sm" disabled={pending}
                  onClick={() => setConfirmation(false)}>取消</Button>
              </div>
            ) : (
              <Button type="button" variant="outline" size="sm" onClick={() => setConfirmation(true)}>撤销这批变更</Button>
            )
          )}
        </div>
      )}
    </div>
  );
}
