"use client";
import { useState } from "react";
import { api, ApiError, fromLocalInput, toLocalInput } from "@/lib/client";
import type { Detail } from "@/lib/types";
import { Button, ErrorNote, Field, Modal, inputCls } from "@/components/ui";

/** Administrator only: for an outage that monitoring can no longer end by itself. */
export function CloseOutage({ d, onDone }: { d: Detail; onDone: () => void }) {
  const i = d.incident;
  const [form, setForm] = useState<{ version: number; restored: string; reason: string; notice: boolean } | null>(null);
  const [err, setErr] = useState<string | null>(null); const [busy, setBusy] = useState(false);
  const open = () => { setErr(null); setForm({ version: i.version, restored: toLocalInput(i.restoredAt ?? new Date().toISOString()), reason: "", notice: true }); };
  async function submit() {
    if (!form) return;
    setBusy(true); setErr(null);
    try {
      await api(`/api/incidents/${i.id}/close`, { body: { restoredAt: fromLocalInput(form.restored), reason: form.reason, sendNotice: form.notice, expectedVersion: form.version } });
      setForm(null); onDone();
    } catch (e) { setErr((e as Error).message); if (e instanceof ApiError && e.status === 409) onDone(); } finally { setBusy(false); }
  }
  return (
    <>
      <Button variant="ghost" size="sm" onClick={open}>Close outage manually (administrator)…</Button>
      <Modal open={!!form} onClose={() => setForm(null)} title="Close this outage manually"
        footer={<><Button variant="ghost" onClick={() => setForm(null)}>Cancel</Button><Button variant="danger" disabled={busy || !form?.restored || (form?.reason.trim().length ?? 0) < 10} onClick={submit}>Close outage</Button></>}>
        {form && (
          <div className="space-y-3">
            <p className="text-[13px] text-ink-secondary">Outages end by themselves when NetXMS reports the main router up. Use this only when that can no longer happen. Your name and reason are recorded in the audit log.</p>
            <Field label="Service was restored at (SAST)"><input type="datetime-local" className={inputCls} value={form.restored} onChange={(e) => setForm({ ...form, restored: e.target.value })} /></Field>
            <Field label="Reason"><textarea className={inputCls} rows={3} value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} /></Field>
            <label className="flex items-center gap-2 text-[13px]"><input type="checkbox" checked={form.notice} onChange={(e) => setForm({ ...form, notice: e.target.checked })} /> Send the approved &ldquo;restored&rdquo; message (only if customers were told about this outage)</label>
            <ErrorNote error={err} />
          </div>
        )}
      </Modal>
    </>
  );
}
