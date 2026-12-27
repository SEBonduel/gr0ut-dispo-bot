/**
 * Essai à blanc de la synchro des pseudos (src/pseudos.js) : lit Discord et Wargaming,
 * affiche ce que le bot ferait, ne modifie rien (ni pseudo, ni KV).
 * Les liens déjà enregistrés dans KV ne sont pas lus : c'est le résultat d'un premier passage.
 *
 * Usage : node --env-file=.dev.vars src/pseudos-check.js [--tout]
 */
import fs from "node:fs";
import { staleWaiting } from "./sas.js";
import { pseudoConfig, fetchRoster, fetchGuild, planPseudos } from "./pseudos.js";

// Les vars du worker (PSEUDO_*) sont lues dans wrangler.toml.
const toml = fs.readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
const env = { ...process.env };
for (const [, k, v] of toml.matchAll(/^(PSEUDO_\w+|SAS_\w+|DISCORD_APP_ID)\s*=\s*"([^"]*)"/gm)) env[k] ??= v;

const cfg = pseudoConfig(env);
const roster = await fetchRoster(env, cfg);
const guild = await fetchGuild(env, cfg);
const plan = planPseudos({ ...guild, roster, links: {}, cfg });
const all = process.argv.includes("--tout");
const show = (title, list, fmt) => {
  console.log(`\n## ${title} (${list.length})`);
  for (const e of all ? list : list.slice(0, 12)) console.log("  " + fmt(e));
  if (!all && list.length > 12) console.log(`  ... (${list.length - 12} de plus, --tout pour tout voir)`);
};
console.log(`Effectif WG : ${Object.keys(roster).length} joueurs, ${plan.linked} membres Discord rattachés`);
show("Renommages", plan.renames, (e) => `${e.from}  ->  ${e.to}   (${e.why})`);
show("À renommer à la main", plan.blocked, (e) => `${e.from}  ->  ${e.to}`);
show("Rôle Soldats mais introuvable", plan.unknown,
  (e) => `${e.display} {${e.sold}}${e.suggestion ? `  peut-être ${e.suggestion.name} [${e.suggestion.tag}]` : ""}`);
show("Tag sans rôle et hors clans", plan.orphanTag, (e) => e.display);
show("En jeu dans un clan, sans rôle Soldats", plan.noRole, (e) => `${e.display} : ${e.name} [${e.tag}]`);
show("Rôle différent du clan en jeu", plan.roleFix, (e) => `${e.name} [${e.tag}] a {${e.has}}`);
show("Dans un clan en jeu, introuvable sur Discord", plan.missing, (e) => `${e.name} [${e.tag}]`);
show("Doublons", plan.duplicates, (e) => `${e.display} : ${e.name}`);

// Sas : qui sera expulsé, et quand (rien n'est fait ici).
const waiting = staleWaiting(guild.members, env);
const byDay = {};
for (const w of waiting) { const d = new Date(w.due).toISOString().slice(0, 10); byDay[d] = (byDay[d] || 0) + 1; }
console.log(`\n## Sas : "En attente" comme seul rôle (${waiting.length}), expulsion prévue le`);
for (const [d, n] of Object.entries(byDay)) console.log(`  ${d} : ${n}${Date.parse(d) <= Date.now() ? "  <= dès le prochain passage" : ""}`);
