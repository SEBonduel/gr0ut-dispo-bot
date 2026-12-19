/**
 * Chatbot FAQ du salon 🤖Chatbot.
 *
 * Le salon est en lecture seule : un panneau (/panneau-chatbot) porte un bouton
 * « Poser une question » qui ouvre une fenêtre de saisie. Le bot cherche la réponse dans
 * la FAQ du clan (questions-réponses écrites par les admins) et répond en éphémère (visible
 * seulement par le membre), avec la réponse telle que les admins l'ont écrite : l'IA ne
 * fait que choisir la bonne fiche, elle n'invente aucun texte.
 *
 * Recherche en deux temps, sur l'IA gratuite de Cloudflare (Workers AI) :
 *   1. bge-m3 compare le sens de la question à chaque fiche et garde les plus proches ;
 *   2. Mistral Small lit ces fiches et dit laquelle répond vraiment (ou aucune).
 * Si l'IA est indisponible (quota du jour épuisé...), on retombe sur la seule ressemblance
 * (seuil CHATBOT_THRESHOLD).
 *
 * Pas de réponse, ou le membre clique « Pas vraiment » : la question part dans le salon
 * admin (CHATBOT_ADMIN_CHANNEL_ID), avec un ping si CHATBOT_PING est rempli. Un admin clique sur
 * Répondre : sa réponse part en message privé au membre, et reste visible 6 h pour lui seul
 * derrière le bouton « Mes réponses » du panneau (utile si ses MP sont fermés). Rien n'est
 * posté dans le salon, pour qu'il ne se remplisse pas. La réponse peut être ajoutée à la FAQ
 * au passage.
 *
 * Anti-spam (par membre, admins exclus) : CHATBOT_MAX_PER_MINUTE et CHATBOT_MAX_PER_HOUR
 * questions, CHATBOT_MAX_TO_ADMINS_PER_HOUR questions envoyées aux admins, et jamais deux
 * fois la même question aux admins dans l'heure.
 *
 * Commandes (admins) : /faq ajouter | liste | modifier | supprimer | tester, /panneau-chatbot.
 * Import en masse depuis un fichier texte : src/faq-import.js.
 *
 * Stockage : clé KV "faq" = { next, entries: [{ n, q, a, v }] }, v = vecteur bge-m3 de la
 * fiche (Float32 en base64), calculé une fois à l'enregistrement. Réponses des admins en
 * attente : clé "faq:answers:<id du membre>" = [{ q, a, at }], expire au bout de 6 h.
 */

const API = "https://discord.com/api/v10";
const EMBED_MODEL = "@cf/baai/bge-m3";
const JUDGE_MODEL = "@cf/mistralai/mistral-small-3.1-24b-instruct";
const CANDIDATES = 6;  // fiches montrées à l'IA (les plus proches en sens)
const ANSWER_TTL = 6 * 3600;  // durée (s) pendant laquelle « Mes réponses » montre une réponse
const ADMINISTRATOR = 1n << 3n;
const BLUE = 0x5865f2, GREEN = 0x57f287, YELLOW = 0xfee75c, RED = 0xed4245, GREY = 0x99aab5;

export const FAQ_COMMANDS = new Set(["faq", "panneau-chatbot"]);

const reply = (data) =>
  new Response(JSON.stringify(data), { headers: { "content-type": "application/json" } });
const isAdmin = (i) => (BigInt(i.member?.permissions || 0) & ADMINISTRATOR) !== 0n;
const clip = (s, n) => (String(s).length > n ? String(s).slice(0, n - 1) + "…" : String(s));
const userId = (i) => (i.member?.user || i.user).id;
const ephemeral = (content) => reply({ type: 4, data: { content, flags: 64 } });
const ADMINS_ONLY = "⛔ Réservé aux admins.";

// --- Stockage -------------------------------------------------------------------

export function encodeVec(values) {
  const bytes = new Uint8Array(new Float32Array(values).buffer);
  let s = "";
  for (let k = 0; k < bytes.length; k++) s += String.fromCharCode(bytes[k]);
  return btoa(s);
}

function decodeVec(b64) {
  const s = atob(b64);
  const bytes = new Uint8Array(s.length);
  for (let k = 0; k < s.length; k++) bytes[k] = s.charCodeAt(k);
  return new Float32Array(bytes.buffer);
}

