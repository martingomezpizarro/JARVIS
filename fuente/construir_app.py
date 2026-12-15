# -*- coding: utf-8 -*-
"""
Convierte dashboard-martin.html en una app web instalable (PWA).

Qué hace, en orden:
  1. Precompila el JSX con esbuild  → el celular ya no compila 393 KB en cada
     carga (era el motivo del arranque lento).
  2. Saca Babel del HTML             → 3 MB menos que bajar.
  3. Inyecta el manifest y registra el service worker → se puede "instalar".
  4. Escribe la carpeta `app/` lista para subir a cualquier hosting.

Uso:  python construir_app.py
"""
import io, os, re, shutil, subprocess, sys, hashlib, tempfile

AQUI = os.path.dirname(os.path.abspath(__file__))


def buscar_dashboard():
    """Encuentra dashboard-martin.html aunque este script viva en una subcarpeta.

    Busca en su propia carpeta y sube hasta tres niveles. Así podés dejar el
    script donde te quede cómodo sin tener que moverlo al lado del dashboard.
    """
    d = AQUI
    for _ in range(4):
        cand = os.path.join(d, "dashboard-martin.html")
        if os.path.exists(cand):
            return cand
        padre = os.path.dirname(d)
        if padre == d:
            break
        d = padre
    return os.path.join(AQUI, "dashboard-martin.html")   # para el mensaje de error


ENTRADA = buscar_dashboard()

def paso(n, t): print(f"\n[{n}] {t}")


def _sirve(carpeta):
    """¿Podemos crear la carpeta Y escribir adentro? Windows a veces deja crear
    la carpeta pero no escribir, así que se prueban las dos cosas."""
    try:
        os.makedirs(carpeta, exist_ok=True)
        prueba = os.path.join(carpeta, "_prueba.tmp")
        with io.open(prueba, "w", encoding="utf-8") as f:
            f.write("ok")
        os.remove(prueba)
        return True
    except Exception:
        return False


def elegir_salida():
    """Dónde dejar la app.

    En Windows, el Escritorio suele estar protegido por el antivirus
    ("Acceso controlado a carpetas") o sincronizado por OneDrive, y ahí Python
    no puede crear carpetas: sale WinError 5 / Acceso denegado. En vez de
    hacerte pelear con eso, probamos varios destinos y usamos el primero que
    funcione. Siempre te avisamos cuál quedó.
    """
    if len(sys.argv) > 1:                      # destino elegido a mano
        c = os.path.abspath(sys.argv[1])
        if _sirve(c):
            return c
        sys.exit("No puedo escribir en " + c)

    hogar = os.path.expanduser("~")
    base = os.path.dirname(ENTRADA)
    candidatos = [
        os.path.join(base, "app"),                        # al lado del dashboard
        os.path.join(AQUI, "app"),                        # al lado de este script
        os.path.join(hogar, "Desktop", "Jarvis_app"),     # Escritorio
        os.path.join(hogar, "Escritorio", "Jarvis_app"),  # Windows en español
        os.path.join(hogar, "Jarvis_app"),                # carpeta del usuario
        os.path.join(tempfile.gettempdir(), "Jarvis_app"),
    ]
    for c in candidatos:
        # No inventar carpetas: si el Escritorio no se llama así en este
        # Windows, ese candidato se saltea en vez de crear una carpeta fantasma.
        if not os.path.isdir(os.path.dirname(c)):
            continue
        if _sirve(c):
            return c

    print("\n" + "!" * 58)
    print("Windows me bloquea la escritura en todos los lugares que probé.")
    print("Casi siempre es el antivirus. Para destrabarlo:")
    print("  Inicio -> Seguridad de Windows -> Proteccion contra virus")
    print("  -> Administrar la proteccion contra ransomware")
    print("  -> Acceso controlado a carpetas: APAGALO (o permiti python.exe)")
    print("Otra opcion: pasame una carpeta a mano, por ejemplo:")
    print("  python construir_app.py C:\\Jarvis_app")
    print("!" * 58)
    sys.exit(1)


