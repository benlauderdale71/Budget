import { deviceAppearance, deviceHousehold, deviceOwner, sessionToken, subscribeDeviceAppearance } from "./device-suite.js";
import { allows } from "@budgetcents/domain/access";
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { followAppearance } from "./appearance.js";
import { ApiError, api, clearLocalSession, flushQueue, queuedCount, setQueueOwner } from "./api.js";
import { clearDashboardCaches, pruneDashboardCaches } from "./offline-cache.js";
import type { HouseholdRow, User } from "./types.js";

interface SessionValue {
  ready: boolean;
  user: User | null;
  households: HouseholdRow[];
  householdId: string;
  spaceId?: string;
  currency: string;
  tick: number;
  draftEpoch: number;
  incomingRevision: number;
  incoming: string;
  offline: boolean;
  queued: number;
  syncError: string;
  refresh: (preferHouseholdId?: string) => Promise<void>;
  bump: () => void;
  holdDraft: () => () => void;
  acceptIncoming: () => void;
  chooseHousehold: (id: string) => void;
  chooseSpace: (id: string) => void;
  adoptSpace: (id: string) => void;
  patchMe: (body: Record<string, unknown>) => Promise<boolean>;
  signOut: () => Promise<void>;
}

const SessionContext = createContext<SessionValue | null>(null);
const PROFILE = "budgetcents.profile";

function writeProfile(user: User, households: HouseholdRow[], householdId: string, spaceId?: string) {
  localStorage.setItem(PROFILE, JSON.stringify({ user, households, householdId, spaceId, savedAt: Date.now() }));
}

