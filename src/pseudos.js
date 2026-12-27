/**
 * Pseudos Discord alignés sur les pseudos en jeu.
 *
 * Règle du serveur : un membre d'un des 4 clans s'appelle sur Discord
 *   "<pseudo en jeu> [<TAG>]"   (un seul espace, TAG avec un zéro : GR0UT, pas GROUT).
 *
 * Deux fois par jour (cron du worker) le bot :
 *   1. relit l'effectif des 4 clans chez Wargaming (id de compte, pseudo, clan) et le garde
 *      dans KV : un joueur qui se renomme en jeu ou change de clan est suivi par son id ;
 *   2. rattache chaque membre Discord à son compte WG (lien gardé dans KV) : pseudo
 *      identique, ou identique aux majuscules / tirets / "O" à la place de "0" près.
 *      Seuls les membres qui ont un rôle Soldats sont rattachés tout seuls ;
 *   3. renomme ceux dont le pseudo Discord n'est pas à la norme (PSEUDO_MAX_RENAMES par
 *      passage, la suite au passage suivant) ;
 *   4. le lundi à 10h (Paris), poste dans PSEUDO_REPORT_CHANNEL_ID ce qu'il a renommé
 *      dans la semaine et ce qui reste à faire à la main.
 *
 * Rôles Soldats : le bot ne les corrige que dans un cas (décidé le 27/12/2026) : le membre
 * est rattaché à un joueur présent dans un des clans suivis, mais son rôle Soldats est
 * celui d'un autre clan. Il donne alors le bon rôle et retire l'autre (PSEUDO_MAX_ROLE_FIXES
 * membres par passage). Joueurs partis ou introuvables : il signale seulement.
 *
 * Multi-comptes : un membre peut avoir d'autres comptes en jeu que son compte principal
 * (celui de son pseudo Discord). /pseudos multi-ajouter les rattache à lui (KV pseudo:alts,
 * par id de compte) et lui donne le rôle PSEUDO_MULTI_ROLE_ID ; ces comptes ne sont alors
 * plus signalés comme "introuvables sur Discord".
 *
 * Commande /pseudos (Gérer les pseudos) : verifier, rapport, actualiser (nouveau passage
 * + réécriture sur place du dernier rapport publié), lier, delier, multi-ajouter,
 * multi-retirer, multi-liste.
 *
 * Vars (wrangler.toml) : PSEUDO_CLANS ("TAG:id du clan WG:id du rôle Soldats", séparés par
 *   des virgules), PSEUDO_GUILD_ID, PSEUDO_REPORT_CHANNEL_ID, PSEUDO_RENAMES_CHANNEL_ID
 *   (liste des renommages faits), PSEUDO_MAX_RENAMES.
 * Secret facultatif : WG_APP_ID (API officielle ; sans lui, le bot lit le portail des clans).
 * KV DISPO : pseudo:report (messages du dernier rapport), pseudo:roster, pseudo:links, pseudo:alts ({ idCompte: { u: idDiscord, n: pseudo } }), pseudo:log, pseudo:wglog, pseudo:reported,
 *   pseudo:last.
 */

const API = "https://discord.com/api/v10";
const MANAGE_NICKNAMES = 1n << 27n;
const ADMIN = 1n << 3n;
const NICK_MAX = 32;
const LOG_MAX = 400;

const code = (s) => `\`${String(s).replace(/`/g, "'")}\``;
// Comparaison souple : sans majuscules, "o" = "0", sans ponctuation ni espaces.
export const norm = (s) => String(s).toLowerCase().replace(/o/g, "0").replace(/[^a-z0-9]/g, "");
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function pseudoConfig(env) {
  const clans = (env.PSEUDO_CLANS || "").split(",").map((s) => s.trim()).filter(Boolean)
    .map((s) => { const [tag, clanId, roleId] = s.split(":"); return { tag, clanId, roleId }; });
  // "[GR0UT]", "(grout)", "[ GROUT ]"... : O et 0 confondus, crochets ou parenthèses.
  const alt = clans.map((c) => [...c.tag].map((ch) => (/[0O]/i.test(ch) ? "[0O]" : reEsc(ch))).join(""));
  return {
    clans,
    tagRe: new RegExp(`[\\[({]\\s*(${alt.join("|") || "\\b\\B"})\\s*[\\])}]`, "gi"),
    guild: env.PSEUDO_GUILD_ID || env.GUILD_ID,
    channel: env.PSEUDO_REPORT_CHANNEL_ID,
    // Salon de la liste des renommages faits par le bot. Var absente (cas normal depuis le
    // 27/12/2026) : tout le rapport part dans le même salon.
    renamesChannel: env.PSEUDO_RENAMES_CHANNEL_ID || env.PSEUDO_REPORT_CHANNEL_ID,
    max: parseInt(env.PSEUDO_MAX_RENAMES || "30", 10),
    multiRole: (env.PSEUDO_MULTI_ROLE_ID || "").trim(),
    maxRoles: parseInt(env.PSEUDO_MAX_ROLE_FIXES || "5", 10),
  };
}

// --- Effectif Wargaming ----------------------------------------------------------

