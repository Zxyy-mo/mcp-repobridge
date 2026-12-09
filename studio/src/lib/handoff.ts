import * as React from "react";
import {
  cancelHandoffTask,
  handoffStatus,
  notificationSummary,
  setHandoffPolicy,
  setOsNotifications,
  testOsNotification,
  type HandoffDecision,
  type HandoffPolicy,
  type HandoffStatus,
  type NotificationSummary,
  type StudioNotice
} from "./api";

const POLL_MS = 1500;
const NOTIFY_KEY = "repobridge.approvalNotifications";

export const PROVIDER_LABEL: Record<string, string> = { agy: "Antigravity", claude: "Claude Code", codex: "Codex" };

// A Studio server started before this UI was built returns only running tasks and no
// policy. Normalize so the page keeps working until Studio is restarted.
function normalize(raw: HandoffStatus): HandoffStatus {
  return {
    online: Boolean(raw.online),
    policy: { autoAllowWorkspaceEdits: raw.policy?.autoAllowWorkspaceEdits === true },
    legacyBackend: !raw.policy,
    tasks: (raw.tasks ?? []).map((task) => ({ ...task, status: task.status ?? "running" })),
    unmanagedQueued: raw.unmanagedQueued ?? []
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type HandoffController = {
  state?: HandoffStatus;
  error: string;
  busy: boolean;
  decide: (taskId: string, id: string, decision: HandoffDecision) => Promise<boolean>;
  cancel: (taskId: string) => Promise<boolean>;
  setPolicy: (policy: HandoffPolicy) => Promise<boolean>;
};

// Polls the selected project's local worker. While an action is in flight, poll
// results are discarded so the UI never flashes a request that was just answered.
export function useHandoff(projectId: string | null, enabled: boolean): HandoffController {
  const [state, setState] = React.useState<HandoffStatus>();
  const [error, setError] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const revision = React.useRef(0);
  const sending = React.useRef(false);

  React.useEffect(() => {
    setState(undefined);
    setError("");
    setBusy(false);
    sending.current = false;
    if (!enabled || !projectId) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      const version = revision.current;
      try {
        const next = await handoffStatus(projectId);
        if (active && version === revision.current && !sending.current) {
          setState(normalize(next));
          setError("");
        }
      } catch (e) {
        if (active && version === revision.current) setError(messageOf(e));
      }
      if (active) timer = setTimeout(refresh, POLL_MS);
    };
    void refresh();
    return () => {
      active = false;
      revision.current++;
      clearTimeout(timer);
    };
  }, [projectId, enabled]);

  const run = React.useCallback(async (call: () => Promise<HandoffStatus>) => {
    if (sending.current) return false;
    sending.current = true;
    const version = ++revision.current;
    setBusy(true);
    setError("");
    let ok = false;
    try {
      const next = await call();
      if (version === revision.current) setState(normalize(next));
      ok = true;
    } catch (e) {
      if (version === revision.current) setError(messageOf(e));
    } finally {
      if (version === revision.current) {
        revision.current++;
        sending.current = false;
        setBusy(false);
      }
    }
    return ok;
  }, []);

  return {
    state,
    error,
    busy,
    decide: (taskId, id, decision) =>
      projectId ? run(() => handoffStatus(projectId, { taskId, id, decision })) : Promise.resolve(false),
    cancel: (taskId) => (projectId ? run(() => cancelHandoffTask(projectId, taskId)) : Promise.resolve(false)),
    setPolicy: (policy) => (projectId ? run(() => setHandoffPolicy(projectId, policy)) : Promise.resolve(false))
  };
}

export type ApprovalNotifications = ReturnType<typeof useApprovalAlerts>;

function chime(audio: AudioContext) {
  if (audio.state !== "running") return;
  const tone = audio.createOscillator(), gain = audio.createGain();
  tone.frequency.value = 540;
  gain.gain.setValueAtTime(0.001, audio.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.045, audio.currentTime + 0.025);
  gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.25);
  tone.connect(gain).connect(audio.destination);
  tone.start();
  tone.stop(audio.currentTime + 0.26);
}

