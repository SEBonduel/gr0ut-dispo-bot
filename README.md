# GR0UT — Bot "Dispo Jeux de guerre" (Discord + Cloudflare Workers)

Un bot Discord dédié qui poste un **sondage de disponibilité à boutons** pour les
Jeux de guerre : **Présent / Absent / Peut-être**, avec liste et compteurs mis à
jour en direct. Application bot séparée (les webhooks ne peuvent pas porter de
boutons ; seule une app bot le peut).

## Fonctionnement

- **Auto** : chaque **vendredi 10h (heure de Paris)**, le bot poste le sondage dans
  `DISPO_CHANNEL_ID` avec un ping **@everyone** (une seule fois, à la publication).
- **Manuel** : la commande **`/sondage`** poste le même sondage à la demande.
- Chaque clic bascule le joueur dans la bonne liste (un seul choix par personne),
  et réédite le message sans re-pinger. Les réponses sont stockées dans KV.

Le cron tourne à 08:00 et 09:00 UTC le vendredi (= 10h Paris été/hiver) ; le code
ne poste qu'à 10h Paris, une seule fois (verrou KV). Le jour est écrit `FRI` :
chez Cloudflare, le jour 1 = dimanche, donc `5` désignerait le jeudi.

## Mise en place

1. **Application Discord** (portail développeur) : récupère `DISCORD_APP_ID`,
   `DISCORD_PUBLIC_KEY` et le **token** du bot. Invite le bot sur le serveur avec
   les permissions *Voir le salon* + *Envoyer des messages* (+ *Mentionner
   @everyone* si tu veux le ping). Donne-lui l'accès au salon de dispo.
2. **Cloudflare** :
   ```bash
   npm install
   npx wrangler kv namespace create DISPO   # colle l'id dans wrangler.toml
   npx wrangler secret put DISCORD_PUBLIC_KEY
   npx wrangler secret put DISCORD_TOKEN
   npx wrangler deploy
   ```
3. **Vars** dans `wrangler.toml` : `DISCORD_APP_ID`, `DISPO_CHANNEL_ID`.
4. **Endpoint d'interactions** : portail Discord → *General Information* →
   *Interactions Endpoint URL* = `https://<worker>.workers.dev/interactions`.
5. **Commande `/sondage`** :
   ```bash
   DISCORD_APP_ID=... DISCORD_TOKEN=... node src/register.js
   ```
   (globale : propagation jusqu'à ~1h.)

## Panneau des line-ups (Manœuvres)

La commande **`/panneau-lu`** (réservée à ceux qui ont *Gérer les rôles*) poste dans
le salon courant un panneau à boutons : une case par LU, **Remplaçant** et
**Quitter**. Un clic sur une LU donne son rôle et retire l'ancienne LU (une seule à
la fois). **Remplaçant** se cumule avec une LU : le bouton l'ajoute, un second clic le
retire. **Quitter** retire la LU et Remplaçant. Le joueur reçoit une confirmation
visible de lui seul, et le panneau affiche qui est dans chaque LU. Les noms des
boutons sont ceux des rôles : renommer un rôle suffit. Les LU peuvent être rangées en
sections (ex. *Montée de palier* / *Full reset*), chacune avec sa couleur de bouton.

Le message commence par une annonce (`src/lu-annonce.js`) qui explique comment récupérer
le rôle de sa LU, le rôle Remplaçant et qui voit quoi. Elle mentionne @everyone à la publication
seulement (les mises à jour du panneau ne re-pinguent pas), cite les salons Remplaçant
(`LU_SUB_CHANNEL_IDS`) et la personne à contacter pour créer ou renommer une LU
(`LU_CONTACT` : id Discord pour une mention cliquable, ou pseudo).

Tout est dans la catégorie **𝕄𝕒𝕟𝕠𝕖𝕦𝕧𝕣𝕖𝕤**, au style des autres salons du serveur
(`src/lu-style.js`), et chaque salon a ses propres permissions :

