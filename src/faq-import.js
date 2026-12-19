/**
 * Importe une liste de questions-réponses dans la FAQ du chatbot (KV du worker en ligne).
 *
 * Usage : node src/faq-import.js questions.txt [--remplacer]
 *   sans option : ajoute les fiches à la FAQ existante ;
 *   --remplacer : la FAQ ne contient plus que les fiches du fichier.
 *
 * Format du fichier (texte) : une ligne "Q: ..." puis une ligne "R: ...". La réponse peut
 * continuer sur plusieurs lignes, jusqu'au "Q:" suivant.
 *
 *   Q: Quand ont lieu les Jeux de guerre ?
 *   R: Le samedi à 22h. Le sondage de dispo est posté le vendredi à 10h.
 *
 *   Q: Comment rejoindre le clan ?
 *   R: Va dans le salon Postuler...
 *
 * Il faut être connecté à Cloudflare (npx wrangler login) : le script calcule les vecteurs
 * avec Workers AI (bge-m3) puis écrit la clé KV "faq" avec wrangler.
 */
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { getPlatformProxy } from "wrangler";
import { parseFaqText, embed, entryText, encodeVec } from "./faq.js";

const [file, flag] = process.argv.slice(2);
if (!file) {
  console.error("Usage : node src/faq-import.js questions.txt [--remplacer]");
  process.exit(1);
}
const replace = flag === "--remplacer";
const fresh = parseFaqText(readFileSync(file, "utf8"));
if (!fresh.length) {
  console.error("Aucune fiche trouvée : chaque fiche = une ligne \"Q: ...\" puis une ligne \"R: ...\".");
  process.exit(1);
}

const cwd = new URL("..", import.meta.url).pathname;
const wrangler = (...args) =>
  execFileSync("npx", ["wrangler", ...args, "--binding", "DISPO", "--remote"], { cwd, encoding: "utf8" });

// FAQ actuelle. On vérifie d'abord que la clé existe : une lecture ratée ne doit jamais
// faire écraser la FAQ par le seul contenu du fichier.
let faq = { next: 1, entries: [] };
if (!replace) {
  const keys = JSON.parse(wrangler("kv", "key", "list", "--prefix", "faq"));
  if (keys.some((k) => k.name === "faq")) faq = JSON.parse(wrangler("kv", "key", "get", "faq", "--text"));
}
if (replace) faq.entries = [];

const { env, dispose } = await getPlatformProxy({ configPath: join(cwd, "wrangler.toml") });
try {
  const vectors = await embed(env, fresh.map(entryText));
  fresh.forEach((e, k) => faq.entries.push({ n: faq.next++, q: e.q, a: e.a, v: encodeVec(vectors[k]) }));
} finally {
  await dispose();
}

const tmp = join(mkdtempSync(join(tmpdir(), "faq-")), "faq.json");
writeFileSync(tmp, JSON.stringify(faq));
wrangler("kv", "key", "put", "faq", "--path", tmp);

console.log(`${fresh.length} fiche(s) importée(s), ${faq.entries.length} au total dans la FAQ :`);
for (const e of faq.entries) console.log(`  n°${e.n}  ${e.q}`);