export const loadFaq = async (env) => (await env.DISPO.get("faq", "json")) || { next: 1, entries: [] };
const saveFaq = (env, faq) => env.DISPO.put("faq", JSON.stringify(faq));

/** Texte comparé à la question du membre : la question ET la réponse de la fiche. */
export const entryText = (e) => `Question : ${e.q}\nRéponse : ${e.a}`;

/** Vecteurs bge-m3 (1024 nombres) de plusieurs textes. */
export async function embed(env, texts) {
  const out = [];
  for (let k = 0; k < texts.length; k += 50) {
    const r = await env.AI.run(EMBED_MODEL, { text: texts.slice(k, k + 50) });
    out.push(...(r.data ?? r.response));
  }
  return out;
}

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let k = 0; k < a.length; k++) { dot += a[k] * b[k]; na += a[k] * a[k]; nb += b[k] * b[k]; }
  return dot / Math.sqrt(na * nb);
}

async function addEntry(env, q, a) {
  const [v] = await embed(env, [entryText({ q, a })]);
  const faq = await loadFaq(env);
  const entry = { n: faq.next++, q, a, v: encodeVec(v) };
  faq.entries.push(entry);
  await saveFaq(env, faq);
  return entry;
}

/**
 * Fichier texte -> [{ q, a }]. Une fiche = une ligne "Q: ..." puis une ligne "R: ...",
 * la réponse pouvant continuer sur les lignes suivantes, jusqu'au prochain "Q:".
 */
export function parseFaqText(text) {
  const out = [];
  let cur = null, part = null;
  const push = () => { if (cur?.q.trim() && cur.a.trim()) out.push({ q: cur.q.trim(), a: cur.a.trim() }); };
  for (const line of text.replace(/\r/g, "").split("\n")) {
    const m = line.match(/^\s*(Q|Question|R|Réponse|Reponse)\s*:\s*(.*)$/i);
    if (m && /^q/i.test(m[1])) { push(); cur = { q: m[2], a: "" }; part = "q"; continue; }
    if (m && cur) { cur.a = m[2]; part = "a"; continue; }
    if (cur && part) cur[part] += "\n" + line.trimEnd();
  }
  push();
  return out;
}

// --- Recherche de la réponse ------------------------------------------------------

const JUDGE_PROMPT =
  "Tu tries les questions posées sur le Discord d'un clan World of Tanks. On te donne une " +
  "question de membre et des fiches FAQ numérotées. Réponds UNIQUEMENT par le numéro de la " +
  "fiche dont la réponse répond vraiment à la question, ou 0 si aucune fiche n'y répond. " +
  "Pas d'autre texte.";

/** Numéro (1..n) de la fiche qui répond, 0 si aucune. Lève une erreur si l'IA ne répond pas. */
async function judge(env, question, entries) {
  const list = entries.map((e, k) =>
    `${k + 1}. Q: ${e.q}\n   R: ${clip(e.a.replace(/\s+/g, " "), 400)}`).join("\n");
  const r = await env.AI.run(JUDGE_MODEL, {
    messages: [
      { role: "system", content: JUDGE_PROMPT },
      { role: "user", content: `Fiches FAQ :\n${list}\n\nQuestion du membre : ${clip(question, 500)}` },
    ],
    max_tokens: 5,
    temperature: 0,
  });
  const text = String(r?.response ?? r?.choices?.[0]?.message?.content ?? "");
  const m = text.match(/\d+/);
  if (!m) throw new Error(`réponse de l'IA illisible : ${clip(text, 50)}`);
  const n = parseInt(m[0], 10);
  return n >= 1 && n <= entries.length ? n : 0;
}

/** { entry: fiche qui répond ou null, ranked: fiches les plus proches, how: comment on a choisi } */
export async function findAnswer(env, faq, question) {
  if (!faq.entries.length) return { entry: null, ranked: [], how: "FAQ vide" };
  const [qv] = await embed(env, [question]);
  const ranked = faq.entries
    .map((e) => ({ e, score: cosine(qv, decodeVec(e.v)) }))
    .sort((x, y) => y.score - x.score)
    .slice(0, CANDIDATES);
  try {
    const pick = await judge(env, question, ranked.map((t) => t.e));
    return { entry: pick ? ranked[pick - 1].e : null, ranked, how: "IA (Mistral Small)" };
  } catch (err) {
    const threshold = parseFloat(env.CHATBOT_THRESHOLD) || 0.72;
    const best = ranked[0];
    return {
      entry: best.score >= threshold ? best.e : null,
      ranked,
      how: `ressemblance seule, IA indisponible (${clip(err.message, 100)})`,
    };
  }
}

