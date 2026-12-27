/**
 * Sas d'entrée du serveur.
 *
 * Un nouveau membre arrive avec le rôle "En attente" : il ne voit que les salons d'accueil
 * et ne peut ni écrire ni rejoindre un vocal. Le panneau (posé par src/setup-sas.js) lui
 * propose deux boutons :
 *   - "Postuler"                                  -> demande le rôle Candidat
 *   - "Légionnaire Jeux de guerre / Incursion"    -> demande le rôle Légionnaires
 * Le clic ouvre une courte fenêtre (pseudo WoT + précision), puis la demande est postée
 * dans le salon des recruteurs avec deux boutons : "Attribuer le rôle" et "Refuser".
 * Seul un membre qui a "Gérer les rôles" peut les utiliser : c'est donc toujours un
 * recruteur ou un officier qui ouvre la porte, à la main.
 *
 * Vars (wrangler.toml) : SAS_WAITING_ROLE_ID, SAS_CANDIDATE_ROLE_ID, SAS_LEGION_ROLE_ID,
 *   SAS_RECRUIT_CHANNEL_ID, SAS_PING (id de rôle pingué à chaque demande, ou ""),
 *   SAS_OPEN_ROLE_IDS (rôles hors clan qui gardent l'accès aux boutons : Légionnaires, AMI).
 * Expulsion automatique (cron quotidien) : un membre dont "En attente" est le seul rôle
 * depuis SAS_KICK_DAYS jours est expulsé du serveur (pas banni : il peut revenir avec une
 * invitation). Le délai part de son arrivée, ou de SAS_KICK_START si elle est plus ancienne.
 * Jamais expulsé : un membre qui a un autre rôle, ou une demande en cours sur le panneau.
 * Vars : SAS_KICK_DAYS ("" ou "0" = désactivé), SAS_KICK_START (AAAA-MM-JJ), SAS_KICK_MAX.
 *
 * KV DISPO : sas:req:<uid> = demande en cours (anti-doublon, expire seule).
 */

const API = "https://discord.com/api/v10";
const MANAGE_ROLES = 1n << 28n;
const ADMIN = 1n << 3n;
const GREEN = 0x2ecc71, RED = 0xe74c3c, BLUE = 0x3498db;
// Une demande par membre toutes les 12 h (une demande refusée libère le membre).
const REQUEST_TTL = 12 * 3600;

const reply = (data) =>
  new Response(JSON.stringify(data), { headers: { "content-type": "application/json" } });