- `📋𝐑𝐨̂𝐥𝐞𝐬-𝐋𝐔` (le panneau) : lisible par la commu interne (`MEMBER_ROLE_IDS`, les
  rôles qui voient *Line Up*), personne n'y écrit sauf le bot ;
- `💬𝐑𝐞𝐦𝐩𝐥𝐚𝐜̧𝐚𝐧𝐭` (texte) et `🔄 𝐑𝐞𝐦𝐩𝐥𝐚𝐜̧𝐚𝐧𝐭` (vocal) : rôle Remplaçant **et** toutes les LU ;
- `💬𝐋𝐔-<𝐍𝐎𝐌>` (texte) et `⚔️ 𝐋𝐔 <𝐍𝐎𝐌>` (vocal) : uniquement le rôle de cette LU ;
- partout : les rôles de `OFFICER_ROLE_IDS` (ici *Commandant en 2nd*), qui suivent toutes les LU.

Mise en place :

1. **Rôles et salons** avec `src/setup-lu.js` : donne d'abord **Administrateur** au
   rôle du bot (il doit pouvoir accorder toutes ces permissions), mets `GUILD_ID`,
   `DISCORD_TOKEN` et `MEMBER_ROLE_IDS` dans `.dev.vars`, puis :
   ```bash
   node --env-file=.dev.vars src/setup-lu.js "Montée de palier:" ICENIGHT BOA "Full reset:" KENTIN
   ```
   Il crée la catégorie, le salon du panneau, les rôles `Remplaçant` et `LU <NOM>`
   et leurs salons, puis remplit `LU_ROLE_IDS`, `LU_GROUPS` et `LU_SUB_ROLE_ID` dans
   `wrangler.toml`. Un argument qui finit par `:` ouvre une section ; options :
   `OFFICER_ROLE_IDS=id1,id2` (rôles qui voient toutes les LU) et `PTT=1`
   (push-to-talk imposé).
