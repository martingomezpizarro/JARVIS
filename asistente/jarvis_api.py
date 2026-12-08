#!/usr/bin/env python3
"""
jarvis_api.py — puerta de entrada del asistente (Claude) a los datos de Jarvis.

Lee y escribe el MISMO documento de Firestore que usa la app
(jarvis/<uid de Martín>, campo `datos`), con el mismo formato:
    datos["martin:<clave>"] = { v: "<JSON en texto>", t: <milisegundos> }
La app compara `t` dato por dato: si lo de la nube es más nuevo, lo baja y se
recarga sola. Por eso cada escritura acá lleva t = ahora.

Credenciales (NUNCA en este archivo; el repo es público):
    JARVIS_EMAIL     usuario propio del asistente en Firebase Auth
    JARVIS_PASSWORD  su contraseña
    JARVIS_UID       uid de la cuenta de Google de Martín (el id del documento)

Uso:
    python3 jarvis_api.py resumen
    python3 jarvis_api.py claves
    python3 jarvis_api.py leer martin:eventos
    python3 jarvis_api.py evento-agregar "Turno dentista" 2026-12-10 --hora 15:00 --dur 60 --area Personal
    python3 jarvis_api.py evento-borrar evt-1733...
    python3 jarvis_api.py objetivo-agregar "Mandar propuesta a X" --area Laburo --prioridad urgente --dia Tuesday --hora 10:00
    python3 jarvis_api.py objetivo-borrar man-1733...

Antes de cada escritura guarda una copia de la clave en ./respaldos/.
Sólo usa la biblioteca estándar.
"""
import argparse
import datetime as dt
import json
import os
import pathlib
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

API_KEY = "AIzaSyCrCHiXmz0DRzBGXFmp2NPXE57v-JzfBd8"   # clave pública de la app web (no es secreta)
PROYECTO = "jarvis-6f7a8"
COLECCION = "jarvis"
RESPALDOS = pathlib.Path(__file__).with_name("respaldos")


# ------------------------------------------------------------------ HTTP
def _pedir(metodo, url, cuerpo=None, token=None):
    datos = json.dumps(cuerpo).encode() if cuerpo is not None else None
    req = urllib.request.Request(url, data=datos, method=metodo)
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        detalle = e.read().decode(errors="replace")[:500]
        sys.exit(f"Error {e.code} en {metodo} {url.split('?')[0]}: {detalle}")


def _env(nombre):
    v = os.environ.get(nombre, "").strip()
    if not v:
        sys.exit(f"Falta la variable {nombre}. Ver asistente/LEEME.md.")
    return v


def iniciar_sesion():
    r = _pedir("POST",
               "https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=" + API_KEY,
               {"email": _env("JARVIS_EMAIL"), "password": _env("JARVIS_PASSWORD"), "returnSecureToken": True})
    return r["idToken"]


def _url_doc():
    return (f"https://firestore.googleapis.com/v1/projects/{PROYECTO}/databases/(default)"
            f"/documents/{COLECCION}/{_env('JARVIS_UID')}")


# ----------------------------------------------------- formato Firestore
def _num(v):
    if "integerValue" in v:
        return int(v["integerValue"])
    if "doubleValue" in v:
        return float(v["doubleValue"])
    return 0


def decodificar_datos(doc):
    """doc de Firestore -> {clave: {"v": str|None, "t": int, "borrado": bool}}"""
    campos = doc.get("fields", {}).get("datos", {}).get("mapValue", {}).get("fields", {})
    out = {}
    for k, entrada in campos.items():
        f = entrada.get("mapValue", {}).get("fields", {})
        out[k] = {
            "v": f.get("v", {}).get("stringValue"),
            "t": _num(f.get("t", {})),
            "borrado": bool(f.get("borrado", {}).get("booleanValue", False)),
        }
    return out


def cuerpo_escritura(clave, valor, ahora_ms):
    """Arma el PATCH que toca SOLO datos.<clave> (más device/updatedAt)."""
    return {
        "fields": {
            "datos": {"mapValue": {"fields": {clave: {"mapValue": {"fields": {
                "v": {"stringValue": json.dumps(valor, ensure_ascii=False)},
                "t": {"integerValue": str(ahora_ms)},
            }}}}}},
            "device": {"stringValue": "asistente"},
            "updatedAt": {"integerValue": str(ahora_ms)},
        }
    }


def mascara(clave):
    # Las claves llevan ":" -> en un field path van entre comillas invertidas.
    return [f"datos.`{clave}`", "device", "updatedAt"]


# ------------------------------------------------------------- cliente
class Jarvis:
    def __init__(self):
        self.token = iniciar_sesion()
        self._datos = None

    def datos(self, refrescar=False):
        if self._datos is None or refrescar:
            self._datos = decodificar_datos(_pedir("GET", _url_doc(), token=self.token))
        return self._datos

    def leer(self, clave, defecto=None):
        e = self.datos().get(clave)
        if not e or e["borrado"] or e["v"] is None:
            return defecto
        return json.loads(e["v"])

    def escribir(self, clave, valor):
        actual = self.datos(refrescar=True).get(clave)   # leer justo antes, para pisar lo menos posible
        RESPALDOS.mkdir(exist_ok=True)
        sello = dt.datetime.now().strftime("%Y%m%d-%H%M%S")
        (RESPALDOS / f"{sello}_{clave.replace(':', '_')}.json").write_text(
            json.dumps(actual, ensure_ascii=False, indent=1), encoding="utf-8")
        ahora = int(time.time() * 1000)
        qs = "&".join("updateMask.fieldPaths=" + urllib.parse.quote(p) for p in mascara(clave))
        _pedir("PATCH", _url_doc() + "?" + qs, cuerpo_escritura(clave, valor, ahora), token=self.token)
        self._datos = None


