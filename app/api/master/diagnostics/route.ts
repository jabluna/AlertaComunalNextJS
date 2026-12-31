import { NextRequest, NextResponse } from "next/server";
import { createHmac } from "node:crypto";
import { firebaseConfig } from "@/lib/firebase-config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type State = "ok" | "partial" | "error";
type Result = { id: string; state: State; detail: string; code: string; latencyMs: number; checkedAt: string };
const ONESIGNAL_APP_ID = "5800e2f3-8822-41fd-bcc9-b843b8bb8407";
const LIVEKIT_HOST = "https://alerta-comunal-nwzcgkse.livekit.cloud";
const RADIO_HOST = "https://radio.testigoselectorales.com.co";
const TIMEOUT = 8000;

function timedFetch(url: string, init: RequestInit = {}) {
  return fetch(url, { ...init, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(TIMEOUT) });
}
function reply(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store, private" } });
}
function emailKey(email: string) { return email.trim().toLowerCase().replace(/\./g, ","); }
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

// El token de Firebase se valida con Google. Solo se autorizan correos inscritos como maestros.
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
  if (!account?.email || account.disabled === true) return { status: 403 as const };
  const authResult = result("firebase-auth", authStart, "ok", "TOKEN_VALID", "Firebase Authentication validó la sesión actual.");
  const dbStart = Date.now();
  const email = String(account.email).trim();
  const key = emailKey(email);
  if (/[#$\[\]/]/.test(key)) return { status: 403 as const };
  const check = await timedFetch(firebaseUrl("maestro_emails/" + encodeURIComponent(key), token));
  let permitted = check.ok && await check.json() === true;
  // Compatibilidad con maestros anteriores al índice maestro_emails: consulta exacta, no descarga toda la colección.
  if (!permitted) {
    for (const candidate of Array.from(new Set([email, email.toLowerCase()]))) {
      const old = await timedFetch(firebaseUrl("maestro", token, { orderBy: JSON.stringify("email"), equalTo: JSON.stringify(candidate) }));
      if (old.ok) {
        const records = await old.json();
        if (records && Object.values(records).some(v => typeof v === "object" && v !== null && (v as { email?: string }).email?.trim().toLowerCase() === email.toLowerCase())) { permitted = true; break; }
      }
    }
  }
  if (!permitted) return { status: 403 as const };
  return { status: 200 as const, authResult, dbResult: result("firebase-db", dbStart, "ok", "READ_OK", "Realtime Database respondió y permitió verificar el registro maestro.") };
}

async function oneSignal(): Promise<Result> {
  const start = Date.now(), id = "onesignal";
  const secret = (process.env.ONESIGNAL_REST_API_KEY || process.env.ONESIGNAL_API_KEY || "").trim();
  try {
    const response = await timedFetch("https://api.onesignal.com/apps/" + ONESIGNAL_APP_ID, {
      headers: secret ? { Authorization: "Key " + secret } : {},
    });
    if (response.ok && secret) {
      const data = await response.json();
      return data?.id === ONESIGNAL_APP_ID
        ? result(id, start, "ok", "APP_READ_OK", "API autenticada: se confirmó la aplicación configurada. No se enviaron notificaciones.")
        : result(id, start, "partial", "UNEXPECTED_RESPONSE", "La API respondió, pero no confirmó el identificador de la aplicación.");
    }
    if (!secret && [200, 401, 403].includes(response.status)) return result(id, start, "partial", "KEY_NOT_CONFIGURED", "La API responde. Falta configurar la clave REST en el servidor web para comprobar autorización.");
    if ([401, 403].includes(response.status)) return result(id, start, "error", "HTTP_" + response.status, "OneSignal rechazó la clave o sus permisos. Revisa la configuración REST.");
    return result(id, start, "error", "HTTP_" + response.status, "La consulta de la aplicación no fue satisfactoria.");
  } catch (error) { return networkFailure(id, start, error); }
}

function roomListToken(key: string, secret: string) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = encode({ alg: "HS256", typ: "JWT" }) + "." + encode({ iss: key, sub: "master-diagnostics", nbf: now - 5, exp: now + 60, video: { roomList: true } });
  return unsigned + "." + createHmac("sha256", secret).update(unsigned).digest("base64url");
}
async function liveKit(): Promise<Result> {
  const start = Date.now(), id = "livekit";
  const key = (process.env.LIVEKIT_API_KEY || "").trim();
  const secret = (process.env.LIVEKIT_API_SECRET || "").trim();
  try {
    const response = await timedFetch(LIVEKIT_HOST + "/twirp/livekit.RoomService/ListRooms", {
      method: "POST", headers: { "Content-Type": "application/json", ...(key && secret ? { Authorization: "Bearer " + roomListToken(key, secret) } : {}) }, body: "{}",
    });
    if (response.ok && key && secret) {
      const data = await response.json();
      if (!Array.isArray(data.rooms) && Object.keys(data).length !== 0) return result(id, start, "partial", "UNEXPECTED_RESPONSE", "LiveKit respondió, pero no devolvió un listado reconocible.");
      return result(id, start, "ok", "ROOM_LIST_OK", "API autenticada de LiveKit responde. No se creó ninguna sala ni transmisión.");
    }
    if ((!key || !secret) && [200, 401, 403].includes(response.status)) return result(id, start, "partial", "KEY_NOT_CONFIGURED", "El servidor LiveKit responde. Faltan las credenciales en el entorno web para verificar acceso a salas.");
    if ([401, 403].includes(response.status)) return result(id, start, "error", "HTTP_" + response.status, "LiveKit rechazó las credenciales o el permiso de consulta de salas.");
    return result(id, start, "error", "HTTP_" + response.status, "El endpoint de salas no respondió satisfactoriamente.");
  } catch (error) { return networkFailure(id, start, error); }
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
    if (auth.status !== 200) return reply({ error: auth.status === 403 ? "No se pudo verificar tu autorización como maestro." : auth.status === 401 ? "Sesión inválida. Inicia sesión nuevamente." : "No se pudo validar la sesión con Firebase." }, auth.status);
    const services = await Promise.all([oneSignal(), liveKit(), radio()]);
    return reply({ checks: [auth.authResult, auth.dbResult, ...services], checkedAt: new Date().toISOString() });
  } catch {
    return reply({ error: "No se pudo verificar el acceso o completar la consulta. Comprueba la conexión a Firebase." }, 503);
  }
}
