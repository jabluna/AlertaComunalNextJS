"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { list, ref } from "firebase/storage";
import { auth, storage, app } from "@/lib/firebase";
import { getFunctions, httpsCallable } from "firebase/functions";
import styles from "./diagnostics.module.css";
import UserDiagnostics from "./user-diagnostics";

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

async function providerChecks(): Promise<Check[]> {
  const start=Date.now();
  const failure=(code:string,detail:string):Check[]=>["onesignal","livekit"].map(id=>({id,state:"partial",code,detail,latencyMs:Date.now()-start,checkedAt:new Date().toISOString()}));
  try {
    const call=httpsCallable<Record<string,never>,{checks:Check[]}>(getFunctions(app,"us-central1"),"diagnosticarServicios",{timeout:35000});
    const {data}=await call({});
    if(!Array.isArray(data?.checks))return failure("INVALID_FUNCTION_RESPONSE","Cloud Functions no devolvió los diagnósticos esperados.");
    return ["onesignal","livekit"].map(id=>data.checks.find(c=>c.id===id&&["ok","partial","error"].includes(c.state))||failure("MISSING_RESULT","Falta el resultado del servicio.").find(c=>c.id===id)!);
  } catch(err:unknown) {
    const code=typeof err==="object"&&err!==null&&"code" in err?String(err.code):"FUNCTION_UNAVAILABLE";
    const detail=code==="functions/unauthenticated"?"La función no aceptó la sesión Firebase. Cierra sesión, vuelve a ingresar y consulta los registros de diagnosticarServicios.":code==="functions/permission-denied"?"La función rechazó el permiso del propietario. Revisa la identidad y los registros.":code==="functions/not-found"?"No se encontró diagnosticarServicios en us-central1. Comprueba su despliegue.":"No se pudo ejecutar diagnosticarServicios. Revisa los registros de Cloud Functions.";
    return failure(code,detail);
  }
}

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
  const [userMode, setUserMode] = useState(false);
  const [checks, setChecks] = useState<Check[]>(initial);
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState("");
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<"all"|"issues">("all");
  const [copied, setCopied] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const detailDialog = useRef<HTMLDialogElement>(null);
  const request = useRef<AbortController | null>(null);
  const mounted = useRef(false);

  const run = useCallback(async () => {
    if (request.current) return;
    const abort = new AbortController();
    request.current = abort;
    setBusy(true); setError(""); setCopied(false); setLast(""); setSelected(null);
    setChecks(initial());
    const timer = setTimeout(() => abort.abort(), 60000);
    try {
      const user = auth.currentUser;
      if (!user) throw new Error("No hay sesión activa. Inicia sesión como maestro.");
      const token = await user.getIdToken(true);
      const res = await fetch("/api/master/diagnostics", { method:"POST", headers:{ Authorization:"Bearer "+token }, cache:"no-store", signal:abort.signal });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "No se pudo ejecutar el diagnóstico.");
      if (!mounted.current || request.current !== abort || abort.signal.aborted) return;
      const serverChecks: Check[] = Array.isArray(data.checks) ? data.checks : [];
      setChecks(initial().map(s => serverChecks.find(c => c.id === s.id) || s));
      const [storageResult, providers] = await Promise.all([storageCheck(), providerChecks()]);
      if (!mounted.current || request.current !== abort || abort.signal.aborted) return;
      const allChecks = [...serverChecks, storageResult, ...providers];
      setChecks(initial().map(s => allChecks.find(c => c.id === s.id) || s));
      setLast(new Date().toISOString());
    } catch (err) {
      if (mounted.current && request.current === abort) setError(abort.signal.aborted ? "La consulta superó el tiempo de espera. Intenta nuevamente." : err instanceof Error ? err.message : "No fue posible consultar los servicios.");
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

  useEffect(() => {
    const dialog = detailDialog.current;
    if (!dialog) return;
    if (selected && !dialog.open) dialog.showModal();
    if (!selected && dialog.open) dialog.close();
  }, [selected]);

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

  const selectedService = services.find(s => s.id === selected);
  const selectedCheck = checks.find(c => c.id === selected);
  const visible = services.filter(s=>filter==="all"||checks.some(c=>c.id===s.id&&(c.state==="partial"||c.state==="error")));
  return <div className={styles.root}>
    <div className={styles.modeTabs} role="group" aria-label="Tipo de diagnóstico"><button aria-pressed={!userMode} onClick={()=>setUserMode(false)}>Infraestructura</button><button aria-pressed={userMode} onClick={()=>setUserMode(true)}>Verificar usuario</button></div>
    {userMode ? <UserDiagnostics /> : <div className={styles.console}>
      <section className={styles.command}>
        <div className={styles.commandTitle}><div className={styles.radar}><svg viewBox="0 0 32 32" fill="none" aria-hidden="true"><circle cx="16" cy="16" r="12" stroke="currentColor" opacity=".5"/><circle cx="16" cy="16" r="7" stroke="currentColor" opacity=".6"/><path d="M16 16 26 6M16 2v4M30 16h-4M16 30v-4M2 16h4" stroke="currentColor" strokeWidth="1.5"/><circle cx="16" cy="16" r="2" fill="currentColor"/></svg></div><div><span className={styles.eyebrow}>ALERTA COMUNAL / SYSTEM HEALTH</span><h2>Infraestructura</h2><small>{busy?"Comprobando servicios…":last?"Actualizado: "+stamp(last):"Monitor de conectividad · Solo lectura"}</small></div></div>
        <button className={styles.primary} onClick={()=>void run()} disabled={busy}><span className={busy?styles.rotating:""} aria-hidden="true">↻</span>{busy?"Verificando":"Verificar todos"}</button>
      </section>
      <div className={styles.stats}>
        {[{name:"OK",n:ok,state:"ok"},{name:"Por revisar",n:partial,state:"partial"},{name:"Errores",n:failed,state:"error"},{name:"Pendientes",n:pending,state:"pending"}].map(s=><div key={s.name} className={styles.stat} data-state={s.state}><i/><strong>{s.n}</strong><span>{s.name}</span></div>)}
      </div>
      {error && <div className={styles.errorNotice} role="alert">{error}</div>}
      <div className={styles.tools}>
        <span className={styles.eyebrow}>{services.length} SERVICIOS · {visible.length} VISIBLES</span>
        <div className={styles.actions}><select value={filter} onChange={e=>setFilter(e.target.value as "all"|"issues")} aria-label="Filtrar resultados"><option value="all">Todos</option><option value="issues">Solo incidencias</option></select><button onClick={()=>void copyReport()} disabled={busy||!last}>{copied?"Copiado":"Copiar informe"}</button></div>
      </div>
      <div className={styles.grid} aria-live="polite">
        {visible.map(s=>{
          const c=checks.find(x=>x.id===s.id)!;
          return <article className={styles.serviceCard} data-state={c.state} key={s.id}>
            <div className={styles.cardTop}><div className={styles.serviceIcon}><ServiceIcon id={s.id}/></div><span className={styles.state}><i/>{busy&&c.state==="pending"?"Comprobando":labels[c.state]}</span></div>
            <span className={styles.group}>{s.group}</span><h3>{s.name}</h3>
            <div className={styles.telemetry}><div><span>RESPUESTA</span><strong>{c.latencyMs===null?"—":c.latencyMs}<small>{c.latencyMs===null?"":" ms"}</small></strong></div><div className={styles.signal} aria-hidden="true">{[8,13,19,25,32].map((height,index)=><i key={index} style={{height}}/>)}</div></div>
            <div className={styles.cardFoot}><code title={c.code}>{c.code}</code><button onClick={()=>setSelected(s.id)}>Detalles ↗</button></div>
          </article>;
        })}
        {!visible.length&&<p className={styles.empty}>No hay incidencias en esta vista.</p>}
      </div>
      <div className={styles.consoleFooter}><span><i/> PRUEBAS NO INTRUSIVAS</span><span>Sin envíos ni transmisiones · Los estados reflejan el alcance de cada prueba.</span></div>
    </div>}
    <dialog ref={detailDialog} className={styles.dialog} onClose={()=>setSelected(null)} onClick={e=>{if(e.target===e.currentTarget)setSelected(null)}}>
      {selectedService&&selectedCheck&&<div className={styles.dialogBody} data-state={selectedCheck.state}><div className={styles.dialogHead}><div className={styles.serviceIcon}><ServiceIcon id={selectedService.id}/></div><div><span className={styles.group}>{selectedService.group}</span><h3>{selectedService.name}</h3></div><button onClick={()=>setSelected(null)} aria-label="Cerrar detalles">×</button></div><span className={styles.state}><i/>{labels[selectedCheck.state]}</span><p>{selectedService.scope}</p><p>{selectedCheck.detail}</p><dl><dt>Código</dt><dd>{selectedCheck.code}</dd><dt>Latencia</dt><dd>{selectedCheck.latencyMs===null?"—":selectedCheck.latencyMs+" ms"}</dd><dt>Comprobado</dt><dd>{stamp(selectedCheck.checkedAt)}</dd></dl></div>}
    </dialog>
  </div>;
}

function ServiceIcon({id}:{id:string}) {
  const paths: Record<string, ReactNode> = {
    "firebase-auth": <><path d="M12 3 4 6v6c0 5 5 8 8 9 3-1 8-4 8-9V6l-8-3Z"/><path d="m9 12 2 2 4-4"/></>,
    "firebase-db": <><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 4 16 4 16 0V5M4 12c0 4 16 4 16 0"/></>,
    "firebase-storage": <><rect x="3" y="5" width="18" height="14" rx="3"/><path d="M3 13h18M7 16h1m3 0h1"/></>,
    onesignal: <><path d="M5 17h14l-2-4V9a5 5 0 0 0-10 0v4l-2 4ZM10 21h4"/><path d="M3 9a9 9 0 0 1 3-6m15 6a9 9 0 0 0-3-6"/></>,
    livekit: <><rect x="3" y="6" width="13" height="12" rx="3"/><path d="m16 10 5-3v10l-5-3"/></>,
    radio: <><path d="M12 13v8m-4 0h8M8 7a6 6 0 0 0 0 8m8-8a6 6 0 0 1 0 8M4 4a10 10 0 0 0 0 14M20 4a10 10 0 0 1 0 14"/><circle cx="12" cy="11" r="2"/></>,
  };
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[id]}</svg>;
}
