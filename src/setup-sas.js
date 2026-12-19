/**
 * Met en place le sas d'entrée du serveur (voir src/sas.js). Trois étapes, à lancer dans
 * l'ordre ; chacune peut être relancée sans risque (ce qui est déjà fait est laissé) :
 *
 *   prepare : crée le rôle "Candidat" avec les permissions qu'avait "Invités" (et les mêmes
 *             réglages par salon), puis remplit les SAS_* de wrangler.toml.
 *             -> ensuite : npx wrangler deploy
 *   panel   : poste (ou met à jour) le panneau à deux boutons dans 📕Règlement.
 *   lock    : renomme "Invités" en "En attente", lui retire toutes ses permissions et ne
 *             lui laisse que la lecture des salons de la catégorie Accueil.
 *   unlock  : retour arrière de lock (rôle "Invités" avec ses permissions d'origine).
 *
 * Usage : node --env-file=.dev.vars src/setup-sas.js <prepare|panel|lock|unlock>
 * Variables (.dev.vars) : GUILD_ID, DISCORD_TOKEN
 */
import { readFileSync, writeFileSync } from "node:fs";
import { sasPanel } from "./sas.js";

const GUILD = process.env.GUILD_ID;
const TOKEN = process.env.DISCORD_TOKEN;
const step = process.argv[2];
if (!GUILD || !TOKEN || !["prepare", "panel", "lock", "unlock"].includes(step)) {
  console.error("Usage : node --env-file=.dev.vars src/setup-sas.js <prepare|panel|lock|unlock>");
  process.exit(1);
}

// Repères du serveur (ids stables : un renommage ne les change pas).
const WAITING_ROLE = "1290668576956612748";   // "Invités" -> "En attente"
const LEGION_ROLE = "804626167708516383";     // Légionnaires (existant)
const RECRUITER_ROLE = "804699000628445185";  // Recruteur (pingué à chaque demande)
const RECRUIT_CHANNEL = "1396076065817886851"; // ✪-Recrutement
const WELCOME_CATEGORY = "1549357135559659581"; // ────────── Accueil ──────────
const PANEL_CHANNEL = "804699354941489232";   // 📕Règlement
// Permissions du rôle Invités avant le sas : Voir, Écrire, Historique, Se connecter, Parler.
const GUEST_PERMS = "36768768";
// Seul salon hors accueil où Invités avait une autorisation en propre (voir + se connecter
// à 💤 AFK) : retirée par lock, remise par unlock.
const GUEST_ALLOWS = { "814992054764961822": "1049600" };
const WAITING_NAME = "En attente";
const GUEST_NAME = "Invités";
const CANDIDATE_NAME = "Candidat";

const VIEW = 1n << 10n, HISTORY = 1n << 16n;
const API = "https://discord.com/api/v10";

