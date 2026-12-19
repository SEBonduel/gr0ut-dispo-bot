/**
 * Crée les deux salons du chatbot FAQ, puis remplit CHATBOT_CHANNEL_ID et
 * CHATBOT_ADMIN_CHANNEL_ID dans wrangler.toml :
 *   - 🤖Chatbot (catégorie Textuels GR0UT) : le panneau "Poser une question" ;
 *   - ✪-Questions-Chatbot (catégorie Le Mess) : les questions sans réponse, pour les admins.
 * Les deux sont cachés à @everyone : seuls les rôles qui ont Administrateur les voient
 * (plus le bot). 🤖Chatbot est en plus en lecture seule (ni message, ni réaction, ni fil,
 * ni /commande) : on n'y pose une question que par le bouton du panneau. Pour l'ouvrir aux
 * membres plus tard, il suffira de donner "Voir le salon" à leurs rôles dans ce salon.
 *
 * Usage : node --env-file=.dev.vars src/setup-chatbot.js
 * Variables (.dev.vars) : GUILD_ID, DISCORD_TOKEN
 * Ce qui existe déjà (même nom, même catégorie) est laissé tel quel.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { bold, textName } from "./lu-style.js";

const GUILD = process.env.GUILD_ID;
const TOKEN = process.env.DISCORD_TOKEN;
if (!GUILD || !TOKEN) {
  console.error("Usage : node --env-file=.dev.vars src/setup-chatbot.js (GUILD_ID et DISCORD_TOKEN)");
  process.exit(1);
}

const P = {
  VIEW: 1n << 10n, SEND: 1n << 11n, EMBED: 1n << 14n, HISTORY: 1n << 16n, REACT: 1n << 6n,
  PUBLIC_THREADS: 1n << 35n, PRIVATE_THREADS: 1n << 36n, THREAD_SEND: 1n << 38n,
  APP_COMMANDS: 1n << 31n, ACTIVITIES: 1n << 39n, VOICE_MESSAGES: 1n << 46n, POLLS: 1n << 49n,
  EXTERNAL_APPS: 1n << 50n,
};
// Lecture seule : rien d'autre que le bouton du panneau (les admins passent outre).
const NO_WRITE = [P.SEND, P.REACT, P.PUBLIC_THREADS, P.PRIVATE_THREADS, P.THREAD_SEND,
  P.APP_COMMANDS, P.ACTIVITIES, P.VOICE_MESSAGES, P.POLLS, P.EXTERNAL_APPS];
const bits = (...ps) => ps.reduce((a, b) => a | b, 0n).toString();
const API = "https://discord.com/api/v10";

async function api(method, path, body) {
  for (;;) {
    const r = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bot ${TOKEN}`,
        "content-type": "application/json",
        "X-Audit-Log-Reason": encodeURIComponent("Mise en place du chatbot FAQ"),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 429) {
      const { retry_after = 1 } = await r.json();
      await new Promise((ok) => setTimeout(ok, retry_after * 1000 + 100));
      continue;
    }
    if (!r.ok) {
      const err = new Error(`${method} ${path} : ${r.status} ${(await r.text()).slice(0, 300)}`);
      err.status = r.status;
      throw err;
    }
    return r.status === 204 ? null : r.json();
  }
}

const me = await api("GET", "/users/@me");
const channels = await api("GET", `/guilds/${GUILD}/channels`);
const category = (word) => channels.find((c) => c.type === 4 && c.name.includes(word));
const textuels = category("𝕋𝕖𝕩𝕥𝕦𝕖𝕝𝕤");  // ────────── 𝕋𝕖𝕩𝕥𝕦𝕖𝕝𝕤 𝔾ℝ𝕆𝕌𝕋 ──────────
const mess = category("𝕄𝕖𝕤𝕤");          // ────────── 𝕃𝕖 𝕄𝕖𝕤𝕤 ──────────
if (!textuels || !mess) {
  console.error("Catégories Textuels GR0UT / Le Mess introuvables.");
  process.exit(1);
}

const report = [];
const hidden = { id: GUILD, type: 0, deny: bits(P.VIEW) };  // @everyone : caché
// Le bot ne peut accorder que les permissions qu'il a lui-même : on tente l'accès complet,
// sinon Voir + Écrire suffisent (les messages du chatbot n'utilisent pas d'embed).
const botFull = { id: me.id, type: 1, allow: bits(P.VIEW, P.SEND, P.EMBED, P.HISTORY) };
const botMin = { id: me.id, type: 1, allow: bits(P.VIEW, P.SEND) };

async function ensureChannel(name, parent, topic) {
  const found = channels.find((c) => c.type === 0 && c.name === name && c.parent_id === parent.id);
  if (found) {
    report.push(`= salon ${name} (${found.id}) déjà là`);
    return found;
  }
  const body = (bot) => ({ name, type: 0, parent_id: parent.id, topic,
    permission_overwrites: [hidden, bot] });
  let ch;
  try {
    ch = await api("POST", `/guilds/${GUILD}/channels`, body(botFull));
  } catch (e) {
    if (e.status !== 403) throw e;
    ch = await api("POST", `/guilds/${GUILD}/channels`, body(botMin));
  }
  report.push(`+ salon ${name} (${ch.id})`);
  return ch;
}

const chatbot = await ensureChannel(textName("🤖", "Chatbot"), textuels,
  "Une question sur le clan ? Clique sur « Poser une question » : le bot répond avec la FAQ, " +
  "sinon il prévient un admin.");
const admin = await ensureChannel(`✪-${bold("Questions-Chatbot")}`, mess,
  "Questions auxquelles le chatbot n'a pas su répondre : clique sur Répondre.");

// 🤖Chatbot en lecture seule pour @everyone (aussi sur un salon déjà créé). Le bot ne peut
// refuser que ce qu'il a lui-même : à défaut, on refuse au moins l'écriture.
try {
  await api("PUT", `/channels/${chatbot.id}/permissions/${GUILD}`,
    { type: 0, deny: bits(P.VIEW, ...NO_WRITE) });
  report.push(`~ ${chatbot.name} en lecture seule (messages, réactions, fils, commandes)`);
} catch (e) {
  if (e.status !== 403) throw e;
  await api("PUT", `/channels/${chatbot.id}/permissions/${GUILD}`, { type: 0, deny: bits(P.VIEW, P.SEND) });
  report.push(`~ ${chatbot.name} en lecture seule (messages seulement : donne Administrateur au ` +
    "bot le temps du script pour bloquer aussi réactions, fils et commandes)");
}

const tomlPath = new URL("../wrangler.toml", import.meta.url);
let toml = readFileSync(tomlPath, "utf8");
for (const [key, value] of [["CHATBOT_CHANNEL_ID", chatbot.id], ["CHATBOT_ADMIN_CHANNEL_ID", admin.id]]) {
  const line = `${key} = "${value}"`;
  toml = new RegExp(`^${key} = ".*"$`, "m").test(toml)
    ? toml.replace(new RegExp(`^${key} = ".*"$`, "m"), line)
    : toml.replace(/^\[vars\]$/m, `[vars]\n${line}`);
}
writeFileSync(tomlPath, toml);

console.log(report.join("\n"));
console.log("\nwrangler.toml mis à jour (CHATBOT_CHANNEL_ID, CHATBOT_ADMIN_CHANNEL_ID).");
