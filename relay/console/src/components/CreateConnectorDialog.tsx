import * as React from "react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { ConnectorAuthMode } from "@/lib/api";
import { Plus } from "lucide-react";

export function CreateConnectorDialog({
  busy,
  onCreate
}: {
  busy: boolean;
  onCreate: (label: string, authMode: ConnectorAuthMode) => void;
}) {
  const [open, setOpen] = React.useState(false);
  const [label, setLabel] = React.useState("");
  const [authMode, setAuthMode] = React.useState<ConnectorAuthMode>("oauth");

  function submit(event: React.FormEvent) {
    event.preventDefault();
    onCreate(label.trim(), authMode);
    setLabel("");
    setOpen(false);
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="sm">
          <Plus /> New connector
        </Button>
      </DialogTrigger>
      <DialogContent>
        <form onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>New connector</DialogTitle>
            <DialogDescription>
              Creates a stable public URL for one project. You will bind the local runner to it with the pairing secret
              shown once after creation.
            </DialogDescription>
          </DialogHeader>
          <div className="mt-4 flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="connector-label">Label (optional)</Label>
              <Input
                id="connector-label"
                value={label}
                onChange={(event) => setLabel(event.target.value)}
                autoFocus
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="connector-auth-mode">Authentication mode</Label>
              <select
                id="connector-auth-mode"
                value={authMode}
                onChange={(event) => setAuthMode(event.target.value as ConnectorAuthMode)}
                className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <option value="oauth">OAuth 2.1 + PKCE (Gemini DevMode / Connected Apps)</option>
                <option value="bearer">Static Bearer Token (ChatGPT / remote CLI)</option>
              </select>
            </div>
          </div>
          <DialogFooter className="mt-4">
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? "Creating..." : "Create"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