/** { accountId: { n: pseudo, t: TAG } } pour les clans suivis. Lève une erreur au moindre doute. */
export async function fetchRoster(env, cfg) {
  const players = {};
  const add = (clan, list) => {
    // Un clan vide = réponse douteuse : on arrête tout plutôt que de croire tout le monde parti.
    if (!Array.isArray(list) || list.length < 3) throw new Error(`effectif WG illisible pour ${clan.tag}`);
    for (const p of list) players[String(p.id)] = { n: p.name, t: clan.tag };
  };
  if (env.WG_APP_ID) {
    const url = "https://api.worldoftanks.eu/wot/clans/info/" +
      `?application_id=${env.WG_APP_ID}&clan_id=${cfg.clans.map((c) => c.clanId).join(",")}` +
      "&fields=members.account_id,members.account_name";
    const j = await (await fetch(url)).json();
    if (j.status !== "ok") throw new Error(`API WG : ${JSON.stringify(j.error || j).slice(0, 200)}`);
    for (const clan of cfg.clans) {
      add(clan, j.data?.[clan.clanId]?.members?.map((m) => ({ id: m.account_id, name: m.account_name })));
    }
  } else {
    for (const clan of cfg.clans) {
      const r = await fetch(`https://eu.wargaming.net/clans/wot/${clan.clanId}/api/players/` +
        "?limit=100&offset=0&order=-role&timeframe=all&battle_type=default",
        { headers: { "x-requested-with": "XMLHttpRequest" } });
      if (!r.ok) throw new Error(`portail WG ${clan.tag} : ${r.status}`);
      add(clan, (await r.json()).items);
    }
  }
  return players;
}

/** Ce qui a bougé en jeu entre deux relevés (renommages, changements de clan, arrivées, départs). */
export function diffRoster(prev, next) {
  const out = [];
  for (const [id, p] of Object.entries(next)) {
    const old = prev[id];
    if (!old) out.push({ id, kind: "join", name: p.n, to: p.t });
    else {
      if (old.n !== p.n) out.push({ id, kind: "rename", from: old.n, name: p.n, to: p.t });
      if (old.t !== p.t) out.push({ id, kind: "move", name: p.n, from: old.t, to: p.t });
    }
  }
  for (const [id, p] of Object.entries(prev)) {
    if (!next[id]) out.push({ id, kind: "leave", name: p.n, from: p.t });
  }
  return out;
}

// --- Analyse des pseudos ---------------------------------------------------------

/** Découpe un pseudo Discord : tags de la famille trouvés, reste, et pseudo nu pour la recherche. */
export function parseNick(display, cfg) {
  const tags = [];
  let rest = String(display).replace(cfg.tagRe, (_, inner) => {
    const c = cfg.clans.find((x) => norm(x.tag) === norm(inner));
    if (c && !tags.includes(c.tag)) tags.push(c.tag);
    return " ";
  });
  rest = rest.replace(/\s+/g, " ").trim();
  // Tag d'un autre clan en début ou en fin ("[TIPS] Machin", "Machin [TIPS]") : hors pseudo.
  const base = rest.replace(/^\[[^\]]{1,8}\]\s*[-:|]?\s*/, "").replace(/\s*\[[^\]]{1,8}\]$/, "").trim();
  return { tags, rest, base };
}

function distance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/**
 * Compare les membres Discord à l'effectif WG. Ne modifie rien.
 * Renvoie les renommages à faire, les liens trouvés et tout ce qui demande un humain.
 */
