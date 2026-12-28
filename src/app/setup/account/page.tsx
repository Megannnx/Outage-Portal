"use client";
import { useEffect, useState } from "react";
import { api } from "@/lib/client";
import { Button, ErrorNote, Field, inputCls } from "@/components/ui";

/** One-time account setup link: the person chooses their own password. The token is in the #fragment. */
export default function AccountSetup() {
  const [token, setToken] = useState("");
  const [info, setInfo] = useState<{ name: string; email: string; firstTime: boolean } | null>(null);
  const [state, setState] = useState<"loading" | "open" | "bad" | "done">("loading");
  const [pw, setPw] = useState(""); const [confirm, setConfirm] = useState("");
  const [err, setErr] = useState<string | null>(null); const [busy, setBusy] = useState(false);

  useEffect(() => {
    const t = decodeURIComponent(location.hash.slice(1));
    setToken(t);
    if (!t) { setState("bad"); return; }
    api<{ name: string; email: string; firstTime: boolean }>("/api/account-setup", { body: { token: t } })
      .then((r) => { setInfo(r); setState("open"); })
      .catch((e) => { setErr((e as Error).message); setState("bad"); });
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault(); setErr(null);
    if (pw.length < 12) return setErr("Use at least 12 characters");
    if (pw !== confirm) return setErr("The passwords do not match");
    setBusy(true);
    try {
      await api("/api/account-setup", { body: { token, password: pw } });
      history.replaceState(null, "", location.pathname); // drop the used token from the address bar
      setState("done");
    } catch (e) { setErr((e as Error).message); setBusy(false); }
  }

  return (
    <main className="grid min-h-screen place-items-center px-4">
      <form onSubmit={submit} className="w-full max-w-sm space-y-4 rounded-xl border border-line bg-surface p-6">
        <div className="flex items-center gap-2"><span className="h-6 w-1.5 rounded bg-primary" /><span className="text-[18px] font-extrabold tracking-tight">ATEC</span><span className="text-ink-muted">Outage Operations</span></div>
        {state === "loading" && <p className="text-ink-muted">Checking your link…</p>}
        {state === "bad" && (
          <>
            <ErrorNote error={err ?? "This setup link is not valid or has expired."} />
            <p className="text-[13px] text-ink-secondary">Ask a portal administrator to send you a new link.</p>
          </>
        )}
        {state === "open" && info && (
          <>
            <h1 className="text-[15px] font-semibold">{info.firstTime ? `Welcome, ${info.name}` : `New password for ${info.name}`}</h1>
            <p className="text-[13px] text-ink-secondary">Choose a password for <b>{info.email}</b>. This link works once.</p>
            <ErrorNote error={err} />
            <input type="email" autoComplete="username" value={info.email} readOnly hidden />
            <Field label="Password" hint="At least 12 characters"><input className={inputCls} type="password" autoComplete="new-password" required minLength={12} value={pw} onChange={(e) => setPw(e.target.value)} autoFocus /></Field>
            <Field label="Confirm password"><input className={inputCls} type="password" autoComplete="new-password" required value={confirm} onChange={(e) => setConfirm(e.target.value)} /></Field>
            <Button variant="primary" size="lg" className="w-full" disabled={busy}>{busy ? "Saving…" : "Set password"}</Button>
          </>
        )}
        {state === "done" && (
          <>
            <h1 className="text-[15px] font-semibold">Your password is set</h1>
            <p className="text-[13px] text-ink-secondary">Sign in with your email and new password. If you are asked to set up two-factor authentication, have an authenticator app ready (Google or Microsoft Authenticator).</p>
            <a href="/login" className="block rounded-lg bg-primary px-4 py-2.5 text-center font-semibold text-white">Sign in</a>
          </>
        )}
      </form>
    </main>
  );
}
