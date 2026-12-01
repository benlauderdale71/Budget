import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { id, nowIso } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError, assertWrite, audit, lockHousehold, requireMember, type Actor } from "./finance.js";
import { mailConfigured, queueAccountMail } from "./providers/mail.js";

const route = "/api/households/:hid/emergency-handoffs";
const hour = 3600000;
const approvalWindow = 7 * 24 * hour;

// w is the saved handoff. All four roles must still be distinct, active, and verified.
const activePolicy = `e.cancelled_at IS NULL AND e.workspace_version=w.version AND w.recipient_user_id IS NULL
  AND 4=(SELECT count(*) FROM memberships m JOIN users u ON u.id=m.user_id
    WHERE m.household_id=w.household_id AND u.deleted_at IS NULL AND u.email_verified_at IS NOT NULL
      AND m.user_id IN (w.owner_user_id,e.recipient_id,e.approver_a,e.approver_b))`;
export const emergencyGrant = (user: "$2" | "$3", now: "$5") =>
  `e.recipient_id=${user} AND e.release_at<=${now} AND e.expires_at>${now} AND ${activePolicy}`;

type Policy = {
  record_id: string; owner_user_id: string; generation: string; recipient_id: string; approver_a: string; approver_b: string;
  delay_hours: number; access_days: number; approved_a_at: string | null; approved_b_at: string | null;
  release_at: string | null; expires_at: string | null; received_at: string | null; cancelled_at: string | null; active: boolean;
};
const policyQuery = `SELECT e.*,w.owner_user_id,owner.display_name AS owner_name,recipient.display_name AS recipient_name,(${activePolicy}) AS active
  FROM emergency_handoffs e JOIN planning_workspaces w ON w.id=e.record_id
  JOIN users owner ON owner.id=w.owner_user_id JOIN users recipient ON recipient.id=e.recipient_id
  WHERE w.household_id=$1 AND w.kind='handoff'`;

