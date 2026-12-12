# DropPhone

Partage de fichiers, photos, texte et liens entre un PC et un téléphone, sur le même Wi-Fi. Pas de compte, pas de cloud pour les fichiers, pas de QR code.

Le téléphone se lie une fois. Ensuite, à chaque ouverture sur le PC, DropPhone demande « Reconnecter {nom} ? ». Le téléphone accepte ou refuse. Tant qu’il n’a pas accepté, il reste hors ligne : ouvrir l’icône ne connecte pas tout seul.

Le PC et le téléphone doivent être sur le même Wi-Fi. Le serveur tourne sur le PC, en HTTPS sur le port **47823**. Le port **47824** redirige HTTP vers HTTPS.

## Installer

Copiez le bloc ci-dessous et donnez-le à votre agent (Cursor, ou un autre).

```text
Installe l’application DropPhone déjà écrite sur https://github.com/amn0x1/dropphone et lance-la. Ne la réécris pas. Ne recrée pas le projet. Ne code pas une autre version. Tu fais seulement le PC. Le téléphone, l’utilisateur le fera lui-même.

Dossier
- Clone https://github.com/amn0x1/dropphone. C’est la seule source.
- Si ce dépôt est déjà cloné sur le PC, utilise ce clone. Ne pars pas d’un autre dossier.
- Ne télécharge le projet depuis aucun autre site.

Node.js
- Il faut Node.js 20 ou plus. Vérifie avec node -v.
- S’il manque ou s’il est plus ancien, installe le LTS officiel : winget install -e --id OpenJS.NodeJS.LTS
- Ouvre ensuite un nouveau terminal pour que node soit trouvé. N’installe pas Node depuis une autre source que winget ou https://nodejs.org.

Installation
- Dans le dossier du projet : npm install

Lancement
- Si le port 47823 est déjà pris, interroge https://127.0.0.1:47823/api/hello en acceptant le certificat local. Si la réponse contient "app": "dropphone", c’est déjà lancé. N’arrête pas ce processus et n’en démarre pas un deuxième. Dis-le à l’utilisateur.
- Sinon lance npm start et laisse-le tourner.
- Dans la console, lis les adresses PC et Téléphone, et l’empreinte SHA-256. Donne-les à l’utilisateur. Dis-lui de fermer toutes les fenêtres du navigateur, puis d’ouvrir l’adresse PC.

Pare-feu
- Si ces règles n’existent pas, autorise en entrée, TCP, seulement ces deux ports :
  New-NetFirewallRule -DisplayName "DropPhone HTTPS 47823" -Direction Inbound -Protocol TCP -LocalPort 47823 -Action Allow
  New-NetFirewallRule -DisplayName "DropPhone HTTP 47824" -Direction Inbound -Protocol TCP -LocalPort 47824 -Action Allow
- S’il faut une confirmation Windows, demande-la une seule fois.

Interdit
- Ne modifie pas le code. Ne réécris pas l’application. N’invente pas un autre DropPhone.
- Ne copie pas certs/ca-key.pem, certs/server-key.pem, data/identity.json, data/vapid.json ni data/push.json hors de ce PC, et ne les colle pas dans le chat.
- Ne régénère pas les certificats s’ils existent déjà.
- Ne commit pas certs/, data/ ni shared/.
- N’expose pas DropPhone sur Internet et ne change pas les ports.

Quand le PC est prêt, dis à l’utilisateur d’ouvrir l’adresse Téléphone sur son téléphone, de suivre le guide, d’ajouter l’icône à l’écran d’accueil et d’autoriser les notifications. Tu ne peux pas faire ces gestes à sa place.
```

### Sans agent