// --- Discord : petits outils -------------------------------------------------------

const bot = (env, method, path, body) =>
  fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bot ${env.DISCORD_TOKEN}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });

const webhook = (i, method, suffix, body) =>
  fetch(`${API}/webhooks/${i.application_id}/${i.token}${suffix}`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ allowed_mentions: { parse: [] }, ...body }),
  });

/**
 * Accuse réception tout de suite (Discord exige une réponse en 3 s), puis remplace le
 * message par ce que renvoie `work` : { content?, embeds?, components?, more? }.
 * `more` = messages éphémères supplémentaires (listes longues).
 */
function defer(i, ctx, type, work) {
  ctx.waitUntil((async () => {
    let body;
    try {
      body = await work();
    } catch (err) {
      body = { content: `❌ ${clip(err.message, 1800)}`, embeds: [], components: [] };
    }
    const { more = [], ...first } = body;
    await webhook(i, "PATCH", "/messages/@original", first);
    for (const m of more) await webhook(i, "POST", "", { ...m, flags: 64 });
  })());
  return reply(type === "update" ? { type: 6 } : { type: 5, data: { flags: 64 } });
}

const modal = (custom_id, title, inputs) => reply({
  type: 9,
  data: { custom_id, title, components: inputs.map((c) => ({ type: 1, components: [{ type: 4, ...c }] })) },
});

/** Valeur d'un champ de fenêtre de saisie (lignes classiques ou nouveaux "Label"). */
const field = (i, id) =>
  (i.data.components || []).flatMap((row) => row.components || [row.component])
    .find((c) => c?.custom_id === id)?.value?.trim() || "";

const questionInput = (value) => ({
  custom_id: "question", style: 2, label: "Question", required: true, min_length: 3,
  max_length: 500, placeholder: "ex. Quand ont lieu les Jeux de guerre ?",
  ...(value ? { value: clip(value, 500) } : {}),
});
const answerInput = (value) => ({
  custom_id: "reponse", style: 2, label: "Réponse", required: true, min_length: 2,
  max_length: 2000, ...(value ? { value: clip(value, 2000) } : {}),
});

const askedEmbed = (q) => ({ title: "❓ Ta question", description: clip(q, 4000), color: BLUE });
const answerEmbed = (text, footer) =>
  ({ title: "💬 Réponse", description: clip(text, 4000), color: GREEN, ...(footer ? { footer: { text: footer } } : {}) });

// --- Panneau et question d'un membre -----------------------------------------------

export function chatbotPanel() {
  return {
    embeds: [{
      title: "🤖 Une question sur le clan ?",
      description: [
        "Clique sur **Poser une question** et écris-la dans la fenêtre qui s'ouvre.",
        "",
        "Le bot cherche la réponse dans la FAQ du clan. S'il ne la trouve pas, il transmet " +
          "ta question aux admins : leur réponse t'arrivera **en message privé**, et restera " +
          "6 h derrière le bouton **Mes réponses**.",
        "",
        "-# Les réponses du bot ne sont visibles que par toi.",
      ].join("\n"),
      color: BLUE,
    }],
    components: [{
      type: 1,
      components: [
        { type: 2, style: 1, label: "Poser une question", emoji: { name: "❓" }, custom_id: "faq:ask" },
        { type: 2, style: 2, label: "Mes réponses", emoji: { name: "📬" }, custom_id: "faq:mine" },
      ],
    }],
    allowed_mentions: { parse: [] },
  };
}

async function postPanel(i, env) {
  const r = await bot(env, "POST", `/channels/${i.channel_id}/messages`, chatbotPanel());
  return {
    content: r.ok ? "✅ Panneau posté : pense à l'épingler."
      : `❌ Impossible de poster ici (${r.status}) : le bot doit pouvoir voir ce salon et y écrire.`,
  };
}

// --- Anti-spam ---------------------------------------------------------------------
// Par membre, sur l'heure glissante : questions par minute et par heure, et questions
// envoyées aux admins par heure (une même question n'est jamais envoyée deux fois).
// Les admins n'ont pas de limite. Si le stockage ne répond pas, on laisse passer.
// Clé KV "faq:spam:<id du membre>" = { asked: [dates], sent: [{ at, q }] }, expire au bout d'1 h.

