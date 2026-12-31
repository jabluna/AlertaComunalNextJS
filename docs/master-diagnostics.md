# Centro de diagnóstico Master

Ruta: /master/dashboard → Centro de diagnóstico.

Pruebas de solo lectura, bajo sesión Firebase validada en servidor, exclusiva del propietario autorizado por UID y correo. No realizan envíos de push, creación de salas, grabaciones ni ingreso a canales de radio.

Configuración opcional en el entorno **del servidor Next.js** (por ejemplo, .env.local no versionado para desarrollo o secretos de Firebase App Hosting):
- ONESIGNAL_REST_API_KEY: clave REST de la aplicación de OneSignal (también se acepta ONESIGNAL_API_KEY).
- LIVEKIT_API_KEY y LIVEKIT_API_SECRET: credenciales del proyecto LiveKit.

No usar NEXT_PUBLIC_ para estas variables. No copiar secretos de Functions al repositorio. Sin ellas se comprobará la respuesta HTTP de los endpoints y se indicará "Parcial / revisar"; esto no implica credenciales inválidas.

Firebase comprueba la sesión, lectura superficial de las claves de clients en Realtime Database y listado mínimo del prefijo logos en Storage. Si las reglas de Storage niegan el listado, la prueba queda parcial. Radio verifica Engine.IO v4 con una sesión temporal que no entra a ningún nodo. La comprobación no mide audio WebRTC ni entrega de notificaciones, egress o streaming real.

La autorización compara la huella SHA-256 del UID y correo devueltos por Firebase Authentication con la del propietario autorizado. No se consulta maestro ni maestro_emails. La huella no sustituye al token autenticado. No se publica el UID o correo en texto claro. La prueba RTDB es independiente: un error de lectura no impide comprobar los demás servicios.