export function planPseudos({ members, roles, ownerId, botId, roster, links, alts = {}, cfg }) {
  const pos = new Map(roles.map((r) => [r.id, r.position]));
  const top = (m) => Math.max(0, ...m.roles.map((id) => pos.get(id) || 0));
  const botMember = members.find((m) => m.user.id === botId);
  const botTop = botMember ? top(botMember) : 0;
  const canRename = (m) => m.user.id !== ownerId && top(m) < botTop;

  const byLower = new Map(), byNorm = new Map();
  for (const [id, p] of Object.entries(roster)) {
    byLower.set(p.n.toLowerCase(), id);
    const k = norm(p.n);
    byNorm.set(k, [...(byNorm.get(k) || []), id]);
  }

  const people = members.filter((m) => !m.user.bot).map((m) => {
    const display = m.nick || m.user.global_name || m.user.username;
    return {
      m, uid: m.user.id, display, ...parseNick(display, cfg),
      sold: cfg.clans.filter((c) => m.roles.includes(c.roleId)).map((c) => c.tag),
    };
  });

  const claimed = new Map();   // compte WG -> membre Discord
  const account = new Map();   // membre Discord -> compte WG
  const newLinks = {};
  const out = { renames: [], blocked: [], unknown: [], left: [], noRole: [], orphanTag: [],
    roleFix: [], duplicates: [], newLinks };

  // 1. Liens déjà connus (suivent le joueur même s'il se renomme en jeu).
  for (const p of people) {
    const acc = links[p.uid];
    if (acc && !claimed.has(acc)) { claimed.set(acc, p.uid); account.set(p.uid, acc); }
  }
  // Multi-comptes déclarés : réservés à leur propriétaire, personne d'autre n'y est rattaché.
  // Le clan d'un multi-compte justifie le rôle Soldats de ce clan chez son propriétaire.
  out.alts = 0;
  const altTags = new Map();   // membre Discord -> clans de ses multi-comptes
  for (const [acc, a] of Object.entries(alts)) {
    if (claimed.has(acc)) continue;
    claimed.set(acc, a.u);
    if (!roster[acc]) continue;
    out.alts++;
    altTags.set(a.u, [...(altTags.get(a.u) || []), roster[acc].t]);
  }
  // 2. Pseudo identique (aux majuscules près).
  for (const p of people) {
    if (account.has(p.uid)) continue;
    const acc = byLower.get(p.base.toLowerCase());
    if (!acc) continue;
    const who = roster[acc];
    if (!p.sold.length) { p.noRole = true; out.noRole.push({ uid: p.uid, display: p.display, name: who.n, tag: who.t }); }
    else if (claimed.has(acc)) { p.dup = true; out.duplicates.push({ uid: p.uid, display: p.display, name: who.n, other: claimed.get(acc) }); }
    else { claimed.set(acc, p.uid); account.set(p.uid, acc); newLinks[p.uid] = acc; }
  }
  // 3. Pseudo identique à la ponctuation / O-0 près, s'il n'y a qu'un candidat libre.
  for (const p of people) {
    if (account.has(p.uid) || p.noRole || p.dup || !p.sold.length) continue;
    const k = norm(p.base);
    if (k.length < 4) continue;
    const free = (byNorm.get(k) || []).filter((id) => !claimed.has(id));
    if (free.length === 1) { claimed.set(free[0], p.uid); account.set(p.uid, free[0]); newLinks[p.uid] = free[0]; }
  }

  const freePlayers = Object.entries(roster).filter(([id]) => !claimed.has(id))
    .map(([id, p]) => ({ id, ...p, k: norm(p.n) }));
  const suggest = (p) => {
    const k = norm(p.base);
    if (k.length < 3) return null;
    let best = null;
    for (const f of freePlayers) {
      let score = 0;
      if (f.k.length >= 4 && (f.k.includes(k) || k.includes(f.k))) score = 3;
      else if (k.length >= 5 && distance(k, f.k, 2) <= 2) score = 2;
      if (!score) continue;
      if (p.sold.includes(f.t)) score += 1;
      if (!best || score > best.score) best = { score, name: f.n, tag: f.t };
    }
    return best && { name: best.name, tag: best.tag };
  };
  const rename = (p, to, why) => {
    if (to === p.display || to.length > NICK_MAX) return;
    (canRename(p.m) ? out.renames : out.blocked).push({ uid: p.uid, from: p.display, to, why });
  };

  for (const p of people) {
    const acc = account.get(p.uid);
    const who = acc && roster[acc];
    if (who) {
      const why = norm(p.base) !== norm(who.n) ? "pseudo en jeu"
        : (p.tags.length !== 1 || p.tags[0] !== who.t) ? "tag du clan" : "mise en forme";
      rename(p, `${who.n} [${who.t}]`, why);
      const mine = altTags.get(p.uid) || [];
      const remove = p.sold.filter((t) => t !== who.t && !mine.includes(t));
      const add = p.sold.includes(who.t) ? [] : [who.t];
      if (add.length || remove.length) {
        out.roleFix.push({ uid: p.uid, name: who.n, tag: who.t, has: p.sold, add, remove });
      }
    } else if (acc) {
      // Rattaché à un compte qui n'est plus dans aucun des clans.
      if (p.sold.length || p.tags.length) out.left.push({ uid: p.uid, display: p.display, sold: p.sold, tags: p.tags });
    } else if (!p.noRole && (p.sold.length || p.tags.length)) {
      if (p.sold.length) out.unknown.push({ uid: p.uid, display: p.display, sold: p.sold, suggestion: suggest(p) });
      else out.orphanTag.push({ uid: p.uid, display: p.display, tags: p.tags });
      // Compte WG inconnu, mais la forme se corrige quand même : espace unique, zéro, crochets.
      // (Pas pour un tag sans rôle Soldats : celui-là est à retirer, pas à corriger.)
      if (p.sold.length && p.tags.length === 1 && p.rest) rename(p, `${p.rest} [${p.tags[0]}]`, "mise en forme");
    }
  }
  // Joueurs des clans que le bot ne retrouve pas sur Discord : absents du serveur, ou présents
  // sous un pseudo trop différent (ceux-là sont aussi dans "introuvables", côté Discord).
  const seen = new Set([...out.noRole, ...out.duplicates].map((e) => e.name));
  out.missing = freePlayers.filter((f) => !seen.has(f.n)).map((f) => ({ name: f.n, tag: f.t }))
    .sort((a, b) => a.tag.localeCompare(b.tag) || a.name.localeCompare(b.name, "fr", { sensitivity: "base" }));
  out.linked = account.size;
  return out;
}

// --- Discord ---------------------------------------------------------------------

