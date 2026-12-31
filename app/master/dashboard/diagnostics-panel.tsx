"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { list, ref } from "firebase/storage";
import { auth, storage } from "@/lib/firebase";
import styles from "./diagnostics.module.css";

type State = "ok" | "partial" | "error" | "pending";
type Check = { id: string; state: State; detail: string; code: string; latencyMs: number | null; checkedAt: string };
const services = [
  { id: "firebase-auth", name: "Firebase Authentication", group: "FIREBASE", icon: "ID", scope: "Validación de sesión y autenticación" },
  { id: "firebase-db", name: "Firebase Realtime Database", group: "FIREBASE", icon: "DB", scope: "Lectura autenticada de datos" },
  { id: "firebase-storage", name: "Firebase Storage", group: "FIREBASE", icon: "ST", scope: "Permisos de lectura / listado de archivos" },
  { id: "onesignal", name: "OneSignal", group: "NOTIFICACIONES", icon: "OS", scope: "Conexión a la API y autorización de aplicación" },
  { id: "livekit", name: "LiveKit", group: "ALERTA LIVE", icon: "LK", scope: "Servidor de streaming y consulta de salas" },
  { id: "radio", name: "Radio PTT", group: "COMUNICACIONES", icon: "PTT", scope: "Handshake Engine.IO del servidor Socket.IO" },
];
const labels: Record<State, string> = { ok: "Verificado", partial: "Parcial / revisar", error: "Error", pending: "Sin comprobar" };
function initial(): Check[] { return services.map(s => ({ id:s.id, state:"pending", code:"—", detail:"Pendiente de comprobación.", latencyMs:null, checkedAt:"" })); }

async function storageCheck(): Promise<Check> {
  const start = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = (state: State, code: string, detail: string): Check => ({ id:"firebase-storage", state, code, detail, latencyMs:Date.now()-start, checkedAt:new Date().toISOString() });
  try {
    await Promise.race([
      list(ref(storage, "logos"), { maxResults: 1 }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("TIMEOUT")), 8000); }),
    ]);
    return finish("ok", "LIST_OK", "Firebase Storage permitió listar hasta un archivo de logos. No se subieron ni borraron archivos.");
  } catch (err: unknown) {
    const code = typeof err === "object" && err !== null && "code" in err ? String(err.code) : "";
    if (code === "storage/unauthorized" || code === "storage/unauthenticated") return finish("partial", code, "El bucket respondió, pero la sesión no tiene permiso de listado. No demuestra una caída de Storage.");
    if (err instanceof Error && err.message === "TIMEOUT") return finish("error", "TIMEOUT", "Storage no respondió dentro de 8 segundos.");
    return finish("error", code || "STORAGE_ERROR", "No se pudo comprobar el listado de archivos. Revisa conexión y reglas.");
  } finally { if (timer) clearTimeout(timer); }
}

