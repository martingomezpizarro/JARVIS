# Acceso del asistente a Jarvis

`jarvis_api.py` deja que Claude lea y modifique tus datos de Jarvis (eventos, objetivos, to-dos)
desde cualquier chat, incluso por voz en el auto. Escribe en el mismo documento de Firebase que usa
la app, con el mismo formato. Cuando cambia algo, la app lo baja sola y se recarga.

Usa un **usuario propio para el asistente**, separado de tu cuenta de Google. Lo podés deshabilitar
en un clic y el acceso se corta en el momento.

## Lo que tenés que hacer vos (unos 5 minutos, en la compu)

1. **Crear el usuario del asistente**
   Consola de Firebase → proyecto `jarvis-6f7a8` → Authentication → Sign-in method →
   habilitar **Email/Password**. Después, en la pestaña Users → *Add user*:
   - Email: `asistente@jarvis.local` (no necesita existir; es solo un nombre)
   - Contraseña: una larga, generada, que no uses en otro lado.

2. **Copiar tu uid**
   En esa misma lista de Users, buscá tu cuenta de Google y copiá la columna *User UID*.
   Es el id del documento donde viven tus datos (`jarvis/<tu uid>`).

3. **Darle permiso en las reglas** (Firestore Database → Rules)
   Sumá esta condición a la regla de `jarvis/{uid}`, sin borrar lo que ya tenés:

   ```
   match /jarvis/{uid} {
     allow read, write: if request.auth != null && (
       request.auth.uid == uid                              // lo que ya tenías
       || (request.auth.token.email == "asistente@jarvis.local"
           && uid == "PEGAR_TU_UID_ACÁ")                     // el asistente, solo tu documento
     );
   }
   ```
   Publicar. El asistente queda limitado a tu documento: no ve los de la familia.

4. **Pasarle las credenciales a Claude**
   Son tres datos: email, contraseña y uid. No van en este repo porque es público.
   Lo recomendado es guardarlos en un **repo privado chico** (por ejemplo `jarvis-claves`) con un
   archivo `.env` que tenga:
   ```
   JARVIS_EMAIL=asistente@jarvis.local
   JARVIS_PASSWORD=...
   JARVIS_UID=...
   ```
   Así cualquier chat nuevo lo puede leer sin que lo tengas que dictar.

## Cómo cortar el acceso

Authentication → Users → el usuario del asistente → *Disable account*. Cortado.

## Qué puede hacer hoy

| Comando | Qué hace |
|---|---|
| `resumen` | Eventos desde hoy, objetivos cargados a mano y to-dos del día |
| `claves` | Lista todos los datos guardados y cuándo cambió cada uno |
| `leer <clave>` | Muestra un dato completo (ej. `martin:eventos`) |
| `evento-agregar` / `evento-borrar` | Eventos con fecha propia |
| `objetivo-agregar` / `objetivo-borrar` | Objetivos semanales cargados a mano |

Antes de cada cambio guarda una copia en `asistente/respaldos/` (no se sube al repo).

**Ojo:** cada escritura reemplaza la lista entera de esa clave. Si justo en ese segundo estás
editando la misma lista en la app, gana la última. En la práctica no pasa, porque el asistente
lee justo antes de escribir.

---

# Plan: todo Jarvis en GitHub

Hoy el repo tiene solo la **app compilada del 8 de octubre**. El código fuente
(`Jarvis\dashboard-martin.html`, `construir_app.py` y compañía) sigue solo en la compu, y desde
octubre no se publica nada porque el token de `.github-token` está vencido.

Ahora el asistente **sí puede subir cambios al repo directamente**. Ya no hace falta
`ACTUALIZAR APP.bat` ni el token. El plan:

1. **Traer el fuente**: vincular este chat a la compu (desde la app de escritorio de Claude) o
   adjuntar los archivos de `Jarvis_CoWork\Jarvis\`. El asistente los sube a `fuente/`.
   Antes revisa que no haya datos personales escritos a mano.
2. **Compilar en GitHub**: una GitHub Action que, cada vez que cambia `fuente/`, compila con
   esbuild y publica la app en GitHub Pages. El celular se actualiza solo, como siempre.
3. **Desde ahí, GitHub es la copia principal**: el asistente edita `fuente/`, la Action publica y
   la compu deja de ser necesaria para trabajar en Jarvis.