export function useApprovalAlerts(localPending: StudioNotice[], onOpen: (projectId: string) => void) {
  const [summary, setSummary] = React.useState<NotificationSummary>();
  const [busy, setBusy] = React.useState(false);
  const [feedback, setFeedback] = React.useState("");
  const [sound, setSound] = React.useState(false);
  const audio = React.useRef<AudioContext | undefined>(undefined);
  const revision = React.useRef(0);
  const supported = typeof window !== "undefined" && "Notification" in window;
  const [enabled, setEnabled] = React.useState(
    () => supported && Notification.permission === "granted" && localStorage.getItem(NOTIFY_KEY) === "1"
  );
  const [permission, setPermission] = React.useState<NotificationPermission | "unsupported">(
    supported ? Notification.permission : "unsupported"
  );
  const seen = React.useRef<Set<string> | undefined>(undefined);
  const baseTitle = React.useRef(document.title);
  const open = React.useRef(onOpen);
  open.current = onOpen;
  const alerts = summary?.events ?? localPending;
  const pendingCount = summary ? Object.values(summary.pendingCounts).reduce((sum, n) => sum + n, 0) : localPending.length;

  React.useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      const version = revision.current;
      try {
        const next = await notificationSummary();
        if (active && version === revision.current) setSummary(next);
      } catch { /* Older servers still provide selected-project approval alerts. */ }
      if (active) timer = setTimeout(refresh, 3000);
    };
    void refresh();
    return () => { active = false; clearTimeout(timer); void audio.current?.close().catch(() => {}); };
  }, []);

  React.useEffect(() => {
    document.title = pendingCount ? `(${pendingCount}) 待审批 · ${baseTitle.current}` : baseTitle.current;
  }, [pendingCount]);

  const globalFeed = Boolean(summary);
  React.useEffect(() => { seen.current = undefined; }, [globalFeed]);
  React.useEffect(() => {
    const previous = seen.current;
    seen.current = new Set(alerts.map(alert => alert.key));
    if (!previous) return; // Establish the tab's baseline without replaying earlier completions.
    const fresh = alerts.filter(alert => !previous.has(alert.key));
    if (fresh.length && audio.current && sound) chime(audio.current);
    if (!enabled || summary?.enabled || (document.visibilityState === "visible" && document.hasFocus())) return;
    for (const alert of fresh) {
      try {
        const notification = new Notification("RepoBridge Studio", { body: alert.body, tag: alert.key, silent: true });
        notification.onclick = () => {
          window.focus();
          open.current(alert.projectId);
          notification.close();
        };
      } catch {
        // Some browsers only allow notifications from a service worker; the title counter still works.
      }
    }
  }, [alerts, enabled, sound, summary?.enabled]);

  React.useEffect(() => () => {
    document.title = baseTitle.current;
  }, []);

  const toggle = React.useCallback(async () => {
    if (!supported) return;
    if (enabled) {
      localStorage.removeItem(NOTIFY_KEY);
      setEnabled(false);
      return;
    }
    const result = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
    setPermission(result);
    if (result === "granted") {
      localStorage.setItem(NOTIFY_KEY, "1");
      setEnabled(true);
    }
  }, [enabled, supported]);

  const changeOs = async (test = false) => {
    if (!summary || busy) return;
    setBusy(true);
    setFeedback("");
    try {
      if (test) {
        await testOsNotification();
        setFeedback("已请求发送测试通知");
      } else {
        const settings = await setOsNotifications(!summary.enabled);
        revision.current++;
        setSummary(current => current && { ...current, ...settings });
      }
    } catch (error) { setFeedback(messageOf(error)); }
    finally { setBusy(false); }
  };
  const toggleSound = async () => {
    if (sound) { setSound(false); return; }
    try {
      audio.current ??= new AudioContext();
      await audio.current.resume();
      setSound(true);
      chime(audio.current);
    } catch { setFeedback("当前浏览器无法播放提示音"); }
  };
  return { enabled, permission, toggle, osEnabled: summary?.enabled, changeOs, busy, feedback,
    sound, toggleSound, pendingCounts: summary?.pendingCounts };
}
