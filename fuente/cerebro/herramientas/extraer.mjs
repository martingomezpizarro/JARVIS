// Extrae del dashboard (única fuente de verdad) las funciones/constantes
// top-level que necesita el cerebro, con su cierre transitivo de dependencias.
import fs from "fs";
import { parse } from "@babel/parser";
import traverseMod from "@babel/traverse";
const traverse = traverseMod.default;
const [,, html, raices, salida, saltear = ""] = process.argv;
const SALTEAR = new Set(saltear.split(",").filter(Boolean));
const src = fs.readFileSync(html, "utf8");
let best = "";
for (const m of src.matchAll(/<script type="text\/babel"[^>]*>([\s\S]*?)<\/script>/g)) if (m[1].length > best.length) best = m[1];
const ast = parse(best, { sourceType: "script", plugins: ["jsx"], errorRecovery: true });
const top = new Map(); // nombre -> {node,start,end}
for (const st of ast.program.body) {
  if (st.type === "FunctionDeclaration" && st.id) top.set(st.id.name, st);
  if (st.type === "VariableDeclaration") for (const d of st.declarations) if (d.id.type === "Identifier") top.set(d.id.name, st);
}
const refs = (node) => {
  const out = new Set();
  traverse(node, { noScope: false, Identifier(p) { if (p.isReferencedIdentifier() && top.has(p.node.name)) out.add(p.node.name); },
    JSXIdentifier(p) { if (top.has(p.node.name)) out.add("JSX:" + p.node.name); } }, null, null);
  return out;
};
// traverse necesita un File; envolvemos
const refsDe = (st) => { const f = { type: "File", program: { type: "Program", body: [st], sourceType: "script", directives: [] } }; return refs(f); };
const pedidas = raices.split(",");
const vistos = new Set(), cola = [...pedidas], jsx = new Set();
while (cola.length) {
  const n = cola.shift(); if (vistos.has(n) || SALTEAR.has(n)) continue; vistos.add(n);
  const st = top.get(n); if (!st) { console.error("NO ENCONTRADA:", n); continue; }
  for (const r of refsDe(st)) { if (r.startsWith("JSX:")) jsx.add(n + "→" + r); else if (!vistos.has(r)) cola.push(r); }
}
const stmts = [...new Set([...vistos].map((n) => top.get(n)).filter(Boolean))].sort((a, b) => a.start - b.start);
const cuerpo = stmts.map((s) => best.slice(s.start, s.end)).join("\n\n");
fs.writeFileSync(salida, cuerpo);
console.log("extraídas:", stmts.length, "declaraciones,", cuerpo.length, "bytes");
console.log("nombres:", [...vistos].sort().join(", "));
if (jsx.size) console.log("CON JSX (revisar):", [...jsx].join(", "));
