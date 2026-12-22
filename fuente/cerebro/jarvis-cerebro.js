// ═══════════════════════════════════════════════════════════════════════════
//  JARVIS — CEREBRO  (Cloudflare Worker, un solo archivo)
//  Fase 1: avisos con la app cerrada (Web Push)
//  Fase 2: hablarle a Jarvis (audio → Whisper → intérprete → Bandeja)
//  Fase 4: Jarvis habla primero (resumen mañana/noche, choques, "¿qué tengo hoy?")
// ───────────────────────────────────────────────────────────────────────────
//  Qué hace:
//   • Cada pocos minutos (Cron Trigger) recorre los aparatos que activaron los
//     avisos, lee las marcas de la campanita 🔔 (martin:notif) de cada cuenta y
//     manda una notificación push a los que les toca. Es la MISMA regla que usa
//     la app (momentoDe/tick): mismo día, misma anticipación, misma ventana de
//     30 minutos tarde, mismos textos y la misma etiqueta (tag), así que si la
//     app además está abierta, el aviso de la app y el push se REEMPLAZAN entre
//     sí en vez de duplicarse.
//   • Los avisos y el resumen de la mañana salen de la MISMA agenda que Mi día
//     (rutina + objetivos + Google Calendar), no de la foto de la campanita.
//   • Lee Google Calendar solo (cada hora, y al abrir la app) si el calendario está compartido
//     con la cuenta de servicio, y pasa los eventos y objetivos con hora al
//     calendario "Jarvis". Ver la sección GOOGLE CALENDAR PERMANENTE.
//   • De los datos de la agenda sólo escribe martin:gcal (la copia de Google).
//     Además lleva su libreta jarvis/{uid}/cerebro/estado y borra las
//     suscripciones vencidas en jarvis/{uid}/aparatos.
//
//  Rutas:
//   GET  /salud   → chequea que los secretos estén y que Firestore responda.
//   POST /voz     → {audio: base64 WAV} o {texto}. Transcribe con Whisper
//                   (Workers AI, binding "AI"), interpreta con reglas y deja
//                   la propuesta en jarvis/{uid}/bandeja para que el Señor
//                   la confirme. Nada se agenda solo.
//   POST /probar  → manda un push de prueba a los aparatos de QUIEN LLAMA.
//                   Se identifica con el token de login de Firebase; la lectura
//                   de sus aparatos se hace CON ESE TOKEN, así que las reglas de
//                   Firestore (lista de mails autorizados) deciden quién puede.
//
//  Secretos (Settings › Variables and Secrets, tipo "Secret"):
//   FIREBASE_SA    → el contenido COMPLETO del .json de la cuenta de servicio
//   VAPID_PUBLIC   → clave pública VAPID (base64url)
//   VAPID_PRIVATE  → clave privada VAPID (base64url)
//   VAPID_SUBJECT  → mailto:su-mail@gmail.com
// ═══════════════════════════════════════════════════════════════════════════

const PROYECTO = "jarvis-6f7a8";
const ZONA_DEF = "America/Argentina/Buenos_Aires";
const VENTANA_TARDE = 30;          // igual que la app: más de 30 min tarde ya no sirve
const FS = "https://firestore.googleapis.com/v1/projects/" + PROYECTO + "/databases/(default)/documents";
const VERSION = "claude-f4b-2026-12-22";

// ─── Entrada ───────────────────────────────────────────────────────────────
export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors() });
    try {
      // Conector de Claude (MCP). La llave va en la dirección (/mcp/<llave>)
      // o en el encabezado Authorization: Bearer <llave>.
      if (url.pathname === "/mcp" || url.pathname.indexOf("/mcp/") === 0) return await mcp(req, env, ctx, url);
      if (url.pathname === "/llaves" && req.method === "GET") return json(await listarLlaves(req, env));
      if (url.pathname === "/llave" && req.method === "POST") return json(await crearLlave(req, env, url));
      if (url.pathname === "/llave/revocar" && req.method === "POST") return json(await revocarLlave(req, env));
      if (url.pathname === "/salud") return json(await salud(env));
      if (url.pathname === "/probar" && req.method === "POST") return json(await probar(req, env));
      if (url.pathname === "/gcal/leer" && req.method === "POST") return json(await gcalLeer(req, env));
      if (url.pathname === "/voz" && req.method === "POST") return json(await voz(req, env));
      if (url.pathname === "/" || url.pathname === "") {
        return json({ jarvis: "cerebro", version: VERSION, rutas: ["/salud", "POST /probar", "POST /voz", "POST /gcal/leer", "POST /mcp/<llave>", "GET /llaves", "POST /llave", "POST /llave/revocar"] });
      }
      return json({ error: "ruta desconocida" }, 404);
    } catch (e) {
      return json({ error: String((e && e.message) || e) }, e && e.status ? e.status : 500);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(revisar(env).catch((e) => console.log("[cerebro] revisar falló:", e && e.message)));
  },
};

function cors() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version",
  };
}
function json(obj, status) {
  return new Response(JSON.stringify(obj, null, 2), {
    status: status || 200,
    headers: Object.assign({ "Content-Type": "application/json; charset=utf-8" }, cors()),
  });
}
function falla(msg, status) { const e = new Error(msg); e.status = status; return e; }

// ─── Revisión periódica (el "despertador") ────────────────────────────────
async function revisar(env, opciones) {
  const ahoraMs = (opciones && opciones.ahora) || Date.now();
  const tk = await tokenServicio(env);
  const aparatos = await todosLosAparatos(tk);            // { uid: [ {id, sub, zona} ] }
  const resumen = { cuentas: 0, enviados: 0, vencidos: 0, errores: 0 };
  const presupuesto = { google: 1 };                      // una cuenta por vuelta: Cloudflare limita los pedidos

  for (const uid of Object.keys(aparatos)) {
    resumen.cuentas++;
    const lista = aparatos[uid];
    const zona = (lista.find((a) => a.zona) || {}).zona || ZONA_DEF;
    const t = ahoraEn(zona, ahoraMs);
    const estado = await leerEstado(uid, tk);
    // Un problema con Google (o con una cuenta) no puede frenar los avisos.
    try {
      if (ahoraMs - (estado.gcalT || 0) >= GCAL_CADA_MS && presupuesto.google > 0) {
        presupuesto.google--;
        estado.gcalT = ahoraMs;
        await sincronizarGoogle(uid, tk, env, { estado, maxEscrituras: 10, conPush: true });
        await guardarEstado(uid, { gcalT: ahoraMs, mail: estado.mail || "" }, tk);
      }
    } catch (e) { console.log("[cerebro] Google Calendar:", e && e.message); }

    const plan = await planDelDia(uid, tk, env, estado, t, ahoraMs);
    const tocan = avisosQueTocan({ marcas: plan.marcas, anticipacion: plan.anticipacion }, t);
    const pend = tocan.concat(await resumenesQueTocan(plan.cfgResumen, t, () => diaDe(uid, tk, env, estado, ahoraMs)));
    if (!pend.length) continue;

    const enviados = estado.enviados || {};
    const nuevos = pend.filter((p) => !enviados[p.id]);
    if (!nuevos.length) continue;

    for (const p of nuevos) {
      if (p.armar) Object.assign(p, await p.armar());        // resúmenes: se arman recién al mandarlos
      for (const ap of lista) {
        if (ap.muerta) continue;
        const r = await enviarPush(ap.sub, { titulo: p.titulo, cuerpo: p.cuerpo, tag: p.tag, url: "./index.html" }, env, { ttl: 1800 });
        if (r.vencida) {
          resumen.vencidos++;
          await borrarAparato(uid, ap.id, tk).catch(() => {});
          ap.muerta = true;
        } else if (r.ok) resumen.enviados++;
        else resumen.errores++;
      }
      // Se anota aunque algún aparato haya fallado: reintentar cada 2 minutos
      // durante media hora sería peor (el que sí lo recibió, lo recibiría 15 veces).
      enviados[p.id] = ahoraMs;
    }
    // Poda: lo de más de 3 días ya no hace falta recordarlo.
    const lim = ahoraMs - 3 * 86400000;
    Object.keys(enviados).forEach((k) => { if (enviados[k] < lim) delete enviados[k]; });
    await guardarEstado(uid, { enviados, ultima: ahoraMs }, tk);
    aparatos[uid] = lista.filter((a) => !a.muerta);
  }
  console.log("[cerebro] revisión:", JSON.stringify(resumen));
  return resumen;
}

// La cuenta entera, armada como la app (con el corte del domingo si está pendiente).
async function estadoDeCuenta(uid, tk, env, estado, ahoraMs, extra) {
  const datos = await leerDatos(uid, tk, CLAVES_CUENTA.concat(["martin:corte_objetivos"], extra || []));
  const esDueno = (await mailDe(uid, env, estado)) === DUENO_MAIL;
  const corte = corteSemanalPendiente(datos, esDueno);
  const d = corte ? corte.datos : datos;
  return { E: armarEstado(d, { esDueno, ahora: ahoraArgentina(ahoraMs) }), datos: d };
}

// Las campanitas de HOY, puestas al día con Mi día: sin las de lo archivado,
// cumplido, borrado o tapado por otra cosa, y con el nombre y la hora de hoy.
// Rehacerlo exige leer toda la cuenta, así que se guarda en la libreta y sólo
// se rehace si la cuenta cambió (updateTime), cambió la hora o el día.
async function planDelDia(uid, tk, env, estado, t, ahoraMs) {
  const d = await fsFetch("/jarvis/" + uid + "?mask.fieldPaths=updatedAt", tk);
  const sello = [VERSION, d ? d.updateTime : "", t.fecha, Math.floor(t.min / 60)].join("|");
  if (estado.plan) { try { const p = JSON.parse(estado.plan); if (p.sello === sello) return p; } catch (_) {} }
  const { E, datos } = await estadoDeCuenta(uid, tk, env, estado, ahoraMs, ["martin:notif", "martin:jarvis_resumen"]);
  const plan = armarPlan(E, datos, t);
  plan.sello = sello;
  await guardarEstado(uid, { plan: JSON.stringify(plan) }, tk);
  return plan;
}
function armarPlan(E, datos, t) {
  const cfg = datos["martin:notif"] || {}, marcas = {};
  const ctx = { objetivos: E.objetivos, recurrentes: E.recurrentes, hoy: t.fecha, semKey: E.semKey };
  const recsHechas = new Set(E.objetivosVista.filter((o) => o.esRecurrente && o.completado).map((o) => "obj::" + o.id));
  const agenda = E.dia(t.fecha).agenda;
  Object.keys(cfg.marcas || {}).forEach((k) => {
    const m = cfg.marcas[k];
    if (!m || recsHechas.has(k) || !E.N.marcaViva(k, m, ctx)) return;
    const viva = E.N.marcaAlDia(k, m, agenda, t.dia);
    if (viva && momentoDe(viva, t, 0) != null) marcas[k] = viva;      // sólo las de hoy
  });
  return { marcas, anticipacion: cfg.anticipacion == null ? 10 : +cfg.anticipacion, cfgResumen: datos["martin:jarvis_resumen"] || {} };
}
async function diaDe(uid, tk, env, estado, ahoraMs) {
  const { E, datos } = await estadoDeCuenta(uid, tk, env, estado, ahoraMs);
  return (fecha) => itemsDe(E, datos, fecha);
}

// ─── La regla de los avisos: copia fiel de momentoDe()/tick() de la app ────
function aMin(h) { const p = String(h || "").split(":"); return (+p[0] || 0) * 60 + (+p[1] || 0); }

function ahoraEn(zona, ms) {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: zona, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", weekday: "long", hourCycle: "h23",
  });
  const p = {};
  f.formatToParts(new Date(ms)).forEach((x) => { p[x.type] = x.value; });
  return {
    fecha: p.year + "-" + p.month + "-" + p.day,
    dia: p.weekday,                       // "Monday"… igual que DIAS[].key de la app
    diaMes: +p.day,
    min: (+p.hour % 24) * 60 + (+p.minute),
  };
}

function momentoDe(m, t, antGral) {
  if (!m || !m.hora) return null;
  if (m.diaMes) {
    const [y, mm] = t.fecha.split("-").map(Number);
    if (t.diaMes !== Math.min(+m.diaMes, new Date(Date.UTC(y, mm, 0)).getUTCDate())) return null;   // el 31 en un mes de 30 es el último día
  }
  else if (m.fecha) { if (m.fecha !== t.fecha) return null; }
  else if (m.dia !== t.dia) return null;
  const ant = (m.ant === 0 || m.ant) ? +m.ant : antGral;
  return aMin(m.hora) - ant;
}

function avisosQueTocan(cfg, t) {
  const marcas = cfg.marcas || {};
  const antGral = cfg.anticipacion == null ? 10 : +cfg.anticipacion;
  const out = [];
  Object.keys(marcas).forEach((k) => {
    const m = marcas[k];
    const objetivo = momentoDe(m, t, antGral);
    if (objetivo == null) return;
    const atraso = t.min - objetivo;
    if (atraso < 0 || atraso > VENTANA_TARDE) return;
    const falta = aMin(m.hora) - t.min;
    const titulo = falta > 0 ? ("En " + falta + " min: " + m.titulo)
                 : falta === 0 ? ("Ahora: " + m.titulo)
                 : ("Ya empezó (" + m.hora + "): " + m.titulo);
    const id = k + "|" + t.fecha;
    out.push({ id, tag: "jarvis-" + id, titulo, cuerpo: m.hora + (m.area ? " · " + m.area : "") });
  });
  return out;
}


// ─── Fase 4: la agenda de un día y los resúmenes ──────────────────────────
// Fuente única: la agenda de Mi día (E.dia), con sus tres partes: la rutina de
// base, los objetivos semanales encima y Google Calendar. Antes salía de las
// campanitas y decía otra cosa que la app.
const RESUMEN_DEF = { activo: true, manana: "07:30", noche: "21:30" };

function itemsDe(E, datos, fecha) {
  const D = E.dia(fecha), hechos = datos["martin:bloques_hechos"] || {};
  const sem = E.N.weekKeyOf(E.N.fechaDeISO(fecha));
  const items = D.gcalTodoElDia.map((e) => ({ titulo: e.titulo, hora: null, tipo: "gcal", hecho: false }));
  D.agenda.forEach((b) => {
    const ev = b.tipo === "evento" && E.eventos.find((e) => e.id === b.eventoId);
    items.push({ titulo: b.titulo, hora: b.hora, tipo: b.tipo, hecho: !!(hechos[sem + "::" + D.dia + "::" + b.id] || (ev && ev.hecho)) });
  });
  D.sinHora.forEach((o) => items.push({ titulo: o.tarea || o.subseccion || o.seccion, hora: null, tipo: "objetivo", hecho: !!o.completado }));
  return { items, choques: D.choques.filter(E.N.cruceReal) };
}

// Un renglón por actividad, en el orden del día. Lo que no entra se cuenta.
function listaDelDia(items) {
  const L = []; let largo = 0;
  for (const x of items) {
    const r = (x.hora ? x.hora + " " : "• ") + (x.titulo.length > 60 ? x.titulo.slice(0, 58) + "…" : x.titulo);
    if (L.length >= 18 || largo + r.length > 900) break;
    L.push(r); largo += r.length;
  }
  if (L.length < items.length) L.push("y " + (items.length - L.length) + " más");
  return L.join("\n");
}

function listaCorta(items, max) {
  const n = max || 4;
  const t = items.slice(0, n).map((x) => (x.hora ? x.hora + " " : "") + x.titulo).join(" · ");
  return items.length > n ? t + " · y " + (items.length - n) + " más" : t;
}

function textoChoques(ch) {
  if (!ch.length) return "";
  const { a, b } = ch[0];
  return "\n⚠️ Se pisan " + a.titulo + " (" + a.hora + ") y " + b.titulo + " (" + b.hora + ")" + (ch.length > 1 ? " y " + (ch.length - 1) + " cruce" + (ch.length > 2 ? "s" : "") + " más" : "") + ".";
}

// `cargar` arma la cuenta entera: sólo se llama si toca mandar un resumen.
async function resumenesQueTocan(cfgCuenta, t, cargar) {
  const cfg = Object.assign({}, RESUMEN_DEF, cfgCuenta || {});
  if (cfg.activo === false) return [];
  const out = [];
  for (const [tipo, hora] of [["manana", cfg.manana], ["noche", cfg.noche]]) {
    if (!hora) continue;
    const atraso = t.min - aMin(hora);
    if (atraso < 0 || atraso > VENTANA_TARDE) continue;
    const id = "resumen-" + tipo + "|" + t.fecha;
    out.push({ id, tag: "jarvis-" + id, armar: async () => {
      const dia = await cargar(), hoy = dia(t.fecha);
      if (tipo === "manana") {
        return { titulo: "Buen día, Señor ☀️",
          cuerpo: (hoy.items.length ? listaDelDia(hoy.items) : "Hoy no tiene nada agendado.") + textoChoques(hoy.choques) };
      }
      const falta = hoy.items.filter((x) => !x.hecho && (x.tipo === "evento" || x.tipo === "objetivo"));
      const man = dia(fechaMas(t.fecha, 1));
      return { titulo: "Repaso de la noche 🌙",
        cuerpo: (falta.length ? "Quedó sin tachar: " + listaCorta(falta, 3) + "." : "Hoy no quedó nada pendiente.") +
          (man.items.length ? "\nMañana:\n" + listaDelDia(man.items) : "\nMañana tiene el día libre.") + textoChoques(man.choques) };
    } });
  }
  return out;
}

// Respuesta hablada a "¿qué tengo hoy / mañana / el jueves?"
function respuestaAgenda(items, cuando, ch) {
  const Cuando = cuando.charAt(0).toUpperCase() + cuando.slice(1);
  if (!items.length) return Cuando + " tiene el día libre, Señor.";
  const partes = items.slice(0, 6).map((x) => (x.hora ? "a las " + x.hora + ", " : "") + x.titulo);
  let txt = Cuando + " tiene " + (items.length === 1 ? "una cosa" : items.length + " cosas") + ", Señor: " + partes.join("; ") +
    (items.length > 6 ? "; y " + (items.length - 6) + " más" : "") + ".";
  if (ch && ch.length) txt += " Ojo: " + ch[0].a.titulo + " y " + ch[0].b.titulo + " se pisan.";
  return txt;
}

async function leerDatos(uid, tk, claves) {
  const mask = claves.map((k) => "mask.fieldPaths=" + encodeURIComponent("datos.`" + k + "`")).join("&");
  const d = await fsFetch("/jarvis/" + uid + "?" + mask, tk);
  const out = {};
  if (!d || !d.fields) return out;
  const datos = desdeFS({ mapValue: { fields: d.fields } }).datos || {};
  claves.forEach((k) => {
    const e = datos[k];
    if (!e || e.borrado || typeof e.v !== "string") return;
    try { out[k] = JSON.parse(e.v); } catch (_) {}
  });
  return out;
}

// ─── /salud y /probar ──────────────────────────────────────────────────────
async function salud(env) {
  const faltan = ["FIREBASE_SA", "VAPID_PUBLIC", "VAPID_PRIVATE", "VAPID_SUBJECT"].filter((k) => !env[k]);
  if (faltan.length) return { ok: false, version: VERSION, problema: "Faltan secretos: " + faltan.join(", ") };
  let sa;
  try { sa = JSON.parse(env.FIREBASE_SA); } catch (_) {
    return { ok: false, version: VERSION, problema: "FIREBASE_SA no es un JSON válido: hay que pegar el contenido COMPLETO del archivo .json" };
  }
  if (sa.project_id !== PROYECTO) return { ok: false, version: VERSION, problema: "La credencial es del proyecto '" + sa.project_id + "', se esperaba " + PROYECTO };
  try { await vapidLlaves(env); } catch (e) { return { ok: false, version: VERSION, problema: "Claves VAPID inválidas: " + e.message }; }
  try {
    const tk = await tokenServicio(env);
    const ap = await todosLosAparatos(tk);
    const n = Object.values(ap).reduce((s, l) => s + l.length, 0);
    return { ok: true, version: VERSION, oido: !!env.AI, cuentasConAvisos: Object.keys(ap).length, aparatos: n };
  } catch (e) {
    return { ok: false, version: VERSION, problema: "Firestore no respondió: " + e.message };
  }
}

async function probar(req, env) {
  const h = req.headers.get("Authorization") || "";
  const idToken = h.replace(/^Bearer\s+/i, "");
  if (!idToken) throw falla("Falta el token de login", 401);
  let uid;
  try { uid = JSON.parse(texto(b64urlDec(idToken.split(".")[1]))).user_id; } catch (_) { throw falla("Token ilegible", 401); }
  if (!uid) throw falla("Token sin usuario", 401);
  // Se lee con el token DEL USUARIO: si no es quien dice ser, o no está en la
  // lista de autorizados, Firestore lo rechaza. El cerebro no decide permisos.
  const r = await fetch(FS + "/jarvis/" + uid + "/aparatos?pageSize=50", { headers: { Authorization: "Bearer " + idToken } });
  if (r.status === 401 || r.status === 403) throw falla("Firestore no autorizó esta cuenta", 403);
  if (!r.ok) throw falla("Firestore respondió " + r.status, 502);
  const docs = ((await r.json()).documents) || [];
  if (!docs.length) return { ok: false, enviados: 0, problema: "Esta cuenta no tiene aparatos con avisos activados" };
  let enviados = 0; const fallas = [];
  for (const d of docs) {
    const ap = docAAparato(d);
    if (!ap) continue;
    const res = await enviarPush(ap.sub, {
      titulo: "Jarvis, a sus órdenes",
      cuerpo: "Prueba de aviso con la app cerrada. Si lee esto, el canal funciona.",
      tag: "jarvis-prueba-push", url: "./index.html",
    }, env, { ttl: 600 });
    if (res.ok) enviados++; else fallas.push({ aparato: ap.id, status: res.status, detalle: res.detalle });
  }
  return { ok: enviados > 0, enviados, fallas };
}


// ─── /voz: el oído de Jarvis ───────────────────────────────────────────────
// Quién llama se comprueba leyendo SU documento con SU token: si Firestore lo
// deja, es él. La propuesta se guarda también con su token (regla "bandeja").
async function usuario(req) {
  const idToken = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!idToken) throw falla("Falta el token de login", 401);
  let uid;
  try { uid = JSON.parse(texto(b64urlDec(idToken.split(".")[1]))).user_id; } catch (_) { throw falla("Token ilegible", 401); }
  if (!uid) throw falla("Token sin usuario", 401);
  const r = await fetch(FS + "/jarvis/" + uid + "?mask.fieldPaths=updatedAt", { headers: { Authorization: "Bearer " + idToken } });
  if (r.status === 401 || r.status === 403) throw falla("Firestore no autorizó esta cuenta", 403);
  return { uid, idToken };
}

async function voz(req, env) {
  const u = await usuario(req);
  let body;
  try { body = await req.json(); } catch (_) { throw falla("Pedido ilegible", 400); }
  let dicho = String(body.texto || "").trim();
  if (!dicho) {
    if (!env.AI) throw falla("El cerebro no tiene el oído conectado (falta el binding AI de Workers AI)", 500);
    if (!body.audio || body.audio.length < 1000) throw falla("No llegó audio", 400);
    if (body.audio.length > 4000000) throw falla("El audio es demasiado largo (máximo ~60 segundos)", 413);
    const r = await env.AI.run("@cf/openai/whisper-large-v3-turbo", {
      audio: body.audio, language: "es", vad_filter: true,
      initial_prompt: "Jarvis, recordame mañana a las 15:30 llamar a Pérez. Agendá el jueves turno médico.",
    });
    dicho = String((r && r.text) || "").trim();
  }
  if (!dicho) return { ok: false, respuesta: "No le entendí, Señor. ¿Me lo repite?" };

  const p = interpretar(dicho, ahoraEn(body.zona || ZONA_DEF, Date.now()));
  if (p.tipo === "consulta") {
    let respuesta = p.respuesta;
    try {
      const { E, datos } = await estadoDeCuenta(u.uid, u.idToken, env, { mail: mailDelToken(u.idToken) }, Date.now());
      const D = itemsDe(E, datos, p.fecha);
      respuesta = respuestaAgenda(D.items, p.cuando, D.choques);
    } catch (_) { respuesta = "No pude leer su agenda en este momento, Señor."; }
    return { ok: true, texto: dicho, propuesta: { tipo: "consulta", fecha: p.fecha }, respuesta, guardado: false };
  }
  if (p.tipo === "app") return { ok: true, texto: dicho, propuesta: { tipo: "app", alternativa: p.alternativa || null }, respuesta: "", guardado: false };
  if (p.tipo !== "evento") return { ok: true, texto: dicho, propuesta: p, respuesta: p.respuesta, guardado: false };

  const id = "voz-" + Date.now();
  const doc = {
    origen: "voz", estado: "pendiente", creado: Date.now(), texto: dicho, respuesta: p.respuesta,
    propuesta: { tipo: "evento", titulo: p.titulo, fecha: p.fecha, hora: p.hora, aviso: p.aviso, sinFecha: p.sinFecha },
  };
  const w = await fetch(FS + "/jarvis/" + u.uid + "/bandeja?documentId=" + id, {
    method: "POST",
    headers: { Authorization: "Bearer " + u.idToken, "Content-Type": "application/json" },
    body: JSON.stringify({ fields: aFS(doc).mapValue.fields }),
  });
  return { ok: true, id, texto: dicho, propuesta: doc.propuesta, respuesta: p.respuesta, guardado: w.ok };
}

