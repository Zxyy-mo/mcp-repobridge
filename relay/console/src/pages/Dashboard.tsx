import * as React from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Skeleton } from "@/components/ui/skeleton";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { CreateConnectorDialog } from "@/components/CreateConnectorDialog";
import { ConnectorOAuthDialog } from "@/components/ConnectorOAuthDialog";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { RevealSecretDialog } from "@/components/RevealSecretDialog";
import { useToast } from "@/components/Toaster";
import {
  ApiError,
  type ConnectorAuthMode,
  type ConnectorSummary,
  createConnector,
  listConnectors,
  logout,
  mcpUrlFor,
  revokeConnector,
  rotateConnector
} from "@/lib/api";
import { Copy, KeyRound, LogOut, RefreshCw, RotateCw, Trash2 } from "lucide-react";

type RevealState = { title: string; description: string; secret: string } | null;
type PendingAction = { kind: "rotate" | "revoke"; connectorId: string } | null;

export function Dashboard({ onSignedOut }: { onSignedOut: () => void }) {
  const { push } = useToast();
  const [connectors, setConnectors] = React.useState<ConnectorSummary[] | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [creating, setCreating] = React.useState(false);
  const [reveal, setReveal] = React.useState<RevealState>(null);
  const [pending, setPending] = React.useState<PendingAction>(null);
  const [oauthTarget, setOauthTarget] = React.useState<ConnectorSummary | null>(null);
  const [actionBusy, setActionBusy] = React.useState(false);

  const refresh = React.useCallback(async () => {
    try {
      const result = await listConnectors();
      setConnectors(result);
      setError(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof ApiError ? err.message : "Could not reach the relay Worker.");
    }
  }, [onSignedOut]);

  React.useEffect(() => {
    void refresh();
  }, [refresh]);

  async function handleCreate(label: string, authMode: ConnectorAuthMode) {
    setCreating(true);
    try {
      const result = await createConnector(label, authMode);
      await refresh();
      setReveal({
        title: "Connector created",
        description: `Set this as ${result.connectorId}'s pairing secret on the local runner (${result.authMode === "oauth" ? "OAuth 2.1 mode" : "Bearer mode"}). It will not be shown again.`,
        secret: result.pairingSecret
      });
    } catch (err) {
      push(err instanceof ApiError ? err.message : "Failed to create connector.", "error");
    } finally {
      setCreating(false);
    }
  }

  async function confirmPending() {
    if (!pending) return;
    setActionBusy(true);
    try {
      if (pending.kind === "rotate") {
        const result = await rotateConnector(pending.connectorId);
        setReveal({
          title: "Pairing secret rotated",
          description: `The previous secret for ${pending.connectorId} stopped working immediately. Update the local runner with this one.`,
          secret: result.pairingSecret
        });
      } else {
        await revokeConnector(pending.connectorId);
        push(`Revoked ${pending.connectorId}.`);
      }
      await refresh();
    } catch (err) {
      push(err instanceof ApiError ? err.message : "Action failed.", "error");
    } finally {
      setActionBusy(false);
      setPending(null);
    }
  }

  async function copyUrl(connectorId: string) {
    await navigator.clipboard.writeText(mcpUrlFor(connectorId));
    push("MCP URL copied to clipboard.");
  }

  async function handleLogout() {
    try {
      await logout();
    } finally {
      onSignedOut();
    }
  }

  return (
    <div className="min-h-screen bg-muted/30">
      <header className="border-b border-border bg-background">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-6 py-4">
          <h1 className="text-lg font-semibold">MCP RepoBridge Relay</h1>
          <Button variant="ghost" size="sm" onClick={handleLogout}>
            <LogOut /> Sign out
          </Button>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-6 py-8">
        <Card>
          <CardHeader className="flex-row items-center justify-between space-y-0">
            <div>
              <CardTitle>Connectors</CardTitle>
              <CardDescription>Every project bound to this relay Worker, and whether its local runner is attached.</CardDescription>
            </div>
            <div className="flex items-center gap-2">
              <Button variant="outline" size="icon" onClick={() => void refresh()} aria-label="Refresh">
                <RefreshCw className="h-4 w-4" />
              </Button>
              <CreateConnectorDialog busy={creating} onCreate={handleCreate} />
            </div>
          </CardHeader>
          <CardContent>
            {error && (
              <Alert variant="destructive" className="mb-4">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}

            {connectors === null ? (
              <div className="flex flex-col gap-2">
                <Skeleton className="h-10 w-full" />
                <Skeleton className="h-10 w-full" />
                <Skeleton className="h-10 w-full" />
              </div>
            ) : connectors.length === 0 ? (
              <div className="flex flex-col items-center gap-2 py-12 text-center text-sm text-muted-foreground">
                <p>No connectors yet.</p>
                <p>Create one to get a stable MCP URL for a project.</p>
              </div>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Connector</TableHead>
                    <TableHead>Auth</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Created</TableHead>
                    <TableHead>Rotated</TableHead>
                    <TableHead>Last attach</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {connectors.map((connector) => (
                    <TableRow key={connector.connectorId}>
                      <TableCell>
                        <div className="font-medium">{connector.label ?? connector.connectorId}</div>
                        <div className="font-mono text-xs text-muted-foreground">{connector.connectorId}</div>
                      </TableCell>
                      <TableCell>
                        <Badge variant={connector.authMode === "oauth" ? "success" : "outline"}>
                          {connector.authMode === "oauth" ? "OAuth 2.1" : "Bearer"}
                        </Badge>
                        {connector.authMode === "oauth" && (
                          <div className="mt-1 text-xs text-muted-foreground">
                            {connector.oauthGrantCount} active grant{connector.oauthGrantCount === 1 ? "" : "s"}
                          </div>
                        )}
                      </TableCell>
                      <TableCell>
                        {connector.runnerAttached ? (
                          <Badge variant="success">Attached</Badge>
                        ) : (
                          <Badge variant="outline">Not attached</Badge>
                        )}
                        {connector.runner && (
                          <div className="mt-1 text-xs text-muted-foreground">
                            {connector.runner.name}@{connector.runner.version}
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">{formatDate(connector.createdAt)}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">{formatDate(connector.rotatedAt)}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">{formatDate(connector.lastAttachAt)}</TableCell>
                      <TableCell>
                        <div className="flex justify-end gap-1">
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label="Manage OAuth and auth mode"
                            onClick={() => setOauthTarget(connector)}
                          >
                            <KeyRound className="h-4 w-4" />
                          </Button>
                          <Button variant="ghost" size="icon" aria-label="Copy MCP URL" onClick={() => void copyUrl(connector.connectorId)}>
                            <Copy className="h-4 w-4" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label="Rotate pairing secret"
                            onClick={() => setPending({ kind: "rotate", connectorId: connector.connectorId })}
                          >
                            <RotateCw className="h-4 w-4" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label="Revoke connector"
                            onClick={() => setPending({ kind: "revoke", connectorId: connector.connectorId })}
                          >
                            <Trash2 className="h-4 w-4 text-destructive" />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </main>

      <ConfirmDialog
        open={pending !== null}
        onOpenChange={(open) => !open && setPending(null)}
        title={pending?.kind === "revoke" ? "Revoke connector?" : "Rotate pairing secret?"}
        description={
          pending?.kind === "revoke"
            ? `${pending.connectorId} will stop working immediately and its URL becomes unusable. This cannot be undone.`
            : `The current pairing secret for ${pending?.connectorId} stops working immediately; the local runner needs the new one.`
        }
        confirmLabel={pending?.kind === "revoke" ? "Revoke" : "Rotate"}
        destructive={pending?.kind === "revoke"}
        busy={actionBusy}
        onConfirm={() => void confirmPending()}
      />

      <RevealSecretDialog
        open={reveal !== null}
        onAcknowledge={() => setReveal(null)}
        title={reveal?.title ?? ""}
        description={reveal?.description ?? ""}
        secret={reveal?.secret ?? null}
      />

      <ConnectorOAuthDialog
        connector={oauthTarget}
        onClose={() => setOauthTarget(null)}
        onChanged={() => void refresh()}
        onModeRotatedSecret={(connectorId, authMode, pairingSecret) =>
          setReveal({
            title: `Authentication mode switched to ${authMode === "oauth" ? "OAuth 2.1" : "Bearer"}`,
            description: `The previous runner for ${connectorId} was detached and its pairing secret rotated. Restart your local runner with this new secret and matching auth mode.`,
            secret: pairingSecret
          })
        }
        onSignedOut={onSignedOut}
      />
    </div>
  );
}

function formatDate(value: string | null): string {
  if (!value) return "Never";
  return new Date(value).toLocaleString();
}
