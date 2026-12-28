/**
 * Escalation alerts close themselves when their condition clears (21 Dec 2026: restored
 * incidents kept "cause not confirmed" and "no recipients" alerts open for ever).
 */
import { beforeEach, describe, expect, it } from "vitest";
import { and, isNull, like } from "drizzle-orm";
import { setup, down, up, run, incidentFor, s, type World } from "./helpers";
import { runEscalationSweep } from "@/server/escalations/engine";
import { raiseAlert } from "@/server/lib/alerts";

let w: World;
beforeEach(async () => { w = await setup(); });

const openAlerts = async (prefix: string) =>
  (await w.db.select().from(s.alerts).where(and(isNull(s.alerts.resolvedAt), like(s.alerts.key, `${prefix}%`)))).map((a) => a.key);

describe("Escalation alerts", () => {
  it("'cause not confirmed' alert and its 'no recipients' warning close once the site is restored", async () => {
    await down(w.db, "1001");
    await run(w.db, 3);
    const inc = await incidentFor(w.db, w.dwv.id);
    expect(inc.phase).toBe("active");
    await run(w.db, 25);
    await runEscalationSweep(w.db);
    expect(await openAlerts("cause_overdue:")).toEqual([`cause_overdue:${inc.id}`]);
    const esc = await w.db.select().from(s.escalations);
    expect(esc.length).toBeGreaterThan(0);
    // Simulate the warning raised when an escalation e-mail had nobody to go to.
    await raiseAlert(w.db, `internal_no_recipients:esc:${esc[0].id}`, "warning", "no recipients", inc.id);

    await up(w.db, "1001");
    await run(w.db, 5);
    expect((await incidentFor(w.db, w.dwv.id)).phase).toBe("awaiting_rfo");
    await runEscalationSweep(w.db);
    expect(await openAlerts("cause_overdue:")).toEqual([]);
    expect(await openAlerts("internal_no_recipients:esc:")).toEqual([]);
    expect((await w.db.select().from(s.escalations).where(isNull(s.escalations.resolvedAt))).filter((e) => e.trigger === "cause_overdue")).toEqual([]);
  });

  it("an alert whose condition is still live stays open", async () => {
    await down(w.db, "1001");
    await run(w.db, 28);
    const inc = await incidentFor(w.db, w.dwv.id);
    await runEscalationSweep(w.db);
    await runEscalationSweep(w.db);
    expect(await openAlerts("cause_overdue:")).toEqual([`cause_overdue:${inc.id}`]);
  });
});
