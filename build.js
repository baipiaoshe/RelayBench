import { readFileSync, writeFileSync } from "node:fs";
const read = (name) => readFileSync("src/" + name, "utf8");
const effortSrc = read("effort.js").replace(/^export\s+/gm, "");
const html = read("index.html")
  .replace("/*style*/", () => read("style.css"))
  .replace("/*app*/", () => `${effortSrc}\n${read("app.js")}`);
const csp =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https: http:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
const htmlHeaders = {
  "content-type": "text/html;charset=utf-8",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "content-security-policy": csp,
};
writeFileSync(
  "worker.js",
  `import {api} from './src/api.js';export default {fetch(req,env){return new URL(req.url).pathname==='/'?new Response(${JSON.stringify(html)},{headers:${JSON.stringify(htmlHeaders)}}):api(req,env)}}`,
);
