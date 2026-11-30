import * as React from "react";
import { Check, Copy } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Alert, AlertDescription } from "@/components/ui/alert";

// Forces a deliberate acknowledgment before closing (no overlay-click or
// Escape dismissal) because this is the only time the pairing secret is ever
// shown; the server never returns it again after this response.
export function RevealSecretDialog({
  open,
  onAcknowledge,
  title,
  description,
  secret
}: {
  open: boolean;
  onAcknowledge: () => void;
  title: string;
  description: string;
  secret: string | null;
}) {
  const [copied, setCopied] = React.useState(false);

  React.useEffect(() => {
    if (open) setCopied(false);
  }, [open]);

  async function copy() {
    if (!secret) return;
    await navigator.clipboard.writeText(secret);
    setCopied(true);
  }

  return (
    <Dialog open={open}>
      <DialogContent showClose={false} onInteractOutside={(event) => event.preventDefault()} onEscapeKeyDown={(event) => event.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-2">
          <Input readOnly value={secret ?? ""} className="font-mono text-xs" onFocus={(event) => event.currentTarget.select()} />
          <Button type="button" variant="outline" size="icon" onClick={copy} aria-label="Copy pairing secret">
            {copied ? <Check className="h-4 w-4 text-emerald-600" /> : <Copy className="h-4 w-4" />}
          </Button>
        </div>
        <Alert variant="destructive">
          <AlertDescription>This value will not be shown again. Store it before closing this dialog.</AlertDescription>
        </Alert>
        <DialogFooter>
          <Button onClick={onAcknowledge}>I have copied it, close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