const ephemeral = (content) => reply({ type: 4, data: { content, flags: 64 } });
const esc = (s) => String(s).replace(/([\\*_~`|])/g, "\\$1");
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

const KINDS = {
  candidat: {
    label: "Postuler",
    title: "Candidature",
    role: (env) => env.SAS_CANDIDATE_ROLE_ID,
    roleName: "Candidat",
    noteLabel: "Clan visé / quelques mots",
    notePlaceholder: "ex. GR0VT, 12 000 batailles, dispo le soir",
  },
  legion: {
    label: "Légionnaire Jeux de guerre / Incursion",
    title: "Légionnaire JDG / Incursion",
    role: (env) => env.SAS_LEGION_ROLE_ID,
    roleName: "Légionnaires",
    noteLabel: "Ton clan actuel / quelques mots",
    notePlaceholder: "ex. clan ABCD, je viens pour les Incursions",
  },
};

async function discord(env, method, path, body, reason) {
  const r = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bot ${env.DISCORD_TOKEN}`,
      "content-type": "application/json",
      ...(reason ? { "X-Audit-Log-Reason": encodeURIComponent(reason) } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) throw new Error(`${method} ${path} : ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.status === 204 ? null : r.json();
}

/** Le panneau posé dans le salon d'accueil (message du bot, deux boutons). */
export function sasPanel() {
  return {
    embeds: [{
      title: "👋 Bienvenue chez GR0UT",
      description: [
        "Tu viens d'arriver : pour l'instant tu ne vois que l'accueil.",
        "Dis-nous pourquoi tu es là, un recruteur t'ouvrira le reste du serveur.",
        "",
        "✍️ **Postuler** : tu veux rejoindre un de nos clans (GR0UT, GR0WT, GR0VT, GR0UF).",
        "⚔️ **Légionnaire** : tu viens jouer avec nous en Jeux de guerre ou en Incursion, sans postuler.",
        "",
        "Clique sur un bouton, donne ton pseudo World of Tanks, et patiente un peu :",
        "les recruteurs sont prévenus tout de suite.",
      ].join("\n"),
      color: BLUE,
    }],
    components: [{
      type: 1,
      components: [
        { type: 2, style: 3, label: KINDS.candidat.label, emoji: { name: "✍️" }, custom_id: "sas:ask:candidat" },
        { type: 2, style: 1, label: KINDS.legion.label, emoji: { name: "⚔️" }, custom_id: "sas:ask:legion" },
      ],
    }],
  };
}

const field = (i, id) =>
  (i.data.components || []).flatMap((row) => row.components || [row.component])
    .find((c) => c?.custom_id === id)?.value?.trim() || "";

/**
 * Discord ne sait pas griser un bouton pour certains membres seulement : à la place, le
 * panneau ne répond qu'à ceux qui ne sont pas encore dans un clan :
 *   - les nouveaux (rôle "En attente", ou aucun rôle) ;
 *   - les Légionnaires et les AMI (SAS_OPEN_ROLE_IDS), qui peuvent ainsi postuler, ou
 *     demander Légionnaires pour un AMI.
 * Sont refusés, avec un message visible d'eux seuls : ceux qui ont déjà le rôle demandé,
 * les Candidats, et les membres des clans (rôles de STREAM_ROLE_IDS : soldats, officiers).
 */
const ids = (v) => (v || "").split(",").map((x) => x.trim()).filter(Boolean);

function alreadyIn(i, env, kind) {
  const roles = i.member?.roles || [];
  if (roles.includes(kind.role(env))) {
    return ephemeral(`Tu as déjà le rôle **${kind.roleName}**.`);
  }
  const inClan = ids(env.STREAM_ROLE_IDS).some((id) => roles.includes(id));
  const open = [env.SAS_WAITING_ROLE_ID, ...ids(env.SAS_OPEN_ROLE_IDS)];
  const allowed = roles.length === 0 || roles.some((id) => open.includes(id));
  if (!inClan && !roles.includes(env.SAS_CANDIDATE_ROLE_ID) && allowed) return null;
  return ephemeral("Ces boutons sont réservés aux nouveaux arrivants, aux Légionnaires et aux AMI : " +
    "tu as déjà accès au serveur. Pour changer de statut, écris à un recruteur.");
}

/** Clic sur un bouton du panneau : ouvre la fenêtre de saisie (ou explique pourquoi non). */
async function ask(i, env, kindKey) {
  const kind = KINDS[kindKey];
  if (!kind) return ephemeral("Bouton inconnu.");
  const refused = alreadyIn(i, env, kind);
  if (refused) return refused;
  if (await env.DISPO.get(`sas:req:${i.member.user.id}`)) {
    return ephemeral("Ta demande est déjà partie chez les recruteurs. Patiente un peu, ils te répondent dès que possible.");
  }
  return reply({
    type: 9,
    data: {
      custom_id: `sas:form:${kindKey}`,
      title: kind.title,
      components: [
        { type: 1, components: [{
          type: 4, custom_id: "pseudo", style: 1, label: "Ton pseudo World of Tanks",
          required: true, min_length: 3, max_length: 24,
        }] },
        { type: 1, components: [{
          type: 4, custom_id: "note", style: 2, label: kind.noteLabel, required: false,
          max_length: 300, placeholder: kind.notePlaceholder,
        }] },
      ],
    },
  });
}

/** Fenêtre validée : poste la demande chez les recruteurs. */
async function submit(i, env, kindKey) {
  const kind = KINDS[kindKey];
  if (!kind) return ephemeral("Formulaire inconnu.");
  const refused = alreadyIn(i, env, kind);
  if (refused) return refused;
  const uid = i.member.user.id;
  if (await env.DISPO.get(`sas:req:${uid}`)) {
    return ephemeral("Ta demande est déjà partie chez les recruteurs.");
  }
  const pseudo = field(i, "pseudo");
  const note = field(i, "note");
  const ping = env.SAS_PING ? `<@&${env.SAS_PING}> ` : "";
  try {
    await discord(env, "POST", `/channels/${env.SAS_RECRUIT_CHANNEL_ID}/messages`, {
      content: `${ping}Nouvelle demande de <@${uid}>`,
      embeds: [{
        title: `🚪 ${kind.title}`,
        color: BLUE,
        fields: [
          { name: "Membre", value: `<@${uid}> (${esc(i.member.user.username)})`, inline: true },
          { name: "Pseudo WoT", value: esc(pseudo), inline: true },
          { name: "Rôle demandé", value: `<@&${kind.role(env)}>`, inline: true },
          ...(note ? [{ name: "Précision", value: clip(esc(note), 1000) }] : []),
        ],
      }],
      components: [{
        type: 1,
        components: [
          { type: 2, style: 3, label: `Attribuer ${kind.roleName}`, custom_id: `sas:ok:${kindKey}:${uid}` },
          { type: 2, style: 4, label: "Refuser", custom_id: `sas:no:${kindKey}:${uid}` },
        ],
      }],
      allowed_mentions: { roles: env.SAS_PING ? [env.SAS_PING] : [], users: [] },
    });
  } catch (err) {
    return ephemeral("❌ Impossible de prévenir les recruteurs pour le moment. Réessaie dans quelques minutes.");
  }
  await env.DISPO.put(`sas:req:${uid}`, kindKey, { expirationTtl: REQUEST_TTL });
  return ephemeral("✅ Demande envoyée aux recruteurs. Tu auras accès au serveur dès que l'un d'eux aura validé.");
}

/** Bouton d'un recruteur sous la demande : attribue le rôle ou refuse. */
async function decide(i, env, action, kindKey, uid) {
  const kind = KINDS[kindKey];
  if (!kind) return ephemeral("Demande inconnue.");
  const perms = BigInt(i.member?.permissions || "0");
  if (!(perms & (MANAGE_ROLES | ADMIN))) {
    return ephemeral("Seuls les recruteurs et officiers (Gérer les rôles) peuvent traiter une demande.");
  }
  const by = i.member.user.id;
  const embed = { ...(i.message.embeds?.[0] || {}) };
  if (action === "ok") {
    try {
      const reason = `Sas d'entrée : ${kind.roleName} attribué par ${i.member.user.username}`;
      await discord(env, "PUT", `/guilds/${i.guild_id}/members/${uid}/roles/${kind.role(env)}`, null, reason);
      if (env.SAS_WAITING_ROLE_ID) {
        await discord(env, "DELETE", `/guilds/${i.guild_id}/members/${uid}/roles/${env.SAS_WAITING_ROLE_ID}`, null, reason);
      }
    } catch (err) {
      return ephemeral(`❌ Rôle non attribué : ${clip(err.message, 300)}\nLe membre a peut-être quitté le serveur.`);
    }
    embed.color = GREEN;
    embed.footer = { text: `✅ ${kind.roleName} attribué par ${i.member.user.username}` };
  } else {
    embed.color = RED;
    embed.footer = { text: `❌ Refusé par ${i.member.user.username}` };
  }
  await env.DISPO.delete(`sas:req:${uid}`);
  // Mise à jour du message : plus de boutons, la décision reste affichée.
  return reply({
    type: 7,
    data: {
      content: action === "ok"
        ? `Demande de <@${uid}> acceptée par <@${by}>`
        : `Demande de <@${uid}> refusée par <@${by}>`,
      embeds: [embed],
      components: [],
      allowed_mentions: { parse: [] },
    },
  });
}

/** Routeur des interactions "sas:*" (boutons et fenêtre de saisie). */
export async function sasComponent(i, env) {
  const [, action, kindKey, uid] = (i.data?.custom_id || "").split(":");
  if (!i.member) return ephemeral("Ce bouton ne fonctionne que sur le serveur.");
  if (action === "ask") return ask(i, env, kindKey);
  if (action === "form") return submit(i, env, kindKey);
  if (action === "ok" || action === "no") return decide(i, env, action, kindKey, uid);
  return ephemeral("Action inconnue.");
}

// --- Expulsion des "En attente" restés trop longtemps ------------------------------

/** Membres dont "En attente" est le seul rôle, avec la date à laquelle ils seront expulsés. */
export function staleWaiting(members, env) {
  const role = env.SAS_WAITING_ROLE_ID, days = parseInt(env.SAS_KICK_DAYS || "0", 10);
  if (!role || !days) return [];
  const start = env.SAS_KICK_START ? Date.parse(`${env.SAS_KICK_START}T00:00:00Z`) || 0 : 0;
  return members
    .filter((m) => !m.user.bot && m.roles.length === 1 && m.roles[0] === role)
    .map((m) => ({
      uid: m.user.id,
      name: m.nick || m.user.global_name || m.user.username,
      joined: m.joined_at,
      due: Math.max(Date.parse(m.joined_at), start) + days * 86400e3,
    }))
    .sort((a, b) => a.due - b.due);
}

/**
 * Expulse ceux dont le délai est écoulé, au plus `budget` (appels externes encore permis
 * dans ce passage) et SAS_KICK_MAX. `members` : liste déjà lue par la synchro des pseudos.
 */
export async function kickStaleWaiting(env, members, budget = 25) {
  const guild = env.PSEUDO_GUILD_ID || env.GUILD_ID;
  if (!guild || !parseInt(env.SAS_KICK_DAYS || "0", 10)) return { due: 0, kicked: 0 };
  if (!members) {
    members = [];
    let after = "0";
    for (let i = 0; i < 5; i++) {
      const page = await discord(env, "GET", `/guilds/${guild}/members?limit=1000&after=${after}`);
      members.push(...page);
      budget--;
      if (page.length < 1000) break;
      after = page[page.length - 1].user.id;
    }
  }
  const now = Date.now();
  const due = staleWaiting(members, env).filter((x) => x.due <= now);
  const max = Math.min(parseInt(env.SAS_KICK_MAX || "25", 10), budget);
  const at = new Date().toISOString(), done = [];
  for (const x of due) {
    if (done.length >= max) break;
    // Une demande en attente d'un recruteur protège le membre.
    if (await env.DISPO.get(`sas:req:${x.uid}`)) continue;
    const r = await fetch(`${API}/guilds/${guild}/members/${x.uid}`, {
      method: "DELETE",
      headers: {
        Authorization: `Bot ${env.DISCORD_TOKEN}`,
        "X-Audit-Log-Reason": encodeURIComponent(`En attente depuis plus de ${env.SAS_KICK_DAYS} jours`),
      },
    });
    if (r.status === 204) done.push({ at, kick: true, uid: x.uid, name: x.name, joined: x.joined });
    else if (r.status === 429) break;
  }
  if (done.length) {
    // Même journal que les pseudos : la liste part dans le rapport du lundi.
    const log = (await env.DISPO.get("pseudo:log", "json")) || [];
    await env.DISPO.put("pseudo:log", JSON.stringify([...log, ...done].slice(-400)));
  }
  return { due: due.length, kicked: done.length };
}
