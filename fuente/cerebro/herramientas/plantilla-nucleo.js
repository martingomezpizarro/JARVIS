// ═══════════════════════════════════════════════════════════════════════════
//  NÚCLEO DE JARVIS — GENERADO AUTOMÁTICAMENTE, NO EDITAR A MANO
//  Origen: dashboard-martin.html (@@ORIGEN@@)
//  Generado: @@FECHA@@ por construir_cerebro.mjs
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
@@CODIGO@@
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
    @@EXPORTS@@
  };
}