function readProfile(): { user: User; households: HouseholdRow[]; householdId: string; spaceId?: string } | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(PROFILE) || "null") as { savedAt?: number; user?: User; households?: HouseholdRow[]; householdId?: string; spaceId?: string } | null;
    if (!parsed?.user?.id || !parsed.households || !parsed.householdId || !Number.isFinite(parsed.savedAt)
      || parsed.savedAt! > Date.now() || Date.now()-parsed.savedAt! > 7*86400000
      || parsed.user.id !== localStorage.getItem("budgetcents.userId")
      || !parsed.households.some(row=>row.id===parsed.householdId)) return null;
    return { user: parsed.user, households: parsed.households, householdId: parsed.householdId, spaceId: parsed.spaceId };
  } catch {
    return null;
  }
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [user, setUser] = useState<User | null>(null);
  const [households, setHouseholds] = useState<HouseholdRow[]>([]);
  const [householdId, setHouseholdId] = useState("");
  const [spaceId, setSpaceId] = useState<string | undefined>();
  const [tick, setTick] = useState(0);
  const [draftEpoch, setDraftEpoch] = useState(0);
  const [incomingRevision, setIncomingRevision] = useState(0);
  const [incoming, setIncoming] = useState("");
  const [offline, setOffline] = useState(!navigator.onLine);
  const [queued, setQueued] = useState(queuedCount());
  const [syncError, setSyncError] = useState("");
  const userIdRef = useRef<string | null>(null);
  const sessionGen = useRef(0);
  const holds = useRef(0);
  const refreshRef = useRef<(preferHouseholdId?: string) => Promise<void>>(async () => undefined);
  userIdRef.current = user?.id ?? null;

  const phoneAppearance = useSyncExternalStore(subscribeDeviceAppearance, deviceAppearance);
  const accountTheme = user?.theme ?? "system";
  useLayoutEffect(() => {
    const apply = (dark: boolean) => { document.documentElement.dataset.theme = dark ? "dark" : "light"; };
    if (phoneAppearance) {
      apply(phoneAppearance.dark);
      return;
    }
    return followAppearance(accountTheme, apply);
  }, [accountTheme, phoneAppearance]);

  async function refresh(preferHouseholdId?: string) {
    const data = await api<{ user: User; households: HouseholdRow[] }>("/api/me");
    await api("/api/auth/market-session", { method: "POST" }, { queue: false }).catch(() => undefined);
    setUser(data.user);
    setHouseholds(data.households);
    setQueueOwner(data.user.id);
    const flushed = await flushQueue();
    setQueued(queuedCount());
    setSyncError(flushed.rejected);
    if (flushed.sent) setTick((item) => item + 1);
    if (preferHouseholdId) localStorage.setItem("budgetcents.household", preferHouseholdId);
    const stored = localStorage.getItem("budgetcents.household");
    const next = data.households.find((item) => item.id === stored)?.id ?? data.households[0]?.id ?? "";
    if (!next) {
      localStorage.removeItem("budgetcents.household");
      localStorage.removeItem(PROFILE);
      setHouseholdId("");
      setSpaceId(undefined);
      return;
    }
    setHouseholdId(next);
    deviceHousehold(next);
    const lastProfile = readProfile();
    const defaultSpace = lastProfile?.user.id===data.user.id && lastProfile.householdId===next ? lastProfile.spaceId : undefined;
    const storedSpace = localStorage.getItem(`budgetcents.space.${next}`) ?? defaultSpace;
    localStorage.setItem("budgetcents.household", next);
    setSpaceId(storedSpace);
    writeProfile(data.user, data.households, next, storedSpace);
    if (!deviceOwner()) api("/api/devices", { method: "POST", body: JSON.stringify({ name: "Web browser", platform: "web" }) }).catch(() => undefined);
  }

  refreshRef.current = refresh;

  function restoreProfile() {
    const cached = readProfile();
    if (!cached || (deviceOwner() && cached.user.id!==deviceOwner())) return false;
    setUser(cached.user);
    setHouseholds(cached.households);
    setHouseholdId(cached.householdId);
    setSpaceId(localStorage.getItem(`budgetcents.space.${cached.householdId}`) ?? cached.spaceId);
    setQueueOwner(cached.user.id);
    return true;
  }

  useEffect(() => {
    try { pruneDashboardCaches(localStorage); } catch { /* Cache is optional. */ }
    const onStorage = (e: StorageEvent) => {
      if (!deviceOwner() && (e.key === "budgetcents.token" || e.key === null) && e.oldValue !== e.newValue) {
        window.location.reload();
      }
    };
    window.addEventListener("storage",onStorage);
    const onAuth = () => { setUser(null); setHouseholdId(""); setQueueOwner(null); };
    const onOff = () => setOffline(true);
    const onOn = () => {
      setOffline(false);
      flushQueue().then((flushed) => {
        setQueued(queuedCount());
        setSyncError(flushed.rejected);
        if (flushed.sent) setTick((item) => item + 1);
      });
    };
    const onQueue = () => setQueued(queuedCount());
    let accessAt = 0;
    const onAccess = () => {
      const now = Date.now();
      if (now - accessAt < 1000) return;
      accessAt = now;
      clearDashboardCaches(localStorage);
      refresh().catch(() => undefined);
    };
    window.addEventListener("budgetcents-unauthorized", onAuth);
    window.addEventListener("budgetcents-access", onAccess);
    window.addEventListener("offline", onOff);
    window.addEventListener("online", onOn);
    window.addEventListener("budgetcents-queue", onQueue);
    const token = sessionToken();
    if (!token) setReady(true);
    else {
      refresh().catch((error: unknown) => {
        const denied = error instanceof ApiError && error.status === 401;
        if (!denied && error instanceof ApiError && error.status === 0 && restoreProfile()) return;
        localStorage.removeItem("budgetcents.token");
        localStorage.removeItem(PROFILE);
      }).finally(() => setReady(true));
    }
    return () => {
      window.removeEventListener("storage",onStorage);
      window.removeEventListener("budgetcents-unauthorized", onAuth);
      window.removeEventListener("budgetcents-access", onAccess);
      window.removeEventListener("offline", onOff);
      window.removeEventListener("online", onOn);
      window.removeEventListener("budgetcents-queue", onQueue);
    };
  }, []);

  useEffect(() => {
    if (!user?.id || !householdId) return;
    const watchedUser = user.id;
    const watchedHousehold = householdId;
    let since = new Date().toISOString();
    let seenPlan = -1;
    let seenRole = "";
    let seenAlert = -1;
    let stop = false;
    const poll = async () => {
      if (stop || document.hidden || !navigator.onLine) return;
      const gen = sessionGen.current;
      try {
        const data = await api<{ serverTime: string; planRevision: number; role: string; alertVersion: number; events: unknown[] }>(`/api/households/${watchedHousehold}/changes?since=${encodeURIComponent(since)}`);
        if (stop || gen !== sessionGen.current || userIdRef.current !== watchedUser) return;
        since = data.serverTime;
        const roleChanged = seenRole !== "" && seenRole !== data.role;
        const changed = (seenPlan >= 0 && seenPlan !== data.planRevision) || roleChanged || (seenAlert >= 0 && seenAlert !== data.alertVersion) || data.events.length > 0;
        seenPlan = data.planRevision;
        seenRole = data.role;
        seenAlert = data.alertVersion;
        if (roleChanged) await refreshRef.current();
        if (!changed || stop || gen !== sessionGen.current) return;
        if (holds.current > 0) {
          setIncomingRevision((item) => item + 1);
          setIncoming("Someone else saved a change. Your unsaved text is still here. Reload when you want to replace it.");
        } else {
          setIncoming("");
          setTick((item) => item + 1);
        }
      } catch (error) {
        if (error instanceof ApiError && (error.status === 403 || error.status === 404)) refreshRef.current().catch(() => undefined);
      }
    };
    void poll();
    const timer = window.setInterval(() => { void poll(); }, 12000);
    const onVisible = () => { if (!document.hidden && navigator.onLine) void poll(); };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onVisible);
    return () => {
      stop = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onVisible);
    };
  }, [user?.id, householdId]);

  const currency = households.find((item) => item.id === householdId)?.currency ?? "USD";
  const value = useMemo<SessionValue>(() => ({
    ready, user, households, householdId, spaceId, currency, tick, draftEpoch, incomingRevision, incoming, offline, queued, syncError,
    refresh, bump: () => setTick((item) => item + 1),
    holdDraft: () => {
      holds.current += 1;
      return () => { holds.current = Math.max(0, holds.current - 1); };
    },
    acceptIncoming: () => {
      setIncoming("");
      setDraftEpoch((item) => item + 1);
      setTick((item) => item + 1);
    },
    chooseHousehold: (id) => {
      sessionGen.current += 1;
      holds.current = 0;
      setIncoming("");
      localStorage.setItem("budgetcents.household", id);
      setHouseholdId(id);
      deviceHousehold(id);
      setSpaceId(localStorage.getItem(`budgetcents.space.${id}`) ?? undefined);
      setTick((item) => item + 1);
    },
    chooseSpace: (id) => {
      if (householdId) localStorage.setItem(`budgetcents.space.${householdId}`, id);
      setSpaceId(id);
      if (user && householdId && !offline) writeProfile(user,households,householdId,id);
      setTick((item) => item + 1);
    },
    adoptSpace: (id) => {
      if (spaceId || !id || !user || !householdId) return;
      setSpaceId(current=>current ?? id);
      // Persist only the exact space returned by the server. Otherwise a new
      // tab has no way to select the correct encrypted dashboard when offline.
      if (localStorage.getItem("budgetcents.userId")===user.id &&
          localStorage.getItem("budgetcents.household")===householdId)
        writeProfile(user,households,householdId,id);
    },
    patchMe: async (body) => {
      const owner = userIdRef.current;
      const gen = sessionGen.current;
      const data = await api<{ user: User }>("/api/me", { method: "PATCH", body: JSON.stringify(body) });
      if (sessionGen.current !== gen || userIdRef.current !== owner || !owner || data.user.id !== owner) return false;
      setUser(data.user);
      writeProfile(data.user, households, householdId, spaceId);
      return true;
    },
    signOut: async () => {
      sessionGen.current += 1;
      holds.current = 0;
      userIdRef.current = null;
      await api("/api/auth/logout", { method: "POST" }).catch(() => undefined);
      clearLocalSession();
      setUser(null);
      setHouseholdId("");
    },
  }), [ready, user, households, householdId, spaceId, currency, tick, draftEpoch, incomingRevision, incoming, offline, queued, syncError]);

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession() {
  const value = useContext(SessionContext);
  if (!value) throw new Error("Session missing");
  return value;
}

export function useAccess() {
  const session = useSession();
  const role = session.households.find((item) => item.id === session.householdId)?.role ?? "";
  return {
    role,
    readOnly: role !== "" && !allows(role, "finance"),
    canWrite: allows(role, "finance"),
    canBudget: allows(role, "plan"),
    canComment: allows(role, "comment"),
    canReview: allows(role, "review"),
    canInvite: allows(role, "invite"),
    canTransfer: allows(role, "transfer"),
  };
}

export function scoped(householdId: string, suffix: string, spaceId?: string) {
  const path = `/api/households/${householdId}${suffix}`;
  if (!spaceId) return path;
  return `${path}${suffix.includes("?") ? "&" : "?"}spaceId=${encodeURIComponent(spaceId)}`;
}

export function encryptedHomeKey(viewer:string,household:string,space:string) {
  return `budget-encrypted-home:${viewer}:${household}:${space}`;
}

