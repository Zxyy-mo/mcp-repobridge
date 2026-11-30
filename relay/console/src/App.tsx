import * as React from "react";
import { Login } from "@/pages/Login";
import { Dashboard } from "@/pages/Dashboard";
import { ToastProvider } from "@/components/Toaster";
import { ApiError, listConnectors } from "@/lib/api";

type AuthState = "checking" | "authed" | "anonymous";

export default function App() {
  const [auth, setAuth] = React.useState<AuthState>("checking");

  React.useEffect(() => {
    listConnectors()
      .then(() => setAuth("authed"))
      .catch((err) => {
        if (err instanceof ApiError && err.status === 401) setAuth("anonymous");
        else setAuth("anonymous");
      });
  }, []);

  return (
    <ToastProvider>
      {auth === "checking" && <div className="min-h-screen bg-muted/30" />}
      {auth === "anonymous" && <Login onSuccess={() => setAuth("authed")} />}
      {auth === "authed" && <Dashboard onSignedOut={() => setAuth("anonymous")} />}
    </ToastProvider>
  );
}
