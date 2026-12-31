# Centro de diagnóstico Master

Ruta: /master/dashboard → Centro de diagnóstico.

Acceso exclusivo del propietario: UID y correo de la sesión Firebase se validan en el servidor. Las Cloud Functions comprueban por separado la identidad contra la misma huella. No se usa el registro de Emails Maestros.

## Despliegue del backend compartido

Las funciones se encuentran en el repositorio alertacomunal, rama feat/android-mi-sirena-20261125, bajo functions/src/master-diagnostics.ts. Desde ese repositorio, compilar functions y desplegar únicamente:

```bash
npm --prefix functions run build
firebase deploy --project food-services-2a596 --only functions:diagnosticarServicios,functions:diagnosticarUsuarios
```

No es necesario volver a compilar las apps móviles. El backend reutiliza los secretos existentes ONESIGNAL_REST_API_KEY, LIVEKIT_API_KEY y LIVEKIT_API_SECRET. No ponerlos en Next.js ni en el navegador. Se requiere permiso IAM para leer estos secretos y enumerar RTDB/Auth con la cuenta de servicio. No se cambia ninguna regla.

OneSignal: lectura autenticada limitada a una notificación; no se devuelve el mensaje. LiveKit: consulta de salas sin crear transmisiones. Radio: handshake Engine.IO. Firebase: autenticación, lectura superficial RTDB y listado mínimo de logos en Storage.

Verificar usuario: búsqueda por correo exacto (incluye Auth aunque falte perfil), nombre/alias de perfil o código/nombre de nodo; revisa perfiles y allowedEmails por bloques de ocho nodos, hasta 15 filas por página. Devuelve presencia/estado de Auth, correo verificado, último acceso, permiso, perfil, claims y cantidad de IDs OneSignal con sufijos enmascarados. No confirma entrega push o suscripción activa del dispositivo. Se muestran incidencias sin modificar datos. Los resultados por nombre no incluyen cuentas Auth sin perfil, para ellas se usa el correo exacto. Si quedan nodos se ofrece continuar la búsqueda.

Las pruebas son solo lectura y no envían notificaciones ni inician grabaciones, salas o canales PTT.