export default function DiagnosticsPanel() {
  const [checks, setChecks] = useState<Check[]>(initial);
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState("");
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<"all"|"issues">("all");
  const [copied, setCopied] = useState(false);
  const request = useRef<AbortController | null>(null);
  const mounted = useRef(false);

  const run = useCallback(async () => {
    if (request.current) return;
    const abort = new AbortController();
    request.current = abort;
    setBusy(true); setError(""); setCopied(false);
    setChecks(initial());
    const timer = setTimeout(() => abort.abort(), 45000);
    try {
      const user = auth.currentUser;
      if (!user) throw new Error("No hay sesión activa. Inicia sesión como maestro.");
      const token = await user.getIdToken();
      const res = await fetch("/api/master/diagnostics", { method:"POST", headers:{ Authorization:"Bearer "+token }, cache:"no-store", signal:abort.signal });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "No se pudo ejecutar el diagnóstico.");
      if (!mounted.current || abort.signal.aborted) return;
      const serverChecks: Check[] = Array.isArray(data.checks) ? data.checks : [];
      setChecks(initial().map(s => serverChecks.find(c => c.id === s.id) || s));
      const storageResult = await storageCheck();
      if (!mounted.current || abort.signal.aborted) return;
      setChecks(initial().map(s => s.id === "firebase-storage" ? storageResult : serverChecks.find(c => c.id === s.id) || s));
      setLast(new Date().toISOString());
    } catch (err) {
      if (mounted.current) setError(abort.signal.aborted ? "La consulta superó el tiempo de espera. Intenta nuevamente." : err instanceof Error ? err.message : "No fue posible consultar los servicios.");
    } finally {
      clearTimeout(timer);
      if (request.current === abort) { request.current = null; if (mounted.current) setBusy(false); }
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void run();
    return () => { mounted.current = false; request.current?.abort(); request.current = null; };
  }, [run]);

  const ok = checks.filter(c=>c.state==="ok").length;
  const partial = checks.filter(c=>c.state==="partial").length;
  const failed = checks.filter(c=>c.state==="error").length;
  const pending = checks.filter(c=>c.state==="pending").length;
  const stamp = (iso: string) => iso ? new Date(iso).toLocaleString("es-CO") : "—";
  async function copyReport() {
    try {
      const text = ["Alerta Comunal · Diagnóstico de servicios", "Fecha: "+stamp(last), ...services.map(s => { const c = checks.find(x=>x.id===s.id)!; return s.name+": "+labels[c.state]+" | "+c.code+" | "+(c.latencyMs === null ? "—" : c.latencyMs+" ms")+" | "+c.detail; })].join("\n");
      await navigator.clipboard.writeText(text); setCopied(true);
    } catch { setCopied(false); setError("No fue posible copiar el informe. Puedes seleccionar los resultados manualmente."); }
  }

  return <div className={styles.root}>
    <section className={styles.banner}>
      <div><span className={styles.eyebrow}>MONITORIZACIÓN · SOLO LECTURA</span><h2>Estado de los servicios</h2><p>Comprueba conectividad, permisos y tiempos de respuesta antes de realizar cambios. No se envían alertas ni se inician transmisiones.</p></div>
      <button className={styles.primary} onClick={()=>void run()} disabled={busy}>{busy ? "Comprobando..." : "↻ Verificar todos"}</button>
    </section>
    <div className={styles.stats}>
      {[{name:"Verificados",n:ok,style:"ok"},{name:"Por revisar",n:partial,style:"partial"},{name:"Errores",n:failed,style:"error"},{name:"Pendientes",n:pending,style:"pending"}].map(s=><div key={s.name} className={styles.stat}><span>{s.name}</span><strong className={styles[s.style]}>{s.n}</strong></div>)}
    </div>
    {error && <div className={styles.errorNotice} role="alert">{error}</div>}
    <section className={styles.panel}>
      <div className={styles.panelHead}><div><h3>Servicios integrados</h3><p>Última comprobación: {stamp(last)}</p></div><div className={styles.actions}>
        <select value={filter} onChange={e=>setFilter(e.target.value as "all"|"issues")} aria-label="Filtrar resultados"><option value="all">Todos los servicios</option><option value="issues">Solo por revisar y errores</option></select>
        <button onClick={()=>void copyReport()} disabled={busy || !last}>{copied ? "Copiado" : "Copiar informe"}</button>
      </div></div>
      <div className={styles.rows} aria-live="polite">
        {services.filter(s=>filter==="all"||checks.some(c=>c.id===s.id&&(c.state==="partial"||c.state==="error"))).map(s=>{
          const c=checks.find(x=>x.id===s.id)!;
          return <article className={styles.row} key={s.id}>
            <div className={styles.serviceIcon}>{s.icon}</div>
            <div className={styles.serviceInfo}><small>{s.group}</small><h4>{s.name}</h4><p>{s.scope}</p><p className={styles.detail}>{c.detail}</p><code>{c.code}</code></div>
            <div className={styles.result}><span className={styles.pill+" "+styles[c.state]}><i/>{busy&&c.state==="pending"?"Comprobando":labels[c.state]}</span><strong>{c.latencyMs===null?"—":c.latencyMs+" ms"}</strong><small>{c.checkedAt?new Date(c.checkedAt).toLocaleTimeString("es-CO"):"—"}</small></div>
          </article>;
        })}
        {filter==="issues"&&!partial&&!failed&&<p className={styles.empty}>No hay comprobaciones con incidencias en esta vista.</p>}
      </div>
    </section>
    <section className={styles.note}><h3>Alcance de las comprobaciones</h3><p>Verificado significa que la prueba descrita respondió correctamente, no que se haya comprobado una notificación en un teléfono, la grabación de video o el audio entre dos radios. Las claves de OneSignal y LiveKit, si se configuran, permanecen exclusivamente en el servidor. El historial de esta primera versión se conserva solo mientras está abierta la pestaña.</p></section>
  </div>;
}