# ------------------------------------------------------------ comandos
def cmd_resumen(j, a):
    hoy = dt.date.today().isoformat()
    eventos = [e for e in j.leer("martin:eventos", []) if e.get("fecha", "") >= hoy]
    eventos.sort(key=lambda e: (e.get("fecha", ""), e.get("hora") or ""))
    manuales = j.leer("martin:objetivos_manuales", [])
    print(f"Eventos desde hoy ({len(eventos)}):")
    for e in eventos[:20]:
        marca = "✓" if e.get("hecho") else "·"
        print(f"  {marca} {e.get('fecha')} {e.get('hora') or '--:--'}  {e.get('titulo')}  [{e.get('categoria', '')}]  id={e.get('id')}")
    print(f"\nObjetivos cargados a mano ({len(manuales)}):")
    for o in manuales:
        titulo = o.get("tarea") or o.get("titulo") or o.get("seccion") or "—"
        print(f"  · {titulo}  [{o.get('categoria', '')}/{o.get('prioridad', '')}]  {o.get('dia') or ''} {o.get('hora') or ''}  id={o.get('id')}")
    todos = j.leer("martin:todos_dia", {}).get(hoy, {})
    n = sum(len(v) for v in todos.values())
    print(f"\nTo-dos de hoy dentro de bloques: {n}")
    for bloque, items in todos.items():
        for t in items:
            print(f"  {'✓' if t.get('hecha') else '·'} {t.get('titulo') or t}  (bloque {bloque})")


def cmd_claves(j, a):
    for k, e in sorted(j.datos().items()):
        cuando = dt.datetime.fromtimestamp(e["t"] / 1000).strftime("%Y-%m-%d %H:%M") if e["t"] else "?"
        largo = len(e["v"] or "")
        print(f"{k:32} {cuando}  {largo:>7} car.{'  (borrado)' if e['borrado'] else ''}")


def cmd_leer(j, a):
    print(json.dumps(j.leer(a.clave), ensure_ascii=False, indent=1))


def cmd_evento_agregar(j, a):
    ev = j.leer("martin:eventos", [])
    nuevo = {"titulo": a.titulo, "fecha": a.fecha, "hora": a.hora, "duracion": a.dur,
             "categoria": a.area, "id": f"evt-{int(time.time() * 1000)}", "hecho": False}
    j.escribir("martin:eventos", ev + [nuevo])
    print("Agregado:", nuevo["id"])


def cmd_evento_borrar(j, a):
    ev = j.leer("martin:eventos", [])
    resto = [e for e in ev if e.get("id") != a.id]
    if len(resto) == len(ev):
        sys.exit("No encontré ese id.")
    j.escribir("martin:eventos", resto)
    print("Borrado:", a.id)


def cmd_objetivo_agregar(j, a):
    man = j.leer("martin:objetivos_manuales", [])
    nuevo = {"tarea": a.titulo, "categoria": a.area, "prioridad": a.prioridad,
             "dia": a.dia, "hora": a.hora, "duracion": a.dur,
             "id": f"man-{int(time.time() * 1000)}-asis", "manual": True}
    j.escribir("martin:objetivos_manuales", man + [nuevo])
    print("Agregado:", nuevo["id"])


def cmd_objetivo_borrar(j, a):
    man = j.leer("martin:objetivos_manuales", [])
    resto = [o for o in man if str(o.get("id")) != a.id]
    if len(resto) == len(man):
        sys.exit("No encontré ese id.")
    j.escribir("martin:objetivos_manuales", resto)
    print("Borrado:", a.id)


def main():
    p = argparse.ArgumentParser(description="Acceso del asistente a Jarvis")
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("resumen")
    sub.add_parser("claves")
    s = sub.add_parser("leer"); s.add_argument("clave")
    s = sub.add_parser("evento-agregar")
    s.add_argument("titulo"); s.add_argument("fecha", help="AAAA-MM-DD")
    s.add_argument("--hora"); s.add_argument("--dur", type=int); s.add_argument("--area", default="Personal")
    s = sub.add_parser("evento-borrar"); s.add_argument("id")
    s = sub.add_parser("objetivo-agregar")
    s.add_argument("titulo"); s.add_argument("--area", default="Personal")
    s.add_argument("--prioridad", choices=["semanal", "urgente"], default="semanal")
    s.add_argument("--dia", help="Monday..Sunday (en inglés, con mayúscula)"); s.add_argument("--hora"); s.add_argument("--dur", type=int)
    s = sub.add_parser("objetivo-borrar"); s.add_argument("id")
    a = p.parse_args()
    if getattr(a, "dia", None):
        a.dia = a.dia.capitalize()
    j = Jarvis()
    {"resumen": cmd_resumen, "claves": cmd_claves, "leer": cmd_leer,
     "evento-agregar": cmd_evento_agregar, "evento-borrar": cmd_evento_borrar,
     "objetivo-agregar": cmd_objetivo_agregar, "objetivo-borrar": cmd_objetivo_borrar}[a.cmd](j, a)


if __name__ == "__main__":
    main()
