import * as React from "react";
import { Copy, KeyRound, RefreshCw, ShieldAlert, Trash2 } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { useToast } from "@/components/Toaster";
import {
  ApiError,
  type ConnectorAuthMode,
  type ConnectorOAuthStatus,
  type ConnectorSummary,
  type CreatedStaticOAuthClient,
  createStaticOAuthClient,
  deleteStaticOAuthClient,
  getConnectorOAuth,
  mcpUrlFor,
  revokeOAuthGrants,
  updateConnectorAuthMode
} from "@/lib/api";

export function ConnectorOAuthDialog({
  connector,
  onClose,
  onChanged,
  onModeRotatedSecret,
  onSignedOut
}: {
  connector: ConnectorSummary | null;
  onClose: () => void;
  onChanged: () => void;
  onModeRotatedSecret: (connectorId: string, authMode: ConnectorAuthMode, pairingSecret: string) => void;
  onSignedOut: () => void;
}) {
  const { push } = useToast();
  const [status, setStatus] = React.useState<ConnectorOAuthStatus | null>(null);
  const [createdClient, setCreatedClient] = React.useState<CreatedStaticOAuthClient | null>(null);
  const [clientName, setClientName] = React.useState("");
  const [loading, setLoading] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    if (!connector) return;
    setLoading(true);
    setError(null);
    try {
      const next = await getConnectorOAuth(connector.connectorId);
      setStatus(next);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSignedOut();
        return;
      }
      setError(err instanceof ApiError ? err.message : "Failed to load OAuth status.");
    } finally {
      setLoading(false);
    }
  }, [connector, onSignedOut]);

  React.useEffect(() => {
    setCreatedClient(null);
    setClientName(connector?.label ? `Gemini (${connector.label})` : "Gemini Connected Apps");
    if (connector) {
      void load();
    } else {
      setStatus(null);
    }
  }, [connector, load]);

  async function switchMode(nextMode: ConnectorAuthMode) {
    if (!connector || !status || status.authMode === nextMode) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await updateConnectorAuthMode(connector.connectorId, nextMode);
      setCreatedClient(null);
      push(`Switched ${connector.connectorId} to ${nextMode === "oauth" ? "OAuth 2.1" : "Bearer"} mode.`);
      await load();
      onChanged();
      if (updated.pairingSecret) {
        onClose();
        onModeRotatedSecret(connector.connectorId, nextMode, updated.pairingSecret);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to update authentication mode.");
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateClient() {
    if (!connector) return;
    setBusy(true);
    setError(null);
    try {
      const created = await createStaticOAuthClient(connector.connectorId, clientName.trim() || undefined);
      setCreatedClient(created);
      push("Created static OAuth client credentials.");
      await load();
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to create static OAuth client.");
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteClient() {
    if (!connector) return;
    setBusy(true);
    setError(null);
    try {
      await deleteStaticOAuthClient(connector.connectorId);
      setCreatedClient(null);
      push("Deleted static OAuth client and revoked its grants.");
      await load();
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to delete static OAuth client.");
    } finally {
      setBusy(false);
    }
  }

  async function handleRevoke(grantId?: string) {
    if (!connector) return;
    setBusy(true);
    setError(null);
    try {
      await revokeOAuthGrants(connector.connectorId, grantId);
      push(grantId ? `Revoked grant ${grantId}.` : "Revoked all active OAuth grants.");
      await load();
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to revoke OAuth grants.");
    } finally {
      setBusy(false);
    }
  }

  async function copyText(value: string, label: string) {
    await navigator.clipboard.writeText(value);
    push(`${label} copied to clipboard.`);
  }

  return (
    <Dialog open={connector !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            Auth &amp; OAuth 2.1 — {connector?.label ?? connector?.connectorId}
          </DialogTitle>
          <DialogDescription>
            Per-connector isolation: switching modes bumps authGeneration and revokes existing OAuth grants.
          </DialogDescription>
        </DialogHeader>

        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {connector && (
          <div className="space-y-4 text-sm">
            <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/40 p-3">
              <div>
                <div className="text-xs font-medium text-muted-foreground">Authentication mode</div>
                <div className="mt-1 flex items-center gap-2">
                  <Badge variant={status?.authMode === "oauth" ? "success" : "outline"}>
                    {status?.authMode === "oauth" ? "OAuth 2.1 + PKCE" : "Static Bearer"}
                  </Badge>
                  {loading && <RefreshCw className="h-3.5 w-3.5 animate-spin text-muted-foreground" />}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant={status?.authMode === "oauth" ? "default" : "outline"}
                  disabled={busy || loading || status?.authMode === "oauth"}
                  onClick={() => void switchMode("oauth")}
                >
                  OAuth 2.1
                </Button>
                <Button
                  size="sm"
                  variant={status?.authMode === "bearer" ? "default" : "outline"}
                  disabled={busy || loading || status?.authMode === "bearer"}
                  onClick={() => void switchMode("bearer")}
                >
                  Bearer
                </Button>
              </div>
            </div>

            {status?.authMode === "oauth" && (
              <>
                <div className="space-y-1.5">
                  <Label>Gemini DevMode MCP Server URL</Label>
                  <div className="flex items-center gap-2">
                    <Input readOnly value={mcpUrlFor(connector.connectorId)} className="font-mono text-xs" />
                    <Button
                      type="button"
                      variant="outline"
                      size="icon"
                      aria-label="Copy MCP URL"
                      onClick={() => void copyText(mcpUrlFor(connector.connectorId), "MCP URL")}
                    >
                      <Copy className="h-4 w-4" />
                    </Button>
                  </div>
                </div>

                <div className="space-y-2 rounded-md border border-border p-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="font-medium">Static OAuth Client (Optional Additional Settings Fallback)</div>
                    {status.staticClient && (
                      <Button size="sm" variant="outline" disabled={busy} onClick={() => void handleDeleteClient()}>
                        <Trash2 className="h-3.5 w-3.5" /> Remove
                      </Button>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <Input
                      value={clientName}
                      onChange={(event) => setClientName(event.target.value)}
                      placeholder="Client name"
                      className="text-xs"
                    />
                    <Button size="sm" variant="outline" disabled={busy} onClick={() => void handleCreateClient()}>
                      <KeyRound className="h-3.5 w-3.5" /> {status.staticClient ? "Rotate" : "Create"}
                    </Button>
                  </div>
                  {status.staticClient && !createdClient && (
                    <div className="font-mono text-xs text-muted-foreground">
                      Current Client ID: {status.staticClient.clientId}
                    </div>
                  )}
                  {createdClient && (
                    <div className="space-y-2 rounded border border-border bg-muted/40 p-2.5">
                      <Alert variant="destructive">
                        <AlertDescription>
                          Store this Client Secret now. It will not be shown again.
                        </AlertDescription>
                      </Alert>
                      <div className="flex items-center gap-2">
                        <Input readOnly value={createdClient.clientId} className="font-mono text-xs" />
                        <Button
                          type="button"
                          size="icon"
                          variant="outline"
                          aria-label="Copy Client ID"
                          onClick={() => void copyText(createdClient.clientId, "Client ID")}
                        >
                          <Copy className="h-4 w-4" />
                        </Button>
                      </div>
                      <div className="flex items-center gap-2">
                        <Input readOnly value={createdClient.clientSecret} className="font-mono text-xs" />
                        <Button
                          type="button"
                          size="icon"
                          variant="outline"
                          aria-label="Copy Client Secret"
                          onClick={() => void copyText(createdClient.clientSecret, "Client Secret")}
                        >
                          <Copy className="h-4 w-4" />
                        </Button>
                      </div>
                    </div>
                  )}
                </div>

                <div className="space-y-2 rounded-md border border-border p-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="font-medium">Active OAuth Grants ({status.grants.length})</div>
                    {status.grants.length > 0 && (
                      <Button size="sm" variant="outline" disabled={busy} onClick={() => void handleRevoke(undefined)}>
                        <ShieldAlert className="h-3.5 w-3.5" /> Revoke all
                      </Button>
                    )}
                  </div>
                  {status.grants.length === 0 ? (
                    <p className="text-xs text-muted-foreground">No active OAuth grants for this connector.</p>
                  ) : (
                    <div className="space-y-1.5">
                      {status.grants.map((grant) => (
                        <div
                          key={grant.grantId}
                          className="flex items-center justify-between gap-2 rounded border border-border px-2.5 py-1.5 text-xs"
                        >
                          <div className="min-w-0">
                            <div className="truncate font-medium">{grant.clientName ?? grant.clientId}</div>
                            <div className="truncate font-mono text-[11px] text-muted-foreground">
                              scope: {grant.scope} · last used {new Date(grant.lastUsedAt).toLocaleString()}
                            </div>
                          </div>
                          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void handleRevoke(grant.grantId)}>
                            Revoke
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