2. **Rôle du bot** : retire Administrateur, garde *Gérer les rôles*, et vérifie qu'il
   est **au-dessus** des rôles LU (sinon Discord refuse l'attribution).
3. **Portail développeur** → *Bot* → *Privileged Gateway Intents* : active
   **Server Members Intent** (pour lister qui est dans chaque LU).
4. `npx wrangler deploy`, relance `node src/register.js` (ajoute `/panneau-lu`), puis
   tape `/panneau-lu` dans `📋𝐑𝐨̂𝐥𝐞𝐬-𝐋𝐔`.

Ajouter une LU : relance le script avec la liste complète (ce qui existe déjà est
gardé tel quel, la nouvelle LU reçoit l'accès aux salons Remplaçant), puis redéploie.
Un rôle ajouté à `OFFICER_ROLE_IDS` reçoit de même l'accès aux salons existants à la relance.
Le bouton apparaît sur le panneau au clic suivant. Le panneau tient 4 lignes de 5 LU,
chaque section commençant sur une nouvelle ligne.

Fin de saison : les rôles et salons des LU sont supprimés une fois les Manœuvres
terminées (fait le 30/11/2026 pour la saison de novembre 2026). On garde la catégorie,
`📋𝐑𝐨̂𝐥𝐞𝐬-𝐋𝐔` (le panneau est remplacé par un message de fin, sans boutons), le rôle
Remplaçant (vidé) et ses deux salons, et on vide `LU_ROLE_IDS`. À la saison suivante, on
reprend à l'étape 1 avec les nouvelles LU.

## Annonces des lives Twitch (salon Stream)

Remplace Streamcord : chaque streamer inscrit lui-même sa chaîne, et le bot poste une
annonce dans `STREAM_CHANNEL_ID` (📽️Stream) dès que le live démarre.

- **`/stream-ajouter pseudo`** : inscrit ta chaîne (pseudo ou lien twitch.tv). Réservé aux
  rôles du clan (`STREAM_ROLE_IDS`), une chaîne par membre. Les officiers (*Gérer les
  rôles* ou *Gérer le serveur*) peuvent ajouter `membre:` pour inscrire la chaîne de
  quelqu'un d'autre, sans limite. Relancer la commande répare un abonnement en échec.
  Le propriétaire de la chaîne reçoit le rôle `STREAMER_ROLE_ID` (TWITCH) s'il ne l'a pas
  (le rôle du bot doit être au-dessus). `/stream-retirer` ne retire pas ce rôle.
- **`/stream-retirer [pseudo]`** : retire ta chaîne (un officier peut retirer n'importe laquelle).
- **`/stream-liste`** : chaînes inscrites, leur propriétaire et l'état de l'abonnement Twitch.
- **`/panneau-stream`** (officiers) : poste un panneau à boutons *M'inscrire* (fenêtre pour
  le pseudo), *Me retirer* et *Chaînes inscrites*, épinglé dans 📽️Stream. C'est le seul
  moyen d'inscription dans ce salon : sans le droit d'y écrire, Discord y bloque aussi
  les /commandes. Les /commandes marchent dans les salons où l'on peut écrire.

Fonctionnement : pour chaque chaîne, le bot ouvre un abonnement Twitch EventSub
`stream.online` vers `https://<worker>/twitch`. Twitch appelle cette URL au début du live
(appels signés avec `TWITCH_EVENTSUB_SECRET`) : pas de cron, annonce en quelques secondes.
L'annonce pingue `STREAM_PING` (`everyone`, un id de rôle, ou vide), cite le membre
Discord sans le pinger, et montre le titre, le jeu et l'aperçu du live. Trace de la
dernière annonce : clé KV `stream_last`.

Mise en place :

1. **Appli Twitch** sur [dev.twitch.tv/console/apps](https://dev.twitch.tv/console/apps)
   (compte Twitch avec double authentification) : *Register Your Application*, nom libre,
   *OAuth Redirect URL* `http://localhost`, catégorie *Chat Bot*, type *Confidential*.
   Puis *Manage* : copie le **Client ID** et génère un **New Secret**.
2. Mets `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET` et `TWITCH_EVENTSUB_SECRET` (10 à 100
   caractères aléatoires) dans `.dev.vars`, puis pousse-les en secrets du worker :
   ```bash
   for k in TWITCH_CLIENT_ID TWITCH_CLIENT_SECRET TWITCH_EVENTSUB_SECRET; do
     grep "^$k=" .dev.vars | cut -d= -f2- | npx wrangler secret put "$k"
   done
   ```
3. `npx wrangler deploy`, puis `node --env-file=.dev.vars src/register.js`.

## Chatbot FAQ (salon 🤖Chatbot)

Les membres posent leurs questions au bot, qui répond avec la FAQ écrite par les admins.
S'il n'a pas la réponse, il prévient les admins, et leur réponse peut enrichir la FAQ.

- **Côté membre** : 🤖Chatbot est en lecture seule, avec un seul panneau et deux boutons.
  **Poser une question** ouvre une fenêtre de saisie ; la réponse n'est visible que par le
  membre, avec deux boutons **Ça répond à ma question** / **Pas vraiment**.
  **Mes réponses** montre au membre seul les réponses des admins des 6 dernières heures.
- **Pas de réponse** (ou **Pas vraiment**) : la question arrive dans
  `✪-Questions-Chatbot` (Le Mess), sans mention pour éviter une avalanche de pings
  (`CHATBOT_PING` vide ; mettre l'id d'un rôle pour le pinguer à chaque question).
  **Rappel hebdo** : le vendredi à 10h (même cron que le sondage), s'il reste des cartes
  pas traitées (boutons encore là), le bot pingue `CHATBOT_REMINDER_PING` (*Admin discord*)
  avec la liste et un lien vers chaque carte. Rien en attente : pas de message.
  Boutons **Répondre + ajouter à la FAQ**, **Répondre sans l'ajouter** et **Ignorer**. La
  réponse de l'admin part en **message privé** au membre et reste 6 h derrière **Mes
  réponses** (si ses MP sont fermés, la carte admin le signale). Rien n'est posté dans
  🤖Chatbot, pour que le salon ne se remplisse pas.
- **Anti-spam** (par membre, les admins n'ont pas de limite) : 3 questions par minute
  (`CHATBOT_MAX_PER_MINUTE`), 15 par heure (`CHATBOT_MAX_PER_HOUR`), et 3 questions
  envoyées aux admins par heure (`CHATBOT_MAX_TO_ADMINS_PER_HOUR`). Une même question
  n'est jamais renvoyée aux admins dans l'heure. Au-delà, le bouton dit combien de temps
  attendre au lieu d'ouvrir la fenêtre. `"0"` = pas de limite. Si le stockage ne répond
  pas, personne n'est bloqué.
- **Commandes (Administrateur)** : `/faq ajouter`, `/faq liste`, `/faq modifier numero`,
  `/faq supprimer numero`, `/faq tester question` (montre ce que le bot répondrait, sans
  prévenir personne), `/panneau-chatbot` (poste le panneau dans le salon courant).

Le bot ne rédige rien : il renvoie la réponse telle que les admins l'ont écrite. La
recherche utilise l'IA gratuite de Cloudflare (Workers AI, quota de 10 000 « neurons » par
jour, soit plusieurs centaines de questions) :

1. `bge-m3` compare le sens de la question à chaque fiche (question + réponse) et garde
   les 6 plus proches ;
2. `mistral-small-3.1-24b-instruct` lit ces fiches et dit laquelle répond vraiment, ou
   aucune.

Si l'IA est indisponible (quota épuisé...), le bot se contente de la ressemblance
(`CHATBOT_THRESHOLD`, 0,6) et transmet aux admins en cas de doute. La FAQ est dans la clé
KV `faq`.

Mise en place (déjà faite) :

1. Salons : `node --env-file=.dev.vars src/setup-chatbot.js` crée 🤖Chatbot (Textuels
   GR0UT, lecture seule) et ✪-Questions-Chatbot (Le Mess), cachés à @everyone (seuls les
   rôles Administrateur les voient), puis remplit `CHATBOT_CHANNEL_ID` et
   `CHATBOT_ADMIN_CHANNEL_ID` dans `wrangler.toml`.
2. `npx wrangler deploy`, `node --env-file=.dev.vars src/register.js`, puis
   `/panneau-chatbot` dans 🤖Chatbot (et épingle le message).

**Ouvert aux joueurs du clan depuis le 24/11/2026** : *Voir le salon* et *Voir les anciens
messages* sont donnés aux 15 rôles du clan (les mêmes que `MEMBER_ROLE_IDS` et
`STREAM_ROLE_IDS` : officiers, Strateur, Recruteur, GROUT CW, Soldats GR0UT / GR0VT /
GR0UF / GR0WT). AMI, Légionnaires, Invités, etc. ne le voient pas. Le salon reste en lecture seule
(seuls les rôles Administrateur peuvent y écrire) : les membres n'ont que les boutons.
Pour ouvrir à un autre rôle, donne-lui ces deux mêmes droits dans les paramètres du salon.

**Importer une liste de questions-réponses** d'un coup, depuis un fichier texte :

```text
Q: Quand ont lieu les Jeux de guerre ?
R: Le samedi à 22h. Le sondage de dispo est posté le vendredi à 10h.

Q: Comment rejoindre le clan ?
R: Va dans le salon Postuler...
(la réponse peut tenir sur plusieurs lignes)
```

```bash
node src/faq-import.js questions.txt              # ajoute à la FAQ
node src/faq-import.js questions.txt --remplacer  # remplace toute la FAQ
```

## Notes

- Pour restreindre qui peut lancer `/sondage` : *Paramètres du serveur →
  Intégrations → (le bot) → Permissions des commandes*.
- Le ping `@everyone` nécessite la permission *Mentionner @everyone* pour le bot.

## Pseudos alignés sur le jeu

Règle du serveur : un membre d'un des 4 clans s'appelle `pseudo en jeu [TAG]` (un seul
espace, TAG avec un zéro : `GR0UT`, pas `GROUT`). Le code est dans `src/pseudos.js`.

- **Deux fois par jour** (08:00 et 09:00 UTC, le cron unique du worker), le bot relit
  l'effectif des 4 clans chez Wargaming et le garde dans KV avec l'id de compte de chaque
  joueur : un joueur qui se renomme en jeu ou change de clan est suivi.
- Il **rattache** chaque membre Discord à son compte en jeu (pseudo identique, ou identique
  aux majuscules, tirets et O/0 près) et garde ce lien. Seuls les membres qui ont un rôle
  Soldats sont rattachés tout seuls.
- Il **renomme** ceux qui ne sont pas à la norme, `PSEUDO_MAX_RENAMES` par passage (un
  worker gratuit a droit à 50 appels externes par passage), la suite au passage suivant.
- **Le lundi à 10h** (Paris), il poste dans `PSEUDO_REPORT_CHANNEL_ID` ce qu'il a renommé
  dans la semaine, ce qui a bougé en jeu, et ce qui reste à faire à la main : membres qu'il
  n'a pas le droit de renommer, rôle Soldats sans compte trouvé dans les clans, joueurs
  partis qui gardent tag ou rôle, tag sans rôle, rôle Soldats du mauvais clan, doublons.
- Le rapport liste aussi les joueurs des clans introuvables sur Discord (absents du
  serveur, ou pseudo trop différent).
- Tout part dans `PSEUDO_REPORT_CHANNEL_ID` (✪-Gestion-Communauté) ; la var facultative
  `PSEUDO_RENAMES_CHANNEL_ID` enverrait la liste des renommages dans un autre salon.
- **Rôles Soldats** : il ne les corrige que si le membre est rattaché à un joueur présent
  dans un des 4 clans et porte le rôle Soldats d'un autre clan (bon rôle donné, mauvais
  retiré, `PSEUDO_MAX_ROLE_FIXES` membres par passage). Le clan d'un multi-compte justifie
  son rôle. Joueurs partis ou introuvables : il signale seulement.

Commande **`/pseudos`** (réservée à ceux qui ont *Gérer les pseudos*) :

- `/pseudos verifier` : passage immédiat ;
- `/pseudos rapport` : poste le rapport tout de suite (sans vider le journal de la semaine) ;
- `/pseudos actualiser` : nouveau passage, puis réécriture sur place du dernier rapport
  publié (les messages existants sont modifiés, pas de nouveau rapport) ;
- `/pseudos lier membre pseudo` : rattache à la main un membre dont le pseudo Discord ne
  ressemble pas à son pseudo en jeu, et le renomme ;
- `/pseudos delier membre` : retire ce lien ;
- `/pseudos multi-ajouter membre pseudo` : note un autre compte en jeu du membre (multi-compte)
  et lui donne le rôle `PSEUDO_MULTI_ROLE_ID` ; ce compte n'est alors plus signalé comme
  introuvable sur Discord. Le pseudo Discord reste celui du compte principal ;
- `/pseudos multi-retirer pseudo` et `/pseudos multi-liste`.

Essai à blanc, sans rien modifier : `node --env-file=.dev.vars src/pseudos-check.js --tout`.

Le rôle du bot doit rester au-dessus des rôles des membres à renommer ; le propriétaire du
serveur ne peut jamais être renommé par un bot. L'effectif vient de l'API officielle si le
secret `WG_APP_ID` est posé, sinon du portail des clans (sans clé). Diagnostic : la clé KV
`pseudo:last` garde le bilan ou l'erreur du dernier passage.

## Sas : expulsion des « En attente »

Un membre dont « En attente » est le seul rôle depuis `SAS_KICK_DAYS` jours (15) est expulsé
automatiquement au passage quotidien (`src/sas.js`). Ce n'est pas un bannissement. Le délai
part de son arrivée ; pour ceux qui étaient déjà là, il part de `SAS_KICK_START` (var
temporaire). Un membre qui a un autre rôle, ou une demande en cours sur le panneau, n'est
jamais expulsé. Au plus `SAS_KICK_MAX` expulsions par passage ; la liste part dans le rapport
du lundi. `node --env-file=.dev.vars src/pseudos-check.js` affiche le calendrier prévu.
