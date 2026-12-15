# Código fuente de Jarvis

La app publicada (raíz del repo) se compila desde `dashboard-martin.html` con `construir_app.py`.

- `dashboard-martin.html` — el dashboard (única fuente de verdad de la lógica de agenda).
- `cerebro/` — el Worker de Cloudflare (`jarvis-cerebro`).
  - `fuente/cerebro.js` se escribe a mano; `herramientas/construir_cerebro.mjs` le suma el núcleo
    extraído del dashboard y produce `jarvis-cerebro.js`, el archivo que se pega en Cloudflare.

No se suben acá: credenciales, tokens, ni la regla de Firestore (tiene la lista de mails autorizados).