Il faut [Node.js](https://nodejs.org/) 20 ou plus.

```bash
npm install
npm start
```

La console affiche l’adresse du PC, l’adresse du téléphone et les empreintes SHA-256. Comparez l’empreinte avant de faire confiance au certificat. `certs/`, `data/` et `shared/` restent sur la machine : git les ignore.

## Faire confiance au certificat

Sans ça, le navigateur bloque la page.

### Windows

Au démarrage, DropPhone installe son certificat pour votre compte Windows. Fermez toutes les fenêtres du navigateur, puis rouvrez l’adresse du PC. Chrome et Edge l’acceptent ensuite.

Si Windows demande une confirmation, c’est le certificat de ce PC.

### Android

1. Copiez `certs/ca.pem` sur le téléphone.
2. Paramètres → Sécurité → Chiffrement et identifiants → Installer un certificat → Certificat CA.
3. Ouvrez l’adresse du téléphone dans Chrome.

### iPhone

1. Ouvrez `certs/ca.pem` sur l’iPhone, puis installez le profil.
2. Réglages → Général → Informations → Réglages de confiance des certificats → activez **DropPhone Local CA**.
3. Safari → l’adresse du téléphone → Partager → Sur l’écran d’accueil.

`certs/ca-key.pem` est une clé de racine. Si elle quitte ce PC, elle peut signer un certificat pour n’importe quel site. Ne la copiez pas. Le détail est dans [SECURITY.md](SECURITY.md).

## Lier le téléphone

1. Sur le PC, ouvrez l’adresse affichée dans la console.
2. Sur le téléphone, ouvrez l’adresse téléphone, donnez un nom, touchez **Se connecter**.
3. Sur le PC, touchez **Accepter**.
4. Sur l’iPhone, ajoutez la page à l’écran d’accueil. Le guide dans l’app décrit les étapes. La dernière dit : « Voilà, vous l’avez installé comme une vraie application ! »

Android : Chrome propose **Installer l’application**, ou le menu **Ajouter à l’écran d’accueil**.

## Reconnecter

1. Au lancement sur le PC : **Reconnecter {nom} ?**
2. **Oui** envoie la demande. **Non** ne connecte pas.
3. Le téléphone affiche « {nom du PC} veut se connecter », en notification et dans l’app.
4. **Accepter** ouvre le partage. **Refuser** le laisse coupé.

La demande dure trois minutes.

## Notifications

Les fichiers restent sur le Wi-Fi. Seul le signal de notification passe par Apple ou Google, donc le téléphone a besoin d’Internet à ce moment-là.

Sur iPhone, les notifications n’arrivent que si DropPhone est installé sur l’écran d’accueil (iOS 16.4 ou plus) et que vous avez autorisé les notifications dans l’app. Elles arrivent quand l’app est fermée, et aussi quand elle reste ouverte en arrière-plan. Quand elle est devant vous, le message s’affiche dans l’app.

Sur le PC, un envoi du téléphone affiche une notification Windows si la fenêtre DropPhone est fermée, et un message dans la page si elle est ouverte.

## Ce qui reste

La liste reste jusqu’à ce que vous supprimiez les éléments, y compris après un redémarrage du PC. Rien n’expire au bout de 24 h.

Limites : **2 Go** par fichier, **8 Go** en attente au total, texte **256 Ko**.

## Enregistrer une photo sur iPhone

Sur une image reçue, le bouton **Dans Photos** ouvre le menu Partager. Touchez **Enregistrer l’image**. Un site ne peut pas écrire dans la pellicule tout seul.

iPhone ne laisse pas une page web s’ajouter au menu Partager du système. Envoyer une capture depuis ce menu n’est pas possible.

## Pare-feu Windows

Si le téléphone ne joint pas le PC :

```powershell
New-NetFirewallRule -DisplayName "DropPhone HTTPS 47823" -Direction Inbound -Protocol TCP -LocalPort 47823 -Action Allow
New-NetFirewallRule -DisplayName "DropPhone HTTP 47824" -Direction Inbound -Protocol TCP -LocalPort 47824 -Action Allow
```

## Sécurité

Après le lien, l’API n’accepte que le cookie `__Host-dp_sid` (`HttpOnly`, `Secure`, `SameSite=Strict`). Les fichiers en attente sont chiffrés sur le disque (AES-256-GCM). Huit échecs d’authentification en dix minutes, depuis la même adresse, répondent `429`.

Le téléphone déjà lié refuse un PC dont l’empreinte du certificat a changé.

```bash
npm test
```

Le détail, et la comparaison avec PairDrop et LocalSend, est dans [SECURITY.md](SECURITY.md). Licence [MIT](LICENSE).