const MINUTE = 60e3, HOUR = 3600e3;
const limit = (v, def) => { const n = parseInt(v, 10); return Number.isNaN(n) ? def : n; };
const limits = (env) => ({
  minute: limit(env.CHATBOT_MAX_PER_MINUTE, 3),
  hour: limit(env.CHATBOT_MAX_PER_HOUR, 15),
  admins: limit(env.CHATBOT_MAX_TO_ADMINS_PER_HOUR, 3),
});
const spamKey = (uid) => `faq:spam:${uid}`;
const plural = (n, word) => `${n} ${word}${n > 1 ? "s" : ""}`;
/** Texte réduit à l'essentiel, pour reconnaître deux fois la même question. */
const sameText = (q) => clip(q.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
  .replace(/[^a-z0-9]+/g, " ").trim(), 200);

async function loadSpam(env, uid) {
  try {
    const s = (await env.DISPO.get(spamKey(uid), "json")) || {};
    const now = Date.now();
    return {
      asked: (s.asked || []).filter((t) => now - t < HOUR),
      sent: (s.sent || []).filter((x) => now - x.at < HOUR),
    };
  } catch {
    return null;
  }
}
const saveSpam = (env, uid, s) =>
  env.DISPO.put(spamKey(uid), JSON.stringify(s), { expirationTtl: HOUR / 1000 }).catch(() => {});

/** Attente avant que `times` repasse sous `max` sur la fenêtre (texte), ou null si ça passe. */
function waitFor(times, max, windowMs) {
  if (!max) return null;  // 0 = pas de limite
  const now = Date.now();
  const recent = times.filter((t) => now - t < windowMs).sort((a, b) => a - b);
  if (recent.length < max) return null;
  const s = Math.max(1, Math.ceil((recent[recent.length - max] + windowMs - now) / 1000));
  return s < 60 ? `${s} s` : `${Math.ceil(s / 60)} min`;
}

/**
 * Le membre peut-il poser une question ? { wait: message } s'il doit patienter, sinon
 * { s: son état anti-spam } (absent pour un admin ou si le stockage ne répond pas).
 * `record` : compte cette question (à l'envoi de la fenêtre, pas à l'ouverture).
 */
async function guardAsk(i, env, record) {
  if (isAdmin(i)) return {};
  const uid = userId(i);
  const s = await loadSpam(env, uid);
  if (!s) return {};
  const lim = limits(env);
  const perMinute = waitFor(s.asked, lim.minute, MINUTE);
  if (perMinute) {
    return { wait: `⏳ Doucement ! Tu as déjà posé ${plural(lim.minute, "question")} en une minute. ` +
      `Réessaie dans ${perMinute}.` };
  }
  const perHour = waitFor(s.asked, lim.hour, HOUR);
  if (perHour) {
    return { wait: `⏳ Tu as déjà posé ${plural(lim.hour, "question")} dans l'heure. Réessaie dans ${perHour}.` };
  }
  if (record) {
    s.asked.push(Date.now());
    await saveSpam(env, uid, s);
  }
  return { s };
}

async function askQuestion(i, env) {
  const q = field(i, "question");
  const guard = await guardAsk(i, env, true);
  if (guard.wait) return { embeds: [askedEmbed(q), { description: guard.wait, color: RED }], components: [] };
  let found = { entry: null };
  try {
    found = await findAnswer(env, await loadFaq(env), q);
  } catch {
    // IA ou stockage indisponible : la question part chez les admins.
  }
  if (!found.entry) return forwardToAdmins(i, env, q, null, guard.s);
  const e = found.entry;
  return {
    embeds: [askedEmbed(q), answerEmbed(e.a, `FAQ n°${e.n}`)],
    components: [{
      type: 1,
      components: [
        { type: 2, style: 3, label: "Ça répond à ma question", emoji: { name: "✔️" }, custom_id: "faq:yes" },
        { type: 2, style: 4, label: "Pas vraiment", emoji: { name: "✖️" }, custom_id: `faq:no:${e.n}` },
      ],
    }],
  };
}

/**
 * Poste la question dans le salon admin ; renvoie le message éphémère pour le membre.
 * `spam` : état anti-spam déjà lu (sinon relu ici). Les admins n'ont pas de limite.
 */
