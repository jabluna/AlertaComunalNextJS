"use client";

import { FormEvent, useRef, useState } from "react";
import { getFunctions, httpsCallable } from "firebase/functions";
import { app } from "@/lib/firebase";
import styles from "./user-diagnostics.module.css";

type Mode="auto"|"email"|"name"|"node";
type Account={exists:boolean;uid:string;email:string;name:string;disabled:boolean;verified:boolean;lastSignIn:string;createdAt:string};
type Row={node:string;nodeName:string;uid:string;email:string;name:string;nickname:string;profile:boolean;adminProfile?:boolean;allowed:boolean;pushCount:number;pushMasked:string[];auth:Account|null;claimNode:boolean;uidMismatch:boolean;emailMismatch:boolean;issues:string[];status:"ok"|"partial"|"error"};
type Cursor={nodeIndex:number;offset:number};
type Response={results:Row[];account:Account|null;emailLookup:boolean;nextCursor:Cursor|null;totalNodes:number;scannedNodes:number;checkedAt:string};
const lookup=httpsCallable<{query:string;mode:Mode;cursor:Cursor|null},Response>(getFunctions(app,"us-central1"),"diagnosticarUsuarios",{timeout:65000});
const date=(value:string)=>value?new Date(value).toLocaleString("es-CO"):"—";
const authState=(r:Row)=>!r.auth?"No existe":r.auth.disabled?"Deshabilitada":r.uidMismatch||r.emailMismatch?"No coincide":"Activa";
const stateText={ok:"Verificado",partial:"Por revisar",error:"Incidencia"};

