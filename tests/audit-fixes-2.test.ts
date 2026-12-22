/**
 * The "fix soon" findings of the 22 Dec 2026 audit: live updates, policy saving, conflicting causes,
 * providers without an email, RFO refusal reasons, setup links and backup alerts.
 * The backup, restore and watchdog scripts are checked by tests/deploy-scripts.sh.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("next/headers", () => ({
  cookies: () => ({ get: () => undefined, set: () => {}, delete: () => {} }),
  headers: () => new Headers(),
}));
import { and, eq, isNull } from "drizzle-orm";
import { setup, advance, at, down, run, incidentFor, s, type World } from "./helpers";
import { changeMark } from "@/server/live";
import { changePolicy } from "@/server/admin/policy";
import { createResource, updateResource } from "@/server/admin/resources";
import { getSettings } from "@/server/domain/settings";
import { confirmCause, previewCause, previewRfo, previewTechnicalUpdate, submitTechnicalUpdate } from "@/server/incidents/actions";
import { createSetupLink, inspectSetupLink } from "@/server/auth/setup-links";
import { checkBackup, runHealthSweep } from "@/server/escalations/engine";
import { healthError, healthOk } from "@/server/lib/alerts";

let w: World;
beforeEach(async () => { w = await setup(); });
const openAlert = async (key: string) => (await w.db.select().from(s.alerts).where(and(eq(s.alerts.key, key), isNull(s.alerts.resolvedAt))))[0];

describe("live updates", () => {
  it("the change mark stays the same while nothing happens and moves when an outage starts", async () => {
    const quiet = await changeMark(w.db);
    advance(5);
    expect(await changeMark(w.db)).toBe(quiet);
    await down(w.db, "1001");
    const started = await changeMark(w.db);
    expect(started).not.toBe(quiet);
    await run(w.db, 4); // validated, first messages out
    expect(await changeMark(w.db)).not.toBe(started);
  });
});

describe("saving policies", () => {
  it("writes only the changed field and leaves the resident lock alone", async () => {
    const page = await getSettings(w.db);
    await changePolicy(w.db, w.admin, { residentDelivery: "off" }, { residentDelivery: page.residentDelivery });
    // A second administrator still has the old page open and changes something else.
    await changePolicy(w.db, w.admin, { updateIntervalMinutes: 90 }, { updateIntervalMinutes: page.updateIntervalMinutes });
    const now = await getSettings(w.db);
    expect(now.updateIntervalMinutes).toBe(90);
    expect(now.residentDelivery).toBe("off");
    const stored = (await w.db.select().from(s.settings)).map((r) => r.key).sort();
    expect(stored).toEqual(["residentDelivery", "updateIntervalMinutes"]);
  });

  it("refuses a change to a field someone else changed meanwhile, and saves nothing", async () => {
    const page = await getSettings(w.db);
    await changePolicy(w.db, w.admin, { residentDelivery: "off" }, { residentDelivery: "live" });
    await expect(changePolicy(w.db, w.admin, { residentDelivery: "test", validationMinutes: 5 }, { residentDelivery: page.residentDelivery, validationMinutes: page.validationMinutes }))
      .rejects.toThrow(/someone else has changed “Who receives resident messages”/);
    const now = await getSettings(w.db);
    expect(now.residentDelivery).toBe("off");
    expect(now.validationMinutes).toBe(page.validationMinutes);
  });

  it("refuses unknown settings, invalid values and changes without the old value", async () => {
    await expect(changePolicy(w.db, w.admin, { nonsense: 1 }, {})).rejects.toThrow(/Unknown setting/);
    await expect(changePolicy(w.db, w.admin, { validationMinutes: 0 }, { validationMinutes: 3 })).rejects.toThrow();
    await expect(changePolicy(w.db, w.admin, { validationMinutes: 5 }, {})).rejects.toThrow(/Nothing was saved/);
    expect((await getSettings(w.db)).validationMinutes).toBe(3);
  });

  it("two administrators saving the same field at once: exactly one succeeds", async () => {
    const save = (n: number) => changePolicy(w.db, w.admin, { validationMinutes: n }, { validationMinutes: 3 });
    const r = await Promise.allSettled([save(4), save(5)]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  });
});

describe("two people on the same outage", () => {
  it("a cause confirmed from an older preview is refused instead of replacing a colleague's", async () => {
    await down(w.db, "1001"); await run(w.db, 4);
    const inc = await incidentFor(w.db, w.dwv.id);
    const mine = await previewCause(w.db, inc.id, "power_ok");
    const theirs = await previewCause(w.db, inc.id, "power_area");
    expect(mine.version).toBe(inc.version);
    await confirmCause(w.db, w.desk, { incidentId: inc.id, causeKey: "power_area", expectedVersion: theirs.version });
    await expect(confirmCause(w.db, w.admin, { incidentId: inc.id, causeKey: "power_ok", expectedVersion: mine.version })).rejects.toThrow(/updated by someone else/);
    expect((await incidentFor(w.db, w.dwv.id)).causeKey).toBe("power_area");
    const again = await previewCause(w.db, inc.id, "power_ok");
    await confirmCause(w.db, w.admin, { incidentId: inc.id, causeKey: "power_ok", expectedVersion: again.version });
    expect((await incidentFor(w.db, w.dwv.id)).causeKey).toBe("power_ok");
  });

  it("the same for a technical update read before a colleague's", async () => {
    await down(w.db, "1001"); await run(w.db, 4);
    const inc = await incidentFor(w.db, w.dwv.id);
    const read = await previewTechnicalUpdate(w.db, { incidentId: inc.id, facts: { technicians: "dispatched" } });
    await submitTechnicalUpdate(w.db, w.tech, { incidentId: inc.id, text: "On site", facts: { technicians: "on_site" }, expectedVersion: read.version });
    await expect(submitTechnicalUpdate(w.db, w.admin, { incidentId: inc.id, text: "Dispatched", facts: { technicians: "dispatched" }, expectedVersion: read.version })).rejects.toThrow(/updated by someone else/);
  });
});

describe("backhaul providers", () => {
  it("can be saved with an empty support email", async () => {
    const p: any = await updateResource(w.db, w.admin, "providers", w.dfa.id, { name: "Dark Fibre Africa", supportEmail: "", supportPhone: "" });
    expect(p.supportEmail).toBeNull();
    const q: any = await createResource(w.db, w.admin, "providers", { name: "New Provider", publicName: "New Provider", supportEmail: " " });
    expect(q.supportEmail).toBeNull();
    const r: any = await createResource(w.db, w.admin, "providers", { name: "Third Provider", publicName: "Third Provider" });
    expect(r.supportEmail).toBeNull();
    const kept: any = await updateResource(w.db, w.admin, "providers", r.id, { supportEmail: "noc@provider.test" });
    expect(kept.supportEmail).toBe("noc@provider.test");
    await expect(updateResource(w.db, w.admin, "providers", r.id, { supportEmail: "not-an-email" })).rejects.toThrow();
  });
});

describe("RFO preview", () => {
  it("says why an RFO naming a provider cannot be sent", async () => {
    await down(w.db, "1001"); await run(w.db, 4);
    const inc = await incidentFor(w.db, w.dwv.id);
    await expect(previewRfo(w.db, inc.id, "Dark Fibre Africa repaired a cable break.")).rejects.toThrow(/reason for outage/i);
  });
});

describe("setup links after a change to the user", () => {
  const token = async (id: string) => (await createSetupLink(w.db, w.admin, id)).path.split("#")[1];
  it("stop working when the email or password changes, or the user is deactivated", async () => {
    const id = w.desk.id!;
    for (const change of [{ email: "new-desk@atec.test" }, { password: "a-long-enough-password" }, { active: false }]) {
      const t = await token(id);
      await expect(inspectSetupLink(w.db, t)).resolves.toBeTruthy();
      await updateResource(w.db, w.admin, "users", id, change);
      await updateResource(w.db, w.admin, "users", id, { active: true });
      await expect(inspectSetupLink(w.db, t)).rejects.toThrow(/not valid/);
    }
  });
  it("keep working when only the name or role changes", async () => {
    const id = w.desk.id!;
    const t = await token(id);
    // The form always sends the unchanged email along.
    await updateResource(w.db, w.admin, "users", id, { name: "Dee Renamed", email: "desk@atec.test", role: "technical", active: true });
    await expect(inspectSetupLink(w.db, t)).resolves.toMatchObject({ name: "Dee Renamed" });
  });
});

describe("backup alerts", () => {
  it("a failed backup raises an alert that closes after the next good one", async () => {
    await healthOk(w.db, "backup", "Nightly backup");
    await checkBackup(w.db, 0);
    expect(await openAlert("backup")).toBeUndefined();
    await healthError(w.db, "backup", "Nightly backup", "could not write the backup: No space left on device");
    await checkBackup(w.db, 0);
    expect(await openAlert("backup")).toMatchObject({ severity: "critical", message: expect.stringMatching(/No space left.*last good backup was/s) });
    await healthOk(w.db, "backup", "Nightly backup");
    await checkBackup(w.db, 0);
    expect(await openAlert("backup")).toBeUndefined();
  });

  it("a backup service that stopped running is noticed after 26 hours", async () => {
    await healthOk(w.db, "backup", "Nightly backup");
    advance(25 * 60); await checkBackup(w.db, 99999);
    expect(await openAlert("backup")).toBeUndefined();
    advance(2 * 60); await checkBackup(w.db, 99999);
    expect((await openAlert("backup")).message).toMatch(/not running/);
    expect(at()).toBeInstanceOf(Date);
  });

  it("no backup on record: quiet for the first hour after a start, then an alert; off unless switched on", async () => {
    await checkBackup(w.db, 600);
    expect(await openAlert("backup")).toBeUndefined();
    await checkBackup(w.db, 3700);
    expect((await openAlert("backup")).message).toMatch(/no good backup on record/);
    await w.db.delete(s.alerts);
    await runHealthSweep(w.db);
    expect(await openAlert("backup")).toBeUndefined();
  });
});