async function forwardToAdmins(i, env, q, wrong, spam) {
  const uid = userId(i);
  const s = isAdmin(i) ? null : spam || await loadSpam(env, uid);
  const key = sameText(q);
  if (s?.sent.some((x) => x.q === key)) {
    return { embeds: [askedEmbed(q), { description: "📨 Cette question a **déjà été transmise** aux " +
      "admins : leur réponse t'arrivera en message privé, et restera visible 6 h ici avec le " +
      "bouton **Mes réponses**.", color: YELLOW }], components: [] };
  }
  const max = limits(env).admins;
  const wait = s && waitFor(s.sent.map((x) => x.at), max, HOUR);
  if (wait) {
    return { embeds: [askedEmbed(q), { description: "⏳ Je n'ai pas cette réponse dans la FAQ, et tu as " +
      `déjà envoyé ${plural(max, "question")} aux admins dans l'heure : celle-ci n'est **pas** ` +
      `transmise. Réessaie dans ${wait}.`, color: RED }], components: [] };
  }
  const ping = String(env.CHATBOT_PING || "").trim();
  const fields = [
    { name: "Posée par", value: `<@${uid}>`, inline: true },
    { name: "Salon", value: `<#${i.channel_id}>`, inline: true },
  ];
  if (wrong) {
    fields.push({ name: "Le bot avait proposé (jugé insuffisant par le membre)",
      value: clip(`FAQ n°${wrong.n} : ${wrong.q}`, 1024) });
  }
  const r = await bot(env, "POST", `/channels/${env.CHATBOT_ADMIN_CHANNEL_ID}/messages`, {
    content: `${ping ? `<@&${ping}> ` : ""}Nouvelle question pour le chatbot`,
    embeds: [{ title: "❓ Question sans réponse", description: clip(q, 4000), color: YELLOW, fields,
      timestamp: new Date().toISOString() }],
    components: [{
      type: 1,
      components: [
        { type: 2, style: 3, label: "Répondre + ajouter à la FAQ", custom_id: `faq:reply:${uid}:1` },
        { type: 2, style: 1, label: "Répondre sans l'ajouter", custom_id: `faq:reply:${uid}:0` },
        { type: 2, style: 2, label: "Ignorer", custom_id: "faq:ignore" },
      ],
    }],
    allowed_mentions: { roles: ping ? [ping] : [] },
  });
  if (r.ok && s) await saveSpam(env, uid, { ...s, sent: [...s.sent, { at: Date.now(), q: key }] });
  const note = r.ok
    ? { description: "📨 Je n'ai pas encore cette réponse dans la FAQ : **ta question est transmise " +
        "aux admins**. Leur réponse t'arrivera en message privé, et restera visible 6 h ici " +
        "avec le bouton **Mes réponses**.", color: YELLOW }
    : { description: "❌ Je n'ai pas la réponse et je n'ai pas réussi à prévenir les admins. " +
        "Réessaie plus tard, ou écris directement à un admin.", color: RED };
  return { embeds: [askedEmbed(q), note], components: [] };
}

// --- Réponse d'un admin ------------------------------------------------------------

const answersKey = (uid) => `faq:answers:${uid}`;
const recentAnswers = async (env, uid) => {
  const now = Date.now();
  return ((await env.DISPO.get(answersKey(uid), "json")) || []).filter((x) => now - x.at < ANSWER_TTL * 1000);
};

/** Garde la réponse 6 h pour le bouton « Mes réponses » (les 5 dernières au plus). */
async function keepAnswer(env, uid, q, a) {
  const list = [...(await recentAnswers(env, uid)), { q, a, at: Date.now() }].slice(-5);
  await env.DISPO.put(answersKey(uid), JSON.stringify(list), { expirationTtl: ANSWER_TTL });
}

/** Message privé au membre ; false s'il a fermé ses MP (ou a quitté le serveur). */
async function sendDm(env, uid, body) {
  const dm = await bot(env, "POST", "/users/@me/channels", { recipient_id: uid });
  if (!dm.ok) return false;
  const { id } = await dm.json();
  return (await bot(env, "POST", `/channels/${id}/messages`, body)).ok;
}

/** Bouton « Mes réponses » : les réponses des admins des 6 dernières heures, pour le membre seul. */
async function myAnswers(i, env) {
  const list = await recentAnswers(env, userId(i));
  if (!list.length) {
    return { content: "📭 Pas de réponse des admins pour toi en ce moment. Quand ils répondent à " +
      "une de tes questions, tu la reçois en message privé, et elle reste visible ici 6 h." };
  }
  return {
    content: "📬 **Réponses des admins à tes questions** (visibles 6 h) :",
    embeds: list.slice(-3).reverse().map((x) => ({
      title: `❓ ${clip(x.q, 250)}`, description: clip(x.a, 1500), color: GREEN,
      timestamp: new Date(x.at).toISOString(),
    })),
  };
}

