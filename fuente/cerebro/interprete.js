// ─── Intérprete de órdenes habladas (copia de lo que corre en jarvis-cerebro.js) ───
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