const bot = (env, method, path, body, reason) =>
  fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bot ${env.DISCORD_TOKEN}`,
      "content-type": "application/json",
      ...(reason ? { "X-Audit-Log-Reason": encodeURIComponent(reason) } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

/** Comme bot(), mais attend quand Discord annonce que le quota de la route est épuisé. */
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
async function paced(env, method, path, body, reason) {
  let r;
  for (let attempt = 0; attempt < 4; attempt++) {
    r = await bot(env, method, path, body, reason);
    if (r.status !== 429) break;
    // Quota dépassé : Discord dit combien attendre (quelques secondes en général).
    const wait = (await r.clone().json().catch(() => ({}))).retry_after || 2;
    if (wait > 10) break;
    await sleep(wait * 1000 + 200);
  }
  if (r.headers.get("x-ratelimit-remaining") === "0") {
    await sleep(Math.min(parseFloat(r.headers.get("x-ratelimit-reset-after")) || 1, 6) * 1000 + 100);
  }
  return r;
}

async function getJson(env, path) {
  const r = await bot(env, "GET", path);
  if (!r.ok) throw new Error(`GET ${path} : ${r.status}`);
  return r.json();
}

/** Rôles, membres, propriétaire et id du bot. */
export async function fetchGuild(env, cfg) {
  const [guild, roles] = await Promise.all([
    getJson(env, `/guilds/${cfg.guild}`), getJson(env, `/guilds/${cfg.guild}/roles`),
  ]);
  const members = [];
  let after = "0";
  for (let i = 0; i < 10; i++) {
    const page = await getJson(env, `/guilds/${cfg.guild}/members?limit=1000&after=${after}`);
    members.push(...page);
    if (page.length < 1000) break;
    after = page[page.length - 1].user.id;
  }
  let botId = env.DISCORD_APP_ID;
  if (!members.some((m) => m.user.id === botId)) botId = (await getJson(env, "/users/@me")).id;
  return { members, roles, ownerId: guild.owner_id, botId };
}

async function setNick(env, cfg, uid, nick) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await bot(env, "PATCH", `/guilds/${cfg.guild}/members/${uid}`, { nick },
      "Pseudo aligné sur le pseudo en jeu");
    if (r.status !== 429) return r.status;
    const wait = (await r.json().catch(() => ({}))).retry_after || 1;
    if (wait > 8) return 429;
    await new Promise((res) => setTimeout(res, wait * 1000 + 200));
  }
  return 429;
}

// --- Passage complet -------------------------------------------------------------

const load = async (env, key, dflt) => (await env.DISPO.get(key, "json")) || dflt;
async function appendLog(env, key, entries) {
  if (!entries.length) return;
  const log = await load(env, key, []);
  await env.DISPO.put(key, JSON.stringify([...log, ...entries].slice(-LOG_MAX)));
}

/** Relève l'effectif WG, rattache, renomme (au plus `max` membres). Renvoie le bilan. */
export async function syncPseudos(env, { max, maxRoles } = {}) {
  const cfg = pseudoConfig(env);
  if (!cfg.clans.length || !cfg.guild) throw new Error("PSEUDO_CLANS / PSEUDO_GUILD_ID manquant");
  const at = new Date().toISOString();

  const roster = await fetchRoster(env, cfg);
  const prev = await load(env, "pseudo:roster", null);
  if (prev) await appendLog(env, "pseudo:wglog", diffRoster(prev.players, roster).map((e) => ({ at, ...e })));
  await env.DISPO.put("pseudo:roster", JSON.stringify({ at, players: roster }));

  const guild = await fetchGuild(env, cfg);
  const [links, alts] = await Promise.all([load(env, "pseudo:links", {}), load(env, "pseudo:alts", {})]);
  const plan = planPseudos({ ...guild, roster, links, alts, cfg });
  if (Object.keys(plan.newLinks).length) {
    await env.DISPO.put("pseudo:links", JSON.stringify({ ...links, ...plan.newLinks }));
  }

  const limit = Math.max(0, max ?? cfg.max);
  const done = [], failed = [];
  for (const r of plan.renames.slice(0, limit)) {
    const status = await setNick(env, cfg, r.uid, r.to);
    if (status === 200) done.push({ at, ...r });
    else failed.push({ ...r, status });
    if (status === 429) break;
  }
  // Rôles Soldats : bon rôle donné d'abord, mauvais retiré ensuite (jamais sans accès).
  const roleId = Object.fromEntries(cfg.clans.map((c) => [c.tag, c.roleId]));
  const roleDone = [];
  for (const f of plan.roleFix.slice(0, Math.max(0, maxRoles ?? cfg.maxRoles))) {
    let ok = true;
    for (const [method, tag] of [...f.add.map((t) => ["PUT", t]), ...f.remove.map((t) => ["DELETE", t])]) {
      const r = await paced(env, method, `/guilds/${cfg.guild}/members/${f.uid}/roles/${roleId[tag]}`, null,
        "Rôle Soldats aligné sur le clan en jeu");
      if (!r.ok) { ok = false; break; }
    }
    if (ok) roleDone.push({ at, uid: f.uid, role: true, name: f.name, from: f.has, to: [...f.has.filter((t) => !f.remove.includes(t)), ...f.add] });
  }
  const fixed = new Set(roleDone.map((e) => e.uid));
  plan.roleFix = plan.roleFix.filter((f) => !fixed.has(f.uid));
  await appendLog(env, "pseudo:log", [...done, ...roleDone]);
  const pending = plan.renames.length - done.length - failed.length;
  await env.DISPO.put("pseudo:last", JSON.stringify({ at, ok: true, players: Object.keys(roster).length,
    linked: plan.linked, renamed: done.length, failed: failed.length, pending }));
  return { cfg, plan, done, failed, pending, roleDone, members: guild.members };
}

const todoCount = (res) => res.plan.blocked.length + res.failed.length + res.plan.unknown.length +
  res.plan.left.length + res.plan.orphanTag.length + res.plan.noRole.length +
  res.plan.roleFix.length + res.plan.duplicates.length;

// --- Rapport ---------------------------------------------------------------------

const soldats = (tags) => (tags.length ? tags.map((t) => `Soldats [${t}]`).join(" + ") : "aucun rôle Soldats");

/** "**GR0UT** (3) : `a`, `b`, `c`" : une ligne par clan. */
function cfg_tags(missing) {
  const by = {};
  for (const e of missing) (by[e.tag] ||= []).push(code(e.name));
  return Object.entries(by).flatMap(([tag, names]) => {
    // Coupe les clans très fournis en lignes d'environ 900 caractères.
    const lines = [];
    let cur = [];
    for (const n of names) {
      if (cur.join(", ").length + n.length > 900) { lines.push(cur); cur = []; }
      cur.push(n);
    }
    if (cur.length) lines.push(cur);
    return lines.map((l, i) => `**${tag}** (${names.length})${i ? " suite" : ""} : ${l.join(", ")}`);
  });
}

const RENAMED_TITLE = "✅ Renommés par le bot";

/** Poste tout de suite la liste des renommages du journal dans son salon, puis vide le journal. */
export async function postRenames(env) {
  const cfg = pseudoConfig(env);
  const log = await load(env, "pseudo:log", []);
  if (!log.length) return { ok: true, messages: 0 };
  const empty = { alts: 0, missing: [], blocked: [], unknown: [], left: [], orphanTag: [], noRole: [], roleFix: [], duplicates: [], linked: 0 };
  const messages = buildReport({ cfg, plan: empty, done: [], failed: [], pending: 0 }, log, [])
    .filter((m) => m.embeds[0].title.startsWith(RENAMED_TITLE));
  for (const msg of messages) {
    const r = await bot(env, "POST", `/channels/${cfg.renamesChannel}/messages`, msg);
    if (!r.ok) return { ok: false, status: r.status };
  }
  await env.DISPO.delete("pseudo:log");
  return { ok: true, messages: messages.length };
}

/** Messages du rapport (un embed par message, découpés sous la limite de Discord). */
export function buildReport(res, log, wglog, updatedAt = null) {
  const { plan } = res;
  const sections = [];
  const section = (title, lines, note, count = lines.length) => { if (lines.length) sections.push({ title, lines, note, count }); };

  section(RENAMED_TITLE,
    log.filter((e) => !e.role && !e.kick).map((e) => `<@${e.uid}> : ${code(e.from)} → ${code(e.to)}`));
  section("🥾 Expulsés : « En attente » depuis trop longtemps, sans autre rôle",
    log.filter((e) => e.kick).map((e) => `${code(e.name)} (<@${e.uid}>), arrivé le ${String(e.joined).slice(0, 10).split("-").reverse().join("/")}`),
    "Expulsion, pas bannissement : la personne peut revenir avec une invitation.");
  section("✅ Rôles Soldats corrigés par le bot",
    log.filter((e) => e.role).map((e) => `<@${e.uid}> ${code(e.name)} : ${soldats(e.from)} → ${soldats(e.to)}`));
  section("✋ À renommer à la main (le bot n'a pas le droit : rôle au-dessus du sien ou propriétaire)",
    [...plan.blocked, ...res.failed].map((e) => `<@${e.uid}> : ${code(e.from)} → ${code(e.to)}`));
  section("❓ Rôle Soldats, mais introuvable dans les 4 clans",
    plan.unknown.map((e) => `<@${e.uid}> ${code(e.display)} (${e.sold.join(", ")})` +
      (e.suggestion ? ` : peut-être ${code(e.suggestion.name)} [${e.suggestion.tag}]` : "")),
    "Pseudo différent en jeu : `/pseudos lier`. Parti du clan : retirer le rôle et le tag.");
  section("🚪 A quitté les 4 clans, mais garde un tag ou un rôle",
    plan.left.map((e) => `<@${e.uid}> ${code(e.display)} : ${soldats(e.sold)}`));
  section("🏷️ Tag de clan dans le pseudo, sans rôle Soldats et hors des 4 clans",
    plan.orphanTag.map((e) => `<@${e.uid}> ${code(e.display)}`));
  section("🪖 Dans un clan en jeu, mais sans rôle Soldats sur Discord",
    plan.noRole.map((e) => `<@${e.uid}> ${code(e.display)} : ${code(e.name)} est dans ${e.tag}`),
    "Le bot ne renomme pas un membre sans rôle Soldats.");
  section("🎭 Rôle Soldats qui ne correspond pas au clan en jeu",
    plan.roleFix.map((e) => `<@${e.uid}> ${code(e.name)} est dans ${e.tag} : a ${soldats(e.has)}`));
  section("👥 Deux membres Discord pour le même compte en jeu",
    plan.duplicates.map((e) => `<@${e.uid}> ${code(e.display)} : ${code(e.name)} est déjà <@${e.other}>`));
  section("👻 Dans un clan en jeu, mais introuvable sur Discord",
    cfg_tags(plan.missing || []),
    "Absent du serveur, ou pseudo Discord trop différent : dans ce cas, /pseudos lier.",
    (plan.missing || []).length);
  const kinds = {
    rename: (e) => `✏️ ${code(e.from)} → ${code(e.name)} (${e.to})`,
    move: (e) => `🔁 ${code(e.name)} : ${e.from} → ${e.to}`,
    join: (e) => `➕ ${code(e.name)} rejoint ${e.to}`,
    leave: (e) => `➖ ${code(e.name)} quitte ${e.from}`,
  };
  section("🎮 En jeu cette semaine", wglog.map((e) => kinds[e.kind](e)));

  const todo = todoCount(res);
  const messages = [{
    title: "📋 Pseudos Discord : rapport de la semaine",
    description: [
      ...(updatedAt ? [`🔄 **Mis à jour le ${new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris",
        day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).format(updatedAt)}** (\`/pseudos actualiser\`)`] : []),
      "Norme : `pseudo en jeu [TAG]`, un seul espace, TAG avec un zéro.",
      `**${log.filter((e) => !e.role && !e.kick).length}** renommé(s) par le bot, **${todo}** point(s) à traiter à la main` +
        (res.pending ? `, **${res.pending}** renommage(s) en attente du prochain passage` : "") + ".",
      `${plan.linked} membres rattachés à leur compte en jeu` +
        (plan.alts ? `, ${plan.alts} multi-compte(s) connus (\`/pseudos multi-liste\`).` : "."),
    ].join("\n"),
    color: todo ? 0xe67e22 : 0x2ecc71,
  }];
  for (const s of sections) {
    let chunk = [], size = 0, part = 0;
    const flush = () => {
      if (!chunk.length) return;
      messages.push({
        title: `${s.title} (${s.count})${part ? " - suite" : ""}`.slice(0, 256),
        description: chunk.join("\n"),
        color: 0x34495e,
        ...(s.note ? { footer: { text: s.note } } : {}),
      });
      chunk = []; size = 0; part++;
    };
    for (const line of s.lines) {
      if (size + line.length + 1 > 3800) flush();
      chunk.push(line); size += line.length + 1;
    }
    flush();
  }
  return messages.map((embed) => ({ embeds: [embed], allowed_mentions: { parse: [] } }));
}