async function sendAdminAnswer(i, env, uid, add) {
  const card = i.message.embeds[0];
  const asked = card?.description || "";
  const answer = field(i, "reponse");
  const dm = await sendDm(env, uid, {
    content: "📬 Les admins du Discord GR0UT ont répondu à ta question :",
    embeds: [askedEmbed(asked), answerEmbed(answer)],
    allowed_mentions: { parse: [] },
  });
  let kept = true;
  try {
    await keepAnswer(env, uid, asked, answer);
  } catch {
    kept = false;
  }
  if (!dm && !kept) return { content: `❌ Impossible de transmettre la réponse à <@${uid}> (MP fermés et stockage indisponible).` };

  let added = null, addError = "";
  if (add === "1") {
    try {
      added = await addEntry(env, field(i, "question") || asked, answer);
    } catch (err) {
      addError = err.message;
    }
  }
  // Carte du salon admin : boutons retirés, trace de qui a répondu, comment et quoi.
  const delivery = dm ? "envoyé en MP" : "MP fermés, visible 6 h via Mes réponses";
  const done = `par <@${userId(i)}>, ${delivery}${added ? `, ajouté à la FAQ (n°${added.n})` : ""}\n${answer}`;
  await bot(env, "PATCH", `/channels/${i.channel_id}/messages/${i.message.id}`, {
    embeds: [{ ...card, color: GREEN,
      fields: [...(card.fields || []), { name: "✅ Répondu", value: clip(done, 1024) }] }],
    components: [],
    allowed_mentions: { parse: [] },
  });
  return {
    content: (dm ? `✅ Réponse envoyée en message privé à <@${uid}>`
      : `⚠️ <@${uid}> a fermé ses MP : la réponse l'attend 6 h derrière le bouton 📬 Mes réponses du panneau`) +
      (added ? `, et ajoutée à la FAQ (n°${added.n}).` : ".") +
      (addError ? `\n⚠️ Mais l'ajout à la FAQ a échoué : ${clip(addError, 300)}. Refais-le avec \`/faq ajouter\`.` : ""),
  };
}

// --- Rappel hebdomadaire des questions en attente ------------------------------------
// Les questions arrivent sans ping (CHATBOT_PING vide) ; une fois par semaine, au cron du
// vendredi 10h Paris, le bot pingue CHATBOT_REMINDER_PING s'il reste des cartes à traiter.
// Une carte est « à traiter » tant qu'elle a ses boutons (Répondre et Ignorer les retirent).

const PENDING_TITLE = "❓ Question sans réponse";

/** Cartes du salon admin encore à traiter, les plus anciennes d'abord (500 derniers messages). */
export async function pendingQuestions(env) {
  const found = [];
  let before = "";
  for (let page = 0; page < 5; page++) {
    const r = await bot(env, "GET",
      `/channels/${env.CHATBOT_ADMIN_CHANNEL_ID}/messages?limit=100${before ? `&before=${before}` : ""}`);
    if (!r.ok) throw new Error(`lecture du salon admin impossible (${r.status})`);
    const msgs = await r.json();
    for (const m of msgs) {
      if (m.author?.id === env.DISCORD_APP_ID && m.embeds?.[0]?.title === PENDING_TITLE &&
        m.components?.length) found.push(m);
    }
    if (msgs.length < 100) break;
    before = msgs.at(-1).id;
  }
  return found.reverse();
}

/** Message de rappel (liens vers chaque carte), ou null s'il n'y a rien en attente. */
export async function reminderMessage(env, pending) {
  if (!pending.length) return null;
  const channel = env.CHATBOT_ADMIN_CHANNEL_ID;
  const { guild_id } = await (await bot(env, "GET", `/channels/${channel}`)).json();
  const role = String(env.CHATBOT_REMINDER_PING || "").trim();
  const n = pending.length;
  const lines = [];
  for (const m of pending) {
    const text = clip((m.embeds[0].description || "(sans texte)").replace(/\s+/g, " ").replace(/[[\]]/g, ""), 80);
    const at = Math.floor(Date.parse(m.timestamp) / 1000);
    const line = `- [${text}](https://discord.com/channels/${guild_id}/${channel}/${m.id}) · <t:${at}:R>`;
    if (lines.join("\n").length + line.length > 3800) break;
    lines.push(line);
  }
  const rest = n - lines.length;
  return {
    content: `${role ? `<@&${role}> ` : ""}📋 **${plural(n, "question")} du chatbot ` +
      `${n > 1 ? "attendent" : "attend"} une réponse.**`,
    embeds: [{
      title: "Questions en attente",
      description: lines.join("\n") + (rest > 0 ? `\n… et ${rest} de plus, plus haut dans le salon.` : ""),
      color: YELLOW,
      footer: { text: "Rappel du vendredi · clique sur une question pour aller à sa carte" },
    }],
    allowed_mentions: { roles: role ? [role] : [] },
  };
}