// ─── Intérprete de órdenes habladas (reglas, sin IA) ─────────────────────────
// Recibe lo que transcribió Whisper y la hora local ("t" de ahoraEn) y arma una
// PROPUESTA: título, fecha, hora. No decide nada solo: la propuesta va a la
// Bandeja y el Señor la confirma. Cubre la forma rioplatense de dictar:
// "recordame mañana a las 3 llamar a Pérez", "el jueves a las 15:30 turno
// médico", "anotá comprar yerba", "en 20 minutos sacar la ropa".

const DIAS_ES = ["domingo", "lunes", "martes", "miercoles", "jueves", "viernes", "sabado"];
const DIAS_EN = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const NUM = {
  un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10,
  once: 11, doce: 12, trece: 13, catorce: 14, quince: 15, dieciseis: 16, diecisiete: 17, dieciocho: 18,
  diecinueve: 19, veinte: 20, veinticinco: 25, treinta: 30, cuarenta: 40, cincuenta: 50,
};
const N_RE = "(\\d{1,2}|" + Object.keys(NUM).sort((a, b) => b.length - a.length).join("|") + ")";
const numDe = (s) => (/^\d+$/.test(s) ? +s : NUM[s]);

function sinTildes(s) { return s.normalize("NFD").replace(/[\u0300-\u036f]/g, ""); }
function pad(n) { return ("0" + n).slice(-2); }
function hhmm(min) { return pad(Math.floor(min / 60)) + ":" + pad(min % 60); }
function fechaMas(fecha, dias) {
  const [y, m, d] = fecha.split("-").map(Number);
  const x = new Date(Date.UTC(y, m - 1, d + dias));
  return x.getUTCFullYear() + "-" + pad(x.getUTCMonth() + 1) + "-" + pad(x.getUTCDate());
}
function diaSemana(fecha) {
  const [y, m, d] = fecha.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function interpretar(textoOriginal, t, sinApp) {
  const original = String(textoOriginal || "").trim();
  // Se trabaja sobre una versión en minúsculas y sin tildes, pero se guarda
  // la posición de cada recorte para sacar las mismas palabras del original.
  let s = " " + sinTildes(original.toLowerCase()).replace(/[¿?¡!.,;]+/g, " ").replace(/\s+/g, " ") + " ";
  let orig = " " + original.replace(/[¿?¡!.,;]+/g, " ").replace(/\s+/g, " ") + " ";
  const quitar = (re) => {
    const m = s.match(re);
    if (!m) return null;
    const i = m.index, L = m[0].length;
    s = s.slice(0, i) + " " + s.slice(i + L);
    orig = orig.slice(0, i) + " " + orig.slice(i + L);
    return m;
  };

  // ¿Es una pregunta sobre la agenda? Por ahora no se responde acá.
  // Objetivos semanales e "I have a dream": los resuelve la APP, que tiene la
  // lista completa (acá no está). El cerebro sólo transcribe y se la pasa.
  if (!sinApp && (/\b(objetivos?|i have a dream|largo plazo|suenos|sueno|hitos?)\b/.test(s) ||
      /^\s*(jarvis\s+)?(borr|elimin|saca|saque|quita|cancel|cambi|move|mova|pasa|renombr|reprogram|posterg|edit|corre)\w*\b/.test(s) ||
      /^\s*(jarvis\s+)?(ya (?!mismo\b)\w+|termine|complete|cumpli|tacha(me|lo)?|marca(me|lo)? (como )?(hech|cumplid))/.test(s) ||
      /^\s*(jarvis\s+)?como (voy|vengo) con\b/.test(s))) {
    // Si la app no encuentra a qué se refiere, usa esta otra lectura (un evento nuevo).
    return { tipo: "app", texto: original, respuesta: "", alternativa: interpretar(textoOriginal, t, true) };
  }

  const esPregunta = /^\s*(jarvis\s+)?(que|cual|cuales|cuando|como|tengo algo|hay algo|decime|contame|leeme)\b.*\b(tengo|hay|agenda|hoy|manana|toca|viene|dia|semana)\b/.test(s)
    || /^\s*(jarvis\s+)?(mi agenda|agenda de)\b/.test(s);
  if (esPregunta && !/^\s*(jarvis\s+)?(anota|agenda(me)?\s|recorda|recordame|acordame|agrega|pone)/.test(s)) {
    let f = t.fecha, cuando = "hoy";
    const dm = s.match(/\b(domingo|lunes|martes|miercoles|jueves|viernes|sabado)\b/);
    if (/pasado manana/.test(s)) { f = fechaMas(t.fecha, 2); cuando = "pasado mañana"; }
    else if (/\bmanana\b/.test(s) && !/\b(la|esta) manana\b/.test(s)) { f = fechaMas(t.fecha, 1); cuando = "mañana"; }
    else if (dm) {
      let d = (DIAS_ES.indexOf(dm[1]) - diaSemana(t.fecha) + 7) % 7;
      if (d === 0) d = 0;
      f = fechaMas(t.fecha, d);
      cuando = d === 0 ? "hoy" : "el " + ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"][DIAS_ES.indexOf(dm[1])];
    }
    return { tipo: "consulta", texto: original, fecha: f, cuando, respuesta: "" };
  }

  // Muletillas y el pedido en sí ("Jarvis, recordame que…").
  quitar(/^\s*(che\s+|hola\s+|ok\s+|oye\s+)?jarvis\s+/);
  quitar(/\s(por favor|porfa)\s/);
  quitar(/^\s*(recordame|recuerdame|acordate|acordame|anota(me)?|agenda(me)?|agrega(me)?|pone(me)?|apunta(me)?|avisame|necesito|quiero)(\s+(que|de|para))?\s/);
  quitar(/^\s*(tengo que|hay que|tengo)\s/);

  // ── HORA ───────────────────────────────────────────────────────────────
  let hora = null, fecha = null, dHoraFecha = 0;

  let m = quitar(new RegExp("\\s(?:en|dentro de)\\s+(media hora|un cuarto de hora|" + N_RE + "\\s+(minutos?|min|horas?|hs))\\s"));
  if (m) {
    let mins;
    if (m[1] === "media hora") mins = 30;
    else if (m[1] === "un cuarto de hora") mins = 15;
    else mins = numDe(m[2]) * (/^h/.test(m[3]) ? 60 : 1);
    const total = t.min + mins;
    hora = hhmm(total % 1440);
    dHoraFecha = Math.floor(total / 1440);
  }
  if (!hora) {
    m = quitar(/\s(?:al|a la)\s+(mediodia|medianoche)\s/);
    if (m) hora = m[1] === "mediodia" ? "12:00" : "00:00";
  }
  if (!hora) {
    // "a las 15", "a las 15:30", "a las 3 y media", "a las 9 de la mañana",
    // "a las 7 menos cuarto", "15 hs", "a la 1"
    m = quitar(new RegExp(
      "\\s(?:a\\s+las?|tipo|para\\s+las?|desde\\s+las?)\\s+" + N_RE + "(?:[:.](\\d{2}))?" +
      "(?:\\s+(y media|y cuarto|menos cuarto|y " + N_RE + "))?" +
      "(?:\\s*(?:hs|horas|h))?" +
      "(?:\\s+(de la manana|de la tarde|de la noche|de la madrugada|am|pm|a m|p m))?\\s"));
    if (!m) m = quitar(new RegExp("\\s" + N_RE + "(?:[:.](\\d{2}))?\\s*(?:hs|horas)(?:\\s+(y media|y cuarto|menos cuarto))?(?:\\s+(de la manana|de la tarde|de la noche))?\\s"));
    if (m) {
      let h = numDe(m[1]);
      let mi = m[2] ? +m[2] : 0;
      const extra = m[3] || "";
      const franja = m[5] || m[4] && /de la|am|pm/.test(m[4]) && m[4] || "";
      if (/y media/.test(extra)) mi = 30;
      else if (/y cuarto/.test(extra)) mi = 15;
      else if (/menos cuarto/.test(extra)) { h -= 1; mi = 45; }
      else if (/^y /.test(extra)) mi = numDe(m[4]) || 0;
      if (/tarde|noche|pm|p m/.test(franja) && h < 12) h += 12;
      else if (/manana|madrugada|am|a m/.test(franja)) { if (h === 12) h = 0; }
      else if (!franja && h >= 1 && h <= 7) h += 12;       // "a las 3" = 15:00
      if (h >= 0 && h < 24 && mi < 60) hora = pad(h) + ":" + pad(mi);
    }
  }
  // "a la mañana / a la tarde / a la noche" sin hora: se deja sin hora
  // (es una franja, no un horario), pero se saca del título.
  quitar(/\s(?:a|por|de)\s+la\s+(manana|tarde|noche)\s/);

  // ── FECHA ──────────────────────────────────────────────────────────────
  if (quitar(/\spasado manana\s/)) fecha = fechaMas(t.fecha, 2);
  else if (quitar(/\s(hoy|esta noche|esta tarde)\s/)) fecha = t.fecha;
  else if (quitar(/\smanana\s/)) fecha = fechaMas(t.fecha, 1);
  if (!fecha) {
    m = quitar(new RegExp("\\s(?:en|dentro de)\\s+" + N_RE + "\\s+dias\\s"));
    if (m) fecha = fechaMas(t.fecha, numDe(m[1]));
  }
  if (!fecha) {
    m = quitar(/\s(?:el\s+|este\s+|el proximo\s+|el otro\s+|proximo\s+)?(domingo|lunes|martes|miercoles|jueves|viernes|sabado)(?:\s+(\d{1,2}))?(?:\s+que viene)?\s/);
    if (m) {
      const objetivo = DIAS_ES.indexOf(m[1]);
      const hoyDs = diaSemana(t.fecha);
      let delta = (objetivo - hoyDs + 7) % 7;
      if (delta === 0 && !/\seste\s/.test(m[0])) delta = 7;   // "el lunes" dicho un lunes = el que viene
      fecha = fechaMas(t.fecha, delta);
    }
  }
  if (!fecha) {
    // "el 15", "el día 15", "el 15 de octubre", "15/10". Un número suelto sin
    // "el" ni mes NO es fecha ("comprar 2 kilos"): no se toca.
    m = quitar(new RegExp("\\s(?:el\\s+(?:dia\\s+)?|dia\\s+)?(\\d{1,2})\\s+de\\s+(" + MESES.join("|") + ")\\s"))
      || quitar(/\s(?:el\s+(?:dia\s+)?)?(\d{1,2})[/-](\d{1,2})\s/)
      || quitar(/\s(?:el\s+(?:dia\s+)?|dia\s+)(\d{1,2})\s/);
    if (m) {
      const d = +m[1];
      const mesTxt = m[2] && isNaN(+m[2]) ? MESES.indexOf(m[2]) + 1 : (m[2] ? +m[2] : null);
      let [y, mm, dd] = t.fecha.split("-").map(Number);
      let mes = mesTxt;
      if (!mes) { mes = mm; if (d < dd) mes += 1; }
      else if (mes < mm || (mes === mm && d < dd)) y += 1;
      if (mes > 12) { mes = 1; y += 1; }
      if (d >= 1 && d <= 31 && mes >= 1 && mes <= 12) fecha = y + "-" + pad(mes) + "-" + pad(d);
    }
  }
  if (!fecha && /\s(la semana que viene|la proxima semana)\s/.test(s)) {
    quitar(/\s(la semana que viene|la proxima semana)\s/);
    fecha = fechaMas(t.fecha, 7);
  }

  let sinFecha = false;
  if (!fecha) { fecha = fechaMas(t.fecha, dHoraFecha); sinFecha = !hora; }
  else if (dHoraFecha) fecha = fechaMas(fecha, dHoraFecha);

  // Si dijo una hora que hoy ya pasó y no dijo día, es para mañana.
  if (hora && fecha === t.fecha && !dHoraFecha) {
    const [hh, mi] = hora.split(":").map(Number);
    if (hh * 60 + mi < t.min - 5 && !/\shoy\s/.test(" " + sinTildes(original.toLowerCase()) + " ")) fecha = fechaMas(fecha, 1);
  }

  // ── TÍTULO ─────────────────────────────────────────────────────────────
  let titulo = orig.replace(/\s+/g, " ").trim()
    .replace(/^(que|de|para|el|la|a)\s+/i, "")
    .replace(/\s+(que|de|para|a|y|el|la)$/i, "")
    .trim();
  if (!titulo) titulo = original;
  titulo = titulo.charAt(0).toUpperCase() + titulo.slice(1);

  const ds = diaSemana(fecha);
  const nombreDia = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"][ds];
  const cuando = fecha === t.fecha ? "hoy" : fecha === fechaMas(t.fecha, 1) ? "mañana" : "el " + nombreDia + " " + (+fecha.slice(8));
  const respuesta = "Entendido, Señor. " + titulo + ", " + (sinFecha ? "para hoy, sin horario" : cuando + (hora ? " a las " + hora : "")) +
    (hora ? ". Le aviso antes." : ".") + " ¿Lo confirmo?";

  return { tipo: "evento", texto: original, titulo, fecha, hora, dia: DIAS_EN[ds], sinFecha, aviso: !!hora, respuesta };
}

// ─── Firestore (REST) ──────────────────────────────────────────────────────
const ALCANCE_FS = "https://www.googleapis.com/auth/datastore";
const _toks = {};
async function tokenServicio(env, alcance) {
  alcance = alcance || ALCANCE_FS;
  const _tok = _toks[alcance];
  if (_tok && _tok.exp > Date.now() + 60000) return _tok.t;
  const sa = JSON.parse(env.FIREBASE_SA);
  const ahora = Math.floor(Date.now() / 1000);
  const sinFirma = b64urlTxt(JSON.stringify({ alg: "RS256", typ: "JWT" })) + "." + b64urlTxt(JSON.stringify({
    iss: sa.client_email, scope: alcance,
    aud: "https://oauth2.googleapis.com/token", iat: ahora, exp: ahora + 3600,
  }));
  const llave = await crypto.subtle.importKey("pkcs8", pemABytes(sa.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const firma = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", llave, bytes(sinFirma));
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=" + sinFirma + "." + b64url(firma),
  });
  const crudo = await r.text();
  let j = {};
  try { j = JSON.parse(crudo); } catch (_) { throw new Error("Google respondió algo raro (" + r.status + "): " + crudo.slice(0, 120)); }
  if (!j.access_token) throw new Error("Google no dio acceso: " + (j.error_description || j.error || r.status));
  _toks[alcance] = { t: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return j.access_token;
}

async function fsFetch(ruta, tk, init) {
  const r = await fetch(ruta.indexOf("http") === 0 ? ruta : FS + ruta, Object.assign({}, init || {}, {
    headers: Object.assign({ Authorization: "Bearer " + tk, "Content-Type": "application/json" }, (init && init.headers) || {}),
  }));
  if (r.status === 404) return null;
  if (!r.ok) throw new Error("Firestore " + r.status + ": " + (await r.text()).slice(0, 200));
  return r.status === 204 ? {} : r.json();
}

function docAAparato(d) {
  const f = desdeFS({ mapValue: { fields: d.fields || {} } });
  if (!f.endpoint || !f.keys || !f.keys.p256dh || !f.keys.auth) return null;
  const partes = d.name.split("/documents/")[1].split("/");   // jarvis/UID/aparatos/ID
  return { uid: partes[1], id: partes[3], zona: f.zona, sub: { endpoint: f.endpoint, keys: f.keys } };
}

async function todosLosAparatos(tk) {
  const res = await fsFetch(":runQuery", tk, {
    method: "POST",
    body: JSON.stringify({ structuredQuery: { from: [{ collectionId: "aparatos", allDescendants: true }] } }),
  });
  const out = {};
  (res || []).forEach((x) => {
    if (!x.document) return;
    const ap = docAAparato(x.document);
    if (!ap) return;
    (out[ap.uid] = out[ap.uid] || []).push(ap);
  });
  return out;
}

async function leerEstado(uid, tk) {
  const d = await fsFetch("/jarvis/" + uid + "/cerebro/estado", tk);
  return d && d.fields ? desdeFS({ mapValue: { fields: d.fields } }) : {};
}
async function guardarEstado(uid, obj, tk) {
  const campos = aFS(obj).mapValue.fields;
  const mask = Object.keys(campos).map((k) => "updateMask.fieldPaths=" + k).join("&");
  return fsFetch("/jarvis/" + uid + "/cerebro/estado?" + mask, tk, { method: "PATCH", body: JSON.stringify({ fields: campos }) });
}
async function borrarAparato(uid, id, tk) {
  return fsFetch("/jarvis/" + uid + "/aparatos/" + encodeURIComponent(id), tk, { method: "DELETE" });
}

function desdeFS(v) {
  if (!v) return null;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return +v.integerValue;
  if ("doubleValue" in v) return +v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("nullValue" in v) return null;
  if ("timestampValue" in v) return Date.parse(v.timestampValue);
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(desdeFS);
  if ("mapValue" in v) {
    const o = {}, f = v.mapValue.fields || {};
    Object.keys(f).forEach((k) => { o[k] = desdeFS(f[k]); });
    return o;
  }
  return null;
}
function aFS(x) {
  if (x === null || x === undefined) return { nullValue: null };
  if (typeof x === "string") return { stringValue: x };
  if (typeof x === "boolean") return { booleanValue: x };
  if (typeof x === "number") return Number.isInteger(x) ? { integerValue: String(x) } : { doubleValue: x };
  if (Array.isArray(x)) return { arrayValue: { values: x.map(aFS) } };
  const f = {};
  Object.keys(x).forEach((k) => { f[k] = aFS(x[k]); });
  return { mapValue: { fields: f } };
}

// ─── Web Push: cifrado RFC 8291 (aes128gcm) + VAPID RFC 8292 ──────────────
async function enviarPush(sub, datos, env, op) {
  try {
    const cuerpo = await cifrar(sub, bytes(JSON.stringify(datos)));
    const aud = new URL(sub.endpoint).origin;
    const r = await fetch(sub.endpoint, {
      method: "POST",
      headers: {
        Authorization: await vapidCabecera(aud, env),
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        TTL: String((op && op.ttl) || 1800),
        Urgency: "high",
      },
      body: cuerpo,
    });
    if (r.status === 404 || r.status === 410) return { ok: false, vencida: true, status: r.status };
    if (r.status >= 200 && r.status < 300) return { ok: true, status: r.status };
    return { ok: false, status: r.status, detalle: (await r.text()).slice(0, 200) };
  } catch (e) {
    return { ok: false, status: 0, detalle: String((e && e.message) || e) };
  }
}

async function hkdf(salt, ikm, info, largo) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, largo * 8));
}

// `_fijo` sólo existe para las pruebas con el vector oficial del RFC 8291.
async function cifrar(sub, payload, _fijo) {
  const uaPub = b64urlDec(sub.keys.p256dh);
  const auth = b64urlDec(sub.keys.auth);
  let asPar, asPubRaw;
  if (_fijo) {
    asPar = { privateKey: await crypto.subtle.importKey("jwk", _fijo.jwk, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]) };
    asPubRaw = _fijo.pub;
  } else {
    asPar = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    asPubRaw = new Uint8Array(await crypto.subtle.exportKey("raw", asPar.publicKey));
  }
  const uaKey = await crypto.subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const secreto = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, asPar.privateKey, 256));
  const ikm = await hkdf(auth, secreto, unir(bytes("WebPush: info\0"), uaPub, asPubRaw), 32);
  const salt = _fijo ? _fijo.salt : crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, bytes("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, bytes("Content-Encoding: nonce\0"), 12);
  const llave = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const claro = unir(payload, new Uint8Array([2]));           // delimitador del último registro
  const cifrado = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, llave, claro));
  const rs = new Uint8Array([0, 0, 16, 0]);                   // 4096
  return unir(salt, rs, new Uint8Array([asPubRaw.length]), asPubRaw, cifrado);
}

let _vapid = null;
async function vapidLlaves(env) {
  if (_vapid && _vapid.pub === env.VAPID_PUBLIC) return _vapid;
  const pub = b64urlDec(env.VAPID_PUBLIC);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error("VAPID_PUBLIC debe ser un punto P-256 sin comprimir (65 bytes)");
  const jwk = { kty: "EC", crv: "P-256", d: env.VAPID_PRIVATE, x: b64url(pub.slice(1, 33)), y: b64url(pub.slice(33, 65)), ext: true };
  const priv = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  _vapid = { pub: env.VAPID_PUBLIC, priv, jwts: {} };
  return _vapid;
}
async function vapidCabecera(aud, env) {
  const v = await vapidLlaves(env);
  const ahora = Math.floor(Date.now() / 1000);
  const c = v.jwts[aud];
  if (c && c.exp - ahora > 3600) return c.h;
  const exp = ahora + 12 * 3600;
  const sinFirma = b64urlTxt(JSON.stringify({ typ: "JWT", alg: "ES256" })) + "." +
    b64urlTxt(JSON.stringify({ aud, exp, sub: env.VAPID_SUBJECT || "mailto:jarvis@example.com" }));
  const firma = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, v.priv, bytes(sinFirma));
  const h = "vapid t=" + sinFirma + "." + b64url(firma) + ", k=" + env.VAPID_PUBLIC;
  v.jwts[aud] = { h, exp };
  return h;
}

