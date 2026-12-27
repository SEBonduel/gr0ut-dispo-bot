/**
 * Enregistre les commandes slash (globales) auprès de Discord : /sondage, /panneau-lu,
 * /stream-ajouter, /stream-retirer, /stream-liste, /panneau-stream, /faq, /panneau-chatbot,
 * /pseudos.
 * Usage : node --env-file=.dev.vars src/register.js
 * (commande globale : propagation jusqu'à ~1h ; relancer si on change la définition)
 */
const APP_ID = process.env.DISCORD_APP_ID;
const TOKEN = process.env.DISCORD_TOKEN;

const commands = [
  {
    name: "sondage",
    description: "Lance un sondage de disponibilité (Jeux de guerre)",
    type: 1,
  },
  {
    name: "panneau-lu",
    description: "Poste le panneau des rôles de line-up (Manœuvres) dans ce salon",
    type: 1,
    default_member_permissions: "268435456",  // "Gérer les rôles" : officiers seulement
    contexts: [0],  // serveur uniquement
  },
  // Annonces des lives Twitch dans le salon Stream (src/stream.js)
  {
    name: "stream-ajouter",
    description: "Inscris ta chaîne Twitch : tes lives seront annoncés dans le salon Stream",
    type: 1,
    contexts: [0],
    options: [
      { type: 3, name: "pseudo", description: "Ton pseudo Twitch ou le lien de ta chaîne",
        required: true, min_length: 2, max_length: 100 },
      { type: 6, name: "membre", description: "(Officiers) membre à qui appartient la chaîne",
        required: false },
    ],
  },
  {
    name: "stream-retirer",
    description: "Retire une chaîne Twitch des annonces du salon Stream",
    type: 1,
    contexts: [0],
    options: [
      { type: 3, name: "pseudo", description: "Pseudo Twitch à retirer (par défaut : ta chaîne)",
        required: false, max_length: 100 },
    ],
  },
  {
    name: "stream-liste",
    description: "Liste les chaînes Twitch annoncées dans le salon Stream",
    type: 1,
    contexts: [0],
  },
  {
    name: "panneau-stream",
    description: "Poste dans ce salon le panneau à boutons des annonces Twitch",
    type: 1,
    default_member_permissions: "268435456",  // "Gérer les rôles" : officiers seulement
    contexts: [0],
  },
  // Chatbot FAQ du salon 🤖Chatbot (src/faq.js) : admins seulement
  {
    name: "faq",
    description: "Gère la FAQ du chatbot",
    type: 1,
    default_member_permissions: "8",  // Administrateur
    contexts: [0],
    options: [
      { type: 1, name: "ajouter", description: "Ajoute une question et sa réponse à la FAQ" },
      { type: 1, name: "liste", description: "Liste les questions de la FAQ avec leur numéro" },
      { type: 1, name: "modifier", description: "Modifie une question ou sa réponse",
        options: [{ type: 4, name: "numero", description: "Numéro de la question (voir /faq liste)",
          required: true, min_value: 1 }] },
      { type: 1, name: "supprimer", description: "Supprime une question de la FAQ",
        options: [{ type: 4, name: "numero", description: "Numéro de la question (voir /faq liste)",
          required: true, min_value: 1 }] },
      { type: 1, name: "tester", description: "Montre ce que le bot répondrait, sans prévenir personne",
        options: [{ type: 3, name: "question", description: "La question à tester",
          required: true, max_length: 500 }] },
    ],
  },
  {
    name: "panneau-chatbot",
    description: "Poste dans ce salon le panneau « Poser une question » du chatbot",
    type: 1,
    default_member_permissions: "8",  // Administrateur
    contexts: [0],
  },
  // Pseudos alignés sur le jeu (src/pseudos.js) : "Gérer les pseudos"
  {
    name: "pseudos",
    description: "Pseudos Discord alignés sur les pseudos en jeu",
    type: 1,
    default_member_permissions: "134217728",  // "Gérer les pseudos"
    contexts: [0],
    options: [
      { type: 1, name: "verifier", description: "Relit les 4 clans et renomme tout de suite ce qui doit l'être" },
      { type: 1, name: "rapport", description: "Poste maintenant le rapport dans le salon des officiers" },
      { type: 1, name: "actualiser", description: "Relance un scan et met à jour le dernier rapport publié, sans en poster un nouveau" },
      { type: 1, name: "lier", description: "Rattache un membre à son compte en jeu et le renomme",
        options: [
          { type: 6, name: "membre", description: "Le membre Discord", required: true },
          { type: 3, name: "pseudo", description: "Son pseudo exact en jeu", required: true, max_length: 24 },
        ] },
      { type: 1, name: "delier", description: "Retire le lien entre un membre et son compte en jeu",
        options: [{ type: 6, name: "membre", description: "Le membre Discord", required: true }] },
      { type: 1, name: "multi-ajouter", description: "Note un autre compte en jeu d'un membre et lui donne le rôle Multi compte",
        options: [
          { type: 6, name: "membre", description: "Le membre Discord à qui appartient le compte", required: true },
          { type: 3, name: "pseudo", description: "Pseudo exact du multi-compte en jeu", required: true, max_length: 24 },
        ] },
      { type: 1, name: "multi-retirer", description: "Oublie un multi-compte",
        options: [{ type: 3, name: "pseudo", description: "Pseudo exact du multi-compte en jeu", required: true, max_length: 24 }] },
      { type: 1, name: "multi-liste", description: "Liste les multi-comptes connus et leur propriétaire" },
    ],
  },
];

const res = await fetch(`https://discord.com/api/v10/applications/${APP_ID}/commands`, {
  method: "PUT",
  headers: { Authorization: `Bot ${TOKEN}`, "content-type": "application/json" },
  body: JSON.stringify(commands),
});
console.log(res.status, await res.text());