export function mountEmergencyHandoffs(app: Hono, db: Database, actor: (c: Context) => Promise<Actor>) {
  app.use(`${route}/*`, bodyLimit({ maxSize: 4000 }));
  async function notify(userId: string, message: string) {
    if (!mailConfigured()) return;
    const [user] = await db.query<{ email: string }>("SELECT email FROM users WHERE id=$1", [userId]);
    if (user) await queueAccountMail(db, userId, user.email, "Budget HQ Pro emergency handoff update",
      `${message} Sign in and open Financial Handoff to review the status.`);
  }
  async function verified(hid: string, userId: string) {
    const member = await requireMember(db, userId, hid);
    const [user] = await db.query("SELECT id FROM users WHERE id=$1 AND deleted_at IS NULL AND email_verified_at IS NOT NULL", [userId]);
    if (!user) throw new ApiError(403, "Verify your account before using emergency handoff.");
    return member;
  }

  app.get(route, async (c) => {
    const { id: me } = await actor(c);
    const hid = c.req.param("hid");
    await verified(hid, me);
    const now = nowIso();
    const policies = await db.query<Policy & { owner_name: string; recipient_name: string }>(
      `${policyQuery} AND ($2=w.owner_user_id OR $2 IN (e.approver_a,e.approver_b,e.recipient_id))`, [hid, me],
    );
    c.header("Cache-Control", "no-store");
    return c.json({ policies: policies.filter((p) => p.owner_user_id === me || p.active).map((p) => {
      const approved = (value: string | null) => Boolean(value && (p.release_at || Date.parse(now) - Date.parse(value) <= approvalWindow));
      return {
        recordId: p.record_id, generation: p.generation, owner: p.owner_name, recipient: p.recipient_name,
        role: p.owner_user_id === me ? "owner" : p.recipient_id === me ? "recipient" : "approver",
        approvals: Number(approved(p.approved_a_at)) + Number(approved(p.approved_b_at)),
        approved: (me === p.approver_a && approved(p.approved_a_at)) || (me === p.approver_b && approved(p.approved_b_at)),
        releaseAt: p.release_at, expiresAt: p.expires_at, receivedAt: p.received_at,
        state: !p.active ? "inactive" : p.expires_at && now >= p.expires_at ? "expired" : !p.release_at ? "armed" : now < p.release_at ? "waiting" : "released",
      };
    }) });
  });

  app.post(`${route}/:id/arm`, async (c) => {
    const me = await actor(c);
    const hid = c.req.param("hid");
    const recordId = c.req.param("id");
    const person = z.string().min(1).max(180);
    const body = z.object({ version: z.number().int().positive(), recipient: person, approvers: z.tuple([person, person]),
      delayHours: z.union([z.literal(24), z.literal(48), z.literal(72)]), accessDays: z.number().int().min(1).max(30), consent: z.literal(true),
    }).parse(await c.req.json());
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      assertWrite(await verified(hid, me.id));
      const participants = new Set([me.id, body.recipient, ...body.approvers]);
      if (participants.size !== 4) throw new ApiError(400, "Choose two separate approvers and a different recipient.");
      for (const participant of participants) await verified(hid, participant);
      const [workspace] = await db.query("SELECT version,recipient_user_id FROM planning_workspaces WHERE household_id=$1 AND id=$2 AND kind='handoff' AND owner_user_id=$3", [hid, recordId, me.id]);
      if (!workspace || Number(workspace.version) !== body.version || workspace.recipient_user_id) throw new ApiError(409, "Save and reload the handoff as a private draft before arming emergency access.");
      const [existing] = await db.query<Policy>(`${policyQuery} AND w.id=$2`, [hid, recordId]);
      const now = nowIso();
      if (existing?.active && (!existing.expires_at || existing.expires_at > now)) throw new ApiError(409, "Revoke the current emergency release before changing it.");
      await db.query(`INSERT INTO emergency_handoffs(record_id,workspace_version,generation,recipient_id,approver_a,approver_b,delay_hours,access_days)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(record_id) DO UPDATE SET workspace_version=EXCLUDED.workspace_version,generation=EXCLUDED.generation,
        recipient_id=EXCLUDED.recipient_id,approver_a=EXCLUDED.approver_a,approver_b=EXCLUDED.approver_b,delay_hours=EXCLUDED.delay_hours,access_days=EXCLUDED.access_days,
        approved_a_at=NULL,approved_b_at=NULL,release_at=NULL,expires_at=NULL,received_at=NULL,cancelled_at=NULL`,
      [recordId, body.version, id(), body.recipient, ...body.approvers, body.delayHours, body.accessDays]);
      for (const approver of body.approvers) await notify(approver, "You were named as a verifying contact for an emergency handoff.");
      await audit(db, hid, me.id, "handoff.emergency.arm", "Armed emergency access for the saved handoff.", "planning_workspace", recordId, { visibility: "private", ownerUserId: me.id });
      return { armed: true };
    }), 201);
  });

  app.post(`${route}/:id/decision`, async (c) => {
    const me = await actor(c);
    const hid = c.req.param("hid");
    const recordId = c.req.param("id");
    const body = z.object({ generation: z.string().min(1).max(180), action: z.enum(["approve", "revoke", "received"]) }).parse(await c.req.json());
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      await verified(hid, me.id);
      const [p] = await db.query<Policy>(`${policyQuery} AND w.id=$2 AND e.generation=$3`, [hid, recordId, body.generation]);
      if (!p || ![p.owner_user_id, p.approver_a, p.approver_b, p.recipient_id].includes(me.id)) throw new ApiError(404, "Emergency release unavailable.");
      const now = nowIso();
      if (body.action === "revoke") {
        if (![p.owner_user_id, p.approver_a, p.approver_b].includes(me.id)) throw new ApiError(403, "Only the owner or an approver can revoke emergency access.");
        await db.query("UPDATE emergency_handoffs SET cancelled_at=COALESCE(cancelled_at,$1) WHERE record_id=$2", [now, recordId]);
      } else if (body.action === "received") {
        if (me.id !== p.recipient_id || !p.active || !p.release_at || p.release_at > now || !p.expires_at || p.expires_at <= now) throw new ApiError(404, "Emergency release unavailable.");
        await db.query("UPDATE emergency_handoffs SET received_at=COALESCE(received_at,$1) WHERE record_id=$2", [now, recordId]);
      } else {
        const first = me.id === p.approver_a;
        if (!first && me.id !== p.approver_b) throw new ApiError(403, "Only the assigned approvers can attest to the emergency.");
        if (!p.active || (p.expires_at && p.expires_at <= now)) throw new ApiError(409, "This emergency release is inactive.");
        const own = first ? p.approved_a_at : p.approved_b_at;
        if (p.release_at || (own && Date.parse(now) - Date.parse(own) <= approvalWindow)) return { ok: true };
        const other = first ? p.approved_b_at : p.approved_a_at;
        const recent = other && Date.parse(now) - Date.parse(other) <= approvalWindow;
        const release = recent ? new Date(Date.parse(now) + p.delay_hours * hour).toISOString() : null;
        const expires = release ? new Date(Date.parse(release) + p.access_days * 24 * hour).toISOString() : null;
        const approvedA = first ? now : recent ? other : null;
        const approvedB = first ? recent ? other : null : now;
        await db.query("UPDATE emergency_handoffs SET approved_a_at=$1,approved_b_at=$2,release_at=$3,expires_at=$4 WHERE record_id=$5",
          [approvedA, approvedB, release, expires, recordId]);
        await notify(p.owner_user_id, release ? `Both contacts approved an emergency release. Access begins at ${release} unless revoked.`
          : "A trusted contact approved an emergency release. You can revoke it in the app.");
        if (release) await notify(p.recipient_id, `Emergency handoff access is scheduled to begin at ${release} unless revoked.`);
      }
      await audit(db, hid, me.id, `handoff.emergency.${body.action}`, "Recorded an emergency handoff action.", "planning_workspace", recordId,
        { visibility: "private", ownerUserId: p.owner_user_id });
      return { ok: true };
    }));
  });
}
