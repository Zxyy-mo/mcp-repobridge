import * as React from "react";
import { fetchSession, type SessionInfo } from "@/lib/api";
import { LoginView } from "@/pages/LoginView";
import { StudioDashboard } from "@/pages/StudioDashboard";

export default function App() {
  const [session, setSession] = React.useState<SessionInfo | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState<string | null>(null);

  const loadSession = React.useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const info = await fetchSession();
      setSession(info);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "无法连接到本地 Studio 服务");
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void loadSession();
  }, [loadSession]);

  if (loading) {
    return (
      <main className="min-h-screen flex items-center justify-center p-6 text-sm text-muted-foreground">
        正在连接本地 MCP RepoBridge Studio...
      </main>
    );
  }

  if (loadError || !session) {
    return (
      <main className="min-h-screen flex items-center justify-center bg-background p-6">
        <div
          className="rounded-xl border p-4 text-sm max-w-md"
          style={{
            backgroundColor: "var(--badge-danger-bg)",
            color: "var(--badge-danger-fg)",
            borderColor: "var(--badge-danger-border)"
          }}
        >
          {loadError ?? "Studio 服务未响应，请确认终端中 npm run ui 仍在运行。"}
        </div>
      </main>
    );
  }

  if (!session.authenticated) {
    return <LoginView studioPort={session.studioPort} onAuthenticated={() => void loadSession()} />;
  }

  return <StudioDashboard session={session} onSignedOut={() => void loadSession()} />;
}