/** Appelé par le cron : le vendredi à 10h Paris seulement, une fois (verrou KV par date). */
export async function maybeRemindPending(env) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Paris", weekday: "short", hour: "2-digit", hour12: false,
    day: "2-digit", month: "2-digit", year: "numeric",
  }).formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t)?.value;
  if (get("weekday") !== "Fri" || parseInt(get("hour"), 10) !== 10) return { ok: false, reason: "hors créneau" };
  const dateKey = `${get("year")}-${get("month")}-${get("day")}`;
  if ((await env.DISPO.get("faq:reminded")) === dateKey) return { ok: false, reason: "déjà fait" };
  const msg = await reminderMessage(env, await pendingQuestions(env));
  if (!msg) return { ok: true, pending: 0 };
  await env.DISPO.put("faq:reminded", dateKey, { expirationTtl: 7 * 86400 });
  const r = await bot(env, "POST", `/channels/${env.CHATBOT_ADMIN_CHANNEL_ID}/messages`, msg);
  if (!r.ok) await env.DISPO.delete("faq:reminded");
  return { ok: r.ok, status: r.status };
}

// --- Commandes /faq ------------------------------------------------------------------

async function listFaq(env) {
  const { entries } = await loadFaq(env);
  if (!entries.length) return { content: "📚 La FAQ est vide : ajoute une question avec `/faq ajouter`." };
  // Un embed de 4000 caractères max par message (Discord limite un message à 6000).
  const pages = [""];
  for (const e of entries) {
    const line = `**n°${e.n}** ${clip(e.q, 150)}\n`;
    if (pages.at(-1).length + line.length > 4000) pages.push("");
    pages[pages.length - 1] += line;
  }
  const embeds = pages.map((d) => ({ description: d, color: BLUE }));
  return {
    content: `📚 **${entries.length} question(s)** dans la FAQ. Pour voir ou changer une réponse : ` +
      "`/faq modifier numero`.",
    embeds: embeds.slice(0, 1),
    more: embeds.slice(1).map((e) => ({ embeds: [e] })),
  };
}

async function testFaq(env, q) {
  const found = await findAnswer(env, await loadFaq(env), q);
  const lines = found.ranked.map((t, k) =>
    `${k + 1}. n°${t.e.n} · ${t.score.toFixed(2)} · ${clip(t.e.q, 90)}`);
  return {
    embeds: [{
      title: "🧪 Test du chatbot",
      description: [
        `**Question :** ${clip(q, 500)}`,
        "",
        found.entry ? `✅ Le bot répondrait avec la **FAQ n°${found.entry.n}** : ${clip(found.entry.q, 200)}`
          : "📨 Le bot transmettrait la question aux admins.",
        `-# Choix : ${found.how}`,
        ...(lines.length ? ["", "**Fiches les plus proches** (ressemblance de 0 à 1) :", ...lines] : []),
      ].join("\n"),
      color: BLUE,
    }],
  };
}

async function deleteEntry(env, n) {
  const faq = await loadFaq(env);
  const e = faq.entries.find((x) => x.n === n);
  if (!e) return { content: `❌ Pas de question n°${n} dans la FAQ (voir \`/faq liste\`).` };
  faq.entries = faq.entries.filter((x) => x.n !== n);
  await saveFaq(env, faq);
  return { content: `🗑️ Question n°${n} supprimée : ${clip(e.q, 300)}` };
}

