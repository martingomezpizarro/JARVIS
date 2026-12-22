// Arma cerebro/jarvis-cerebro.js (el único archivo que se pega en Cloudflare):
//   cerebro/fuente/cerebro.js   (escrito a mano)
// + núcleo extraído del dashboard (generado, ver extraer.mjs)
// Uso: node construir_cerebro.mjs <dashboard-martin.html> <carpeta cerebro>
import fs from "fs"; import path from "path"; import { execFileSync } from "child_process";
import { fileURLToPath } from "url";
const aca = path.dirname(fileURLToPath(import.meta.url));
const [,, html, dir] = process.argv;
const RAICES = ["buildDayAgenda","objetivosVigentes","choquesDeAgenda","semanaKeyDe","fechaISOde","fechaDeISO","getWeekDates",
  "completadoKey","materializarRecurrencia","recurrentesComoObjetivos","pendientesDelDia","podarSemanaVencida","franjasParaObjetivo",
  "acoplesDe","idBase","fechaUltimoHitoLP","normalizarFechasLP","modeloATaxonomia","itemTitulo","itemArea","itemSubarea",
  "RUTINA_LABORAL_DEFAULT","RUTINA_EXTRAS_DEFAULT","OBJETIVOS_DEFAULT","RECURRENTES_DEFAULT","TAXONOMIA_DEFAULT","DIAS","weekKeyOf","timeToMinutes","minutesToTime","ultimoCorteSemanal","acopleVigente","marcaViva","marcaAlDia","cruceReal","estaArchivado","periodoRec","hitoCompleto"];
// Lo que el núcleo reemplaza por su cuenta (ver plantilla-nucleo.js): íconos de pantalla y el guardado.
const SALTEAR = ["saveState","Heart","Sparkles","Users","Briefcase","Brain","Dumbbell","Coffee","Rocket","Target","TrendingUp"];
const tmp = path.join(aca, ".nucleo-crudo.js");
const log = execFileSync("node", [path.join(aca, "extraer.mjs"), html, RAICES.join(","), tmp, SALTEAR.join(",")]).toString();
let codigo = fs.readFileSync(tmp, "utf8");
// Lo único del dashboard que el cerebro NO puede usar tal cual: ninguna otra cosa se toca.
if (/\bReact\b|useState|useEffect|document\./.test(codigo)) throw new Error("El núcleo arrastró código de pantalla; revisar raíces");
const sangria = codigo.split("\n").map((l) => (l ? "  " + l : l)).join("\n");
const exports = RAICES.join(", ");
const origenMtime = fs.statSync(html).mtime.toISOString().slice(0, 16).replace("T", " ");
const nucleo = fs.readFileSync(path.join(aca, "plantilla-nucleo.js"), "utf8")
  .replace("@@ORIGEN@@", "modificado " + origenMtime)
  .replace("@@FECHA@@", new Date().toISOString().slice(0, 16).replace("T", " "))
  .replace("@@CODIGO@@", () => sangria)
  .replace("@@EXPORTS@@", exports);
fs.writeFileSync(path.join(dir, "nucleo.generado.js"), nucleo);
const fuente = path.join(dir, "fuente", "cerebro.js");
if (fs.existsSync(fuente)) {
  const base = fs.readFileSync(fuente, "utf8");
  if (!base.includes("/*@@NUCLEO@@*/")) throw new Error("fuente/cerebro.js no tiene la marca /*@@NUCLEO@@*/");
  fs.writeFileSync(path.join(dir, "jarvis-cerebro.js"), base.replace("/*@@NUCLEO@@*/", () => nucleo));
  console.log("OK → jarvis-cerebro.js");
}
fs.unlinkSync(tmp);
console.log(log.trim());