/**
 * Poste le rapport, ou réécrit sur place le dernier rapport publié (`update`).
 * `clear` vide les journaux de la semaine une fois le rapport parti. Le bot retient dans
 * pseudo:report les messages du rapport (et les journaux vidés), pour pouvoir le réécrire.
 */
export async function postReport(env, res, { clear = false, update = false } = {}) {
  if (!res.cfg.channel) return { ok: false, reason: "PSEUDO_REPORT_CHANNEL_ID manquant" };
  const state = update ? await load(env, "pseudo:report", null) : null;
  if (update && !state?.ids?.length) return { ok: false, reason: "aucun rapport publié à mettre à jour" };
  const [curLog, curWg] = await Promise.all([load(env, "pseudo:log", []), load(env, "pseudo:wglog", [])]);
  // Mise à jour : journaux du rapport d'origine + ce qui s'est passé depuis.
  const log = [...(state?.log || []), ...curLog], wglog = [...(state?.wglog || []), ...curWg];
  let messages = buildReport(res, log, wglog, update ? new Date() : null);
  // 14 messages au plus : garde de la marge sous la limite de sous-requêtes du worker.
  if (messages.length > 14) {
    const cut = messages.length - 13;
    messages = [...messages.slice(0, 13), { content: `… et ${cut} autre(s) bloc(s) : \`/pseudos rapport\` après avoir traité les premiers.` }];
  }
  const ids = [];
  for (let n = 0; n < messages.length; n++) {
    const msg = messages[n];
    const body = { content: msg.content || "", embeds: msg.embeds || [], allowed_mentions: { parse: [] } };
    // La liste des renommages peut avoir son propre salon (nouveau rapport seulement).
    const renames = !update && msg.embeds?.[0]?.title?.startsWith(RENAMED_TITLE);
    const channel = renames ? res.cfg.renamesChannel : (state?.channel || res.cfg.channel);
    const old = state?.ids[n];
    let r = old ? await paced(env, "PATCH", `/channels/${old.c}/messages/${old.id}`, body) : null;
    // Discord limite fort les modifications de messages de plus d'une heure (environ une
    // par seconde) : on espace pour ne pas gaspiller d'appels en refus.
    if (old) await sleep(1200);
    // Pas d'ancien message à cet endroit (ou supprimé depuis) : on en poste un nouveau.
    if (!r || r.status === 404) r = await paced(env, "POST", `/channels/${channel}/messages`, body);
    if (!r.ok) return { ok: false, status: r.status };
    ids.push(old && r.url.includes(old.id) ? old : { c: channel, id: (await r.json()).id });
  }
  // Rapport plus court qu'avant : les anciens messages en trop sont supprimés.
  for (const old of (state?.ids || []).slice(messages.length)) {
    await paced(env, "DELETE", `/channels/${old.c}/messages/${old.id}`);
  }
  await env.DISPO.put("pseudo:report", JSON.stringify({
    at: new Date().toISOString(), channel: state?.channel || res.cfg.channel, ids,
    log: clear ? log : (state?.log || []), wglog: clear ? wglog : (state?.wglog || []),
  }));
  if (clear) await Promise.all([env.DISPO.delete("pseudo:log"), env.DISPO.delete("pseudo:wglog")]);
  return { ok: true, messages: messages.length };
}