// ─── Utilidades de bytes ───────────────────────────────────────────────────
function bytes(s) { return new TextEncoder().encode(s); }
function texto(b) { return new TextDecoder().decode(b); }
function unir() {
  let n = 0; for (const a of arguments) n += a.length;
  const out = new Uint8Array(n); let i = 0;
  for (const a of arguments) { out.set(a, i); i += a.length; }
  return out;
}
function b64url(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = ""; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlTxt(s) { return b64url(bytes(s)); }
function b64urlDec(s) {
  s = String(s).replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s); const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function pemABytes(pem) {
  const b64 = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const bin = atob(b64); const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}


// ═══════════════════════════════════════════════════════════════════════════
//  ESTADO DE UNA CUENTA, ARMADO COMO LO ARMA LA APP (2026-12-15)
//  La app, al abrir, lee del navegador las claves "martin:*" y con ellas arma
//  la rutina, los eventos y la lista de objetivos (efecto de carga de <App>).
//  Esto repite ESOS pasos, en el mismo orden, sobre lo que hay en Firestore,
//  y después usa las funciones del núcleo (copiadas del dashboard) para
//  calcular el día y la semana. No hay una segunda lógica de agenda.
//  Hora: el Worker corre en UTC y las funciones del núcleo usan la hora
//  "local" del Date, así que se les pasa la hora de Argentina ya corrida
//  (Argentina no tiene horario de verano).
// ═══════════════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════════════
//  NÚCLEO DE JARVIS — GENERADO AUTOMÁTICAMENTE, NO EDITAR A MANO
//  Origen: dashboard-martin.html (modificado 2026-12-22 14:38)
//  Generado: 2026-12-22 14:38 por construir_cerebro.mjs
//  Son las MISMAS funciones con las que la app arma Mi día, la Semana y los
//  objetivos, copiadas tal cual del dashboard. Si cambia el dashboard, se
//  vuelve a generar; nunca se corrigen acá.
// ═══════════════════════════════════════════════════════════════════════════
function crearNucleo(hooks) {
  hooks = hooks || {};
  // Lo que en la app es del navegador, acá no existe: íconos y Google Calendar.
  const window = { JARVIS_PLANTILLA: hooks.esDueno !== false };
  // Google Calendar: lo último que la app leyó y guardó en martin:gcal (viaja
  // con la cuenta). Misma regla que window.JarvisGCal.eventosDe de la app.
  if (hooks.gcal) {
    const g = hooks.gcal;
    window.JarvisGCal = { eventosDe(fechaISO) {
      if (!fechaISO || !g.conectado) return [];
      return (g.eventos || []).filter((e) => {
        if (!e) return false;
        if (e.todoElDia && e.fechaFin) return e.fecha <= fechaISO && fechaISO < e.fechaFin;
        return e.fecha === fechaISO;
      });
    } };
  }
  const Heart = null, Sparkles = null, Users = null, Briefcase = null, Brain = null,
        Dumbbell = null, Coffee = null, Rocket = null, Target = null, TrendingUp = null;
  // La app guarda en el navegador; el núcleo sólo avisa qué habría guardado.
  function saveState(clave, valor) { if (hooks.guardar) hooks.guardar(clave, valor); return Promise.resolve(); }
  const console = { log() {}, warn() {}, error() {} };

  // ─── código extraído del dashboard ────────────────────────────────────────
  const RUTINA_LABORAL_DEFAULT = [
    // ── MERCADO DE CAPITALES — 3 horas ──
    {
      hora: "09:00",
      duracion: 45,
      titulo: "MdC — Análisis de Informes",
      area: "Mercado",
      subtareas: [
        { titulo: "Claves del Día", dias: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"] },
        { titulo: "RFT", dias: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"] },
        { titulo: "Estrategia del día", dias: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"] },
        { titulo: "Energía en 5 minutos", dias: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"] },
        { titulo: "FMI podcast INT", dias: ["Monday"] },
        { titulo: "INDEC — Mercado de trabajo (EPH)", dias: ["Monday"] },
        { titulo: "INDEC — IPC", dias: ["Tuesday"] },
        { titulo: "Informe semanal Campo", dias: ["Thursday"], link: "https://www.magyp.gob.ar/sitio/areas/estimaciones/estimaciones/informes/" },
        { titulo: "FMI podcast ARG", dias: ["Friday"] },
        { titulo: "INDEC — Capacidad instalada (UCII)", dias: ["Friday"] },
        { titulo: "Agro y Mercados", dias: ["Sunday"] },
      ],
    },
    {
      hora: "09:45",
      duracion: 15,
      titulo: "MdC — Tratado de Saldos",
      area: "Mercado",
      subtareas: [
        { titulo: "Chequear Op día anterior" },
        { titulo: "Operaciones pendientes" },
        { titulo: "Saldos" },
      ],
    },
    {
      hora: "10:00",
      duracion: 30,
      titulo: "MdC — Análisis de Activos",
      area: "Mercado",
      subtareas: [],
    },
    {
      hora: "10:30",
      duracion: 90,
      titulo: "MdC — Actividad Comercial",
      area: "Mercado",
      subtareas: [],
    },
    // ── GPI — 5 horas ──
    {
      hora: "12:00",
      duracion: 60,
      titulo: "GPI — Éxito del Cliente",
      area: "GPI",
      subtareas: [],
    },
    {
      hora: "14:30",
      duracion: 120,
      titulo: "GPI — Flujo de Trabajo",
      area: "GPI",
      subtareas: [],
    },
    {
      hora: "16:30",
      duracion: 120,
      titulo: "GPI — Bugs y Mejoras",
      area: "GPI",
      subtareas: [],
    },
  ];

  const RUTINA_EXTRAS_DEFAULT = {
    // LUNES
    "Monday-07:30": { titulo: "Silencio", area: "Hijo de Dios", duracion: 30 },
    "Monday-08:00": { titulo: "Piernas", area: "Deporte", duracion: 60 },
    "Monday-14:00": { titulo: "Oración", area: "Hijo de Dios", duracion: 30 },
    "Monday-15:00": { titulo: "Trading", area: "Laburo", duracion: 60 },
    "Monday-17:00": { titulo: "Tesis", area: "Estudiante", duracion: 150 },
    "Monday-19:30": { titulo: "Misa", area: "Hijo de Dios", duracion: 30 },
    "Monday-20:30": { titulo: "Agnes", area: "Familia", duracion: 60 },
    "Monday-21:30": { titulo: "Pachuli", area: "Personal", duracion: 30 },

    // MARTES
    "Tuesday-07:30": { titulo: "Silencio", area: "Hijo de Dios", duracion: 30 },
    "Tuesday-14:00": { titulo: "Oración", area: "Hijo de Dios", duracion: 30 },
    "Tuesday-15:00": { titulo: "Trading", area: "Laburo", duracion: 60 },
    "Tuesday-17:00": { titulo: "Tesis", area: "Estudiante", duracion: 90 },
    "Tuesday-18:30": { titulo: "PICANTES", area: "Schoenstatt", duracion: 90 },
    "Tuesday-22:30": { titulo: "Oración", area: "Hijo de Dios", duracion: 30 },

    // MIÉRCOLES — tarde: curso TMP + Paz
    "Wednesday-07:30": { titulo: "Silencio", area: "Hijo de Dios", duracion: 30 },
    "Wednesday-08:30": { titulo: "Pecho y tríceps", area: "Deporte", duracion: 60 },
    "Wednesday-14:00": { titulo: "Oración", area: "Hijo de Dios", duracion: 30 },
    "Wednesday-16:00": { titulo: "Curso — Teoría Moderna del Portafolio", area: "Estudiante", duracion: 150 },
    "Wednesday-20:00": { titulo: "Paz", area: "Paz", duracion: 150 },
    "Wednesday-22:30": { titulo: "Oración", area: "Hijo de Dios", duracion: 30 },

    // JUEVES
    "Thursday-07:30": { titulo: "Silencio", area: "Hijo de Dios", duracion: 30 },
    "Thursday-14:00": { titulo: "Oración", area: "Hijo de Dios", duracion: 30 },
    "Thursday-15:00": { titulo: "Trading", area: "Laburo", duracion: 60 },
    "Thursday-17:00": { titulo: "Tesis", area: "Estudiante", duracion: 150 },
    "Thursday-19:30": { titulo: "Espalda y bíceps", area: "Deporte", duracion: 60 },
    "Thursday-22:30": { titulo: "Oración", area: "Hijo de Dios", duracion: 30 },

    // VIERNES
    "Friday-07:30": { titulo: "Silencio", area: "Hijo de Dios", duracion: 30 },
    "Friday-08:30": { titulo: "Secretariado", area: "Schoenstatt", duracion: 90 },
    "Friday-15:00": { titulo: "Trading", area: "Laburo", duracion: 60 },
    "Friday-17:00": { titulo: "Tesis / GP / Inversiones", area: "Laburo", duracion: 120 },
    "Friday-20:00": { titulo: "PICANTES", area: "Schoenstatt", duracion: 210 },

    // SÁBADO
    "Saturday-10:00": { titulo: "Servicio", area: "Schoenstatt", duracion: 90 },
    "Saturday-15:30": { titulo: "Hombro + Calistenics", area: "Deporte", duracion: 60 },

    // DOMINGO
    "Sunday-11:00": { titulo: "Actos de Fé", area: "Hijo de Dios", duracion: 60 },
  };

  const OBJETIVOS_DEFAULT = [
    { id: 1, categoria: "Hijo de Dios", seccion: "Lectura", subseccion: "Enrique Shaw", tarea: "60p esta semana", dia: null, hora: null, prioridad: "semanal" },
    { id: 2, categoria: "Hijo de Dios", seccion: "Lectura", subseccion: "DSI", tarea: "Deus Caritas Est", dia: null, hora: null, prioridad: "semanal" },
    { id: 3, categoria: "Hijo de Dios", seccion: "Práctica", subseccion: "HE", tarea: "Anotar y cumplir HE", dia: null, hora: null, prioridad: "semanal" },

    { id: 4, categoria: "Schoenstatt", seccion: "Secretariado", subseccion: "", tarea: "Revisar y modificar todas las pendings", dia: "Friday", hora: "08:30", prioridad: "semanal" },
    { id: 5, categoria: "Schoenstatt", seccion: "JRJ", subseccion: "Equipo Formación", tarea: "Revisar pendings del equipo", dia: null, hora: null, prioridad: "semanal" },
    { id: 6, categoria: "Schoenstatt", seccion: "Picantes", subseccion: "Armado Reu", tarea: "Definir si es martes 19hs", dia: "Tuesday", hora: "19:30", prioridad: "urgente" },

    { id: 7, categoria: "Familia", seccion: "Hijo", subseccion: "Traspaso UTV", tarea: "Paso 1 — Andrea", dia: "Monday", hora: null, prioridad: "urgente" },
    { id: 8, categoria: "Familia", seccion: "Hijo", subseccion: "Traspaso UTV", tarea: "Averiguar si no pueden ir al campo", dia: null, hora: null, prioridad: "urgente" },
    { id: 9, categoria: "Familia", seccion: "Hijo", subseccion: "Traspaso Starlink", tarea: "Hablar Andrea lunes", dia: "Monday", hora: null, prioridad: "urgente" },
    { id: 10, categoria: "Familia", seccion: "Nieto", subseccion: "Pelusita", tarea: "Llamada", dia: null, hora: null, prioridad: "semanal" },
    { id: 11, categoria: "Familia", seccion: "Nieto", subseccion: "Abuelo", tarea: "Visitar martes", dia: "Tuesday", hora: "22:30", prioridad: "urgente" },
    { id: 12, categoria: "Familia", seccion: "Hermano", subseccion: "Autos", tarea: "Definir arreglo Gol, Onix ITV, Onix Ruido", dia: null, hora: null, prioridad: "semanal" },

    { id: 13, categoria: "Laburo", seccion: "GP Inversiones", subseccion: "Informe de rentabilidad", tarea: "Después ver qué hace y no hace papá", dia: null, hora: null, prioridad: "semanal" },
    { id: 14, categoria: "Laburo", seccion: "GP Inversiones", subseccion: "CRM", tarea: "Lograr más agilidad y velocidad", dia: null, hora: null, prioridad: "semanal" },
    { id: 15, categoria: "Laburo", seccion: "GP Inversiones", subseccion: "Perfil cliente", tarea: "Take de test", dia: null, hora: null, prioridad: "semanal" },
    { id: 16, categoria: "Laburo", seccion: "Productor", subseccion: "Reuniones mensuales", tarea: "", dia: null, hora: null, prioridad: "no-olvides" },
    { id: 17, categoria: "Laburo", seccion: "Inversiones", subseccion: "Coursera", tarea: "Portfolio Risk Management", dia: null, hora: null, prioridad: "semanal" },
    { id: 18, categoria: "Laburo", seccion: "Inversiones", subseccion: "Coursera", tarea: "Investment Mgmt w/ Python & ML", dia: null, hora: null, prioridad: "semanal" },

    { id: 19, categoria: "Paz", seccion: "Lunes", subseccion: "Misa", tarea: "", dia: "Monday", hora: "19:30", prioridad: "urgente" },

    { id: 20, categoria: "Estudiante", seccion: "Tesis", subseccion: "Lecturas", tarea: "Csonto & Ivaschenko (2013) — Sovereign Bond Spreads", dia: null, hora: null, prioridad: "semanal" },
    { id: 21, categoria: "Estudiante", seccion: "Tesis", subseccion: "Objetivos y redacción", tarea: "Hablar David para que guíe", dia: "Monday", hora: null, prioridad: "urgente" },
    { id: 22, categoria: "Estudiante", seccion: "Tesis", subseccion: "Programación", tarea: "Crear espacio de programación", dia: null, hora: null, prioridad: "semanal" },
    { id: 23, categoria: "Estudiante", seccion: "Tesis", subseccion: "Datos", tarea: "Conseguir series de tiempo (para breakeven también)", dia: null, hora: null, prioridad: "semanal" },
    { id: 24, categoria: "Estudiante", seccion: "Tesis", subseccion: "Análisis", tarea: "Gráficos vs EMBI", dia: null, hora: null, prioridad: "semanal" },

    { id: 25, categoria: "Proactividad", seccion: "Aprendizaje", subseccion: "Sector Energético", tarea: "Energía en 5 min x5", dia: null, hora: null, prioridad: "semanal" },
    { id: 26, categoria: "Proactividad", seccion: "Aprendizaje", subseccion: "Sector Agro-ganadero", tarea: "Agro-Negocios", dia: null, hora: null, prioridad: "semanal" },
    { id: 27, categoria: "Proactividad", seccion: "Aprendizaje", subseccion: "Sector Minero", tarea: "Charlando de Minas x1", dia: null, hora: null, prioridad: "no-olvides" },
    { id: 28, categoria: "Proactividad", seccion: "Aprendizaje", subseccion: "Matriz Productiva ARG", tarea: "Informes INDEC + 5 preg", dia: null, hora: null, prioridad: "semanal" },
    { id: 29, categoria: "Proactividad", seccion: "IA", subseccion: "Procesamiento info", tarea: "Análisis con IA", dia: null, hora: null, prioridad: "semanal" },
    { id: 30, categoria: "Proactividad", seccion: "IA", subseccion: "CRM IA", tarea: "Leer Harmonix + Hubspot demo", dia: null, hora: null, prioridad: "semanal" },
    { id: 31, categoria: "Proactividad", seccion: "IA", subseccion: "Workflows", tarea: "Pipedrive AI automation + YouTube", dia: null, hora: null, prioridad: "semanal" },
    { id: 32, categoria: "Proactividad", seccion: "IA", subseccion: "APIs", tarea: "PortfolioPersonal FAQ", dia: null, hora: null, prioridad: "no-olvides" },

    { id: 33, categoria: "Amigos", seccion: "Perros", subseccion: "Padel", tarea: "Definir juntada", dia: null, hora: null, prioridad: "no-olvides" },

    { id: 34, categoria: "Personal", seccion: "Proyectos", subseccion: "Dron", tarea: "Tutoriales", dia: null, hora: null, prioridad: "no-olvides" },
  ];

  let RUTINA_LABORAL = RUTINA_LABORAL_DEFAULT;

  let RUTINA_EXTRAS  = RUTINA_EXTRAS_DEFAULT;

  let TAREAS_ESPECIFICAS = [];

  let RUTINA_OVERRIDES = {};

  let BLOQUES_CUSTOM = {};

  let SEMANA_OVERRIDES = {};

  let RUTINA_GENERAL = [];

  let EVENTOS = [];

  let TODOS_DIA = {};

  function itemTitulo(x) {
    // Título "detalle" — lo más específico que haya
    return x.tarea || x.subseccion || x.seccion || x.titulo || x.categoria || x.area || "—";
  }

  function itemSubarea(x) {
    // Subárea = sección (lo que se muestra como título de bloque en Semana)
    return x.seccion || x.subseccion || x.titulo || x.categoria || x.area || "—";
  }

  function itemArea(x) {
    return x.categoria || x.area || "Personal";
  }

  const DIAS = [
    { key: "Sunday", es: "Dom", full: "Domingo" },
    { key: "Monday", es: "Lun", full: "Lunes" },
    { key: "Tuesday", es: "Mar", full: "Martes" },
    { key: "Wednesday", es: "Mié", full: "Miércoles" },
    { key: "Thursday", es: "Jue", full: "Jueves" },
    { key: "Friday", es: "Vie", full: "Viernes" },
    { key: "Saturday", es: "Sáb", full: "Sábado" },
  ];

  const AREAS = [
    { key: "Hijo de Dios", color: "#E9B949", icon: Heart },
    { key: "Schoenstatt", color: "#B8860B", icon: Sparkles },
    { key: "Familia", color: "#D2691E", icon: Users },
    { key: "Laburo", color: "#A0522D", icon: Briefcase },
    { key: "Estudiante", color: "#E08A1E", icon: Brain },
    { key: "Proactividad", color: "#C2A100", icon: TrendingUp },
    { key: "Paz", color: "#E6C589", icon: Coffee },
    { key: "Amigos", color: "#E2571E", icon: Users },
    { key: "Personal", color: "#B5895B", icon: Target },
    { key: "Deporte", color: "#C0392B", icon: Dumbbell },
    { key: "GPI", color: "#DAA520", icon: Rocket },
    { key: "Mercado", color: "#8C6239", icon: TrendingUp },
  ];

  const TAXONOMIA_DEFAULT = AREAS.map((a) => ({ area: a.key, color: a.color, descripcion: "", secciones: [] }));

  function semanaKeyDe(date) {
    const d = getInicioDeSemana(date || new Date());
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  function getInicioDeSemana(date) {
    const d = new Date(date);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - d.getDay());
    return d;
  }

  const HORA_CORTE_SEMANAL = 10;

  function ultimoCorteSemanal(ahora) {
    const n = ahora ? new Date(ahora) : new Date();
    const c = new Date(n);
    c.setDate(c.getDate() - c.getDay());          // domingo de esta semana
    c.setHours(HORA_CORTE_SEMANAL, 0, 0, 0);      // ...a las 10:00
    if (c > n) c.setDate(c.getDate() - 7);        // todavía no llegó: vale el anterior
    return c;
  }

  function semanaVencida(semKey, ahora) {
    if (!semKey) return false;
    const p = String(semKey).split("-").map(Number);
    if (p.length !== 3 || !p[0]) return false;
    const vence = new Date(p[0], p[1] - 1, p[2]);
    vence.setDate(vence.getDate() + 7);
    vence.setHours(HORA_CORTE_SEMANAL, 0, 0, 0);
    return (ahora ? new Date(ahora) : new Date()) >= vence;
  }

  function fechaISOde(date) {
    const d = new Date(date);
    const p = (n) => ("0" + n).slice(-2);
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
  }

  function fechaDeISO(iso) {
    const [y, m, d] = String(iso || "").split("-").map(Number);
    if (!y) return new Date();
    return new Date(y, (m || 1) - 1, d || 1);
  }

  function getWeekDates(date) {
    const inicio = getInicioDeSemana(date);
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(inicio);
      d.setDate(inicio.getDate() + i);
      return d;
    });
  }

  function timeToMinutes(t) {
    const [h, m] = t.split(":").map(Number);
    return h * 60 + m;
  }

  function minutesToTime(min) {
    const m = Math.max(0, Math.round(min));
    return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  }

  function acoplesDe(o) {
    if (!o) return [];
    if (Array.isArray(o.acoples) && o.acoples.length) return o.acoples.filter((a) => a && a.bloqueId && a.dia);
    if (o.acople && o.acople.bloqueId && o.acople.dia && o.acople.dia === o.dia) return [o.acople];
    return [];
  }

  function acopleVigente(o) {
    return acoplesDe(o).length > 0;
  }

  function buildDayAgenda(dayKey, objetivos, semKey, fechaISO, opts) {
    const items = [];

    // 1) Bloques del Sheets (RUTINA_EXTRAS) — prioridad máxima
    Object.entries(RUTINA_EXTRAS).forEach(([key, val]) => {
      const [d, h] = key.split("-");
      if (d === dayKey) {
        items.push({
          id: `extra-${key}`,
          hora: h,
          duracion: val.duracion,
          titulo: val.titulo,
          subarea: val.titulo,
          area: val.area,
          tipo: "bloque",
          subtareas: [],
        });
      }
    });

    // 1.5) Rutina general del dashboard (multi-día) — estructura unificada
    RUTINA_GENERAL.forEach((g) => {
      if (!Array.isArray(g.dias) || !g.dias.includes(dayKey)) return;
      const hv = (g.horarios && g.horarios[dayKey]) || {};
      items.push({
        id: `gen-${g.id}`,
        hora: hv.hora || g.hora || "12:00",
        duracion: hv.duracion || g.duracion || 30,
        titulo: itemTitulo(g),
        subarea: itemSubarea(g),
        area: itemArea(g),
        categoria: g.categoria,
        seccion: g.seccion,
        subseccion: g.subseccion,
        tipo: "general",
        subtareas: (g.subtareas || []).map((s, i) => (typeof s === "string" ? { id: `gsub-${i}`, titulo: s } : { id: s.id || `gsub-${i}`, ...s })),
      });
    });

    // Helper para detectar solapamiento
    const solapa = (aStart, aEnd, bStart, bEnd) => aStart < bEnd && aEnd > bStart;

    // 2) Bloques de rutina laboral (Pendings) — solo si no se solapan con los del Sheets
    const esLaboral = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"].includes(dayKey);
    if (esLaboral) {
      RUTINA_LABORAL.forEach((b, idx) => {
        const bStart = timeToMinutes(b.hora);
        const bEnd = bStart + b.duracion;
        const hayOverlap = items.some((it) => {
          const s = timeToMinutes(it.hora);
          const e = s + it.duracion;
          return solapa(bStart, bEnd, s, e);
        });
        if (hayOverlap) return;
        const subtareas = b.subtareas
          .filter((s) => !s.dias || s.dias.includes(dayKey))
          .map((s, i) => ({ id: `sub-${b.hora}-${i}`, ...s }));
        items.push({
          id: `lab-${idx}`,
          hora: b.hora,
          duracion: b.duracion,
          titulo: b.titulo,
          subarea: b.titulo,
          area: b.area,
          tipo: "bloque",
          subtareas,
        });
      });
    }

    // 3) Objetivos con día + hora: MANDAN sobre la rutina.
    //    Antes se escondían como subtarea del bloque estructural que los contenía
    //    y en Semana no se veían nunca. Ahora entran siempre como bloque propio
    //    marcado `prioritario`, y más abajo (paso 7) se le recorta el lugar a la
    //    rutina que pise su franja. Los completados se omiten.
    // Un objetivo ACOPLADO a una franja de la rutina no entra acá: no se dibuja
    // aparte ni le tapa el lugar a nada. Más abajo (paso 6.7) le pone su nombre
    // al bloque de rutina al que se acopló, que es lo que Martín quiere ver.
    objetivos
      // `conCumplidos` (Mi día): lo tachado queda a la vista, tachado, como el resto
      // de los bloques. En Semana desaparece al instante, como siempre.
      .filter((o) => o.dia === dayKey && o.hora && (!o.completado || (opts && opts.conCumplidos)) && !o.archivado && !acopleVigente(o))
      .forEach((o) => {
        items.push({
          id: `obj-${o.id}`,
          hora: o.hora,
          duracion: o.duracion || 60,
          titulo: o.tarea || o.subseccion || o.seccion,
          subarea: o.seccion || o.subseccion || o.categoria,
          area: o.categoria,
          tipo: "objetivo",
          prioritario: true,
          objetivoId: o.id,
          categoria: o.categoria,
          seccion: o.seccion,
          subseccion: o.subseccion,
          prioridad: o.prioridad,
          descripcion: o.descripcion || "",
          // La checklist del objetivo viaja con él: se ve igual en Mi día
          // (tildable) y en Semana (como listado debajo del título).
          subtareas: (o.subtareas || []).map((st, i) => ({ id: st.id || `os-${i}`, titulo: st.titulo, hecha: !!st.hecha })),
        });
      });

    // 4) Inyectar tareas_especificas (nivel violeta de Pendings) en los bloques correspondientes
    TAREAS_ESPECIFICAS.forEach((te) => {
      if (te.dias_aplica && !te.dias_aplica.includes(dayKey)) return;
      if (te.fuente === "sheets_semana") {
        // Tareas del Sheets para este día específico → bloque standalone si no existe ya
        const yaExiste = items.some((it) => it.titulo === te.bloque_titulo && it.hora === te.hora);
        if (!yaExiste) {
          items.push({
            id: `te-sheets-${te.hora}`,
            hora: te.hora,
            duracion: te.duracion || 30,
            titulo: te.bloque_titulo,
            area: te.area || "Laburo",
            tipo: "especificas",
            subtareas: [],
            subareas: te.subareas || [],
          });
        }
        return;
      }
      // Tareas de Pendings rutina → adjuntar al bloque que tenga la misma hora o título
      // Fallback 1: proximidad de hora (±45 min) con misma área
      // Fallback 2: coincidencia parcial de palabras clave en el título
      const teMin = timeToMinutes(te.hora);
      const teArea = te.area || "Laburo";
      const teKeywords = te.bloque_titulo.toLowerCase().split(/[\s\/,\-]+/).filter(w => w.length > 4);
      const bloqueMatch = items.find((it) => it.hora === te.hora || it.titulo === te.bloque_titulo)
        || (() => {
          // Fallback 1: bloque del mismo área más cercano en tiempo (dentro de 45 min)
          // Los bloques que empiezan DESPUÉS de te.hora tienen preferencia (penalidad x1.5 hacia atrás)
          let best = null, bestDist = Infinity;
          items.forEach(it => {
            if (it.area !== teArea) return;
            const itStart = timeToMinutes(it.hora);
            const raw = Math.abs(itStart - teMin);
            const effectiveDist = itStart < teMin ? raw * 1.5 : raw;
            if (effectiveDist <= 45 && effectiveDist < bestDist) { best = it; bestDist = effectiveDist; }
          });
          return best;
        })()
        || items.find((it) => {
          // Fallback 2: coincidencia de palabras clave en título
          const itWords = it.titulo.toLowerCase().split(/[\s\/,\-]+/).filter(w => w.length > 4);
          return teKeywords.some(w => itWords.includes(w));
        });
      if (bloqueMatch) {
        bloqueMatch.subareas = te.subareas || [];
      }
    });

    // 5) Actividades agregadas manualmente para este día
    (BLOQUES_CUSTOM[dayKey] || []).forEach((b) => {
      // Lo creado desde Semana / Mi día NO es rutina: solo se ve en las vistas
      // que trabajan sobre una semana concreta (las que pasan `semKey`), y solo
      // en la semana en la que se creó. La pestaña Rutina nunca lo ve.
      if (b.origen === "semana") {
        if (!semKey) return;
        if (b.semana && b.semana !== semKey) return;
      }
      items.push({
        id: b.id,
        hora: b.hora,
        duracion: b.duracion,
        titulo: itemTitulo(b),
        subarea: itemSubarea(b),
        area: itemArea(b),
        categoria: b.categoria,
        seccion: b.seccion,
        subseccion: b.subseccion,
        tipo: "custom",
        origenSemana: b.origen === "semana",
        // Las actividades creadas a mano (desde Semana o Mi día) mandan sobre la
        // rutina igual que un objetivo semanal: el paso 7 le recorta el lugar al
        // bloque estructural que pisen, sin tocar la pestaña Rutina.
        prioritario: true,
        subtareas: (b.subtareas || []).map((s, i) => (typeof s === "string" ? { id: `csub-${i}`, titulo: s } : { id: s.id || `csub-${i}`, ...s })),
      });
    });

    // 5.5) EVENTOS de esa fecha. Sólo entran cuando la vista sabe de qué fecha
    //      se trata (Mi día, Semana, el calendario del mes). La pestaña Rutina
    //      llama sin fecha a propósito: un turno médico no es estructura.
    if (fechaISO) {
      (EVENTOS || []).forEach((ev) => {
        if (!ev || ev.fecha !== fechaISO || !ev.hora) return;
        items.push({
          id: ev.id,
          hora: ev.hora,
          duracion: ev.duracion || 60,
          titulo: itemTitulo(ev),
          subarea: ev.seccion || ev.subseccion || ev.categoria,
          area: ev.categoria,
          categoria: ev.categoria,
          seccion: ev.seccion,
          subseccion: ev.subseccion,
          tipo: "evento",
          // Manda sobre la rutina, igual que un objetivo con hora: si hay un
          // turno a las 10, el bloque estructural le cede la franja.
          prioritario: true,
          eventoId: ev.id,
          fecha: ev.fecha,
          descripcion: ev.descripcion || "",
          subtareas: (ev.subtareas || []).map((x, i) => (typeof x === "string" ? { id: `evs-${i}`, titulo: x } : { id: x.id || `evs-${i}`, ...x })),
        });
      });
    }

    // 6) Aplicar ediciones manuales (lapicito): cambios de hora/duración/título/área u ocultar
    const finales = [];
    items.forEach((it) => {
      const ov = RUTINA_OVERRIDES[dayKey + "::" + it.id];
      if (!ov) { finales.push(it); return; }
      if (ov.oculto) return;
      // El título editado NO pisa la sección. Antes `subarea` tomaba ov.titulo y
      // el bloque terminaba mostrando el mismo texto arriba y abajo, con la
      // sección original perdida: por eso al abrir el lapicito no aparecía el
      // nombre puesto a mano y no se lo podía cambiar. Ahora la sección sólo se
      // mueve si la edición vino de la pestaña Rutina, que sí guarda `seccion`.
      finales.push({
        ...it,
        hora: ov.hora || it.hora,
        duracion: ov.duracion || it.duracion,
        titulo: ov.titulo || it.titulo,
        categoria: ov.categoria || it.categoria,
        seccion: ov.seccion || it.seccion,
        subseccion: ov.subseccion !== undefined ? ov.subseccion : it.subseccion,
        tarea: ov.tarea !== undefined ? ov.tarea : it.tarea,
        subarea: ov.seccion || it.subarea || it.titulo,
        area: ov.area || it.area,
        subtareas: ov.subtareas || it.subtareas,
        editado: true,
      });
    });

    // 6.5) Concreciones de ESTA semana. No pisan la sección: el bloque conserva
    //      su subárea ("Gestión Comercial") y le entra un título concreto
    //      ("Armar propuesta S&C"), que es lo que se lee en la grilla.
    if (semKey) {
      const conSemana = [];
      finales.forEach((it) => {
        const ov = SEMANA_OVERRIDES[semKey + "::" + dayKey + "::" + it.id];
        if (!ov) { conSemana.push(it); return; }
        if (ov.oculto) return;
        // "Dejala como en la rutina" (ver 6.9): no cambia nada del bloque, sólo
        // le dice al paso 6.9 que no lo corra. No es una concreción.
        if (Object.keys(ov).every((k) => k === "mantener")) { conSemana.push({ ...it, mantener: !!ov.mantener }); return; }
        conSemana.push({
          ...it,
          hora: ov.hora || it.hora,
          duracion: ov.duracion || it.duracion,
          titulo: ov.titulo || it.titulo,
          subarea: it.subarea || it.titulo,   // la sección de la rutina no se toca
          area: ov.area || it.area,
          subtareas: ov.subtareas || it.subtareas,
          semanaEditado: true,
        });
      });
      finales.length = 0;
      Array.prototype.push.apply(finales, conSemana);
    }

    // 6.7) ACOPLES. Un objetivo acoplado no ocupa lugar propio: le presta su
    //      nombre al bloque de rutina. El bloque conserva su hora, su duración y
    //      su sección —sigue siendo la misma franja de siempre— y en Semana se lee
    //      "Análisis de Activos" en vez del genérico "Productor". Si hay dos
    //      objetivos en la misma franja se muestran los dos, y ambos entran como
    //      tareas tildables del bloque.
    const acoplados = (objetivos || []).filter((o) => !o.completado && !o.archivado && acoplesDe(o).some((a) => a.dia === dayKey));
    if (acoplados.length) {
      const porBloque = {};
      acoplados.forEach((o) => {
        acoplesDe(o).filter((a) => a.dia === dayKey).forEach((a) => {
          const k = idBase(a.bloqueId);
          if (!(porBloque[k] = porBloque[k] || []).includes(o)) porBloque[k].push(o);
        });
      });
      finales.forEach((it, i) => {
        const lista = porBloque[idBase(it.id)];
        if (!lista || !lista.length) return;
        const nombres = lista.map((o) => o.tarea || o.subseccion || o.seccion || "Objetivo");
        finales[i] = {
          ...it,
          titulo: nombres.join(" · "),
          // La sección NO se toca: el bloque sigue siendo el de la rutina.
          subarea: it.subarea || it.seccion || it.titulo,
          acopladoDe: it.titulo,
          objetivosAcoplados: lista.map((o) => ({ id: o.id, titulo: o.tarea || o.subseccion || o.seccion, prioridad: o.prioridad })),
          subtareas: (it.subtareas || []).concat(
            lista.flatMap((o) => (o.subtareas || []).map((st, k) => ({
              id: st.id || `acs-${o.id}-${k}`, titulo: st.titulo, hecha: !!st.hecha, deObjetivo: o.id,
            })))
          ),
        };
      });
    }

    // 6.8) GOOGLE CALENDAR de esa fecha, en Mi día y en Semana (opts.gcal). Sólo
    //      los que tienen hora; los de todo el día van aparte, arriba.
    //      Decisión de Martín (2026-12): un evento de Google con hora OCUPA su
    //      lugar igual que un evento propio, así que entra antes del 6.9 y la
    //      rutina le deja la franja. Los marcados "Disponible" en Google se ven
    //      pero no corren nada. Son de sólo lectura: se editan en Google.
    if (opts && opts.gcal && fechaISO && window.JarvisGCal) {
      window.JarvisGCal.eventosDe(fechaISO).forEach((ev) => {
        if (!ev || ev.todoElDia || !ev.hora) return;
        finales.push({
          id: "gcal-" + ev.id,
          hora: ev.hora,
          duracion: ev.duracion || 30,
          titulo: ev.titulo,
          subarea: ev.calendario || "Google Calendar",
          area: "Google Calendar",
          tipo: "gcal",
          prioritario: !ev.libre,
          libre: !!ev.libre,
          gcalColor: ev.color || null,
          calendario: ev.calendario || "",
          lugar: ev.lugar || "",
          link: ev.link || "",
          fecha: ev.fecha,
          subtareas: [],
        });
      });
    }

    // 6.9) LO DE ESTA SEMANA MANDA SOBRE LA RUTINA — sólo en esa semana.
    //      Decisión de Martín (2026-10-06), excepción acotada a la regla del paso 7:
    //      un EVENTO, una actividad creada desde Semana/Mi día (origen "semana") o
    //      un bloque concretado/estirado desde Semana se come el tiempo de la
    //      rutina que pisa. Lo que queda tapado entero no se dibuja; lo que queda
    //      tapado en parte se corre al tramo libre más largo que le quede. Nada se
    //      guarda: es cálculo de la vista semanal (Rutina llama sin semKey y no lo
    //      ve nunca), el id no cambia, y todo queda listado en `desplazados` para
    //      que el panel "Esta semana, encima de tu rutina" lo muestre con su
    //      botón "Dejala como en la rutina" (override { mantener:true }).
    //      No se corren: objetivos semanales, franjas con objetivo acoplado, ni lo
    //      que también es "de la semana" (entre ellos sólo se avisa, como siempre).
    const desplazados = [];
    if (semKey) {
      const esDeSemana = (it) => !!(it.semanaEditado || it.tipo === "evento" || it.tipo === "gcal" || (it.tipo === "custom" && it.origenSemana));
      const mandan = finales.filter((it) => esDeSemana(it) && !it.libre).map((d) => {
        const a = timeToMinutes(d.hora);
        return { ini: a, fin: a + (d.duracion || 30), titulo: d.titulo };
      });
      if (mandan.length) {
        const quedan = [];
        finales.forEach((it) => {
          if (esDeSemana(it) || it.tipo === "objetivo" || (it.objetivosAcoplados || []).length) { quedan.push(it); return; }
          const ini = timeToMinutes(it.hora), fin = ini + (it.duracion || 30);
          const pisan = mandan.filter((m) => m.ini < fin && m.fin > ini);
          if (!pisan.length) { quedan.push(it); return; }
          const por = pisan.map((m) => m.titulo);
          const base = { id: it.id, titulo: it.titulo, hora: it.hora, duracion: it.duracion, por };
          if (it.mantener) { desplazados.push({ ...base, estado: "mantenida" }); quedan.push(it); return; }
          let libres = [[ini, fin]];
          pisan.forEach((m) => {
            libres = libres.reduce((acc, [x, y]) => {
              if (m.fin <= x || m.ini >= y) { acc.push([x, y]); return acc; }
              if (m.ini > x) acc.push([x, m.ini]);
              if (m.fin < y) acc.push([m.fin, y]);
              return acc;
            }, []);
          });
          libres.sort((p, q) => (q[1] - q[0]) - (p[1] - p[0]));
          const mejor = libres[0];
          if (!mejor || mejor[1] - mejor[0] < 10) { desplazados.push({ ...base, estado: "tapada" }); return; }
          const nh = minutesToTime(mejor[0]), nd = mejor[1] - mejor[0];
          desplazados.push({ ...base, estado: "corrida", nuevaHora: nh, nuevaDuracion: nd });
          quedan.push({ ...it, hora: nh, duracion: nd, corridaPor: por, horaRutina: it.hora, duracionRutina: it.duracion });
        });
        finales.length = 0;
        Array.prototype.push.apply(finales, quedan);
      }
    }
    finales.desplazados = desplazados;

    // 6.95) To-do's de ESA fecha, colgados de su actividad (id "td-…").
    if (fechaISO && TODOS_DIA && TODOS_DIA[fechaISO]) {
      const delDia = TODOS_DIA[fechaISO];
      finales.forEach((it, i) => {
        const lista = delDia[idBase(it.id)];
        if (!lista || !lista.length) return;
        finales[i] = { ...it, subtareas: (it.subtareas || []).concat(lista.map((t) => ({ id: "td-" + t.id, titulo: t.titulo, hecha: !!t.hecha, deDia: true, c: t.c || "" }))) };
      });
    }

    finales.sort((a, b) => timeToMinutes(a.hora) - timeToMinutes(b.hora));

    // 7) Superposiciones: la app NO toca nada. Antes, un objetivo / evento /
    //    actividad propia con hora le recortaba —o le comía entera— la franja al
    //    bloque de rutina que pisaba. Efecto: al guardar una actividad nueva, la
    //    de al lado aparecía con menos minutos (o con otra hora, o directamente
    //    desaparecía) sin que nadie lo hubiera pedido; y como después de ese
    //    recorte ya no quedaba cruce, el aviso de "Superposición horaria" no
    //    saltaba nunca. Se avisaba de lo que se había modificado, no de lo que se
    //    estaba pisando.
    //    Decisión de Martín (2026-09-06): ninguna actividad se mueve, se acorta
    //    ni se esconde sola. Cada una conserva SU hora y SU duración; el cruce
    //    sólo se MARCA (`pisadoPor` / `pisaA`) y se avisa en Rutina, en el día
    //    donde ocurre. Mover una u otra es decisión de Martín.
    const prioritarios = finales.filter((it) => it.prioritario);
    if (prioritarios.length === 0) return finales;

    finales.forEach((it) => {
      if (it.prioritario) return;
      const ini = timeToMinutes(it.hora), fin = ini + (it.duracion || 30);
      const encima = prioritarios.filter((p) => {
        const pIni = timeToMinutes(p.hora), pFin = pIni + (p.duracion || 30);
        return ini < pFin && fin > pIni;
      });
      if (!encima.length) return;
      it.pisadoPor = encima.map((p) => p.titulo);
      encima.forEach((p) => { p.pisaA = (p.pisaA || []).concat(it.titulo); });
    });

    return finales;
  }

  function idBase(id) {
    return String(id == null ? "" : id).replace(/__c\d+$/, "");
  }

  function podarSemanaVencida(ahora) {
    let ovr = 0, propias = 0;

    Object.keys(SEMANA_OVERRIDES || {}).forEach((k) => {
      if (semanaVencida(String(k).slice(0, 10), ahora)) { delete SEMANA_OVERRIDES[k]; ovr++; }
    });

    Object.keys(BLOQUES_CUSTOM || {}).forEach((d) => {
      const antes = (BLOQUES_CUSTOM[d] || []).length;
      // Sólo las de la semana. Una actividad propia definida en la pestaña
      // Rutina es estructura y no vence nunca; una sin `semana` es de antes de
      // que existiera el campo y tampoco se toca.
      BLOQUES_CUSTOM[d] = (BLOQUES_CUSTOM[d] || []).filter(
        (b) => !(b && b.origen === "semana" && b.semana && semanaVencida(b.semana, ahora))
      );
      propias += antes - BLOQUES_CUSTOM[d].length;
    });

    if (ovr) saveState("martin:semana_overrides", SEMANA_OVERRIDES);
    if (propias) saveState("martin:bloques_custom", BLOQUES_CUSTOM);
    if (ovr || propias) console.log(`[Jarvis] corte semanal: se limpiaron ${ovr} concreción(es) y ${propias} actividad(es) de semanas cumplidas`);
    return ovr + propias;
  }

  function marcaViva(clave, m, ctx) {
    const k = String(clave), corte = k.indexOf("::");
    if (corte < 0) return true;
    const pref = k.slice(0, corte);
    let id = k.slice(corte + 2);
    if (pref === "prueba") return true;
    if (pref === "evt") {
      const e = (EVENTOS || []).find((x) => String(x.id) === id);
      return !!e && !e.hecho && !(e.fecha && e.fecha < ctx.hoy);
    }
    // "Lunes::obj-<id>" es la clave vieja de la campanita de Mi día.
    const esObj = pref === "obj" || id.indexOf("obj-") === 0;
    if (esObj) {
      id = pref === "obj" ? id.split("@")[0] : id.slice(4);
      if (id.indexOf("rec-") === 0) return (ctx.recurrentes || []).some((r) => "rec-" + r.id === id);
      const o = (ctx.objetivos || []).find((x) => String(x.id) === id);
      return !!o && !o.completado && !estaArchivado(o) && !!(o.dia || acoplesDe(o).length);
    }
    if (id.indexOf("custom-") === 0) return (BLOQUES_CUSTOM[pref] || []).some((b) => b.id === id);
    if (id.indexOf("gen-") === 0) {
      const g = (RUTINA_GENERAL || []).find((x) => "gen-" + x.id === id);
      if (!g || (g.dias || []).indexOf(pref) === -1) return false;
      // La campanita se puso cuando esa franja tenía OTRO nombre y OTRA hora por
      // una semana ("Reunión AVSA", 11:00). La semana pasó, la franja volvió a ser
      // la de la rutina y la marca quedó: ya no es de nada.
      const b = buildDayAgenda(pref, []).find((x) => idBase(x.id) === idBase(id));
      const ov = ctx.semKey ? SEMANA_OVERRIDES[ctx.semKey + "::" + pref + "::" + id] : null;
      if (b && m && m.hora && m.hora !== b.hora && m.titulo !== b.titulo &&
          !(ov && !ov.oculto && (ov.hora === m.hora || ov.titulo === m.titulo))) return false;
    }
    return true;                       // rutina base: no hay con qué verificarla
  }

  function marcaAlDia(clave, m, agendaHoy, dayKey) {
    const k = String(clave), corte = k.indexOf("::");
    if (!m || corte < 0 || m.prueba) return m;
    const pref = k.slice(0, corte), id = k.slice(corte + 2);
    let b = null;
    if (pref === "evt") {
      b = agendaHoy.find((x) => x.tipo === "evento" && String(x.eventoId) === id);
      if (!b) return m;                // de otra fecha, o sin hora: queda como está
    } else if (pref === "obj") {
      b = agendaHoy.find((x) => x.tipo === "objetivo" && String(x.objetivoId) === id);
      if (!b) return m;
    } else {
      if (pref !== dayKey) return m;   // es de otro día de la semana
      b = agendaHoy.find((x) => idBase(x.id) === idBase(id));
      if (!b) return null;
    }
    return { ...m, titulo: b.titulo, hora: b.hora, duracion: b.duracion };
  }

  function cruceReal(ch) { return !ch.a.libre && !ch.b.libre; }

  function choquesDeAgenda(agenda) {
    const orden = (agenda || []).slice().sort((x, y) => timeToMinutes(x.hora) - timeToMinutes(y.hora));
    const out = [];
    for (let i = 0; i < orden.length; i++) {
      const a = orden[i];
      const aIni = timeToMinutes(a.hora), aFin = aIni + (a.duracion || 0);
      for (let j = i + 1; j < orden.length; j++) {
        const b = orden[j];
        const bIni = timeToMinutes(b.hora), bFin = bIni + (b.duracion || 0);
        if (bIni >= aFin) break;                 // ordenadas por inicio: no hay más choques con `a`
        if (aIni < bFin && aFin > bIni) out.push({ a, b, min: Math.min(aFin, bFin) - Math.max(aIni, bIni) });
      }
    }
    return out;
  }

  function normTexto(x) {
    return String(x == null ? "" : x).trim().toLowerCase()
      .normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  }

  function nivelCoincidencia(bloque, obj) {
    if (normTexto(itemArea(bloque)) !== normTexto(obj.categoria)) return 0;
    const campos = [bloque.subseccion, bloque.seccion, bloque.subarea, bloque.titulo].map(normTexto).filter(Boolean);
    const sub = normTexto(obj.subseccion);
    const sec = normTexto(obj.seccion);
    if (sub && campos.includes(sub)) return 3;   // subsección exacta
    if (sec && campos.includes(sec)) return 2;   // misma sección
    return 1;                                    // misma área, nada más
  }

  function franjasParaObjetivo(obj) {
    if (!obj || !obj.categoria) return [];
    const out = [];
    DIAS.forEach((d) => {
      // Se pide la agenda SIN objetivos: acá interesa la estructura de la rutina,
      // no lo que ya se le colgó encima.
      buildDayAgenda(d.key, []).forEach((b) => {
        if (b.tipo === "objetivo" || b.tipo === "evento") return;
        const nivel = nivelCoincidencia(b, obj);
        if (!nivel) return;
        out.push({
          dia: d.key, diaFull: d.full, bloqueId: b.id, hora: b.hora,
          duracion: b.duracion || 30, titulo: b.titulo,
          subarea: b.subarea || b.seccion || b.titulo, area: itemArea(b), nivel,
        });
      });
    });
    out.sort((a, b) => (b.nivel - a.nivel)
      || (DIAS.findIndex((d) => d.key === a.dia) - DIAS.findIndex((d) => d.key === b.dia))
      || (timeToMinutes(a.hora) - timeToMinutes(b.hora)));
    return out;
  }

  function vigenciaDeTaxonomia(taxonomia) {
    const areas = new Set();
    const secs = new Set();
    (taxonomia || []).forEach((t) => {
      if (!t.area) return;
      areas.add(t.area);
      (t.secciones || []).forEach((s) => { if (s.nombre) secs.add(t.area + "::" + s.nombre); });
    });
    return { areas, secs, hay: areas.size > 0 };
  }

  function esHuerfanoObj(o, vig) {
    if (!vig || !vig.hay) return false;                 // taxonomía aún no cargada
    if (!o || !o.categoria) return false;
    if (!vig.areas.has(o.categoria)) return true;
    if (o.seccion && !vig.secs.has(o.categoria + "::" + o.seccion)) return true;
    return false;
  }

  function estaArchivado(o, ahora) {
    if (!o) return true;
    return !!o.archivado || !!(o.completado && !o.esRecurrente && o.fecha_completado && o.fecha_completado < semanaKeyDe(ahora || new Date()));
  }

  function objetivosVigentes(objetivos, taxonomia, ahora) {
    // Un objetivo ARCHIVADO no existe para la agenda: no se ve en Obj. semanales,
    // así que tampoco puede aparecer en Semana ni en Mi día aunque conserve el
    // día/hora que tenía cuando se lo agendó (era la fuga de "Terminar regalo").
    const lista = (objetivos || []).filter((o) => o && !estaArchivado(o, ahora));
    const vig = vigenciaDeTaxonomia(taxonomia);
    if (!vig.hay) return lista;
    // Los recurrentes se administran en Organizar y no aparecen en el Archivo de
    // Obj. semanales: si los filtráramos por taxonomía desaparecerían sin que
    // hubiera dónde recuperarlos. Se muestran siempre.
    return lista.filter((o) => o.esRecurrente || !esHuerfanoObj(o, vig));
  }

  function pendientesDelDia(dayKey, objetivos) {
    return (objetivos || []).filter((o) => o.dia === dayKey && !o.hora && !o.completado && !o.archivado);
  }

  function diaDelMes(fecha, dia) {
    return Math.min(Number(dia), new Date(fecha.getFullYear(), fecha.getMonth() + 1, 0).getDate());
  }

  function periodoRec(r, now) {
    const n = now || new Date();
    if (r.frecuencia === "semanal") return weekKeyOf(n);
    const f = r.dia_mes ? getWeekDates(n).find((d) => d.getDate() === diaDelMes(d, r.dia_mes)) : null;
    return monthKeyOf(f || n);
  }

  function recurrentesComoObjetivos(recs, now) {
    const n = now || new Date();
    const weekDates = getWeekDates(n);
    const out = [];
    (recs || []).forEach((r) => {
      // El tilde de cada subtarea vive DENTRO de la recurrente y por PERÍODO
      // (mes o semana, igual que `completadas`): al empezar el mes nuevo la
      // checklist vuelve a estar vacía sola, sin borrar nada.
      const per = periodoRec(r, n);
      const hechas = (r.subs_hechas && r.subs_hechas[per]) || {};
      const base = {
        id: "rec-" + r.id,
        categoria: r.categoria,
        seccion: r.seccion || "Recurrente",
        subseccion: r.subseccion || "",
        tarea: r.tarea || r.titulo || "",
        descripcion: r.descripcion || "",
        subtareas: (r.subtareas || []).map((st, i) => {
          const sid = (st && st.id) || ("rs-" + i);
          return { id: sid, titulo: (st && st.titulo) || String(st), hecha: !!hechas[sid] };
        }),
        hora: r.hora || null,
        duracion: r.duracion || 30,
        prioridad: r.prioridad || "no-olvides",
        esRecurrente: true,
      };
      if (r.frecuencia === "mensual" && r.dia_mes) {
        const idx = weekDates.findIndex((d) => d.getDate() === diaDelMes(d, r.dia_mes));
        out.push({
          ...base,
          dia: idx >= 0 ? DIAS[idx].key : null,
          recurrencia: "mensual",
          completado: !!(r.completadas && r.completadas[per]),
        });
      } else if (r.frecuencia === "semanal") {
        // Una recurrente semanal con día asignado cae TODAS las semanas: es la
        // que antes se quedaba encerrada en Organizar y no llegaba ni a Mi día
        // ni a Semana.
        out.push({
          ...base,
          dia: r.dia_semana || null,
          recurrencia: "semanal",
          completado: !!(r.completadas && r.completadas[per]),
        });
      }
    });
    // Solo los que caen en la semana actual (tienen día)
    return out.filter((o) => o.dia);
  }

  function weekKeyOf(date) {
    const monday = getInicioDeSemana(date);
    const y = monday.getFullYear();
    const first = new Date(y, 0, 1);
    const days = Math.floor((monday - first) / 86400000);
    const wn = Math.ceil((days + first.getDay() + 1) / 7);
    return `${y}-W${String(wn).padStart(2, "0")}`;
  }

  function monthKeyOf(date) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
  }

  function completadoKey(o, now) {
    const n = now || new Date();
    if (o.recurrencia === "semanal") return String(o.id) + "@" + weekKeyOf(n);
    if (o.recurrencia === "mensual") return String(o.id) + "@" + monthKeyOf(n);
    return String(o.id);
  }

  function materializarRecurrencia(objs, now) {
    const weekDates = getWeekDates(now || new Date());
    return objs.map((o) => {
      if (o.recurrencia === "mensual" && o.fecha_mes) {
        const diaMes = parseInt(String(o.fecha_mes).slice(8, 10), 10);
        const idx = weekDates.findIndex((d) => d.getDate() === diaDelMes(d, diaMes));
        return { ...o, dia: idx >= 0 ? DIAS[idx].key : null };
      }
      return o;
    });
  }

  const RECURRENTES_DEFAULT = [
    { id: "rec-facturacion", categoria: "Mercado", seccion: "Facturación", subseccion: "", tarea: "Números del mes — facturación como agente productor", frecuencia: "mensual", dia_mes: 1, hora: "" },
    { id: "rec-medico", categoria: "Personal", seccion: "Salud", subseccion: "", tarea: "Turno médico del mes", frecuencia: "mensual", dia_mes: 5, hora: "" },
    { id: "rec-tarjeta", categoria: "Personal", seccion: "Finanzas", subseccion: "", tarea: "Números de tarjeta y pendientes generales", frecuencia: "mensual", dia_mes: 10, hora: "" },
    { id: "rec-planificar", categoria: "Personal", seccion: "Planificación", subseccion: "", tarea: "Organizar la semana entrante", frecuencia: "semanal", dia_mes: null, hora: "" },
  ];

  function hitoCompleto(h) {
    if (h.meta && Number(h.meta) > 0) return Number(h.valor || 0) >= Number(h.meta);
    return !!h.completado;
  }

  const LP_TOKEN_HEX = {
    ambar: "#E9B949", oro: "#DAA520", ocre: "#E08A1E", naranja: "#E2571E",
    terracota: "#D2691E", ladrillo: "#C0392B", bronce: "#B8860B", mostaza: "#C2A100",
    siena: "#A0522D", umbra: "#8C6239", topo: "#B5895B", arena: "#E6C589",
    azul: "#0C447C", violeta: "#3C3489", verdemar: "#085041", coral: "#712B13", verde: "#27500A",
  };

  function modeloATaxonomia(m) {
    const ord = (arr) => [...arr].sort((a, b) => (a.orden || 0) - (b.orden || 0));
    return ord(m.areas || []).map((a) => ({
      area: a.nombre,
      color: LP_TOKEN_HEX[a.colorToken] || LP_TOKEN_HEX.arena,
      descripcion: a.descripcion || "",
      secciones: ord((m.secciones || []).filter((s) => s.areaId === a.id)).map((s) => ({
        nombre: s.nombre,
        descripcion: s.descripcion || "",
        color: LP_TOKEN_HEX[a.colorToken] || LP_TOKEN_HEX.arena,
        subsecciones: ord((m.subsecciones || []).filter((ss) => ss.seccionId === s.id)).map((ss) => ss.nombre),
      })),
    }));
  }

  function fechaUltimoHitoLP(o) {
    const fs = ((o && o.hitos) || []).map((h) => h && h.fecha_objetivo).filter(Boolean).map((f) => String(f).slice(0, 10)).sort();
    return fs.length ? fs[fs.length - 1] : null;
  }

  function normalizarFechasLP(m) {
    if (!m || !Array.isArray(m.objetivos)) return m;
    let cambio = false;
    const objetivos = m.objetivos.map((o) => {
      const f = fechaUltimoHitoLP(o);
      if (!f || f === o.fecha_objetivo) return o;
      cambio = true;
      return { ...o, fecha_objetivo: f };
    });
    return cambio ? { ...m, objetivos } : m;
  }
  // ─── fin del código extraído ──────────────────────────────────────────────

  return {
    // Estado global de la app (los "let" de arriba), para que el cerebro lo cargue.
    __gcal(fechaISO) { return window.JarvisGCal ? window.JarvisGCal.eventosDe(fechaISO) : []; },
    poner(nombre, valor) {
      switch (nombre) {
        case "RUTINA_LABORAL": RUTINA_LABORAL = valor; break;
        case "RUTINA_EXTRAS": RUTINA_EXTRAS = valor; break;
        case "TAREAS_ESPECIFICAS": TAREAS_ESPECIFICAS = valor; break;
        case "RUTINA_OVERRIDES": RUTINA_OVERRIDES = valor; break;
        case "BLOQUES_CUSTOM": BLOQUES_CUSTOM = valor; break;
        case "SEMANA_OVERRIDES": SEMANA_OVERRIDES = valor; break;
        case "RUTINA_GENERAL": RUTINA_GENERAL = valor; break;
        case "EVENTOS": EVENTOS = valor; break;
        case "TODOS_DIA": TODOS_DIA = valor; break;
        default: throw new Error("núcleo: no sé poner " + nombre);
      }
    },
    buildDayAgenda, objetivosVigentes, choquesDeAgenda, semanaKeyDe, fechaISOde, fechaDeISO, getWeekDates, completadoKey, materializarRecurrencia, recurrentesComoObjetivos, pendientesDelDia, podarSemanaVencida, franjasParaObjetivo, acoplesDe, idBase, fechaUltimoHitoLP, normalizarFechasLP, modeloATaxonomia, itemTitulo, itemArea, itemSubarea, RUTINA_LABORAL_DEFAULT, RUTINA_EXTRAS_DEFAULT, OBJETIVOS_DEFAULT, RECURRENTES_DEFAULT, TAXONOMIA_DEFAULT, DIAS, weekKeyOf, timeToMinutes, minutesToTime, ultimoCorteSemanal, acopleVigente, marcaViva, marcaAlDia, cruceReal, estaArchivado, periodoRec, hitoCompleto
  };
}


const DESFASE_AR_MIN = -180;
function window_gcal(N, f) { return [].concat(N.__gcal ? N.__gcal(f) : []); }
function ahoraArgentina(ms) { return new Date((ms == null ? Date.now() : ms) + DESFASE_AR_MIN * 60000); }

// datos: { "martin:eventos": [...], ... } ya parseados (como leerDatos).
function armarEstado(datos, opciones) {
  opciones = opciones || {};
  const esDueno = !!opciones.esDueno;
  const ahora = opciones.ahora || ahoraArgentina();
  const leer = (k, def) => (datos[k] === undefined || datos[k] === null ? def : datos[k]);
  const gcal = leer("martin:gcal", null);
  const N = crearNucleo({ esDueno, gcal });

  // loadSyncData(): en la app publicada los *_sync_data.js no existen → defaults
  // del dueño o vacío para una cuenta nueva.
  N.poner("RUTINA_LABORAL", esDueno ? N.RUTINA_LABORAL_DEFAULT : []);
  N.poner("RUTINA_EXTRAS", esDueno ? N.RUTINA_EXTRAS_DEFAULT : {});
  N.poner("TAREAS_ESPECIFICAS", []);

  const rutOvr = { ...leer("martin:rutina_overrides", {}) };
  Object.keys(rutOvr).forEach((k) => { if (/__c\d+$/.test(k)) delete rutOvr[k]; });
  N.poner("RUTINA_OVERRIDES", rutOvr);

  const custom = {};
  const bc = leer("martin:bloques_custom", {});
  Object.keys(bc).forEach((d) => { custom[d] = (bc[d] || []).map((b) => (b && !b.origen ? { ...b, origen: "rutina" } : b)); });
  N.poner("BLOQUES_CUSTOM", custom);

  N.poner("SEMANA_OVERRIDES", { ...leer("martin:semana_overrides", {}) });
  N.podarSemanaVencida(ahora);
  N.poner("RUTINA_GENERAL", leer("martin:rutina_general", []));

  const lim = new Date(ahora); lim.setFullYear(lim.getFullYear() - 1);
  const corte = N.fechaISOde(lim);
  const eventos = (Array.isArray(leer("martin:eventos", [])) ? leer("martin:eventos", []) : []).filter((e) => e && e.fecha && e.fecha >= corte);
  N.poner("EVENTOS", eventos);

  const td = leer("martin:todos_dia", {});
  const lim2 = new Date(ahora); lim2.setDate(lim2.getDate() - 30);
  const corteTd = N.fechaISOde(lim2);
  const todos = {};
  Object.keys(td || {}).forEach((k) => { if (k >= corteTd) todos[k] = td[k]; });
  N.poner("TODOS_DIA", todos);

  const recs = leer("martin:recurrentes", null);
  const recurrentes = (Array.isArray(recs) && recs.length) ? recs : (esDueno ? N.RECURRENTES_DEFAULT : []);

  // Taxonomía: la deriva del modelo de "I have a dream" (v3), como la app.
  const taxGuardada = leer("martin:taxonomia", null);
  const taxFinal = (Array.isArray(taxGuardada) && taxGuardada.length) ? taxGuardada : (esDueno ? N.TAXONOMIA_DEFAULT : []);
  const modelo = leer("martin:lp_model_v3", null);
  const modeloOk = !!(modelo && modelo.version === 3 && Array.isArray(modelo.areas));
  const taxonomia = (modeloOk && modelo.areas.length) ? N.modeloATaxonomia(modelo) : taxFinal;

  // Lista de objetivos: pasos 3 → 4 del efecto de carga de la app.
  const completados = leer("martin:completados", {});
  const asig = leer("martin:asignaciones", {});
  const man = leer("martin:objetivos_manuales", []);
  const ovr = leer("martin:objetivos_overrides", {});
  const ocl = leer("martin:objetivos_ocultos", []);
  const conTilde = (o) => ({ ...o, completado: !!completados[N.completadoKey(o, ahora)] });
  let objetivos = (esDueno ? N.OBJETIVOS_DEFAULT : []).map(conTilde);
  if (man.length) objetivos = objetivos.concat(man.map(conTilde));
  objetivos = objetivos.filter((o) => ocl.indexOf(String(o.id)) === -1)
    .map((o) => (ovr[String(o.id)] ? { ...o, ...ovr[String(o.id)] } : o));
  objetivos = N.materializarRecurrencia(objetivos, ahora);
  objetivos = objetivos.map((o) => {
    // Los propios guardan su día y hora en ellos mismos (igual que la app).
    if (o.manual || String(o.id).indexOf("man-") === 0) return o;
    const a = asig[o.id];
    if (!a) return o;
    if (a.quitado) return { ...o, dia: null, hora: null };
    return { ...o, dia: a.dia || o.dia || null, hora: a.dia ? (a.hora || null) : (o.hora || null), duracion: a.duracion || o.duracion || null };
  });
  const objetivosVista = objetivos.concat(N.recurrentesComoObjetivos(recurrentes, ahora));
  const vigentes = N.objetivosVigentes(objetivosVista, taxonomia, ahora);

  const semKey = N.semanaKeyDe(ahora);
  const fechasSemana = N.getWeekDates(ahora).map((d) => N.fechaISOde(d));

  // Un día, como Mi día. Si la fecha no es de esta semana sólo entran la
  // rutina y los eventos: los objetivos con día son de la semana en curso.
  function dia(fechaISO) {
    const f = N.fechaDeISO(fechaISO);
    const dayKey = N.DIAS[f.getDay()].key;
    const deEstaSemana = fechasSemana.indexOf(fechaISO) !== -1;
    const lista = deEstaSemana ? vigentes : [];
    // { gcal: true } como Mi día: los eventos de Google Calendar entran a la par.
    const agenda = N.buildDayAgenda(dayKey, lista, deEstaSemana ? semKey : N.semanaKeyDe(f), fechaISO, { gcal: true });
    const gcalTodoElDia = window_gcal(N, fechaISO).filter((e) => e.todoElDia);
    return {
      fecha: fechaISO, dia: dayKey, deEstaSemana,
      agenda, gcalTodoElDia,
      sinHora: deEstaSemana ? N.pendientesDelDia(dayKey, lista) : [],
      choques: N.choquesDeAgenda(agenda),
    };
  }

  return { N, ahora, esDueno, semKey, gcal, fechasSemana, taxonomia, modelo: modeloOk ? modelo : null,
    objetivos, objetivosVista, vigentes, eventos, recurrentes, dia };
}


// ═══════════════════════════════════════════════════════════════════════════
//  CONECTOR DE CLAUDE (MCP) — Fase 2: sólo lectura (2026-12-15)
// ───────────────────────────────────────────────────────────────────────────
//  Cada persona habilitada genera una LLAVE desde la app (Cuenta y datos ›
//  Conectar con Claude). La app llama a POST /llave con su login de Google;
//  el cerebro la crea y guarda sólo su HUELLA (sha-256) en llaves/{huella}:
//    { uid, mail, nombre, creada, ultimoUso, revocada }
//  Esa colección no tiene regla en Firestore: sólo la toca el cerebro con su
//  credencial de servicio. La llave en sí se muestra una vez y no se guarda.
//  Claude llama a /mcp/<llave> desde los servidores de Anthropic, así que
//  funciona con la PC apagada.
// ═══════════════════════════════════════════════════════════════════════════
const DUENO_MAIL = "gomezpizarromartin@gmail.com";   // ve los datos de plantilla, como en la app
const MCP_VERSIONES = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const CLAVES_CUENTA = [
  "martin:rutina_overrides", "martin:bloques_custom", "martin:semana_overrides", "martin:rutina_general",
  "martin:eventos", "martin:todos_dia", "martin:recurrentes", "martin:taxonomia", "martin:lp_model_v3",
  "martin:completados", "martin:asignaciones", "martin:objetivos_manuales", "martin:objetivos_overrides",
  "martin:objetivos_ocultos", "martin:bloques_hechos", "martin:gcal",
];

// ═══════════════════════════════════════════════════════════════════════════
//  GOOGLE CALENDAR PERMANENTE (2026-12-22)
// ───────────────────────────────────────────────────────────────────────────
//  El permiso que da el navegador dura una hora y no se renueva solo. Acá se usa
//  la cuenta de servicio que el cerebro ya tiene (FIREBASE_SA): la persona le
//  COMPARTE su calendario una vez y desde ahí se lee siempre, con todo cerrado.
//   · Leer: el calendario principal ("Ver todos los detalles") → martin:gcal,
//     el mismo formato que escribe la app. Mi día y Semana no se enteran.
//   · Escribir: sólo en el calendario "Jarvis" ("Hacer cambios en los eventos"):
//     los eventos y los objetivos con día y hora. La rutina NO va (decisión de
//     Martín, 2026-11-16).
//  Seguridad: el calendario principal se busca por el mail VERIFICADO del login,
//  nunca por un dato que la persona pueda escribir. Si no, un usuario podría
//  poner el mail de otro y leerle la agenda.
//   · Otras cuentas de Google de la misma persona (martin:gcal_cuentas): sólo la
//     cuenta dueña puede sumarlas, y nunca el mail de otro usuario de Jarvis.
// ═══════════════════════════════════════════════════════════════════════════
const GCAL = "https://www.googleapis.com/calendar/v3/";
const GCAL_CADA_MS = 60 * 60000;   // cada cuánto lee Google solo: 60 = una hora
const ZONA_AR = "America/Argentina/Buenos_Aires";

async function mailDe(uid, env, estado) {
  if (estado && estado.mail) return estado.mail;
  const tk = await tokenServicio(env, "https://www.googleapis.com/auth/identitytoolkit");
  const r = await fetch("https://identitytoolkit.googleapis.com/v1/projects/" + PROYECTO + "/accounts:lookup", {
    method: "POST", headers: { Authorization: "Bearer " + tk, "Content-Type": "application/json" }, body: JSON.stringify({ localId: [uid] }),
  });
  const u = r.ok ? (((await r.json()).users || [])[0] || {}) : {};
  let mail = u.email && u.emailVerified ? String(u.email).toLowerCase() : "";
  // Si la cuenta de servicio no puede consultar logins: el mail de una llave del
  // conector, que se guardó con el login ya validado.
  if (!mail) mail = String(((await llavesDe(uid, await tokenServicio(env))).find((x) => x.mail) || {}).mail || "").toLowerCase();
  if (estado && mail) estado.mail = mail;
  return mail;
}

// Mails de otras cuentas que se pueden leer. Los que son de otro usuario de
// Jarvis (tienen su propio documento) quedan afuera.
async function otrasCuentas(uid, mail, lista, tk, env) {
  if (mail !== DUENO_MAIL || !Array.isArray(lista)) return { si: [], ajenas: [] };
  const mails = Array.from(new Set(lista.map((x) => String(x || "").trim().toLowerCase()))).filter((x) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x) && x !== mail).slice(0, 8);
  if (!mails.length) return { si: [], ajenas: [] };
  const itk = await tokenServicio(env, "https://www.googleapis.com/auth/identitytoolkit");
  const r = await fetch("https://identitytoolkit.googleapis.com/v1/projects/" + PROYECTO + "/accounts:lookup", {
    method: "POST", headers: { Authorization: "Bearer " + itk, "Content-Type": "application/json" }, body: JSON.stringify({ email: mails }),
  });
  if (!r.ok) throw new Error("no pude verificar las otras cuentas (" + r.status + ")");
  const ajenas = [];
  for (const u of (await r.json()).users || []) {
    if (u.localId !== uid && await fsFetch("/jarvis/" + u.localId + "?mask.fieldPaths=updatedAt", tk)) ajenas.push(String(u.email).toLowerCase());
  }
  return { si: mails.filter((x) => ajenas.indexOf(x) === -1), ajenas };
}

async function gfetch(tk, ruta, metodo, cuerpo) {
  const r = await fetch(GCAL + ruta, { method: metodo || "GET",
    headers: { Authorization: "Bearer " + tk, "Content-Type": "application/json" }, body: cuerpo ? JSON.stringify(cuerpo) : undefined });
  if (r.ok) return r.status === 204 ? {} : r.json();
  const e = new Error("Google Calendar " + r.status + ": " + (await r.text()).slice(0, 160)); e.status = r.status; throw e;
}

// Igual que normalizar() de la app. Google devuelve las horas ya en hora de
// Argentina (parámetro timeZone), así que se leen directo del texto.
function normalizarGcal(ev, cal) {
  if (!ev || ev.status === "cancelled" || !ev.start) return null;
  const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
  if (Object.keys(priv).some((k) => /^jarvis/i.test(k))) return null;
  if ((ev.attendees || []).some((a) => a.self && a.responseStatus === "declined")) return null;
  const todo = !!ev.start.date, ini = todo ? ev.start.date : ev.start.dateTime;
  if (!ini) return null;
  const fin = ev.end && (ev.end.dateTime || ev.end.date);
  return {
    id: cal.id + "|" + ev.id, titulo: ev.summary || "(sin título)",
    fecha: ini.slice(0, 10), hora: todo ? null : ini.slice(11, 16),
    duracion: todo || !fin ? null : Math.max(5, Math.round((Date.parse(fin) - Date.parse(ini)) / 60000)),
    todoElDia: todo, libre: ev.transparency === "transparent",
    fechaFin: todo ? ((ev.end && ev.end.date) || null) : null,
    calendario: cal.nombre || "", color: cal.color || null, lugar: ev.location || "", link: ev.htmlLink || "",
  };
}

// op: { estado, maxEscrituras, conPush }. Devuelve { ok, motivo, escribe, cambios }.
async function sincronizarGoogle(uid, tk, env, op) {
  op = op || {};
  const mail = await mailDe(uid, env, op.estado);
  if (!mail) return { ok: false, motivo: "sin-mail" };
  const { E, datos } = await estadoDeCuenta(uid, tk, env, op.estado || { mail }, Date.now(), ["martin:gcal_sync", "martin:notif", "martin:gcal_cuentas"]);
  const g = datos["martin:gcal"] || {}, calJarvis = (datos["martin:gcal_sync"] || {}).calId || null;
  if (g.apagado) return { ok: false, motivo: "apagado" };       // lo desconectó a mano
  const gtk = await tokenServicio(env, "https://www.googleapis.com/auth/calendar");

  const previos = Array.isArray(g.calendarios) ? g.calendarios : [];
  const propio = previos.find((c) => String(c.id).toLowerCase() === mail) || {};
  let otras = { si: [], ajenas: [] }, otrasFallo = "";
  try { otras = await otrasCuentas(uid, mail, datos["martin:gcal_cuentas"], tk, env); }
  catch (e) { otrasFallo = String(e.message); }                  // la cuenta principal se lee igual
  const COLORES = ["#b39ddb", "#f6bf26", "#81c995", "#f28b82", "#ffb74d", "#80cbc4", "#ce93d8", "#a1887f"];
  const cals = [{ id: mail, nombre: propio.nombre || mail, color: propio.color || "#9fe1e7" }].concat(
    otras.si.map((x, i) => ({ id: x, nombre: x, color: COLORES[i], cuenta: true })),
    // De los demás, sólo los grupales y los públicos (feriados): su id no se adivina.
    previos.filter((c) => /@group(\.v)?\.calendar\.google\.com$/.test(c.id) && c.id !== calJarvis).slice(0, 5));
  const desde = new Date(E.fechasSemana[0] + "T00:00:00-03:00");
  const rango = "singleEvents=true&orderBy=startTime&maxResults=250&timeZone=" + encodeURIComponent(ZONA_AR) +
    "&timeMin=" + encodeURIComponent(desde.toISOString()) + "&timeMax=" + encodeURIComponent(new Date(+desde + 35 * 86400000).toISOString());

  let eventos = [];
  for (let i = 0; i < cals.length; i++) {
    try {
      const j = await gfetch(gtk, "calendars/" + encodeURIComponent(cals[i].id) + "/events?" + rango);
      if (j.accessRole === "freeBusyReader") {
        if (i === 0) return { ok: false, motivo: "solo-disponibilidad" };
        cals[i].estado = "solo-disponibilidad"; continue;
      }
      eventos = eventos.concat((j.items || []).map((ev) => normalizarGcal(ev, cals[i])).filter(Boolean));
      cals[i].leido = true;
    } catch (e) {
      if (i > 0) cals[i].estado = e.status === 404 || e.status === 403 ? "sin-compartir" : "error";
      if (i > 0) continue;                                       // un calendario secundario no tira abajo todo
      if (e.status === 404 || e.status === 403) {
        return { ok: false, motivo: /SERVICE_DISABLED|accessNotConfigured|has not been used/i.test(e.message) ? "api-apagada" : "sin-compartir" };
      }
      throw e;                                                   // Google caído: se conserva la copia anterior
    }
  }
  // La misma reunión puede estar en dos cuentas: se muestra una sola vez.
  const vistos = new Set();
  eventos = eventos.filter((e) => {
    const k = [e.id.split("|")[1], e.fecha, e.hora].join("|");
    if (vistos.has(k)) return false;
    vistos.add(k); return true;
  });
  eventos.sort((a, b) => (a.fecha + (a.hora || "00:00")).localeCompare(b.fecha + (b.hora || "00:00")));
  eventos = eventos.slice(0, 300);

  // Escribir en "Jarvis" (si está compartido con permiso para cambiar).
  let escribe = null, cambios = 0;
  if (calJarvis) {
    try { cambios = await escribirJarvis(gtk, calJarvis, eventosParaGoogle(E, datos, op.conPush), E.N.fechaISOde(E.ahora), op.maxEscrituras || 10); escribe = true; }
    catch (e) { escribe = false; console.log("[cerebro] no pude escribir en el calendario Jarvis:", e && e.message); }
  } else escribe = false;

  const nuevo = Object.assign({}, g, { conectado: true, servidor: true, servidorEscribe: !!escribe, email: mail,
    ultima: new Date().toISOString(), eventos, calendarios: cals.filter((c) => c.leido).map((c) => ({ id: c.id, nombre: c.nombre, color: c.color })) });
  nuevo.cuentas = cals.filter((c) => c.cuenta).map((c) => ({ mail: c.id, estado: c.leido ? "ok" : (c.estado || "error") }))
    .concat(otras.ajenas.map((x) => ({ mail: x, estado: "de-otro" })));
  if (otrasFallo) nuevo.cuentas = g.cuentas || [];
  // Se guarda si cambió algo, o cada 20 minutos para que se vea que está al día.
  const igual = g.servidor && !!g.servidorEscribe === !!escribe && JSON.stringify(g.eventos || []) === JSON.stringify(eventos) &&
    JSON.stringify(g.cuentas || []) === JSON.stringify(nuevo.cuentas);
  if (!igual || op.guardarSiempre || Date.now() - Date.parse(g.ultima || 0) > 20 * 60000) await guardarGcal(uid, tk, nuevo);
  return { ok: true, escribe, cambios, cuentas: nuevo.cuentas, eventos: eventos.length, ultima: nuevo.ultima };
}

// Sólo toca martin:gcal; no pisa ningún otro dato aunque otro aparato escriba a la vez.
async function guardarGcal(uid, tk, g) {
  const t = Date.now(), k = "datos.`martin:gcal`";
  const doc = "projects/" + PROYECTO + "/databases/(default)/documents/jarvis/" + uid;
  await fsFetch(":commit", tk, { method: "POST", body: JSON.stringify({ writes: [{
    update: { name: doc, fields: { datos: { mapValue: { fields: { "martin:gcal": aFS({ v: JSON.stringify(g), t, borrado: false }) } } }, updatedAt: aFS(t), device: aFS("cerebro") } },
    updateMask: { fieldPaths: [k, "updatedAt", "device"] }, currentDocument: { exists: true },
  }] }) });
}

// Lo que tiene que estar en el calendario "Jarvis", de hoy a 60 días.
function eventosParaGoogle(E, datos, conPush) {
  const cfg = datos["martin:notif"] || {}, marcas = cfg.marcas || {}, gral = cfg.anticipacion == null ? 10 : +cfg.anticipacion;
  const hoy = E.N.fechaISOde(E.ahora), hasta = fechaMas(hoy, 60), out = [];
  const poner = (clave, titulo, fecha, hora, dur, area) => {
    const m = marcas[clave], cuerpo = { summary: titulo, description: (area ? area + " · " : "") + "Se maneja desde Jarvis." };
    if (hora) {
      const fin = aMin(hora) + Math.max(5, +dur || 60);
      cuerpo.start = { dateTime: fecha + "T" + hora + ":00", timeZone: ZONA_AR };
      cuerpo.end = { dateTime: (fin >= 1440 ? fechaMas(fecha, 1) : fecha) + "T" + hhmm(fin % 1440) + ":00", timeZone: ZONA_AR };
    } else { cuerpo.start = { date: fecha }; cuerpo.end = { date: fechaMas(fecha, 1) }; }
    // Si el celular ya recibe los avisos de Jarvis, Google no los repite.
    const ant = m && (m.ant === 0 || m.ant) ? +m.ant : gral;
    cuerpo.reminders = { useDefault: false, overrides: m && !conPush ? [{ method: "popup", minutes: Math.max(0, ant) }] : [] };
    out.push({ clave, cuerpo });
  };
  E.eventos.forEach((e) => { if (!e.hecho && e.fecha >= hoy && e.fecha <= hasta) poner("evt::" + e.id, E.N.itemTitulo(e), e.fecha, e.hora, e.duracion, e.categoria); });
  E.vigentes.forEach((o) => {
    if (o.completado || o.esRecurrente || !o.dia || !o.hora || E.N.acopleVigente(o)) return;
    const i = E.N.DIAS.findIndex((d) => d.key === o.dia), fecha = E.fechasSemana[i];
    if (fecha && fecha >= hoy) poner("obj::" + o.id, o.tarea || o.subseccion || o.seccion, fecha, o.hora, o.duracion, o.categoria);
  });
  return out;
}

// Deja el calendario igual a la lista. El id de cada evento sale de su clave,
// así que repetir la operación nunca duplica.
async function escribirJarvis(gtk, calId, lista, hoy, max) {
  const base = "calendars/" + encodeURIComponent(calId) + "/events";
  const hay = {}; let pagina = "";
  do {
    const j = await gfetch(gtk, base + "?maxResults=250&singleEvents=false&timeMin=" + encodeURIComponent(hoy + "T00:00:00-03:00") + (pagina ? "&pageToken=" + pagina : ""));
    if (["writer", "owner"].indexOf(j.accessRole) === -1) throw new Error("sólo lectura (" + j.accessRole + ")");
    (j.items || []).forEach((e) => { const p = (e.extendedProperties && e.extendedProperties.private) || {}; if (p.jarvis) hay[e.id] = p.jarvisFirma || ""; });
    pagina = j.nextPageToken || "";
  } while (pagina);
  let n = 0;
  const quiero = {};
  for (const x of lista) {
    const id = "jv" + (await huella(x.clave)).slice(0, 40), firma = (await huella(JSON.stringify(x.cuerpo))).slice(0, 16);
    quiero[id] = true;
    if (hay[id] === firma || n >= max) continue;
    const cuerpo = Object.assign({}, x.cuerpo, { status: "confirmed", extendedProperties: { private: { jarvis: x.clave, jarvisFirma: firma } } });
    if (id in hay) await gfetch(gtk, base + "/" + id, "PUT", cuerpo);
    else {
      try { await gfetch(gtk, base, "POST", Object.assign({ id }, cuerpo)); }
      catch (e) { if (e.status !== 409) throw e; await gfetch(gtk, base + "/" + id, "PUT", cuerpo); }   // existió y se había borrado
    }
    n++;
  }
  for (const id of Object.keys(hay)) {
    if (quiero[id] || n >= max) continue;
    await gfetch(gtk, base + "/" + id, "DELETE").catch((e) => { if (e.status !== 404 && e.status !== 410) throw e; });
    n++;
  }
  return n;
}

// La app pide leer YA (al abrir, al volver, o con "Actualizar").
async function gcalLeer(req, env) {
  const u = await usuario(req);                                  // Firestore validó el token
  const tk = await tokenServicio(env), estado = await leerEstado(u.uid, tk);
  estado.mail = mailDelToken(u.idToken);                         // del login recién validado
  const aparatos = await fsFetch("/jarvis/" + u.uid + "/aparatos?pageSize=1", tk);
  const r = await sincronizarGoogle(u.uid, tk, env, { estado, maxEscrituras: 25, conPush: !!(aparatos && aparatos.documents), guardarSiempre: true });
  await guardarEstado(u.uid, { gcalT: Date.now(), mail: estado.mail || "" }, tk).catch(() => {});
  return Object.assign({ correo: JSON.parse(env.FIREBASE_SA).client_email }, r);
}

async function huella(llave) {
  const h = await crypto.subtle.digest("SHA-256", bytes(String(llave)));
  return Array.from(new Uint8Array(h)).map((b) => ("0" + b.toString(16)).slice(-2)).join("");
}
function llaveNueva() {
  const b = new Uint8Array(32); crypto.getRandomValues(b);
  return "jv_" + b64url(b);
}
function mailDelToken(idToken) {
  try { return String(JSON.parse(texto(b64urlDec(idToken.split(".")[1]))).email || "").toLowerCase(); } catch (_) { return ""; }
}

// ─── Administrar llaves (las llama la app, con el login de la persona) ──────
async function crearLlave(req, env, url) {
  const u = await usuario(req);              // Firestore ya validó que es quien dice ser
  let body = {}; try { body = await req.json(); } catch (_) {}
  const nombre = String(body.nombre || "Claude").slice(0, 60);
  const llave = llaveNueva();
  const id = await huella(llave);
  const tk = await tokenServicio(env);
  await fsFetch("/llaves/" + id, tk, { method: "PATCH", body: JSON.stringify({ fields: {
    uid: aFS(u.uid), mail: aFS(mailDelToken(u.idToken)), nombre: aFS(nombre),
    creada: aFS(Date.now()), ultimoUso: aFS(0), revocada: aFS(false),
  } }) });
  return { ok: true, id: id.slice(0, 12), nombre, llave, direccion: url.origin + "/mcp/" + llave };
}

async function llavesDe(uid, tk) {
  const r = await fsFetch(":runQuery", tk, { method: "POST", body: JSON.stringify({ structuredQuery: {
    from: [{ collectionId: "llaves" }],
    where: { fieldFilter: { field: { fieldPath: "uid" }, op: "EQUAL", value: { stringValue: uid } } },
  } }) });
  return (r || []).filter((x) => x.document).map((x) => {
    const f = desdeFS({ mapValue: { fields: x.document.fields } });
    return { id: x.document.name.split("/").pop(), ...f };
  });
}
async function listarLlaves(req, env) {
  const u = await usuario(req);
  const tk = await tokenServicio(env);
  const l = await llavesDe(u.uid, tk);
  return { ok: true, llaves: l.filter((x) => !x.revocada).sort((a, b) => b.creada - a.creada)
    .map((x) => ({ id: x.id.slice(0, 12), nombre: x.nombre, creada: x.creada, ultimoUso: x.ultimoUso || 0 })) };
}
async function revocarLlave(req, env) {
  const u = await usuario(req);
  let body = {}; try { body = await req.json(); } catch (_) {}
  const corto = String(body.id || "");
  if (corto.length < 8) throw falla("Falta qué llave revocar", 400);
  const tk = await tokenServicio(env);
  const l = (await llavesDe(u.uid, tk)).find((x) => x.id.indexOf(corto) === 0);   // sólo las propias
  if (!l) throw falla("Esa llave no existe o no es suya", 404);
  await fsFetch("/llaves/" + l.id + "?updateMask.fieldPaths=revocada", tk, { method: "PATCH", body: JSON.stringify({ fields: { revocada: aFS(true) } }) });
  return { ok: true };
}

// ─── Quién llama al conector ────────────────────────────────────────────────
async function cuentaDeLlave(env, llave) {
  if (!/^jv_[A-Za-z0-9_-]{30,}$/.test(String(llave || ""))) return null;
  const tk = await tokenServicio(env);
  const id = await huella(llave);
  const d = await fsFetch("/llaves/" + id, tk);
  if (!d || !d.fields) return null;
  const f = desdeFS({ mapValue: { fields: d.fields } });
  if (f.revocada || !f.uid) return null;
  return { id, uid: f.uid, mail: f.mail || "", ultimoUso: f.ultimoUso || 0, tk };
}
async function marcarUso(c) {
  if (Date.now() - (c.ultimoUso || 0) < 10 * 60000) return;   // a lo sumo cada 10 minutos
  await fsFetch("/llaves/" + c.id + "?updateMask.fieldPaths=ultimoUso", c.tk, { method: "PATCH", body: JSON.stringify({ fields: { ultimoUso: aFS(Date.now()) } }) });
}
// Se puede reemplazar en las pruebas.
let cargarDatosCuenta = async (c) => {
  const mask = CLAVES_CUENTA.map((k) => "mask.fieldPaths=" + encodeURIComponent("datos.`" + k + "`")).join("&");
  const d = await fsFetch("/jarvis/" + c.uid + "?" + mask, c.tk);
  const out = {};
  const datos = d && d.fields ? (desdeFS({ mapValue: { fields: d.fields } }).datos || {}) : {};
  CLAVES_CUENTA.forEach((k) => {
    const e = datos[k];
    if (!e || e.borrado || typeof e.v !== "string") return;
    try { out[k] = JSON.parse(e.v); } catch (_) {}
  });
  Object.defineProperty(out, "__updateTime", { value: d ? d.updateTime : null, enumerable: false });
  Object.defineProperty(out, "__existe", { value: !!d, enumerable: false });
  return out;
};
// Escribe varias claves "martin:*" con el MISMO formato que la app ({v, t}),
// en un solo commit con el registro del cambio. Si alguien escribió el
// documento en el medio (otro aparato), Firestore lo rechaza y se reintenta.
let escribirCuenta = async (c, datos, cambios, registro) => {
  const t = Date.now();
  const doc = "projects/" + PROYECTO + "/databases/(default)/documents/jarvis/" + c.uid;
  const campos = {}, rutas = [];
  Object.keys(cambios).forEach((k) => {
    campos[k] = cambios[k] === null ? aFS({ borrado: true, t }) : aFS({ v: JSON.stringify(cambios[k]), t });
    rutas.push("datos.`" + k + "`");
  });
  const escritura = { update: { name: doc, fields: { datos: { mapValue: { fields: campos } }, updatedAt: aFS(t), device: aFS("claude") } },
    updateMask: { fieldPaths: rutas.concat(["updatedAt", "device"]) } };
  if (datos.__updateTime) escritura.currentDocument = { updateTime: datos.__updateTime };
  else escritura.currentDocument = { exists: false };
  const reg = { update: { name: doc + "/registro_claude/" + t.toString(36) + Math.random().toString(36).slice(2, 6), fields: {
    t: aFS(t), herramienta: aFS(registro.herramienta), resumen: aFS(registro.resumen), deshecho: aFS(false),
    antes: aFS(Object.fromEntries(Object.keys(cambios).map((k) => [k, datos[k] === undefined ? null : JSON.stringify(datos[k])]))),
    despues: aFS(Object.fromEntries(Object.keys(cambios).map((k) => [k, cambios[k] === null ? null : JSON.stringify(cambios[k])]))),
  } } };
  const escrituras = [escritura];
  if (!registro.sinRegistro) escrituras.push(reg);
  await fsFetch(":commit", c.tk, { method: "POST", body: JSON.stringify({ writes: escrituras }) });
};

// ─── Protocolo MCP (HTTP "streamable", respuestas JSON sin stream) ─────────
async function mcp(req, env, ctx, url) {
  if (req.method === "GET") return new Response("Este conector no abre un canal de eventos.", { status: 405, headers: Object.assign({ Allow: "POST" }, cors()) });
  if (req.method === "DELETE") return new Response(null, { status: 204, headers: cors() });
  if (req.method !== "POST") return json({ error: "método no permitido" }, 405);
  const enRuta = url.pathname.slice(5);                      // lo que sigue a "/mcp/"
  const enCabecera = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const c = await cuentaDeLlave(env, enRuta || enCabecera);
  if (!c) return json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Llave de Jarvis inválida o revocada. Genere una nueva en la app: Cuenta y datos › Conectar con Claude." } }, 401);
  c.env = env;
  if (ctx && ctx.waitUntil) ctx.waitUntil(marcarUso(c).catch(() => {}));

  let msg; try { msg = await req.json(); } catch (_) { return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON ilegible" } }, 400); }
  const lote = Array.isArray(msg) ? msg : [msg];
  const out = [];
  for (const m of lote) { const r = await atenderMcp(m, c); if (r) out.push(r); }
  if (!out.length) return new Response(null, { status: 202, headers: cors() });
  return json(Array.isArray(msg) ? out : out[0]);
}

const INSTRUCCIONES_MCP =
  "Jarvis es la agenda personal del usuario: rutina semanal, actividades de la semana, eventos con fecha, " +
  "objetivos semanales y objetivos de largo plazo (\"I have a dream\"). Las semanas van de domingo a sábado. " +
  "Las herramientas devuelven lo mismo que muestra la app (Mi día, Semana, Obj. semanales, I have a dream). " +
  "Hora de Argentina. Cada renglón trae su identificador entre corchetes angulares (‹…›): úselo para modificar. " +
  "Puede agendar eventos (cualquier fecha), crear y modificar objetivos semanales (día, hora, cumplido, archivar), marcar hecho " +
  "un bloque del día, manejar to-do's, cambiar la rutina (sólo esta semana o para siempre: si no está claro, pregunte) y los objetivos de largo plazo. Antes de un cambio grande o ambiguo, confirme con el usuario; después de cambiar, " +
  "dígale en una frase qué hizo. Si se equivocó o el usuario se arrepiente, use deshacer_ultimo_cambio.";

async function atenderMcp(m, c) {
  if (!m || m.jsonrpc !== "2.0" || typeof m.method !== "string") return m && m.id != null ? rpcError(m.id, -32600, "Pedido inválido") : null;
  const conId = m.id !== undefined && m.id !== null;
  if (!conId) return null;                                   // notificaciones (initialized, cancelled…)
  try {
    if (m.method === "initialize") {
      const pedida = m.params && m.params.protocolVersion;
      return rpcOk(m.id, {
        protocolVersion: MCP_VERSIONES.indexOf(pedida) !== -1 ? pedida : MCP_VERSIONES[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "jarvis", title: "Jarvis", version: VERSION },
        instructions: INSTRUCCIONES_MCP,
      });
    }
    if (m.method === "ping") return rpcOk(m.id, {});
    if (m.method === "tools/list") return rpcOk(m.id, { tools: HERRAMIENTAS.map((h) => ({ name: h.name, title: h.title, description: h.description, inputSchema: h.inputSchema, annotations: h.annotations })) });
    if (m.method === "tools/call") {
      const p = m.params || {};
      const h = HERRAMIENTAS.find((x) => x.name === p.name);
      if (!h) return rpcError(m.id, -32602, "Herramienta desconocida: " + p.name);
      try {
        for (let intento = 0; ; intento++) {
          let datosNube = await cargarDatosCuenta(c);
          // La agenda se contesta con Google al día: si la copia tiene más de 3
          // minutos, se relee antes.
          const g = datosNube["martin:gcal"];
          if (h.name === "ver_agenda" && !intento && c.env && (!g || !g.apagado) && Date.now() - Date.parse((g && g.ultima) || 0) > 3 * 60000) {
            try {
              const r = await sincronizarGoogle(c.uid, c.tk, c.env, { estado: { mail: String(c.mail || "").toLowerCase() }, conPush: true, maxEscrituras: 10 });
              if (r.ok) datosNube = await cargarDatosCuenta(c);
            } catch (e) { console.log("[cerebro] Google antes de ver_agenda:", e && e.message); }
          }
          const esDueno = c.mail === DUENO_MAIL;
          // Corte del domingo 10:00 pendiente (la app no se abrió desde entonces):
          // se aplica antes de leer o escribir, igual que lo haría la app.
          const corte = corteSemanalPendiente(datosNube, esDueno);
          const datos = corte ? corte.datos : datosNube;
          const E = armarEstado(datos, { esDueno });
          const r = await h.run(E, p.arguments || {}, datos, c);
          if (corte && typeof r !== "string" && r.cambios && Object.keys(r.cambios).length) {
            corte.claves.forEach((k) => { if (!(k in r.cambios)) r.cambios[k] = datos[k]; });
          }
          if (typeof r === "string") return rpcOk(m.id, { content: [{ type: "text", text: r }] });
          // Herramienta que escribe: { cambios, resumen, texto }
          if (r.cambios && Object.keys(r.cambios).length) {
            try { await escribirCuenta(c, datosNube, r.cambios, { herramienta: h.name, resumen: r.resumen || h.name, sinRegistro: r.sinRegistro }); }
            catch (e) { if (intento < 2 && /FAILED_PRECONDITION|ABORTED|409|400/.test(String(e.message))) continue; throw e; }
            if (r.despues) await r.despues();
          }
          return rpcOk(m.id, { content: [{ type: "text", text: r.texto + (r.cambios && Object.keys(r.cambios).length ? "\n(Ya está en la app; si estaba abierta se actualiza sola.)" : "") }] });
        }
      } catch (e) {
        return rpcOk(m.id, { isError: true, content: [{ type: "text", text: (h.annotations && h.annotations.readOnlyHint ? "No pude leer Jarvis: " : "No hice ningún cambio: ") + ((e && e.message) || e) }] });
      }
    }
    if (m.method === "resources/list") return rpcOk(m.id, { resources: [] });
    if (m.method === "prompts/list") return rpcOk(m.id, { prompts: [] });
    return rpcError(m.id, -32601, "Método no soportado: " + m.method);
  } catch (e) {
    return rpcError(m.id, -32603, String((e && e.message) || e));
  }
}
function rpcOk(id, result) { return { jsonrpc: "2.0", id, result }; }
function rpcError(id, code, message) { return { jsonrpc: "2.0", id, error: { code, message } }; }

// ─── Herramientas ──────────────────────────────────────────────────────────
const SOLO_LECTURA = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const DIA_LARGO = { Sunday: "domingo", Monday: "lunes", Tuesday: "martes", Wednesday: "miércoles", Thursday: "jueves", Friday: "viernes", Saturday: "sábado" };
const MES_CORTO = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];

function fechaDesde(E, x) {
  const hoy = E.N.fechaISOde(E.ahora);
  const s = String(x || "hoy").trim().toLowerCase();
  if (!s || s === "hoy") return hoy;
  if (s === "mañana" || s === "manana") { const d = new Date(E.ahora); d.setDate(d.getDate() + 1); return E.N.fechaISOde(d); }
  if (s === "ayer") { const d = new Date(E.ahora); d.setDate(d.getDate() - 1); return E.N.fechaISOde(d); }
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  throw new Error("Fecha no entendida: use \"hoy\", \"mañana\" o AAAA-MM-DD");
}
function sumarDias(E, iso, n) { const d = E.N.fechaDeISO(iso); d.setDate(d.getDate() + n); return E.N.fechaISOde(d); }
function nombreFecha(E, iso) {
  const d = E.N.fechaDeISO(iso), hoy = E.N.fechaISOde(E.ahora);
  const base = DIA_LARGO[E.N.DIAS[d.getDay()].key] + " " + d.getDate() + " " + MES_CORTO[d.getMonth()];
  if (iso === hoy) return base + " (hoy)";
  if (iso === sumarDias(E, hoy, 1)) return base + " (mañana)";
  return base;
}
function finDe(E, b) { return E.N.minutesToTime(E.N.timeToMinutes(b.hora) + (b.duracion || 30)); }
function ruta(x) { return [x.categoria || x.area, x.seccion, x.subseccion].filter(Boolean).join(" › "); }
const TIPO = { general: "rutina", bloque: "rutina", especificas: "rutina", custom: "actividad", objetivo: "objetivo", evento: "evento", gcal: "Google Calendar, sólo lectura" };

function textoDia(E, iso, hechos) {
  const D = E.dia(iso);
  const semHecho = E.N.weekKeyOf(E.N.fechaDeISO(iso));
  const L = [nombreFecha(E, iso) + ":"];
  if (!D.agenda.length && !D.sinHora.length && !D.gcalTodoElDia.length) L.push("  (nada agendado)");
  D.gcalTodoElDia.forEach((e) => L.push("  Todo el día: " + e.titulo + " [Google Calendar" + (e.calendario ? " · " + e.calendario : "") + "]"));
  D.agenda.forEach((b) => {
    let t = "  " + b.hora + "–" + finDe(E, b) + " " + b.titulo;
    const r = b.tipo === "gcal" ? (b.calendario || "") : ruta(b); if (r && r !== b.titulo) t += " · " + r;
    if (b.tipo === "gcal" && b.lugar) t += " · " + b.lugar;
    const etiquetas = [TIPO[b.tipo] || b.tipo];
    if (b.tipo === "custom" && b.origenSemana) etiquetas[0] = "actividad de esta semana";
    if (b.acopladoDe) etiquetas.push("en la franja de " + b.acopladoDe);
    if (b.corridaPor) etiquetas.push("corrida por " + b.corridaPor.join(", "));
    const evH = b.tipo === "evento" && E.eventos.find((e) => e.id === b.eventoId);
    if (hechos[semHecho + "::" + D.dia + "::" + b.id] || (evH && evH.hecho)) etiquetas.push("✓ hecho");
    t += " [" + etiquetas.join("; ") + "] ‹" + b.id + "›";
    const subs = (b.subtareas || []).filter((x) => x && x.titulo);
    if (subs.length) t += "\n      " + subs.map((x) => (x.hecha ? "☑ " : "☐ ") + x.titulo).join(" · ");
    L.push(t);
  });
  if (D.sinHora.length) L.push("  Sin hora: " + D.sinHora.map((o) => o.tarea || o.subseccion || o.seccion).join("; "));
  (D.agenda.desplazados || []).filter((x) => x.estado === "tapada").forEach((x) => L.push("  (" + x.titulo + " de la rutina queda tapada por " + x.por.join(", ") + ")"));
  D.choques.forEach((ch) => L.push("  ⚠ " + ch.a.titulo + " y " + ch.b.titulo + " se pisan " + ch.min + " min"));
  return L.join("\n");
}

const HERRAMIENTAS = [
  {
    name: "ver_agenda", title: "Ver la agenda",
    description: "Agenda de uno o varios días tal como la muestra Mi día: rutina, actividades, objetivos con hora, eventos, to-do's, lo hecho, lo que quedó sin hora y los cruces de horario. Úsela para \"¿qué tengo hoy/mañana/el jueves?\" o \"¿qué me queda?\".",
    inputSchema: { type: "object", properties: {
      desde: { type: "string", description: "\"hoy\" (por defecto), \"mañana\" o una fecha AAAA-MM-DD" },
      dias: { type: "integer", minimum: 1, maximum: 14, description: "Cuántos días mostrar desde esa fecha (1 por defecto)" },
    } },
    annotations: SOLO_LECTURA,
    run(E, a, datos) {
      const desde = fechaDesde(E, a.desde);
      const n = Math.max(1, Math.min(14, parseInt(a.dias, 10) || 1));
      const hechos = datos["martin:bloques_hechos"] || {};
      const out = [];
      for (let i = 0; i < n; i++) out.push(textoDia(E, sumarDias(E, desde, i), hechos));
      const ahora = "Ahora: " + nombreFecha(E, E.N.fechaISOde(E.ahora)) + ", " + E.N.minutesToTime(E.ahora.getHours() * 60 + E.ahora.getMinutes()) + ".";
      const g = E.gcal;
      const notaG = g && g.conectado ? "\n(Google Calendar: lo que la app leyó por última vez" + (isFinite(+new Date(g.ultima)) && g.ultima ? ", " + new Date(+new Date(g.ultima) + DESFASE_AR_MIN * 60000).toISOString().slice(0, 16).replace("T", " ") : "") + ". Esos eventos se cambian en Google Calendar, no acá.)" : "";
      const nota = notaG + (out.some((x, i) => !E.fechasSemana.includes(sumarDias(E, desde, i))) ? "\n(Fuera de esta semana sólo se ven la rutina y los eventos: los objetivos semanales son de la semana en curso.)" : "");
      return ahora + "\n\n" + out.join("\n\n") + nota;
    },
  },
  {
    name: "ver_objetivos_semana", title: "Ver los objetivos de la semana",
    description: "Objetivos semanales vigentes (como la pestaña Obj. semanales), agrupados por área › sección, con su día y hora si los tienen, prioridad, subtareas y si ya están cumplidos. Incluye las tareas recurrentes de esta semana.",
    inputSchema: { type: "object", properties: {
      incluir_cumplidos: { type: "boolean", description: "También los ya cumplidos (por defecto no)" },
    } },
    annotations: SOLO_LECTURA,
    run(E, a) {
      const lista = E.vigentes.filter((o) => a.incluir_cumplidos || !o.completado);
      if (!lista.length) return "No hay objetivos " + (a.incluir_cumplidos ? "" : "pendientes ") + "esta semana.";
      const grupos = {};
      lista.forEach((o) => { const k = [o.categoria || "Sin área", o.seccion].filter(Boolean).join(" › "); (grupos[k] = grupos[k] || []).push(o); });
      const L = ["Semana del " + nombreFecha(E, E.fechasSemana[0]) + " al " + nombreFecha(E, E.fechasSemana[6]) + ". " + lista.length + " objetivo(s)."];
      Object.keys(grupos).sort().forEach((k) => {
        L.push("\n" + k + ":");
        grupos[k].forEach((o) => {
          let t = "  " + (o.completado ? "☑ " : "☐ ") + (o.tarea || o.subseccion || o.seccion);
          if (o.subseccion && o.tarea) t += " (" + o.subseccion + ")";
          const ac = E.N.acoplesDe(o);
          if (ac.length) t += " — en la franja de " + ac.map((x) => DIA_LARGO[x.dia] + " " + (x.titulo || "")).join(", ");
          else if (o.dia) t += " — " + DIA_LARGO[o.dia] + (o.hora ? " " + o.hora : " (sin hora)");
          else t += " — sin día";
          if (o.prioridad) t += " · " + o.prioridad;
          if (o.esRecurrente) t += " · recurrente";
          t += " ‹" + o.id + "›";
          const subs = (o.subtareas || []).filter((x) => x && x.titulo);
          if (subs.length) t += "\n      " + subs.map((x) => (x.hecha ? "☑ " : "☐ ") + x.titulo).join(" · ");
          L.push(t);
        });
      });
      return L.join("\n");
    },
  },
  {
    name: "ver_suenos", title: "Ver I have a dream",
    description: "Objetivos de largo plazo (pestaña \"I have a dream\"), por área › sección › subsección, con fecha objetivo, avance e hitos.",
    inputSchema: { type: "object", properties: {
      area: { type: "string", description: "Mostrar sólo esta área (opcional)" },
      incluir_cumplidos: { type: "boolean", description: "También los ya cumplidos (por defecto no)" },
    } },
    annotations: SOLO_LECTURA,
    run(E, a) {
      const m = E.modelo;
      if (!m || !(m.objetivos || []).length) return "Todavía no hay objetivos de largo plazo cargados.";
      const ord = (xs) => (xs || []).slice().sort((x, y) => (x.orden || 0) - (y.orden || 0));
      const filtroArea = String(a.area || "").trim().toLowerCase();
      const fecha = (f) => { if (!f) return ""; const d = E.N.fechaDeISO(String(f).slice(0, 10)); return d.getDate() + " " + MES_CORTO[d.getMonth()] + " " + d.getFullYear(); };
      const lineaObj = (o, sang) => {
        let t = sang + (o.completado ? "☑ " : "☐ ") + o.titulo + " ‹" + o.id + "›";
        if (o.fecha_objetivo) t += " — para el " + fecha(o.fecha_objetivo);
        if (o.meta != null && o.meta !== "") t += " · " + (o.valor || 0) + "/" + o.meta + (o.unidad ? " " + o.unidad : "");
        if (o.importancia && o.importancia !== "media") t += " · importancia " + o.importancia;
        const hs = o.hitos || [];
        if (hs.length) t += "\n" + hs.map((h) => sang + "    " + (h.completado ? "☑ " : "☐ ") + h.titulo + (h.fecha_objetivo ? " (" + fecha(h.fecha_objetivo) + ")" : "") + " ‹" + h.id + "›").join("\n");
        return t;
      };
      const objsDe = (tipo, id) => ord(m.objetivos.filter((o) => o.padreTipo === tipo && o.padreId === id && (a.incluir_cumplidos || !o.completado)));
      const L = [];
      ord(m.areas).forEach((ar) => {
        if (filtroArea && String(ar.nombre).toLowerCase() !== filtroArea) return;
        const bloque = [];
        objsDe("area", ar.id).forEach((o) => bloque.push(lineaObj(o, "  ")));
        ord(m.secciones.filter((s) => s.areaId === ar.id)).forEach((s) => {
          const sub = [];
          objsDe("seccion", s.id).forEach((o) => sub.push(lineaObj(o, "    ")));
          ord(m.subsecciones.filter((x) => x.seccionId === s.id)).forEach((ss) => {
            const os = objsDe("subseccion", ss.id);
            if (os.length) { sub.push("    " + ss.nombre + ":"); os.forEach((o) => sub.push(lineaObj(o, "      "))); }
          });
          if (sub.length) { bloque.push("  " + s.nombre + ":"); bloque.push(...sub); }
        });
        if (bloque.length) { L.push(ar.nombre + ":"); L.push(...bloque); }
      });
      const huerf = m.objetivos.filter((o) => !o.padreId && (a.incluir_cumplidos || !o.completado));
      if (huerf.length && !filtroArea) { L.push("Sin área:"); huerf.forEach((o) => L.push(lineaObj(o, "  "))); }
      return L.length ? L.join("\n") : (filtroArea ? "No encontré el área \"" + a.area + "\" o no tiene objetivos pendientes." : "No hay objetivos pendientes.");
    },
  },
  {
    name: "ver_eventos", title: "Ver próximos eventos",
    description: "Eventos con fecha (turnos, reuniones, rendidas…) de los próximos días, aunque sean de otras semanas o meses.",
    inputSchema: { type: "object", properties: {
      desde: { type: "string", description: "\"hoy\" (por defecto) o AAAA-MM-DD" },
      dias: { type: "integer", minimum: 1, maximum: 366, description: "Cuántos días hacia adelante (30 por defecto)" },
    } },
    annotations: SOLO_LECTURA,
    run(E, a) {
      const desde = fechaDesde(E, a.desde);
      const hasta = sumarDias(E, desde, Math.max(1, Math.min(366, parseInt(a.dias, 10) || 30)) - 1);
      const evs = E.eventos.filter((e) => e.fecha >= desde && e.fecha <= hasta)
        .sort((x, y) => (x.fecha + (x.hora || "")).localeCompare(y.fecha + (y.hora || "")));
      if (!evs.length) return "No hay eventos entre el " + nombreFecha(E, desde) + " y el " + nombreFecha(E, hasta) + ".";
      return evs.map((e) => "• " + nombreFecha(E, e.fecha) + (e.hora ? " " + e.hora + "–" + E.N.minutesToTime(E.N.timeToMinutes(e.hora) + (e.duracion || 60)) : " (todo el día)") +
        " " + (e.titulo || e.tarea || "Evento") + (ruta(e) ? " · " + ruta(e) : "") + (e.hecho ? " [✓ hecho]" : "") + " ‹" + e.id + "›" + (e.descripcion ? "\n    " + e.descripcion : "")).join("\n");
    },
  },
];


// ═══════════════════════════════════════════════════════════════════════════
//  CONECTOR DE CLAUDE — Fase 3: escribir (2026-12-15)
//  Cada herramienta repite lo que hace la app al tocar el botón equivalente
//  (agregarEvento, editarEvento, agregarObjetivoSemanal, asignarObjetivo,
//  setObjetivosPersist, toggleBloqueHecho, todoDiaApi…), sobre las mismas
//  claves "martin:*". Devuelven { cambios, resumen, texto }; el que escribe
//  en Firestore es escribirCuenta (con registro para poder deshacer).
// ═══════════════════════════════════════════════════════════════════════════
const ESCRIBE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const copia = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));
const reHora = /^([01]?\d|2[0-3]):[0-5]\d$/;
function hora2(h) { if (h == null || h === "") return null; const s = String(h).trim(); if (!reHora.test(s)) throw new Error("Hora no entendida: use HH:MM (24 h)"); return s.length === 4 ? "0" + s : s; }
function durMin(d, def) { if (d == null || d === "") return def; const n = parseInt(d, 10); if (!(n > 0 && n <= 24 * 60)) throw new Error("Duración en minutos inválida"); return n; }
const DIA_KEY = { domingo: "Sunday", lunes: "Monday", martes: "Tuesday", miercoles: "Wednesday", "miércoles": "Wednesday", jueves: "Thursday", viernes: "Friday", sabado: "Saturday", "sábado": "Saturday" };
function diaKey(E, x) {
  const s = String(x || "").trim().toLowerCase();
  if (!s) return null;
  if (DIA_KEY[s]) return DIA_KEY[s];
  if (Object.values(DIA_KEY).indexOf(x) !== -1) return x;
  const f = fechaDesde(E, s);
  if (E.fechasSemana.indexOf(f) === -1) throw new Error("Los objetivos semanales son de esta semana (" + E.fechasSemana[0] + " a " + E.fechasSemana[6] + "). Para otra fecha agende un evento.");
  return E.N.DIAS[E.N.fechaDeISO(f).getDay()].key;
}
const sinPrefijo = (id) => String(id || "").trim().replace(/^‹|›$/g, "").replace(/^obj-/, "");
const esPropio = (o) => !!(o && (o.manual || String(o.id).indexOf("man-") === 0 || String(o.id).indexOf("rec-") === 0));
function buscarObjetivo(E, id) {
  const x = sinPrefijo(id);
  const o = E.objetivosVista.find((y) => String(y.id) === x);
  if (!o) throw new Error("No encontré el objetivo ‹" + id + "›. Pídalo con ver_objetivos_semana.");
  return o;
}
function textoDe(o) { return o.tarea || o.subseccion || o.seccion || o.titulo || "objetivo"; }