async function api(method, path, body) {
  for (;;) {
    const r = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bot ${TOKEN}`,
        "content-type": "application/json",
        "X-Audit-Log-Reason": encodeURIComponent("Mise en place du sas d'entrée"),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 429) {
      const { retry_after = 1 } = await r.json();
      await new Promise((ok) => setTimeout(ok, retry_after * 1000 + 100));
      continue;
    }
    if (!r.ok) throw new Error(`${method} ${path} : ${r.status} ${(await r.text()).slice(0, 300)}`);
    return r.status === 204 ? null : r.json();
  }
}

const report = [];
const roles = await api("GET", `/guilds/${GUILD}/roles`);
const channels = await api("GET", `/guilds/${GUILD}/channels`);
const waiting = roles.find((r) => r.id === WAITING_ROLE);
if (!waiting) throw new Error("Rôle Invités / En attente introuvable.");

if (step === "prepare") {
  let candidate = roles.find((r) => r.name === CANDIDATE_NAME);
  if (candidate) {
    report.push(`= rôle ${CANDIDATE_NAME} (${candidate.id}) déjà là`);
  } else {
    candidate = await api("POST", `/guilds/${GUILD}/roles`, {
      name: CANDIDATE_NAME, permissions: GUEST_PERMS, color: waiting.color,
      hoist: waiting.hoist, mentionable: waiting.mentionable,
    });
    // Juste au-dessus de l'ancien rôle Invités dans la liste.
    await api("PATCH", `/guilds/${GUILD}/roles`, [{ id: candidate.id, position: waiting.position + 1 }]);
    report.push(`+ rôle ${CANDIDATE_NAME} (${candidate.id}), mêmes permissions que ${waiting.name}`);
  }
  // Mêmes réglages par salon que le rôle Invités (surtout des "ne voit pas").
  let copied = 0;
  for (const c of channels) {
    const ow = (c.permission_overwrites || []).find((o) => o.id === WAITING_ROLE);
    if (!ow) continue;
    const mine = (c.permission_overwrites || []).find((o) => o.id === candidate.id);
    if (mine && mine.allow === ow.allow && mine.deny === ow.deny) continue;
    await api("PUT", `/channels/${c.id}/permissions/${candidate.id}`,
      { type: 0, allow: ow.allow, deny: ow.deny });
    copied++;
  }
  report.push(`~ ${copied} salon(s) : réglages de ${waiting.name} recopiés sur ${CANDIDATE_NAME}`);

  const tomlPath = new URL("../wrangler.toml", import.meta.url);
  let toml = readFileSync(tomlPath, "utf8");
  const vars = [
    ["SAS_WAITING_ROLE_ID", WAITING_ROLE], ["SAS_CANDIDATE_ROLE_ID", candidate.id],
    ["SAS_LEGION_ROLE_ID", LEGION_ROLE], ["SAS_RECRUIT_CHANNEL_ID", RECRUIT_CHANNEL],
    ["SAS_PING", RECRUITER_ROLE],
  ];
  if (!/^SAS_WAITING_ROLE_ID = /m.test(toml)) {
    toml = toml.trimEnd() + "\n" + [
      "# Sas d'entrée (src/sas.js, mis en place par src/setup-sas.js) : rôle des nouveaux",
      "# (\"En attente\"), rôles donnés par les recruteurs après un clic sur le panneau de",
      "# 📕Règlement (Candidat, Légionnaires), salon où arrivent les demandes (✪-Recrutement)",
      "# et rôle pingué à chaque demande (Recruteur ; \"\" pour ne pinger personne).",
      ...vars.map(([k, v]) => `${k} = "${v}"`),
    ].join("\n") + "\n";
  } else {
    for (const [k, v] of vars) toml = toml.replace(new RegExp(`^${k} = ".*"$`, "m"), `${k} = "${v}"`);
  }
  writeFileSync(tomlPath, toml);
  report.push("~ wrangler.toml : SAS_* remplis (reste à déployer)");
}

if (step === "panel") {
  const recent = await api("GET", `/channels/${PANEL_CHANNEL}/messages?limit=50`);
  const mine = recent.find((m) =>
    (m.components || []).some((row) => (row.components || []).some((b) => (b.custom_id || "").startsWith("sas:ask:"))));
  if (mine) {
    await api("PATCH", `/channels/${PANEL_CHANNEL}/messages/${mine.id}`, sasPanel());
    report.push(`~ panneau mis à jour (message ${mine.id})`);
  } else {
    const m = await api("POST", `/channels/${PANEL_CHANNEL}/messages`, sasPanel());
    report.push(`+ panneau posté dans 📕Règlement (message ${m.id})`);
  }
}

if (step === "lock") {
  await api("PATCH", `/guilds/${GUILD}/roles/${WAITING_ROLE}`, { name: WAITING_NAME, permissions: "0" });
  report.push(`~ rôle ${waiting.name} -> ${WAITING_NAME}, aucune permission générale`);
  // Lecture seule de l'accueil : la catégorie et chacun de ses salons (texte : voir + lire
  // l'historique ; vocal : voir seulement, sans pouvoir s'y connecter).
  const welcome = channels.filter((c) => c.id === WELCOME_CATEGORY || c.parent_id === WELCOME_CATEGORY);
  for (const c of welcome) {
    const allow = c.type === 2 ? VIEW : VIEW | HISTORY;
    await api("PUT", `/channels/${c.id}/permissions/${WAITING_ROLE}`,
      { type: 0, allow: allow.toString(), deny: "0" });
  }
  report.push(`~ ${welcome.length} salon(s) d'accueil visibles en lecture seule pour ${WAITING_NAME}`);
  for (const id of Object.keys(GUEST_ALLOWS)) {
    const c = channels.find((x) => x.id === id);
    const ow = (c?.permission_overwrites || []).find((o) => o.id === WAITING_ROLE);
    if (!ow || ow.allow === "0") continue;
    await api("PUT", `/channels/${id}/permissions/${WAITING_ROLE}`, { type: 0, allow: "0", deny: ow.deny });
    report.push(`~ ${c.name} : autorisation propre à ${waiting.name} retirée`);
  }
  // Garde-fou : aucune autre autorisation en propre ne doit rester hors accueil.
  const left = channels.filter((c) => !welcome.includes(c) && !(c.id in GUEST_ALLOWS) &&
    (c.permission_overwrites || []).some((o) => o.id === WAITING_ROLE && o.allow !== "0"));
  if (left.length) report.push(`! à vérifier, autorisations restantes : ${left.map((c) => c.name).join(", ")}`);
}

if (step === "unlock") {
  await api("PATCH", `/guilds/${GUILD}/roles/${WAITING_ROLE}`, { name: GUEST_NAME, permissions: GUEST_PERMS });
  const welcome = channels.filter((c) => c.id === WELCOME_CATEGORY || c.parent_id === WELCOME_CATEGORY);
  for (const c of welcome) await api("DELETE", `/channels/${c.id}/permissions/${WAITING_ROLE}`);
  for (const [id, allow] of Object.entries(GUEST_ALLOWS)) {
    const ow = (channels.find((x) => x.id === id)?.permission_overwrites || []).find((o) => o.id === WAITING_ROLE);
    await api("PUT", `/channels/${id}/permissions/${WAITING_ROLE}`, { type: 0, allow, deny: ow?.deny || "0" });
  }
  report.push(`~ rôle remis en ${GUEST_NAME} avec ses permissions d'origine, accueil remis comme avant`);
}

console.log(report.join("\n"));