/** Cron (deux ticks par jour) : synchronise à chaque fois ; rapport le lundi à 10h Paris. */
export async function runPseudosCron(env, after = null) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Paris", weekday: "short", hour: "2-digit", hour12: false,
    day: "2-digit", month: "2-digit", year: "numeric",
  }).formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const reportDay = get("weekday") === "Mon" && parseInt(get("hour"), 10) === 10;
  try {
    const cfg = pseudoConfig(env);
    // Le jour du rapport, on renomme un peu moins pour laisser de la place aux messages.
    const res = await syncPseudos(env, { max: reportDay ? Math.min(cfg.max, 12) : cfg.max });
    // Suite du passage (expulsions du sas) avant le rapport, pour qu'elle y figure, avec ce
    // qu'il reste des 50 appels externes permis.
    res.used = 8 + res.done.length + res.failed.length + 2 * res.roleDone.length + (reportDay ? 15 : 0);
    if (after) { try { await after(res); } catch (e) { /* ne doit pas empêcher le rapport */ } }
    if (!reportDay) return res;
    const dateKey = `${get("year")}-${get("month")}-${get("day")}`;
    if ((await env.DISPO.get("pseudo:reported")) === dateKey) return res;
    const sent = await postReport(env, res, { clear: true });
    if (sent.ok) await env.DISPO.put("pseudo:reported", dateKey, { expirationTtl: 7 * 86400 });
    return res;
  } catch (e) {
    await env.DISPO.put("pseudo:last",
      JSON.stringify({ at: new Date().toISOString(), ok: false, error: String(e.message || e).slice(0, 300) }));
    return null;
  }
}