def main():
    if not os.path.exists(ENTRADA):
        sys.exit("No encuentro dashboard-martin.html.\n"
                 "Busque en " + AQUI + " y en sus carpetas de arriba.\n"
                 "Poné este script en la misma carpeta que el dashboard, o en una subcarpeta.")
    print("Dashboard encontrado en:\n   " + ENTRADA)
    SALIDA = elegir_salida()
    print("Voy a dejar la app en:\n   " + SALIDA)
    html = io.open(ENTRADA, encoding="utf-8").read()

    # ── 1. Extraer y precompilar el JSX ──────────────────────────────────
    paso(1, "Precompilando el JSX con esbuild...")
    m = re.search(r'<script type="text/babel"[^>]*>(.*?)</script>', html, re.S)
    if not m:
        sys.exit("No encontré el <script type=\"text/babel\">.")
    jsx = m.group(1)
    tmp_jsx = os.path.join(AQUI, "_app.jsx")
    tmp_js  = os.path.join(AQUI, "_app.js")
    io.open(tmp_jsx, "w", encoding="utf-8").write(jsx)

    esbuild = shutil.which("esbuild") or shutil.which("esbuild.cmd")
    if esbuild:
        cmd = [esbuild, tmp_jsx, "--outfile=" + tmp_js, "--loader:.jsx=jsx", "--target=es2018"]
    else:
        npx = shutil.which("npx") or shutil.which("npx.cmd")
        if not npx:
            sys.exit("Falta esbuild y npx. Instalá Node.js y después:  npm install -g esbuild")
        cmd = [npx, "--yes", "esbuild@0.21.5", tmp_jsx, "--outfile=" + tmp_js, "--loader:.jsx=jsx", "--target=es2018"]

    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        print(r.stdout); print(r.stderr)
        sys.exit("esbuild falló. Revisá el error de arriba.")
    js = io.open(tmp_js, encoding="utf-8").read()
    print(f"    JSX {len(jsx)//1024} KB  →  JS {len(js)//1024} KB (ya compilado)")

    # ── 2. Reemplazar el script y sacar Babel ────────────────────────────
    paso(2, "Sacando Babel del HTML...")
    html = html[:m.start()] + "<script>\n" + js + "\n</script>" + html[m.end():]
    html = re.sub(r'\s*<script src="https://unpkg\.com/@babel/standalone[^"]*"></script>', "", html)
    html = re.sub(r'\s*<!--[^>]*Babel[^>]*-->', "", html)

    # ── 3. Manifest + service worker + icono ─────────────────────────────
    paso(3, "Inyectando manifest y service worker...")
    if 'rel="manifest"' not in html:
        html = html.replace("</head>", '  <link rel="manifest" href="manifest.json" />\n'
                                       '  <link rel="apple-touch-icon" href="icono-192.png" />\n</head>')
    # OJO: antes se preguntaba si la palabra "serviceWorker" aparecia en el
    # HTML. Desde que el modulo de avisos usa navigator.serviceWorker, la
    # palabra siempre esta y el registro NUNCA se inyectaba: las instalaciones
    # nuevas quedaban sin service worker (sin modo offline y sin avisos en
    # Android). Ahora se busca el registro concreto.
    if 'register("sw.js")' not in html:
        html = html.replace("</body>", """  <script>
    if ("serviceWorker" in navigator) {
      window.addEventListener("load", function () {
        navigator.serviceWorker.register("sw.js").catch(function (e) {
          console.warn("[Jarvis] service worker no registrado:", e);
        });
      });
    }
  </script>
</body>""")

    io.open(os.path.join(SALIDA, "index.html"), "w", encoding="utf-8").write(html)

    io.open(os.path.join(SALIDA, "manifest.json"), "w", encoding="utf-8").write("""{
  "name": "Jarvis — Guerrero Dragón",
  "short_name": "Jarvis",
  "description": "Rutina, objetivos semanales y largo plazo",
  "start_url": "./index.html",
  "scope": "./",
  "display": "standalone",
  "orientation": "any",
  "background_color": "#0d0b07",
  "theme_color": "#0d0b07",
  "icons": [
    { "src": "icono-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any maskable" },
    { "src": "icono-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any maskable" }
  ]
}
""")

    # La versión del cache cambia con el contenido: así el celular se entera
    # solo de que hay una versión nueva y no queda pegado a la vieja.
    version = hashlib.sha1(html.encode("utf-8")).hexdigest()[:10]
    io.open(os.path.join(SALIDA, "sw.js"), "w", encoding="utf-8").write("""// Jarvis — service worker
// Estrategia: "la red primero, el cache como respaldo". Siempre intenta traer
// la versión más nueva; si no hay señal, sirve la copia guardada. Así la app
// abre sin internet y a la vez nunca queda congelada en una versión vieja.
const CACHE = "jarvis-%s";
const ESENCIALES = [
  "./", "./index.html", "./manifest.json",
  "https://cdn.tailwindcss.com",
  "https://unpkg.com/react@18/umd/react.production.min.js",
  "https://unpkg.com/react-dom@18/umd/react-dom.production.min.js",
  "https://unpkg.com/lucide@1.23.0/dist/umd/lucide.js",
  "https://www.gstatic.com/firebasejs/12.17.1/firebase-app-compat.js",
  "https://www.gstatic.com/firebasejs/12.17.1/firebase-auth-compat.js",
  "https://www.gstatic.com/firebasejs/12.17.1/firebase-firestore-compat.js"
];

// El trafico de la sincronizacion NO pasa por el cache: Firestore mantiene una
// conexion viva y guardarla rompe el tiempo real. Firebase ya trae su propio
// modo sin conexion, asi que no necesita ayuda de aca.
const SIN_CACHE = /(?:googleapis\.com|firebaseio\.com|firebaseapp\.com|google-analytics\.com|googletagmanager\.com)/;

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then((c) => Promise.allSettled(ESENCIALES.map((u) => c.add(u))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.protocol !== "http:" && url.protocol !== "https:") return;
  if (SIN_CACHE.test(url.hostname)) return;   // la sincronizacion va directo a la red

  e.respondWith(
    fetch(req)
      .then((res) => {
        // Solo se guardan respuestas sanas y completas.
        if (res && res.status === 200 && res.type !== "opaque") {
          const copia = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copia)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req).then((r) => {
        if (r) return r;
        // Devolver el index.html en lugar de un .js roto solo tiene sentido
        // cuando lo que se pedia era una pagina.
        if (req.mode === "navigate") return caches.match("./index.html");
        return Response.error();
      }))
  );
});

// ── Avisos con la app cerrada (los manda el cerebro, Cloudflare) ──────────
// El tag es el mismo que usa la app abierta: si el aviso llega por los dos
// caminos, el sistema muestra uno solo (y no vuelve a sonar).
self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; }
  catch (_) { d = { titulo: "Jarvis", cuerpo: e.data ? e.data.text() : "" }; }
  e.waitUntil(self.registration.showNotification(d.titulo || "Jarvis", {
    body: d.cuerpo || "",
    icon: "icono-192.png",
    badge: "icono-192.png",
    tag: d.tag || undefined,
    renotify: false,
    data: { url: d.url || "./index.html" }
  }));
});

// Tocar el aviso: si la app ya está abierta, la trae al frente; si no, la abre.
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const destino = new URL((e.notification.data && e.notification.data.url) || "./index.html", self.registration.scope).href;
  e.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then((ws) => {
      for (const w of ws) {
        if (w.url.indexOf(self.registration.scope) === 0 && "focus" in w) return w.focus();
      }
      return clients.openWindow(destino);
    })
  );
});
""" % version)

    # ── 4. Iconos ────────────────────────────────────────────────────────
    # ANTES: se dibujaba la letra "J" con DejaVuSerif-Bold.ttf. Esa fuente no
    # existe en Windows, el except caia en ImageFont.load_default() (bitmap de
    # 11 px) y el resultado era un cuadrado de 512 px con una "J" de 7 px: en
    # el celular parecia que la app no tenia icono.
    # AHORA: el icono es un ARCHIVO. Se busca logo-512.png (y logo-192.png si
    # esta) al lado del script o del dashboard, y se copia/redimensiona. Para
    # cambiar el icono alcanza con reemplazar ese archivo: no se vuelve a
    # dibujar nada, asi que no se puede volver a romper por una fuente que
    # falta.
    paso(4, "Copiando los iconos...")
    try:
        origen = buscar_logo()
        if origen:
            _png_desde(origen, SALIDA)
            print("    icono-192.png e icono-512.png hechos desde %s" % os.path.basename(origen))
        else:
            _png_fallback(SALIDA)
            print("    no encontre logo-512.png: use el icono de respaldo (anillo dorado).")
            print("    Para poner el tuyo: guarda logo-512.png junto a este script y volve a construir.")
    except Exception as e:
        print("    (no pude generar los PNG: %s)" % e)
        print("    La app igual funciona; el icono se ve generico hasta que pongas los PNG.")

    for tmp in (tmp_jsx, tmp_js):
        try: os.remove(tmp)
        except OSError: pass

    print("\n" + "=" * 58)
    print("LISTO.")
    print("")
    print("  Los archivos para subir a GitHub estan en:")
    print("")
    print("      " + SALIDA)
    print("")
    print("  (copia esa ruta y pegala en la barra del Explorador)")
    print("")
    for f in sorted(os.listdir(SALIDA)):
        print("   - %s (%d KB)" % (f, os.path.getsize(os.path.join(SALIDA, f)) // 1024))
    print("=" * 58)
    try:
        if os.name == "nt":
            os.startfile(SALIDA)       # te abre la carpeta sola
    except Exception:
        pass


def buscar_logo():
    """El PNG del icono. Se busca al lado del script y subiendo tres niveles,
    igual que el dashboard, asi da lo mismo donde este guardado el script."""
    d = AQUI
    for _ in range(4):
        for nombre in ("logo-512.png", "logo.png", "logo-192.png"):
            cand = os.path.join(d, nombre)
            if os.path.exists(cand):
                return cand
        padre = os.path.dirname(d)
        if padre == d:
            break
        d = padre
    return None


def _png_desde(origen, destino):
    """Copia el logo a icono-192/512.png. Si esta Pillow lo redimensiona bien;
    si no, copia el archivo tal cual (el navegador igual lo escala)."""
    try:
        from PIL import Image
    except Exception:
        for size in (192, 512):
            shutil.copyfile(origen, os.path.join(destino, "icono-%d.png" % size))
        return
    img = Image.open(origen).convert("RGBA")
    if img.width != img.height:                 # el icono tiene que ser cuadrado
        lado = min(img.width, img.height)
        izq = (img.width - lado) // 2
        arr = (img.height - lado) // 2
        img = img.crop((izq, arr, izq + lado, arr + lado))
    for size in (192, 512):
        img.resize((size, size), Image.LANCZOS).save(os.path.join(destino, "icono-%d.png" % size))
    # El SVG queda apuntando al PNG: sirve de referencia y no depende de fuentes.
    for size in (192, 512):
        io.open(os.path.join(destino, "icono-%d.svg" % size), "w", encoding="utf-8").write(
            '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" '
            'width="%d" height="%d" viewBox="0 0 512 512">'
            '<image href="icono-512.png" xlink:href="icono-512.png" width="512" height="512"/></svg>' % (size, size))


def _png_fallback(destino):
    """Icono de respaldo SIN texto: anillo dorado sobre fondo crema, dibujado
    con primitivas. No depende de ninguna fuente, asi que no puede salir vacio."""
    from PIL import Image, ImageDraw
    for size in (192, 512):
        k = size / 512.0
        img = Image.new("RGBA", (size, size), (250, 244, 229, 255))
        d = ImageDraw.Draw(img)
        d.ellipse([56 * k, 56 * k, 456 * k, 456 * k], outline=(200, 148, 42, 255), width=max(2, int(26 * k)))
        d.ellipse([146 * k, 146 * k, 366 * k, 366 * k], fill=(47, 122, 95, 255))
        d.ellipse([206 * k, 206 * k, 306 * k, 306 * k], fill=(250, 244, 229, 255))
        img.save(os.path.join(destino, "icono-%d.png" % size))
        io.open(os.path.join(destino, "icono-%d.svg" % size), "w", encoding="utf-8").write(
            '<svg xmlns="http://www.w3.org/2000/svg" width="%d" height="%d" viewBox="0 0 512 512">'
            '<rect width="512" height="512" fill="#FAF4E5"/>'
            '<circle cx="256" cy="256" r="200" fill="none" stroke="#C8942A" stroke-width="26"/>'
            '<circle cx="256" cy="256" r="110" fill="#2F7A5F"/>'
            '<circle cx="256" cy="256" r="50" fill="#FAF4E5"/></svg>' % (size, size))


if __name__ == "__main__":
    main()
