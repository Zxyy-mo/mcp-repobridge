import * as React from "react";
import { KeyRound, Moon, ShieldCheck, Sun } from "lucide-react";
import { loginStudio } from "@/lib/api";
import { useColorScheme } from "@/lib/theme";
import { Alert, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Input, Label } from "@/components/ui";

export function LoginView({
  studioPort,
  onAuthenticated
}: {
  studioPort: number;
  onAuthenticated: () => void;
}) {
  const { resolved: resolvedTheme, toggle: toggleTheme } = useColorScheme();
  const [token, setToken] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [submitting, setSubmitting] = React.useState(false);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const cleaned = token.trim();
    if (!cleaned) {
      setError("请粘贴终端启动 npm run ui 时输出的一次性访问 Token。");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await loginStudio(cleaned);
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "认证失败，请检查 Token 是否正确。");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="relative min-h-screen flex items-center justify-center bg-background p-4">
      <div className="absolute right-4 top-4">
        <Button variant="ghost" size="sm" onClick={toggleTheme}>
          {resolvedTheme === "dark" ? (
            <>
              <Sun className="size-3.5" aria-hidden="true" />
              浅色模式
            </>
          ) : (
            <>
              <Moon className="size-3.5" aria-hidden="true" />
              深色模式
            </>
          )}
        </Button>
      </div>

      <Card className="w-full max-w-md shadow-lg">
        <CardHeader className="space-y-3">
          <div className="inline-flex size-10 items-center justify-center rounded-xl bg-primary text-primary-foreground">
            <ShieldCheck className="size-5" aria-hidden="true" />
          </div>
          <div>
            <CardTitle className="text-lg">MCP RepoBridge Studio</CardTitle>
            <CardDescription className="mt-1">
              本地多项目控制面板仅监听{" "}
              <code className="font-mono text-foreground">127.0.0.1:{studioPort}</code>。
              请打开终端打印的自动登录链接，或输入本次访问 Token 解锁。
            </CardDescription>
          </div>
        </CardHeader>
        <CardContent>
          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4" noValidate>
            <div className="space-y-1.5">
              <Label htmlFor="studio-token">本地访问 Token</Label>
              <Input
                id="studio-token"
                name="token"
                type="password"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder="粘贴终端显示的 Access Token"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                aria-invalid={error ? "true" : undefined}
                aria-describedby={error ? "studio-token-error" : undefined}
                required
              />
            </div>

            {error && (
              <Alert id="studio-token-error" variant="destructive" role="alert">
                {error}
              </Alert>
            )}

            <Button type="submit" className="w-full" disabled={submitting}>
              <KeyRound className="size-4" aria-hidden="true" />
              {submitting ? "正在验证..." : "解锁本地控制面板"}
            </Button>
          </form>
        </CardContent>
      </Card>
    </main>
  );
}