// --- Commande /pseudos -----------------------------------------------------------

export const PSEUDO_COMMANDS = new Set(["pseudos"]);

const respond = (data) =>
  new Response(JSON.stringify(data), { headers: { "content-type": "application/json" } });
const followUp = (i, content) =>
  fetch(`${API}/webhooks/${i.application_id}/${i.token}/messages/@original`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
  });

function summary(res) {
  const lines = [
    `✅ ${res.done.length} membre(s) renommé(s)` +
      (res.pending ? `, ${res.pending} en attente (relance la commande ou attends le prochain passage)` : "") + ".",
    `${res.plan.linked} membres rattachés à leur compte en jeu, ${todoCount(res)} point(s) à traiter à la main.`,
  ];
  for (const e of res.done.slice(0, 15)) lines.push(`${code(e.from)} → ${code(e.to)}`);
  if (res.done.length > 15) lines.push(`… et ${res.done.length - 15} autres`);
  return lines.join("\n");
}

export async function linkMember(i, env, sub) {
  const cfg = pseudoConfig(env);
  const opt = (name) => sub.options?.find((o) => o.name === name)?.value;
  const uid = opt("membre");
  const links = await load(env, "pseudo:links", {});
  if (sub.name === "delier") {
    if (!links[uid]) return `<@${uid}> n'est rattaché à aucun compte en jeu.`;
    delete links[uid];
    await env.DISPO.put("pseudo:links", JSON.stringify(links));
    return `Lien retiré pour <@${uid}>. Son pseudo Discord n'a pas été modifié.`;
  }
  const wanted = String(opt("pseudo") || "").trim().toLowerCase();
  const roster = (await load(env, "pseudo:roster", null))?.players || await fetchRoster(env, cfg);
  const found = Object.entries(roster).find(([, p]) => p.n.toLowerCase() === wanted);
  if (!found) return `❌ ${code(opt("pseudo"))} n'est dans aucun des clans suivis (${cfg.clans.map((c) => c.tag).join(", ")}).`;
  const [acc, who] = found;
  const other = Object.entries(links).find(([u, a]) => a === acc && u !== uid);
  if (other) return `❌ ${code(who.n)} est déjà rattaché à <@${other[0]}> : utilise d'abord \`/pseudos delier\`.`;
  links[uid] = acc;
  await env.DISPO.put("pseudo:links", JSON.stringify(links));
  const to = `${who.n} [${who.t}]`;
  const status = await setNick(env, cfg, uid, to);
  if (status !== 200) {
    return `🔗 <@${uid}> est rattaché à ${code(who.n)}, mais je n'ai pas pu le renommer (${status}) : ` +
      `à renommer à la main en ${code(to)}.`;
  }
  const m = i.data?.resolved?.members?.[uid], u = i.data?.resolved?.users?.[uid];
  const from = m?.nick || u?.global_name || u?.username || "?";
  if (from !== to) await appendLog(env, "pseudo:log", [{ at: new Date().toISOString(), uid, from, to, why: "lien manuel" }]);
  return `🔗 <@${uid}> est rattaché à ${code(who.n)} et s'appelle maintenant ${code(to)}.`;
}

// --- Multi-comptes -----------------------------------------------------------------