async function saveForm(i, env, n) {
  const q = field(i, "question"), a = field(i, "reponse");
  if (!n) {
    const e = await addEntry(env, q, a);
    return { content: `✅ Ajoutée à la FAQ (n°${e.n}) : ${clip(q, 300)}` };
  }
  const [v] = await embed(env, [entryText({ q, a })]);
  const faq = await loadFaq(env);
  const e = faq.entries.find((x) => x.n === n);
  if (!e) return { content: `❌ La question n°${n} n'existe plus.` };
  Object.assign(e, { q, a, v: encodeVec(v) });
  await saveFaq(env, faq);
  return { content: `✅ Question n°${n} modifiée : ${clip(q, 300)}` };
}

/** Commandes /faq ... et /panneau-chatbot (admins). */
export async function faqCommand(i, env, ctx) {
  if (!isAdmin(i)) return ephemeral(ADMINS_ONLY);
  if (i.data.name === "panneau-chatbot") return defer(i, ctx, "reply", () => postPanel(i, env));

  const sub = i.data.options?.[0];
  const opt = (name) => sub?.options?.find((o) => o.name === name)?.value;
  switch (sub?.name) {
    case "ajouter":
      return modal("faq:save", "Ajouter une question à la FAQ", [questionInput(), answerInput()]);
    case "modifier": {
      const e = (await loadFaq(env)).entries.find((x) => x.n === opt("numero"));
      if (!e) return ephemeral(`❌ Pas de question n°${opt("numero")} dans la FAQ (voir \`/faq liste\`).`);
      return modal(`faq:save:${e.n}`, `Modifier la question n°${e.n}`, [questionInput(e.q), answerInput(e.a)]);
    }
    case "liste": return defer(i, ctx, "reply", () => listFaq(env));
    case "supprimer": return defer(i, ctx, "reply", () => deleteEntry(env, opt("numero")));
    case "tester": return defer(i, ctx, "reply", () => testFaq(env, opt("question")));
  }
  return ephemeral("Commande inconnue.");
}

/** Boutons et fenêtres de saisie (custom_id "faq:..."). */
export async function faqComponent(i, env, ctx) {
  const [, action, ...args] = i.data.custom_id.split(":");

  // Membres : panneau, question, avis sur la réponse.
  if (action === "ask") {
    const { wait } = await guardAsk(i, env, false);
    if (wait) return ephemeral(wait);
    return modal("faq:ask-form", "Poser une question", [{ ...questionInput(), label: "Ta question" }]);
  }
  if (action === "ask-form") return defer(i, ctx, "reply", () => askQuestion(i, env));
  if (action === "mine") return defer(i, ctx, "reply", () => myAnswers(i, env));
  if (action === "yes") {
    return reply({ type: 7, data: {
      embeds: i.message.embeds, components: [],
      content: "👍 Super ! Une autre question ? Reclique sur **Poser une question**." } });
  }
  if (action === "no") {
    return defer(i, ctx, "update", async () => {
      const n = parseInt(args[0], 10);
      const wrong = (await loadFaq(env)).entries.find((e) => e.n === n) || { n, q: "(supprimée depuis)" };
      return forwardToAdmins(i, env, i.message.embeds?.[0]?.description || "", wrong);
    });
  }

  // Admins : réponse à une question, gestion de la FAQ.
  if (!isAdmin(i)) return ephemeral(ADMINS_ONLY);
  // custom_id "faq:reply:<membre>:<ajout 0/1>" (les anciennes cartes avaient aussi le salon au milieu)
  const [uid, add] = [args[0], args.at(-1)];
  if (action === "reply") {
    const asked = i.message.embeds?.[0]?.description || "";
    const inputs = add === "1"
      ? [{ ...questionInput(asked), label: "Question (telle qu'enregistrée dans la FAQ)" }, answerInput()]
      : [answerInput()];
    return modal(`faq:reply-form:${uid}:${add}`,
      add === "1" ? "Répondre et ajouter à la FAQ" : "Répondre au membre", inputs);
  }
  if (action === "reply-form") return defer(i, ctx, "reply", () => sendAdminAnswer(i, env, uid, add));
  if (action === "ignore") {
    const card = i.message.embeds[0];
    return reply({ type: 7, data: {
      content: i.message.content,
      embeds: [{ ...card, color: GREY,
        fields: [...(card.fields || []), { name: "🗑️ Ignorée", value: `par <@${userId(i)}>` }] }],
      components: [],
      allowed_mentions: { parse: [] },
    } });
  }
  if (action === "save") {
    return defer(i, ctx, "reply", () => saveForm(i, env, args[0] ? parseInt(args[0], 10) : 0));
  }
  return reply({ type: 6 });
}