// Cambios de campos de un objetivo por el camino que persiste en la app:
// propios → su entrada en martin:objetivos_manuales; del sync → diff en
// martin:objetivos_overrides (sin completado/dia/hora, que tienen su cajón).
function cambiarCamposObjetivo(datos, cambios, o, campos) {
  if (esPropio(o)) {
    const man = cambios["martin:objetivos_manuales"] || copia(datos["martin:objetivos_manuales"] || []);
    const i = man.findIndex((m) => String(m.id) === String(o.id));
    if (i === -1) throw new Error("No encontré ese objetivo entre los propios");
    man[i] = Object.assign({}, man[i], campos);
    cambios["martin:objetivos_manuales"] = man;
  } else {
    const ovr = cambios["martin:objetivos_overrides"] || copia(datos["martin:objetivos_overrides"] || {});
    const sin = Object.assign({}, campos); delete sin.completado; delete sin.dia; delete sin.hora;
    if (Object.keys(sin).length) { ovr[String(o.id)] = Object.assign({}, ovr[String(o.id)] || {}, sin); cambios["martin:objetivos_overrides"] = ovr; }
  }
}

HERRAMIENTAS.push(
  {
    name: "agendar_evento", title: "Agendar un evento",
    description: "Agenda algo que pasa UNA vez en una fecha (turno, reunión, llamada, entrega, salida). Sirve para cualquier fecha, también de otras semanas. En Mi día y Semana manda sobre la rutina en esa franja. Use el área de la taxonomía del usuario si la sabe (ver_objetivos_semana / ver_suenos).",
    inputSchema: { type: "object", required: ["titulo", "fecha"], properties: {
      titulo: { type: "string" }, fecha: { type: "string", description: "\"hoy\", \"mañana\" o AAAA-MM-DD" },
      hora: { type: "string", description: "HH:MM en 24 h. Sin hora = todo el día" }, duracion: { type: "integer", description: "Minutos (60 por defecto)" },
      area: { type: "string", description: "Área (ej. Laburo, Estudiante, Personal)" }, seccion: { type: "string" }, subseccion: { type: "string" },
      descripcion: { type: "string" },
    } },
    annotations: ESCRIBE,
    run(E, a, datos) {
      if (!String(a.titulo || "").trim()) throw new Error("Falta el título");
      const ev = { categoria: a.area || "Personal", seccion: a.seccion || "", subseccion: a.subseccion || "", titulo: String(a.titulo).trim(), tarea: String(a.titulo).trim(),
        descripcion: a.descripcion || "", fecha: fechaDesde(E, a.fecha), hora: hora2(a.hora), duracion: durMin(a.duracion, 60), id: "evt-" + Date.now(), hecho: false };
      const evs = copia(datos["martin:eventos"] || []); evs.push(ev);
      const d = E.dia(ev.fecha);
      const choca = ev.hora ? d.agenda.filter((b) => { const i = E.N.timeToMinutes(b.hora), f = i + (b.duracion || 30), x = E.N.timeToMinutes(ev.hora); return x < f && x + ev.duracion > i; }) : [];
      return { cambios: { "martin:eventos": evs }, resumen: "Evento: " + ev.titulo + " " + ev.fecha + (ev.hora ? " " + ev.hora : ""),
        texto: "Agendado ‹" + ev.id + "›: " + ev.titulo + ", " + nombreFecha(E, ev.fecha) + (ev.hora ? " " + ev.hora + "–" + E.N.minutesToTime(E.N.timeToMinutes(ev.hora) + ev.duracion) : " (todo el día)") + "." +
          (choca.length ? " Se cruza con: " + choca.map((b) => b.hora + " " + b.titulo).join(", ") + " (no muevo nada: queda avisado en la app)." : "") };
    },
  },
  {
    name: "modificar_evento", title: "Modificar un evento",
    description: "Cambia un evento ya agendado (título, fecha, hora, duración, descripción), lo marca hecho o lo elimina. El id ‹evt-…› sale de ver_agenda o ver_eventos.",
    inputSchema: { type: "object", required: ["id"], properties: {
      id: { type: "string" }, titulo: { type: "string" }, fecha: { type: "string" }, hora: { type: "string", description: "HH:MM, o \"\" para todo el día" },
      duracion: { type: "integer" }, descripcion: { type: "string" }, hecho: { type: "boolean" }, eliminar: { type: "boolean" },
    } },
    annotations: Object.assign({}, ESCRIBE, { destructiveHint: true }),
    run(E, a, datos) {
      const id = sinPrefijo(a.id);
      const evs = copia(datos["martin:eventos"] || []);
      const i = evs.findIndex((e) => e.id === id);
      if (i === -1) throw new Error("No encontré el evento ‹" + a.id + "›");
      const viejo = evs[i];
      if (a.eliminar) { evs.splice(i, 1); return { cambios: { "martin:eventos": evs }, resumen: "Eliminó evento " + viejo.titulo, texto: "Eliminé “" + viejo.titulo + "” (" + nombreFecha(E, viejo.fecha) + ")." }; }
      const n = Object.assign({}, viejo);
      if (a.titulo) { n.titulo = String(a.titulo).trim(); n.tarea = n.titulo; }
      if (a.fecha) n.fecha = fechaDesde(E, a.fecha);
      if (a.hora !== undefined) n.hora = hora2(a.hora);
      if (a.duracion !== undefined) n.duracion = durMin(a.duracion, n.duracion || 60);
      if (a.descripcion !== undefined) n.descripcion = a.descripcion;
      if (a.hecho !== undefined) n.hecho = !!a.hecho;
      evs[i] = n;
      return { cambios: { "martin:eventos": evs }, resumen: "Modificó evento " + n.titulo,
        texto: "Listo: “" + n.titulo + "”, " + nombreFecha(E, n.fecha) + (n.hora ? " " + n.hora : " (todo el día)") + (n.hecho ? ", hecho" : "") + "." };
    },
  },
  {
    name: "crear_objetivo_semanal", title: "Crear un objetivo semanal",
    description: "Crea un objetivo de esta semana (pestaña Obj. semanales), con día y hora opcionales para que aparezca en Mi día y Semana. Úselo para \"esta semana tengo que…\" o \"el jueves trabajale a…\".",
    inputSchema: { type: "object", required: ["tarea", "area"], properties: {
      tarea: { type: "string" }, area: { type: "string", description: "Área existente (ver_objetivos_semana / ver_suenos)" },
      seccion: { type: "string" }, subseccion: { type: "string" },
      dia: { type: "string", description: "Día de ESTA semana: lunes…domingo, \"hoy\", \"mañana\" o AAAA-MM-DD" },
      hora: { type: "string", description: "HH:MM; sin hora queda en \"sin hora\" del día" }, duracion: { type: "integer", description: "Minutos (60 por defecto si tiene hora)" },
      prioridad: { type: "string", enum: ["urgente", "semanal", "no-olvides"], description: "semanal por defecto" },
      subtareas: { type: "array", items: { type: "string" } },
    } },
    annotations: ESCRIBE,
    run(E, a, datos) {
      if (!String(a.tarea || "").trim()) throw new Error("Falta la tarea");
      const dia = a.dia ? diaKey(E, a.dia) : null, hora = hora2(a.hora);
      if (hora && !dia) throw new Error("Con hora hace falta el día");
      const sufijo = Date.now() + "-" + Math.random().toString(36).slice(2, 6);
      const nuevo = { categoria: a.area, seccion: a.seccion || "", subseccion: a.subseccion || "", tarea: String(a.tarea).trim(),
        dia, hora, duracion: hora ? durMin(a.duracion, 60) : null, prioridad: a.prioridad || "semanal", descripcion: "",
        subtareas: (a.subtareas || []).filter(Boolean).map((t, i) => ({ id: "st-" + sufijo + "-" + i, titulo: String(t), hecha: false })),
        id: "man-" + sufijo, manual: true };
      const man = copia(datos["martin:objetivos_manuales"] || []); man.push(nuevo);
      const cambios = { "martin:objetivos_manuales": man };
      if (dia) { const asg = copia(datos["martin:asignaciones"] || {}); asg[nuevo.id] = { dia, hora, duracion: nuevo.duracion }; cambios["martin:asignaciones"] = asg; }
      // ¿Quedaría oculto por no tener área/sección vigente? Se avisa.
      const E2 = armarEstado(Object.assign({}, datos, cambios), { esDueno: E.esDueno, ahora: E.ahora });
      const visible = E2.vigentes.some((o) => o.id === nuevo.id);
      return { cambios, resumen: "Objetivo: " + nuevo.tarea,
        texto: "Creado ‹" + nuevo.id + "›: " + nuevo.tarea + " (" + [a.area, a.seccion].filter(Boolean).join(" › ") + ")" + (dia ? ", " + DIA_LARGO[dia] + (hora ? " " + hora : " sin hora") : ", sin día") + "." +
          (visible ? "" : " OJO: esa área/sección no existe en su taxonomía, así que la app lo muestra como archivado. Conviene usar un área/sección existente (ver_suenos).") };
    },
  },
  {
    name: "modificar_objetivo_semanal", title: "Modificar un objetivo semanal",
    description: "Cambia un objetivo de la semana: nombre, día y hora (o sacarle el día), duración, prioridad, cumplido, archivar, o tildar una subtarea por su nombre. El id ‹…› sale de ver_objetivos_semana o ver_agenda.",
    inputSchema: { type: "object", required: ["id"], properties: {
      id: { type: "string" }, tarea: { type: "string" },
      dia: { type: "string", description: "Día de esta semana, o \"ninguno\" para sacarlo de la agenda" }, hora: { type: "string", description: "HH:MM o \"\" para dejarlo sin hora" },
      duracion: { type: "integer" }, prioridad: { type: "string", enum: ["urgente", "semanal", "no-olvides"] },
      cumplido: { type: "boolean" }, archivar: { type: "boolean", description: "true archiva, false lo devuelve" },
      subtarea: { type: "string", description: "Nombre (o parte) de la subtarea a tildar/destildar" }, subtarea_hecha: { type: "boolean" },
      agregar_subtarea: { type: "string" },
    } },
    annotations: ESCRIBE,
    run(E, a, datos) {
      const o = buscarObjetivo(E, a.id);
      const cambios = {}, hechos = [];
      if (String(o.id).indexOf("rec-") === 0) {
        // Recurrentes: sólo se tachan, por período (como toggleRecurrenteObjetivo).
        if (a.cumplido === undefined) throw new Error("Las recurrentes se administran en Organizar; desde acá sólo se marcan cumplidas");
        const recs = copia(datos["martin:recurrentes"] && datos["martin:recurrentes"].length ? datos["martin:recurrentes"] : E.recurrentes);
        const real = String(o.id).replace(/^rec-/, "");
        const r = recs.find((x) => x.id === real); if (!r) throw new Error("No encontré la recurrente");
        const per = E.N.periodoRec(r, E.ahora);
        r.completadas = Object.assign({}, r.completadas || {});
        if (a.cumplido) r.completadas[per] = E.N.fechaISOde(E.ahora); else delete r.completadas[per];
        return { cambios: { "martin:recurrentes": recs }, resumen: "Recurrente " + textoDe(o), texto: "“" + textoDe(o) + "” " + (a.cumplido ? "marcada cumplida" : "vuelve a pendiente") + " para este período." };
      }
      const campos = {};
      if (a.tarea) { campos.tarea = String(a.tarea).trim(); hechos.push("nombre"); }
      if (a.prioridad) { campos.prioridad = a.prioridad; hechos.push("prioridad " + a.prioridad); }
      if (a.archivar !== undefined) { campos.archivado = !!a.archivar; hechos.push(a.archivar ? "archivado" : "desarchivado"); }
      if (a.subtarea !== undefined || a.agregar_subtarea) {
        let subs = copia(o.subtareas || []);
        if (a.agregar_subtarea) { subs.push({ id: "st-" + Date.now().toString(36), titulo: String(a.agregar_subtarea), hecha: false }); hechos.push("subtarea nueva"); }
        if (a.subtarea !== undefined) {
          const q = normTxt(a.subtarea), st = subs.find((x) => normTxt(x.titulo).indexOf(q) !== -1);
          if (!st) throw new Error("No encontré la subtarea “" + a.subtarea + "”. Tiene: " + subs.map((x) => x.titulo).join(", "));
          st.hecha = a.subtarea_hecha !== false; hechos.push("subtarea “" + st.titulo + "” " + (st.hecha ? "☑" : "☐"));
        }
        campos.subtareas = subs;
      }
      // Día / hora: como asignarObjetivo (cajón de asignaciones; suelta las franjas acopladas).
      if (a.dia !== undefined || a.hora !== undefined) {
        const quitar = a.dia !== undefined && /^(ninguno|ninguna|sin dia|sin día|null|)$/i.test(String(a.dia).trim());
        const dia = quitar ? null : (a.dia !== undefined ? diaKey(E, a.dia) : o.dia);
        const hora = quitar ? null : (a.hora !== undefined ? hora2(a.hora) : o.hora);
        if (hora && !dia) throw new Error("Con hora hace falta el día");
        const asg = copia(datos["martin:asignaciones"] || {});
        const dur = hora ? durMin(a.duracion, o.duracion || 60) : null;
        const propio = o.manual || String(o.id).indexOf("man-") === 0;
        if (!dia) { if (propio) delete asg[o.id]; else asg[o.id] = { dia: null, hora: null, quitado: true }; } else asg[o.id] = { dia, hora, duracion: dur };
        cambios["martin:asignaciones"] = asg;
        Object.assign(campos, { dia, hora, duracion: hora ? dur : o.duracion || null });
        if (o.acoples || o.acople) Object.assign(campos, { acoples: null, acople: null });
        hechos.push(dia ? DIA_LARGO[dia] + (hora ? " " + hora : " sin hora") : "sin día");
      } else if (a.duracion !== undefined) { campos.duracion = durMin(a.duracion, 60); hechos.push(campos.duracion + " min"); }
      // Igual que el tilde de la app: con fecha (si no, no se archiva nunca) y
      // tildando también el hito de "I have a dream" del que salió.
      if (a.cumplido !== undefined) {
        campos.fecha_completado = a.cumplido ? E.N.fechaISOde(E.ahora) : null;
        if (o.lp_id && o.lp_hito_id && datos["martin:lp_model_v3"]) {
          const m = copia(datos["martin:lp_model_v3"]);
          const l = (m.objetivos || []).find((x) => x.id === o.lp_id), h = l && (l.hitos || []).find((x) => x.id === o.lp_hito_id);
          if (h) {
            h.completado = !!a.cumplido; h.fecha_completado = a.cumplido ? campos.fecha_completado : null;
            l.completado = l.hitos.every((x) => E.N.hitoCompleto(x));
            l.fecha_completado = l.completado ? (l.fecha_completado || campos.fecha_completado) : null;
            cambios["martin:lp_model_v3"] = m;
          }
        }
      }
      if (Object.keys(campos).length) cambiarCamposObjetivo(datos, cambios, o, campos);
      if (a.cumplido !== undefined) {
        const comp = copia(datos["martin:completados"] || {});
        comp[E.N.completadoKey(o, E.ahora)] = !!a.cumplido;
        cambios["martin:completados"] = comp; hechos.push(a.cumplido ? "cumplido ✓" : "pendiente");
      }
      if (!hechos.length) throw new Error("No me dijo qué cambiar");
      return { cambios, resumen: "Objetivo " + textoDe(o) + ": " + hechos.join(", "), texto: "“" + textoDe(o) + "”: " + hechos.join(", ") + "." };
    },
  },
  {
    name: "marcar_bloque_hecho", title: "Marcar hecho un bloque del día",
    description: "Tacha (o destacha) un bloque de Mi día de ESTA semana: rutina o actividad. Para objetivos use modificar_objetivo_semanal (cumplido) y para eventos modificar_evento (hecho). El id ‹…› sale de ver_agenda.",
    inputSchema: { type: "object", required: ["fecha", "id"], properties: { fecha: { type: "string" }, id: { type: "string" }, hecho: { type: "boolean", description: "true por defecto" } } },
    annotations: ESCRIBE,
    run(E, a, datos) {
      const f = fechaDesde(E, a.fecha);
      if (E.fechasSemana.indexOf(f) === -1) throw new Error("Sólo se tachan bloques de esta semana");
      const id = String(a.id).replace(/^‹|›$/g, "");
      const b = E.dia(f).agenda.find((x) => x.id === id);
      if (!b) throw new Error("No hay un bloque ‹" + id + "› ese día");
      if (b && b.tipo === "gcal") throw new Error("Ese es un evento de Google Calendar: se cambia en Google Calendar (si tiene ese conector, úselo), no en Jarvis");
      if (b.tipo === "objetivo") return HERRAMIENTAS.find((h) => h.name === "modificar_objetivo_semanal").run(E, { id: b.objetivoId, cumplido: a.hecho !== false }, datos);
      if (b.tipo === "evento") return HERRAMIENTAS.find((h) => h.name === "modificar_evento").run(E, { id: b.eventoId, hecho: a.hecho !== false }, datos);
      const k = E.N.weekKeyOf(E.ahora) + "::" + E.N.DIAS[E.N.fechaDeISO(f).getDay()].key + "::" + b.id;
      const h = copia(datos["martin:bloques_hechos"] || {});
      if (a.hecho === false) delete h[k]; else h[k] = true;
      return { cambios: { "martin:bloques_hechos": h }, resumen: (a.hecho === false ? "Destachó " : "Tachó ") + b.titulo, texto: "“" + b.titulo + "” " + (a.hecho === false ? "vuelve a pendiente" : "marcado hecho ✓") + "." };
    },
  },
  {
    name: "todos_del_dia", title: "To-do's de una actividad",
    description: "Agrega un to-do concreto dentro de una actividad de un día (\"en Clientes del jueves: llamar a Pérez\"), o tilda/destilda/borra uno por su nombre. Viven en esa fecha.",
    inputSchema: { type: "object", required: ["fecha", "id"], properties: {
      fecha: { type: "string" }, id: { type: "string", description: "‹id› del bloque en ver_agenda" },
      agregar: { type: "string" }, todo: { type: "string", description: "Nombre (o parte) de un to-do existente" },
      hecho: { type: "boolean" }, borrar: { type: "boolean" },
    } },
    annotations: ESCRIBE,
    run(E, a, datos) {
      const f = fechaDesde(E, a.fecha);
      const id = String(a.id).replace(/^‹|›$/g, "");
      const b = E.dia(f).agenda.find((x) => x.id === id);
      if (!b) throw new Error("No hay un bloque ‹" + id + "› ese día");
      if (b && b.tipo === "gcal") throw new Error("Ese es un evento de Google Calendar: se cambia en Google Calendar (si tiene ese conector, úselo), no en Jarvis");
      const base = E.N.idBase(b.id);
      const td = copia(datos["martin:todos_dia"] || {});
      const dia = td[f] = td[f] || {};
      let lista = dia[base] = dia[base] || [];
      const hechos = [];
      if (a.agregar) { lista.push({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5), titulo: String(a.agregar).trim(), hecha: false }); hechos.push("agregué “" + a.agregar + "”"); }
      if (a.todo) {
        const q = normTxt(a.todo), t = lista.find((x) => normTxt(x.titulo).indexOf(q) !== -1);
        if (!t) throw new Error("No encontré ese to-do. Hay: " + (lista.map((x) => x.titulo).join(", ") || "ninguno"));
        if (a.borrar) { dia[base] = lista = lista.filter((x) => x !== t); hechos.push("borré “" + t.titulo + "”"); }
        else { t.hecha = a.hecho !== false; hechos.push("“" + t.titulo + "” " + (t.hecha ? "☑" : "☐")); }
      }
      if (!hechos.length) throw new Error("No me dijo qué hacer con los to-do's");
      if (!lista.length) delete dia[base];
      if (!Object.keys(dia).length) delete td[f];
      return { cambios: { "martin:todos_dia": td }, resumen: "To-do en " + b.titulo + " " + f, texto: b.titulo + " (" + nombreFecha(E, f) + "): " + hechos.join(", ") + "." };
    },
  },
  {
    name: "deshacer_ultimo_cambio", title: "Deshacer el último cambio",
    description: "Vuelve atrás el último cambio que hizo Claude en Jarvis (o el indicado). Si el usuario tocó lo mismo después en la app, no pisa nada y avisa.",
    inputSchema: { type: "object", properties: {} },
    annotations: Object.assign({}, ESCRIBE, { destructiveHint: true }),
    async run(E, a, datos, c) {
      const r = await fsFetch("/jarvis/" + c.uid + ":runQuery", c.tk, { method: "POST", body: JSON.stringify({ structuredQuery: {
        from: [{ collectionId: "registro_claude" }], orderBy: [{ field: { fieldPath: "t" }, direction: "DESCENDING" }], limit: 10 } }) });
      const regs = (r || []).filter((x) => x.document).map((x) => ({ name: x.document.name, ...desdeFS({ mapValue: { fields: x.document.fields } }) }));
      const ult = regs.find((x) => !x.deshecho);
      if (!ult) return "No hay cambios míos para deshacer.";
      const cambios = {};
      for (const k of Object.keys(ult.despues || {})) {
        const ahora = datos[k] === undefined ? null : JSON.stringify(datos[k]);
        if (ahora !== ult.despues[k]) return "No deshago “" + ult.resumen + "”: después se volvió a cambiar " + k.replace("martin:", "") + " en la app, y pisaría eso. Dígame qué quiere dejar y lo arreglo a mano.";
        cambios[k] = ult.antes[k] === null ? null : JSON.parse(ult.antes[k]);
      }
      return { cambios, sinRegistro: true, resumen: "Deshacer", texto: "Deshecho: " + ult.resumen + ".",
        despues: () => fsFetch("/" + ult.name.split("/documents/")[1] + "?updateMask.fieldPaths=deshecho", c.tk, { method: "PATCH", body: JSON.stringify({ fields: { deshecho: aFS(true) } }) }) };
    },
  },
);
function normTxt(x) { return String(x || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").trim(); }


// ═══════════════════════════════════════════════════════════════════════════
//  CONECTOR DE CLAUDE — Fase 3b: la rutina y "I have a dream" (2026-12-15)
//  Rutina, con las dos reglas de la app:
//   · "esta_semana" = editarBloqueSemana: concreta u oculta el bloque SÓLO esta
//     semana (martin:semana_overrides); lo nacido en la semana se edita directo.
//   · "siempre" = editarBloque / pestaña Rutina: martin:bloques_custom para las
//     actividades propias, martin:rutina_overrides (por día) para lo demás, y
//     martin:rutina_general cuando se cambia una actividad general en todos sus días.
// ═══════════════════════════════════════════════════════════════════════════
function bloqueDelDia(E, f, id) {
  const dayKey = E.N.DIAS[E.N.fechaDeISO(f).getDay()].key;
  const b = E.dia(f).agenda.find((x) => x.id === id || E.N.idBase(x.id) === id);
  return { dayKey, b };
}
function camposBloque(a) {
  const c = {};
  if (a.hora !== undefined && a.hora !== "") c.hora = hora2(a.hora);
  if (a.duracion !== undefined) c.duracion = durMin(a.duracion, 30);
  if (a.titulo) c.titulo = String(a.titulo).trim();
  if (a.area) { c.area = a.area; c.categoria = a.area; }
  if (a.seccion !== undefined) c.seccion = a.seccion;
  if (a.subseccion !== undefined) c.subseccion = a.subseccion;
  return c;
}

HERRAMIENTAS.push(
  {
    name: "modificar_rutina", title: "Modificar la rutina",
    description: "Agrega, cambia (hora, duración, título, área), quita o restaura un bloque de la rutina. alcance \"esta_semana\" = sólo esta semana, la pestaña Rutina no cambia (lo que vence el domingo). " +
      "alcance \"siempre\" = cambia la rutina en sí, en ESE día de la semana; con todos_sus_dias=true y un bloque general ‹gen-…› cambia la actividad en todos los días que la tiene. " +
      "Para agregar algo nuevo: \"siempre\" crea una actividad general de la rutina (dias = lista), \"esta_semana\" una actividad sólo de esta semana. Si el usuario no dijo el alcance y no es obvio, pregúntele.",
    inputSchema: { type: "object", required: ["accion", "alcance"], properties: {
      accion: { type: "string", enum: ["agregar", "cambiar", "quitar", "restaurar"] },
      alcance: { type: "string", enum: ["esta_semana", "siempre"] },
      fecha: { type: "string", description: "Día del bloque (\"hoy\", \"mañana\", AAAA-MM-DD o lunes…domingo de esta semana). Para cambiar/quitar/restaurar y para agregar esta_semana" },
      id: { type: "string", description: "‹id› del bloque (ver_agenda). Para cambiar/quitar/restaurar" },
      todos_sus_dias: { type: "boolean", description: "Con alcance siempre y un bloque ‹gen-…›: aplicar en todos sus días" },
      dias: { type: "array", items: { type: "string" }, description: "Para agregar siempre: días de la semana (lunes…domingo)" },
      titulo: { type: "string" }, hora: { type: "string" }, duracion: { type: "integer" },
      area: { type: "string" }, seccion: { type: "string" }, subseccion: { type: "string" },
    } },
    annotations: Object.assign({}, ESCRIBE, { destructiveHint: true }),
    run(E, a, datos) {
      const semana = a.alcance === "esta_semana";
      const fechaDe = (x) => (DIA_KEY[String(x || "").toLowerCase()] ? E.fechasSemana[E.N.DIAS.findIndex((d) => d.key === DIA_KEY[String(x).toLowerCase()])] : fechaDesde(E, x));
      if (a.accion === "agregar") {
        if (!a.titulo && !a.seccion) throw new Error("Falta el título");
        if (!a.hora) throw new Error("Falta la hora");
        const base = { hora: hora2(a.hora), duracion: durMin(a.duracion, 60), categoria: a.area || "Personal", seccion: a.seccion || a.titulo || "", subseccion: a.subseccion || "", tarea: a.titulo || "" };
        if (semana) {
          const f = fechaDe(a.fecha || "hoy");
          if (E.fechasSemana.indexOf(f) === -1) throw new Error("\"esta_semana\" es para días de esta semana; para otra fecha agende un evento");
          const dayKey = E.N.DIAS[E.N.fechaDeISO(f).getDay()].key;
          const bc = copia(datos["martin:bloques_custom"] || {});
          const nuevo = Object.assign({ origen: "semana", semana: E.semKey, id: "custom-" + Date.now() }, base, { titulo: a.titulo || a.seccion, area: base.categoria, subtareas: [] });
          bc[dayKey] = (bc[dayKey] || []).concat([nuevo]);
          return { cambios: { "martin:bloques_custom": bc }, resumen: "Actividad de la semana: " + nuevo.titulo, texto: "Agregué ‹" + nuevo.id + "› " + nuevo.titulo + " el " + nombreFecha(E, f) + " " + nuevo.hora + ", sólo esta semana." };
        }
        const dias = (a.dias || []).map((d) => DIA_KEY[String(d).toLowerCase()] || (Object.values(DIA_KEY).indexOf(d) !== -1 ? d : null));
        if (!dias.length || dias.some((d) => !d)) throw new Error("Para la rutina diga los días: lunes…domingo");
        const rg = copia(datos["martin:rutina_general"] || []);
        const g = Object.assign({ id: "gen-" + Date.now(), dias }, base, { subtareas: [] });
        rg.push(g);
        return { cambios: { "martin:rutina_general": rg }, resumen: "Rutina nueva: " + (g.tarea || g.seccion), texto: "Agregué a la rutina ‹gen-" + g.id + "› " + (g.tarea || g.seccion) + ": " + dias.map((d) => DIA_LARGO[d]).join(", ") + " " + g.hora + " (" + g.duracion + " min), todas las semanas." };
      }

      // cambiar / quitar / restaurar un bloque existente
      if (!a.id) throw new Error("Falta el ‹id› del bloque");
      const id = String(a.id).replace(/^‹|›$/g, "");
      const cambios = {};
      // Todos sus días: la actividad general en sí (editarRutinaGeneral / eliminarRutinaGeneral)
      if (!semana && a.todos_sus_dias) {
        const rg = copia(datos["martin:rutina_general"] || []);
        const g = rg.find((x) => "gen-" + x.id === id || x.id === id);
        if (!g) throw new Error("todos_sus_dias sólo vale para actividades generales ‹gen-…›");
        if (a.accion === "quitar") {
          return { cambios: { "martin:rutina_general": rg.filter((x) => x !== g) }, resumen: "Quitó de la rutina " + (g.tarea || g.seccion), texto: "Saqué “" + (g.tarea || g.seccion) + "” de la rutina, en todos sus días." };
        }
        const c = camposBloque(a);
        if (c.hora || c.duracion) {   // "la hora por defecto pisa todos los días": se limpian las horas propias de cada día
          const hs = Object.assign({}, g.horarios || {});
          Object.keys(hs).forEach((d) => { hs[d] = Object.assign({}, hs[d]); if (c.hora) delete hs[d].hora; if (c.duracion) delete hs[d].duracion; if (!Object.keys(hs[d]).length) delete hs[d]; });
          g.horarios = hs;
        }
        if (c.hora) g.hora = c.hora; if (c.duracion) g.duracion = c.duracion;
        if (c.titulo) g.tarea = c.titulo; if (c.categoria) g.categoria = c.categoria;
        if (c.seccion !== undefined) g.seccion = c.seccion; if (c.subseccion !== undefined) g.subseccion = c.subseccion;
        if (a.dias) { const ds = a.dias.map((d) => DIA_KEY[String(d).toLowerCase()]).filter(Boolean); if (ds.length) g.dias = ds; }
        return { cambios: { "martin:rutina_general": rg }, resumen: "Rutina: " + (g.tarea || g.seccion), texto: "Cambié “" + (g.tarea || g.seccion) + "” en la rutina: " + (g.dias || []).map((d) => DIA_LARGO[d]).join(", ") + " " + g.hora + " (" + g.duracion + " min)." };
      }

      const f = fechaDe(a.fecha || "hoy");
      if (semana && E.fechasSemana.indexOf(f) === -1) throw new Error("\"esta_semana\" es para días de esta semana");
      const { dayKey, b } = bloqueDelDia(E, f, id);
      if (!b && a.accion !== "restaurar") throw new Error("No hay un bloque ‹" + id + "› el " + nombreFecha(E, f));
      if (b && b.tipo === "gcal") throw new Error("Ese es un evento de Google Calendar: se cambia en Google Calendar (si tiene ese conector, úselo), no en Jarvis");

      if (b && (b.tipo === "evento" || b.tipo === "objetivo")) throw new Error("Ese bloque es un " + b.tipo + ": use " + (b.tipo === "evento" ? "modificar_evento" : "modificar_objetivo_semanal"));
      const idReal = b ? E.N.idBase(b.id) : id;
      const nombre = b ? b.titulo : id;
      const bc = copia(datos["martin:bloques_custom"] || {});
      const propioDeSemana = (bc[dayKey] || []).some((x) => x.id === idReal && x.origen === "semana");
      const ccampos = camposBloque(a);

      if (a.accion === "restaurar") {
        if (semana) {
          const so = copia(datos["martin:semana_overrides"] || {}); const k = E.semKey + "::" + dayKey + "::" + idReal;
          if (!so[k]) throw new Error("Ese bloque no tiene cambios de esta semana");
          delete so[k]; cambios["martin:semana_overrides"] = so;
        } else {
          const ro = copia(datos["martin:rutina_overrides"] || {}); const k = dayKey + "::" + idReal;
          if (!ro[k]) throw new Error("Ese bloque no tiene cambios guardados en la rutina de ese día");
          delete ro[k]; cambios["martin:rutina_overrides"] = ro;
        }
        return { cambios, resumen: "Restauró " + nombre, texto: "“" + nombre + "” vuelve a como estaba en la rutina" + (semana ? " (esta semana)." : ".") };
      }

      const valor = a.accion === "quitar" ? { oculto: true } : ccampos;
      if (a.accion === "cambiar" && !Object.keys(valor).length) throw new Error("No me dijo qué cambiar");
      if (semana && !propioDeSemana) {                          // editarBloqueSemana
        const so = copia(datos["martin:semana_overrides"] || {}); const k = E.semKey + "::" + dayKey + "::" + idReal;
        so[k] = Object.assign({}, so[k] || {}, valor); cambios["martin:semana_overrides"] = so;
      } else if (idReal.indexOf("custom-") === 0) {            // editarBloque, actividad propia
        const l = bc[dayKey] || [];
        if (!l.some((x) => x.id === idReal)) throw new Error("No encontré esa actividad propia");
        bc[dayKey] = a.accion === "quitar" ? l.filter((x) => x.id !== idReal) : l.map((x) => (x.id === idReal ? Object.assign({}, x, valor) : x));
        cambios["martin:bloques_custom"] = bc;
      } else {                                                 // editarBloque, resto de la rutina
        const ro = copia(datos["martin:rutina_overrides"] || {}); const k = dayKey + "::" + idReal;
        ro[k] = Object.assign({}, ro[k] || {}, valor); cambios["martin:rutina_overrides"] = ro;
      }
      const que = a.accion === "quitar" ? "quitado" : Object.keys(ccampos).map((x) => x + " " + ccampos[x]).join(", ");
      const cuando = semana || propioDeSemana ? " sólo esta semana" : " en la rutina de todos los " + DIA_LARGO[dayKey];
      return { cambios, resumen: "Rutina " + nombre + ": " + que + cuando, texto: "“" + nombre + "”: " + que + "," + cuando + "." + (a.accion === "quitar" ? " Se puede volver con accion \"restaurar\"." : "") };
    },
  },
  {
    name: "modificar_suenos", title: "Modificar I have a dream",
    description: "Objetivos de largo plazo: crear un objetivo (área existente; sección y subsección se crean si no existen), cambiarlo (título, fecha, descripción, importancia, avance, cumplido), agregar un hito o cambiar uno (título, fecha, cumplido). " +
      "La fecha de un objetivo con hitos fechados la pone su último hito, como en la app. Los ‹id› salen de ver_suenos.",
    inputSchema: { type: "object", required: ["accion"], properties: {
      accion: { type: "string", enum: ["crear_objetivo", "cambiar_objetivo", "agregar_hito", "cambiar_hito", "borrar_hito"] },
      id: { type: "string", description: "‹id› del objetivo (o del hito para cambiar_hito/borrar_hito)" },
      area: { type: "string" }, seccion: { type: "string" }, subseccion: { type: "string" },
      titulo: { type: "string" }, descripcion: { type: "string" }, fecha: { type: "string", description: "AAAA-MM-DD, o \"\" para sacarla" },
      importancia: { type: "string", enum: ["alta", "media", "baja"] }, cumplido: { type: "boolean" },
      meta: { type: "number" }, valor: { type: "number" }, unidad: { type: "string" },
      hitos: { type: "array", items: { type: "object", properties: { titulo: { type: "string" }, fecha: { type: "string" } } }, description: "Para crear_objetivo" },
    } },
    annotations: Object.assign({}, ESCRIBE, { destructiveHint: true }),
    run(E, a, datos) {
      const m = copia(datos["martin:lp_model_v3"]);
      if (!m || m.version !== 3) throw new Error("Este Jarvis todavía no tiene armado \"I have a dream\": ábralo una vez en la app.");
      const hoy = E.N.fechaISOde(E.ahora);
      const nid = (p) => p + "-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 5);
      const fechaOpc = (x) => (x === undefined ? undefined : (x === "" || x === null ? null : fechaDesde(E, x)));
      const guardar = (texto, resumen) => ({ cambios: { "martin:lp_model_v3": E.N.normalizarFechasLP(m) }, resumen, texto });
      const cumplir = (x, v) => { x.completado = !!v; x.fecha_completado = v ? (x.fecha_completado || hoy) : null; };

      if (a.accion === "crear_objetivo") {
        if (!a.titulo) throw new Error("Falta el título");
        const ar = (m.areas || []).find((x) => normTxt(x.nombre) === normTxt(a.area));
        if (!ar) throw new Error("No existe el área “" + (a.area || "") + "”. Hay: " + (m.areas || []).map((x) => x.nombre).join(", "));
        let padreTipo = "area", padreId = ar.id, ruta = [ar.nombre];
        if (a.seccion) {
          let s = m.secciones.find((x) => x.areaId === ar.id && normTxt(x.nombre) === normTxt(a.seccion));
          if (!s) { s = { id: nid("s"), areaId: ar.id, nombre: String(a.seccion).trim(), descripcion: "", orden: m.secciones.filter((x) => x.areaId === ar.id).length }; m.secciones.push(s); }
          padreTipo = "seccion"; padreId = s.id; ruta.push(s.nombre);
          if (a.subseccion) {
            let ss = m.subsecciones.find((x) => x.seccionId === s.id && normTxt(x.nombre) === normTxt(a.subseccion));
            if (!ss) { ss = { id: nid("ss"), seccionId: s.id, nombre: String(a.subseccion).trim(), orden: m.subsecciones.filter((x) => x.seccionId === s.id).length }; m.subsecciones.push(ss); }
            padreTipo = "subseccion"; padreId = ss.id; ruta.push(ss.nombre);
          }
        }
        const o = { id: nid("o"), padreTipo, padreId, titulo: String(a.titulo).trim(), descripcion: a.descripcion || "", fecha_objetivo: fechaOpc(a.fecha) || null,
          unidad: a.unidad || "", meta: a.meta != null ? a.meta : null, importancia: a.importancia || "media", completado: false, fecha_completado: null, valor: 0,
          hitos: (a.hitos || []).filter((h) => h && h.titulo).map((h) => ({ id: nid("h"), titulo: String(h.titulo).trim(), fecha_objetivo: fechaOpc(h.fecha) || null, completado: false, fecha_completado: null, meta: null, valor: 0, unidad: "" })),
          orden: 9999 };
        m.objetivos.push(o);
        return guardar("Creé ‹" + o.id + "› " + o.titulo + " en " + ruta.join(" › ") + (o.hitos.length ? ", con " + o.hitos.length + " hito(s)" : "") + ".", "Sueño nuevo: " + o.titulo);
      }
      const id = String(a.id || "").replace(/^‹|›$/g, "");
      if (!id) throw new Error("Falta el ‹id›");
      if (a.accion === "cambiar_hito" || a.accion === "borrar_hito") {
        const o = m.objetivos.find((x) => (x.hitos || []).some((h) => h.id === id));
        if (!o) throw new Error("No encontré el hito ‹" + id + "›");
        if (a.accion === "borrar_hito") { const h = o.hitos.find((x) => x.id === id); o.hitos = o.hitos.filter((x) => x.id !== id); return guardar("Borré el hito “" + h.titulo + "” de “" + o.titulo + "”.", "Borró hito " + h.titulo); }
        const h = o.hitos.find((x) => x.id === id);
        if (a.titulo) h.titulo = String(a.titulo).trim();
        if (a.fecha !== undefined) h.fecha_objetivo = fechaOpc(a.fecha);
        if (a.cumplido !== undefined) cumplir(h, a.cumplido);
        return guardar("Hito “" + h.titulo + "” de “" + o.titulo + "” actualizado" + (h.completado ? " (☑)" : "") + ".", "Hito " + h.titulo);
      }
      const o = m.objetivos.find((x) => x.id === id);
      if (!o) throw new Error("No encontré el objetivo ‹" + id + "›");
      if (a.accion === "agregar_hito") {
        if (!a.titulo) throw new Error("Falta el título del hito");
        const h = { id: nid("h"), titulo: String(a.titulo).trim(), fecha_objetivo: fechaOpc(a.fecha) || null, completado: false, fecha_completado: null, meta: null, valor: 0, unidad: "" };
        o.hitos = (o.hitos || []).concat([h]);
        return guardar("Agregué el hito ‹" + h.id + "› “" + h.titulo + "” a “" + o.titulo + "”.", "Hito nuevo: " + h.titulo);
      }
      if (a.titulo) o.titulo = String(a.titulo).trim();
      if (a.descripcion !== undefined) o.descripcion = a.descripcion;
      if (a.fecha !== undefined) o.fecha_objetivo = fechaOpc(a.fecha);
      if (a.importancia) o.importancia = a.importancia;
      if (a.meta !== undefined) o.meta = a.meta; if (a.valor !== undefined) o.valor = a.valor; if (a.unidad !== undefined) o.unidad = a.unidad;
      if (a.cumplido !== undefined) cumplir(o, a.cumplido);
      const ult = E.N.fechaUltimoHitoLP(o);
      return guardar("“" + o.titulo + "” actualizado." + (a.fecha !== undefined && ult && ult !== o.fecha_objetivo ? " Ojo: la fecha la pone su último hito (" + ult + "), como en la app." : ""), "Sueño " + o.titulo);
    },
  },
);


// ─── El corte del domingo 10:00, cuando la app todavía no lo hizo ──────────
// Copia del efecto de la app (corte_objetivos + desagendarObjetivosSueltos):
// los objetivos con día que no están acoplados a la rutina (o están
// archivados) vuelven a "sin fecha"; los cumplidos y las recurrentes no se
// tocan. Lo de la semana encima de la rutina (semana_overrides, actividades
// de la semana) ya lo poda armarEstado al leer. Si nunca hubo corte, no hace
// nada: la app anota el primero sin desagendar.
function corteSemanalPendiente(datos, esDueno) {
  const ultimo = datos["martin:corte_objetivos"];
  if (!ultimo) return null;
  const ahora = ahoraArgentina();
  const N0 = crearNucleo({ esDueno });
  const corteLocal = N0.ultimoCorteSemanal(ahora);
  const corte = new Date(corteLocal.getTime() - DESFASE_AR_MIN * 60000).toISOString();   // como lo guarda el navegador
  if (ultimo >= corte) return null;
  const E = armarEstado(datos, { esDueno, ahora });
  const sueltos = E.objetivos.filter((o) => !!(o && o.dia && !o.completado && !o.esRecurrente && o.recurrencia !== "mensual" &&
    String(o.id).indexOf("rec-") !== 0 && (o.archivado || !N0.acopleVigente(o))));
  const d = Object.assign({}, datos);
  Object.defineProperty(d, "__updateTime", { value: datos.__updateTime, enumerable: false });
  const claves = ["martin:corte_objetivos"];
  d["martin:corte_objetivos"] = corte;
  if (sueltos.length) {
    const asg = copia(datos["martin:asignaciones"] || {});
    sueltos.forEach((o) => { asg[o.id] = { dia: null, hora: null, quitado: true }; });
    d["martin:asignaciones"] = asg; claves.push("martin:asignaciones");
    const ids = new Set(sueltos.map((o) => String(o.id)));
    const man = copia(datos["martin:objetivos_manuales"] || []);
    let tocoMan = false;
    man.forEach((m, i) => { if (ids.has(String(m.id))) { man[i] = Object.assign({}, m, { dia: null, hora: null, acople: null, acoples: null }); tocoMan = true; } });
    if (tocoMan) { d["martin:objetivos_manuales"] = man; claves.push("martin:objetivos_manuales"); }
  }
  return { datos: d, claves, sueltos: sueltos.length };
}