/** Rattache un compte en jeu secondaire à un membre et lui donne le rôle Multi compte. */
export async function addAlt(env, uid, pseudo) {
  const cfg = pseudoConfig(env);
  const wanted = String(pseudo || "").trim().toLowerCase();
  const roster = (await load(env, "pseudo:roster", null))?.players || await fetchRoster(env, cfg);
  const found = Object.entries(roster).find(([, p]) => p.n.toLowerCase() === wanted);
  if (!found) return `❌ ${code(pseudo)} n'est dans aucun des clans suivis (${cfg.clans.map((c) => c.tag).join(", ")}).`;
  const [acc, who] = found;
  const [links, alts] = await Promise.all([load(env, "pseudo:links", {}), load(env, "pseudo:alts", {})]);
  if (links[uid] === acc) return `❌ ${code(who.n)} est le compte principal de <@${uid}> (celui de son pseudo Discord).`;
  const main = Object.entries(links).find(([, a]) => a === acc);
  if (main) return `❌ ${code(who.n)} est le compte principal de <@${main[0]}> : utilise d'abord \`/pseudos delier\`.`;
  if (alts[acc] && alts[acc].u !== uid) return `❌ ${code(who.n)} est déjà un multi-compte de <@${alts[acc].u}>.`;
  alts[acc] = { u: uid, n: who.n };
  await env.DISPO.put("pseudo:alts", JSON.stringify(alts));
  let role = "";
  if (cfg.multiRole) {
    const r = await bot(env, "PUT", `/guilds/${cfg.guild}/members/${uid}/roles/${cfg.multiRole}`, null,
      "Multi-compte déclaré");
    role = r.ok ? ` Rôle <@&${cfg.multiRole}> donné.` : ` ⚠️ Rôle <@&${cfg.multiRole}> non donné (${r.status}).`;
  }
  return `🔗 ${code(who.n)} [${who.t}] est noté comme multi-compte de <@${uid}>.${role}`;
}

/** Oublie un multi-compte ; retire le rôle si c'était le dernier du membre. */
export async function removeAlt(env, pseudo) {
  const cfg = pseudoConfig(env);
  const wanted = String(pseudo || "").trim().toLowerCase();
  const roster = (await load(env, "pseudo:roster", null))?.players || {};
  const alts = await load(env, "pseudo:alts", {});
  const acc = Object.keys(alts).find((id) => (roster[id]?.n || alts[id].n).toLowerCase() === wanted);
  if (!acc) return `❌ ${code(pseudo)} n'est pas un multi-compte connu.`;
  const { u: uid } = alts[acc];
  delete alts[acc];
  await env.DISPO.put("pseudo:alts", JSON.stringify(alts));
  let role = "";
  if (cfg.multiRole && !Object.values(alts).some((a) => a.u === uid)) {
    const r = await bot(env, "DELETE", `/guilds/${cfg.guild}/members/${uid}/roles/${cfg.multiRole}`, null,
      "Plus de multi-compte déclaré");
    role = r.ok ? ` Rôle <@&${cfg.multiRole}> retiré.` : "";
  }
  return `${code(pseudo)} n'est plus un multi-compte de <@${uid}>.${role}`;
}

/** Liste des multi-comptes, par membre. */
export async function listAlts(env) {
  const roster = (await load(env, "pseudo:roster", null))?.players || {};
  const alts = await load(env, "pseudo:alts", {});
  const by = {};
  for (const [acc, a] of Object.entries(alts)) {
    const p = roster[acc];
    (by[a.u] ||= []).push(p ? `${code(p.n)} [${p.t}]` : `${code(a.n)} (hors des clans)`);
  }
  const lines = Object.entries(by).map(([uid, list]) => `<@${uid}> : ${list.join(", ")}`);
  return lines.length ? `**Multi-comptes connus (${Object.keys(alts).length})**\n${lines.join("\n")}` : "Aucun multi-compte déclaré.";
}

export function pseudoCommand(i, env, ctx) {
  const perms = BigInt(i.member?.permissions || "0");
  if (!(perms & (MANAGE_NICKNAMES | ADMIN))) {
    return respond({ type: 4, data: { content: "Commande réservée à ceux qui peuvent gérer les pseudos.", flags: 64 } });
  }
  const sub = i.data.options?.[0] || {};
  ctx.waitUntil((async () => {
    let content;
    try {
      const opt = (name) => sub.options?.find((o) => o.name === name)?.value;
      if (sub.name === "lier" || sub.name === "delier") content = await linkMember(i, env, sub);
      else if (sub.name === "multi-ajouter") content = await addAlt(env, opt("membre"), opt("pseudo"));
      else if (sub.name === "multi-retirer") content = await removeAlt(env, opt("pseudo"));
      else if (sub.name === "multi-liste") content = await listAlts(env);
      else {
        const res = await syncPseudos(env, sub.name === "rapport" ? { max: 20 }
          : sub.name === "actualiser" ? { max: 8, maxRoles: 3 } : {});
        content = summary(res);
        if (sub.name === "actualiser") {
          const sent = await postReport(env, res, { update: true });
          content += sent.ok ? `\n🔄 Rapport mis à jour dans <#${res.cfg.channel}>.`
            : `\n❌ Rapport non mis à jour (${sent.status || sent.reason}).`;
        }
        if (sub.name === "rapport") {
          const sent = await postReport(env, res);
          content += sent.ok ? `\n📋 Rapport posté dans <#${res.cfg.channel}>.`
            : `\n❌ Rapport non posté (${sent.status || sent.reason}).`;
        }
      }
    } catch (e) {
      content = `❌ ${String(e.message || e).slice(0, 500)}`;
    }
    await followUp(i, content.slice(0, 1900));
  })());
  return respond({ type: 5, data: { flags: 64 } });
}
