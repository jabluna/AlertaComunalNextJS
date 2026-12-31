import { NextRequest, NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { firebaseConfig } from "@/lib/firebase-config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type State = "ok" | "partial" | "error";
type Result = { id: string; state: State; detail: string; code: string; latencyMs: number; checkedAt: string };
const RADIO_HOST = "https://radio.testigoselectorales.com.co";
const TIMEOUT = 8000;

function timedFetch(url: string, init: RequestInit = {}) {
  return fetch(url, { ...init, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(TIMEOUT) });
}
function reply(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store, private" } });
}
// Huella del UID y correo del propietario autorizado; no es una credencial.
const OWNER_FINGERPRINT = "8f09fdad7e08b2f53ae5764d1a2a0a5bfd29494386d73ef0e144369ab6963371";
function firebaseUrl(path: string, token: string, params: Record<string, string> = {}) {
  const url = new URL(firebaseConfig.databaseURL + "/" + path + ".json");
  url.searchParams.set("auth", token);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}
function elapsed(start: number) { return Math.max(0, Date.now() - start); }
function result(id: string, start: number, state: State, code: string, detail: string): Result {
  return { id, state, code, detail, latencyMs: elapsed(start), checkedAt: new Date().toISOString() };
}
function networkFailure(id: string, start: number, error: unknown) {
  const name = error instanceof Error ? error.name : "";
  const timeout = name === "TimeoutError" || name === "AbortError";
  return result(id, start, "error", timeout ? "TIMEOUT" : "NETWORK", timeout ? "El servicio no respondió dentro de 8 segundos." : "No fue posible establecer conexión desde el servidor web.");
}

// Google verifica el ID token; únicamente se permite el UID y correo del propietario.
async function authorize(req: NextRequest) {
  const authHeader = req.headers.get("authorization") || "";
  if (!authHeader.startsWith("Bearer ")) return { status: 401 as const };
  const token = authHeader.slice(7).trim();
  if (!token || token.length > 8192) return { status: 401 as const };
  const authStart = Date.now();
  const lookup = await timedFetch("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + encodeURIComponent(firebaseConfig.apiKey), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }),
  });
  if (!lookup.ok) return { status: lookup.status === 400 || lookup.status === 401 || lookup.status === 403 ? 401 as const : 503 as const };
  const account = (await lookup.json()).users?.[0];
  if (!account?.email || typeof account.localId !== "string" || account.disabled === true) return { status: 403 as const };
  const fingerprint = createHash("sha256").update(account.localId + "\n" + String(account.email).trim().toLowerCase(), "utf8").digest("hex");
  if (fingerprint !== OWNER_FINGERPRINT) return { status: 403 as const };
  return { status: 200 as const, token, authResult: result("firebase-auth", authStart, "ok", "OWNER_VERIFIED", "Firebase validó la sesión y la identidad del propietario autorizado.") };
}

// La lectura de RTDB es una prueba independiente, no un requisito de acceso.
async function databaseCheck(token: string): Promise<Result> {
  const start = Date.now(), id = "firebase-db";
  try {
    const response = await timedFetch(firebaseUrl("clients", token, { shallow: "true" }));
    if (response.ok) {
      await response.json();
      return result(id, start, "ok", "READ_OK", "Realtime Database permitió consultar las claves de los nodos, sin descargar sus datos.");
    }
    if ([401, 403].includes(response.status)) return result(id, start, "partial", "HTTP_" + response.status, "Realtime Database responde, pero las reglas no permiten esta lectura.");
    return result(id, start, "error", "HTTP_" + response.status, "Realtime Database no respondió satisfactoriamente.");
  } catch (error) { return networkFailure(id, start, error); }
}

async function firebaseProviderChecks(token: string): Promise<Result[]> {
  const start=Date.now();
  const failure=(state:State,code:string,detail:string)=>["onesignal","livekit"].map(id=>result(id,start,state,code,detail));
  try {
    const response=await fetch("https://us-central1-"+firebaseConfig.projectId+".cloudfunctions.net/diagnosticarServicios",{
      method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},body:JSON.stringify({data:{}}),cache:"no-store",redirect:"error",signal:AbortSignal.timeout(25000),
    });
    if(response.status===404)return failure("partial","FUNCTION_NOT_DEPLOYED","Falta desplegar diagnosticarServicios en Firebase Cloud Functions.");
    if(!response.ok)return failure("partial","FUNCTION_HTTP_"+response.status,"No fue posible ejecutar el diagnóstico autenticado en Cloud Functions. Revisa su despliegue y permisos.");
    const payload=await response.json();
    const checks=payload?.result?.checks;
    if(!Array.isArray(checks))return failure("partial","INVALID_FUNCTION_RESPONSE","Cloud Functions respondió con un formato inesperado.");
    return ["onesignal","livekit"].map(id=>{
      const c=checks.find((v:Result)=>v.id===id);
      return c&&["ok","partial","error"].includes(c.state)?c:result(id,start,"partial","MISSING_RESULT","Cloud Functions no devolvió este resultado.");
    });
  } catch {
    return failure("partial","FUNCTION_UNAVAILABLE","No se pudo conectar al diagnóstico de Firebase Cloud Functions. Verifica su despliegue.");
  }
}

async function radio(): Promise<Result> {
  const start = Date.now(), id = "radio";
  const endpoint = RADIO_HOST + "/socket.io/?EIO=4&transport=polling";
  try {
    const response = await timedFetch(endpoint + "&t=" + Date.now());
    if (!response.ok) return result(id, start, "error", "HTTP_" + response.status, "El servidor de señalización no aceptó el handshake de Engine.IO.");
    const packet = await response.text();
    let handshake: { sid?: string; upgrades?: string[] };
    try { handshake = JSON.parse(packet.split("\x1e")[0].slice(1)); } catch { return result(id, start, "error", "INVALID_HANDSHAKE", "El servidor respondió, pero no con un handshake válido de Engine.IO."); }
    if (!packet.startsWith("0") || !handshake.sid) return result(id, start, "error", "INVALID_HANDSHAKE", "No se recibió un identificador de sesión de Engine.IO.");
    // Cerrar la sesión temporal sin entrar a ningún nodo, sin audio, sin canal PTT.
    const latency = elapsed(start);
    try { await timedFetch(endpoint + "&sid=" + encodeURIComponent(handshake.sid), { method: "POST", headers: { "Content-Type": "text/plain;charset=UTF-8" }, body: "1", signal: AbortSignal.timeout(2000) }); } catch { /* El servidor expirará la sesión temporal. */ }
    return { ...result(id, start, "ok", "ENGINE_IO_OK", "Handshake de señalización correcto. No se ingresó a ningún canal ni se transmitió audio."), latencyMs: latency };
  } catch (error) { return networkFailure(id, start, error); }
}

export async function POST(req: NextRequest) {
  try {
    const auth = await authorize(req);
    if (auth.status !== 200) {
      const message = auth.status === 403 ? "Acceso exclusivo del propietario autorizado. Comprueba la sesión de Firebase."
        : auth.status === 401 ? "Sesión inválida. Inicia sesión nuevamente."
        : "No se pudo validar la sesión con Firebase.";
      return reply({ error: message, code: "HTTP_" + auth.status }, auth.status);
    }
    const [database, providers, radioResult] = await Promise.all([databaseCheck(auth.token), firebaseProviderChecks(auth.token), radio()]);
    return reply({ checks: [auth.authResult, database, ...providers, radioResult], checkedAt: new Date().toISOString() });
  } catch {
    return reply({ error: "No se pudo verificar el acceso o completar la consulta. Comprueba la conexión a Firebase." }, 503);
  }
}