export default function UserDiagnostics(){
  const [query,setQuery]=useState("");
  const [mode,setMode]=useState<Mode>("auto");
  const [active,setActive]=useState<{query:string;mode:Mode}|null>(null);
  const [result,setResult]=useState<Response|null>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [selected,setSelected]=useState<Row|null>(null);
  const [progress,setProgress]=useState("");
  const [page,setPage]=useState(1);
  const dialog=useRef<HTMLDialogElement>(null);
  const previous=useRef<(Cursor|null)[]>([]);
  const currentCursor=useRef<Cursor|null>(null);
  const locked=useRef(false);

  async function search(input:{query:string;mode:Mode},cursor:Cursor|null,direction:"new"|"next"|"back"){
    if(locked.current)return;
    locked.current=true;setBusy(true);setError("");setProgress("Consultando nodos…");
    try{
      let response=(await lookup({...input,cursor})).data;
      const collected=[...response.results];
      setProgress(response.scannedNodes+"/"+response.totalNodes+" nodos revisados");
      // Por correo exacto recorrer todas las comunidades automáticamente;
      // para las otras búsquedas avanzar hasta encontrar coincidencias.
      const exact=input.mode==="email"||(input.mode==="auto"&&input.query.includes("@"));
      const seen=new Set<string>();
      while(response.nextCursor&&(exact||collected.length===0)){
        const next=response.nextCursor;
        const key=next.nodeIndex+"|"+next.offset;
        if(seen.has(key))throw new Error("La búsqueda no avanzó. Intenta nuevamente.");
        seen.add(key);
        if(seen.size>250)throw new Error("La búsqueda alcanzó el límite de consultas. Acota por nodo.");
        response=(await lookup({...input,cursor:next})).data;
        collected.push(...response.results);
        setProgress(response.scannedNodes+"/"+response.totalNodes+" nodos revisados");
      }
      if(direction==="new")previous.current=[];
      if(direction==="next")previous.current.push(currentCursor.current);
      if(direction==="back")previous.current.pop();
      currentCursor.current=cursor;
      setActive(input);setPage(1);setResult({...response,results:collected});
    }catch(e:unknown){
      const code=typeof e==="object"&&e!==null&&"code" in e?String(e.code):"";
      const message=e instanceof Error?e.message:"No se pudo realizar la consulta.";
      setError(code==="functions/not-found"||code==="functions/unavailable"||code==="functions/internal"?"No se pudo consultar el backend. Comprueba que diagnosticarUsuarios esté desplegada y revisa sus registros si persiste.":message);
    }finally{locked.current=false;setBusy(false);setProgress("");}
  }
  function submit(e:FormEvent){e.preventDefault();const value=query.trim();if(value.length>=2){setResult(null);void search({query:value,mode},null,"new");}}
  function open(r:Row){setSelected(r);dialog.current?.showModal();}
  function badge(value:boolean,yes:string,no:string){return <span className={styles.badge} data-state={value?"ok":"error"}><i/>{value?yes:no}</span>;}

  return <section className={styles.console}>
    <div className={styles.head}><div><span className={styles.kicker}>IDENTIDAD · NODOS · PUSH</span><h2>Verificar usuario</h2><p>Comprueba registros y permisos antes de intervenir. No se modifica ninguna cuenta.</p></div><span className={styles.readonly}>SOLO LECTURA</span></div>
    <form className={styles.search} onSubmit={submit}>
      <select value={mode} onChange={e=>setMode(e.target.value as Mode)} aria-label="Buscar por"><option value="auto">Automático</option><option value="email">Correo</option><option value="name">Nombre / alias</option><option value="node">Nodo</option></select>
      <input value={query} onChange={e=>setQuery(e.target.value)} placeholder="Correo, nombre o código / nombre del nodo" aria-label="Usuario o nodo" minLength={2} maxLength={254} required/>
      <button type="submit" disabled={busy||query.trim().length<2}>{busy?"Consultando…":"Buscar y verificar"}</button>
    </form>
    {busy&&<p className={styles.note} role="status">{progress}</p>}
    {error&&<p className={styles.error} role="alert">{error}</p>}
    {result&&<div className={styles.results} aria-live="polite">
      {result.emailLookup&&<section className={styles.authSummary}><div><span className={styles.kicker}>AUTHENTICATION · CONSULTA DIRECTA</span><h3>{result.account?.name||result.account?.email||active?.query}</h3><p>{result.account?result.account.email:"El correo no está registrado en Firebase Authentication."}</p></div><div className={styles.accountStates}>{badge(!!result.account&&!result.account.disabled,"Cuenta activa",result.account?"Deshabilitada":"No existe")}{result.account&&badge(result.account.verified,"Correo verificado","Correo sin verificar")}</div>{result.account&&<small>Último acceso: {date(result.account.lastSignIn)}</small>}</section>}
      <div className={styles.resultHead}><span>{result.results.length} resultados en esta consulta · {result.scannedNodes}/{result.totalNodes} nodos recorridos</span><span>{date(result.checkedAt)}</span></div>
      <div className={styles.tableWrap}><table><thead><tr><th>Usuario</th><th>Nodo</th><th>Authentication</th><th>Email permitido</th><th>OneSignal</th><th>Estado</th></tr></thead><tbody>
        {result.results.slice((page-1)*15,page*15).map(r=><tr key={r.node+"|"+r.uid+"|"+r.email}>
          <td><strong>{r.name||r.auth?.name||r.nickname||r.email||"Sin nombre"}</strong><small>{r.email||r.auth?.email||"Sin correo en perfil"}</small></td>
          <td><strong>{r.nodeName}</strong><small>{r.node}{r.adminProfile?" · Titular administrativo":""}</small></td>
          <td>{badge(!!r.auth&&!r.auth.disabled&&!r.uidMismatch&&!r.emailMismatch,authState(r),authState(r))}</td>
          <td>{badge(r.allowed,"Permitido","No permitido")}</td>
          <td>{badge(r.pushCount>0,r.pushCount+" ID"+(r.pushCount===1?"":"s"),"Sin ID")}</td>
          <td><button className={styles.detailButton} data-state={r.status} onClick={()=>open(r)}><i/>{stateText[r.status]} ↗</button></td>
        </tr>)}
        {!result.results.length&&<tr><td colSpan={6} className={styles.empty}>{result.nextCursor?"Sin coincidencias en este bloque.":"No hay coincidencias de perfiles o correos permitidos en los nodos consultados."}</td></tr>}
      </tbody></table></div>
      {result.results.length>15&&<div className={styles.pagination}><button disabled={page<=1} onClick={()=>setPage(p=>p-1)}>← Página anterior</button><span>Página {page} de {Math.ceil(result.results.length/15)}</span><button disabled={page*15>=result.results.length} onClick={()=>setPage(p=>p+1)}>Página siguiente →</button></div>}
      <div className={styles.pagination}><button disabled={busy||!previous.current.length||!active} onClick={()=>active&&void search(active,previous.current[previous.current.length-1]??null,"back")}>← Anterior</button><span>{result.nextCursor?"Hay más nodos o usuarios por consultar.":"Fin de la búsqueda."}</span><button disabled={busy||!result.nextCursor||!active} onClick={()=>active&&void search(active,result.nextCursor,"next")}>Continuar búsqueda →</button></div>
      <p className={styles.note}>OneSignal indica IDs almacenados en el nodo, no confirma entrega ni permisos del teléfono. Se distinguen los titulares administrativos de los usuarios móviles. Por correo se revisan todos los nodos automáticamente y se consulta Authentication aunque no tenga perfil.</p>
    </div>}
    {!result&&!busy&&<div className={styles.hint}><span className={styles.kicker}>COMPROBACIONES</span><div>Authentication · Emails permitidos · Perfil del nodo · IDs de OneSignal · Claims · Último acceso</div></div>}
    <dialog ref={dialog} className={styles.dialog} onClose={()=>setSelected(null)} onClick={e=>{if(e.target===e.currentTarget)dialog.current?.close()}}>
      {selected&&<div className={styles.dialogBody}><div className={styles.dialogHead}><div><span className={styles.kicker}>INFORME INDIVIDUAL</span><h3>{selected.name||selected.auth?.name||selected.email||"Usuario"}</h3><p>{selected.email||selected.auth?.email} · {selected.nodeName}</p></div><button onClick={()=>dialog.current?.close()} aria-label="Cerrar">×</button></div>
      <div className={styles.detailGrid}><div><small>Authentication</small>{badge(!!selected.auth&&!selected.auth.disabled&&!selected.uidMismatch&&!selected.emailMismatch,authState(selected),authState(selected))}</div><div><small>Email permitido</small>{badge(selected.allowed,"Sí","No")}</div><div><small>Perfil móvil (users)</small>{badge(selected.profile,"Existe","No existe")}</div><div><small>Perfil administrativo</small>{badge(!!selected.adminProfile,"Titular","No figura")}</div><div><small>OneSignal</small>{badge(selected.pushCount>0,selected.pushCount+" ID(s)","Sin ID")}</div><div><small>Claims del nodo</small>{badge(selected.claimNode,"Asignado","No asignado")}</div><div><small>Correo verificado</small>{badge(!!selected.auth?.verified,"Sí","No")}</div></div>
      <dl><dt>Último acceso</dt><dd>{date(selected.auth?.lastSignIn||"")}</dd><dt>Cuenta creada</dt><dd>{date(selected.auth?.createdAt||"")}</dd><dt>UID de perfil</dt><dd>{selected.uid||"—"}</dd><dt>UID de Auth</dt><dd>{selected.auth?.uid||"—"}</dd><dt>IDs push (parciales)</dt><dd>{selected.pushMasked.join(", ")||"—"}</dd></dl>
      <h4>Revisión general</h4>{selected.issues.length?<ul>{selected.issues.map(issue=><li key={issue}>{issue}</li>)}</ul>:<p>Sin incidencias detectadas en estas comprobaciones.</p>}
      <p className={styles.note}>No se han enviado notificaciones ni cambiado permisos.</p></div>}
    </dialog>
  </section>;
}
