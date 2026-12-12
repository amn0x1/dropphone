# Sécurité

DropPhone envoie des fichiers entre un PC et un téléphone sur le même Wi-Fi. Il n'y a pas de serveur tiers. Ce document dit ce qui est protégé, et ce qui ne l'est pas.

## Ce que DropPhone fait

- Le téléphone se lie une fois. Ensuite le PC demande « Reconnecter {nom} ? ». Le téléphone doit accepter. Une notification Web Push peut réveiller la PWA installée ; elle transite par le service du navigateur (Apple, Google ou Mozilla) et ne contient pas les fichiers.
- Après l'appairage, l'API n'accepte qu'un cookie `HttpOnly`, `Secure`, `SameSite=Strict` (`__Host-dp_sid`). Le jeton et la clé d'appairage ne sont pas des clés d'API.
- Les comparaisons de secrets utilisent `crypto.timingSafeEqual`.
- Huit échecs d'authentification depuis la même adresse, en dix minutes, répondent `429`. L'adresse vient de la socket, pas de `X-Forwarded-For`.
- Les fichiers en attente sont chiffrés sur le disque (AES-256-GCM). Le nom stocké est 32 caractères hexadécimaux, sans extension ni chemin. Un téléchargement ne peut pas sortir de `shared/`.
- Le téléphone déjà appairé refuse un PC dont l'empreinte SHA-256 du certificat a changé, même si l'identifiant d'appareil est le même.
- `certs/`, `data/` et `shared/` sont ignorés par git. Les clés sont créées avec le mode `0600` quand le système le permet.

## Ce que DropPhone ne fait pas

- Installer `certs/ca.pem` comme autorité racine donne à `certs/ca-key.pem` le pouvoir de signer un certificat pour n'importe quel site, si cette clé quitte la machine. LocalSend n'installe pas de racine : son certificat auto-signé ne couvre que cet appareil. Gardez `ca-key.pem` sur ce PC, et ne la copiez pas.
- Le chiffrement des fichiers protège une copie du dossier `shared/` sans `data/identity.json`. Il ne protège pas un vol du disque entier : la clé d'appairage est sur la même machine.
- La liste des envois est écrite dans `data/items.json`. Elle survit à un redémarrage et reste jusqu'à ce que l'utilisateur supprime les éléments. Au démarrage, un fichier de `shared/` qui n'est plus dans cette liste est supprimé. Il n'y a pas d'expiration à 24 h.
- Il n'y a pas d'application native. Le premier accès demande d'installer la CA, ou d'accepter le certificat après avoir comparé l'empreinte affichée dans la console.
- Une personne sur le Wi-Fi qui vous fait accepter un autre certificat peut lire le trafic. Vérifiez l'empreinte avant de faire confiance.

## Comparaison

| | DropPhone | PairDrop | LocalSend |
|---|---|---|---|
| Serveur tiers | Aucun | Signalement public par défaut | Aucun |
| Secret dans l'adresse HTTP | Non | Le secret de room peut apparaître dans la requête | Non |
| Fichiers en attente sur le disque | Chiffrés | Non (passage en mémoire / pair) | Non (transfert direct) |
| Empreinte épinglée | Refus si elle change | Selon le pair WebRTC | Confirmation, parfois contournable |
| Autorité racine installée | Oui, et c'est un risque plus large | Non | Non |
| Application native | Non | Non | Oui |

DropPhone est plus strict sur le secret d'amorçage, le cookie, le chiffrement au repos et l'empreinte. Il est moins sûr qu'un certificat qui n'est pas une racine de confiance, et moins simple qu'une application native.

Signalez une faille dans un ticket GitHub. Ne publiez pas `ca-key.pem`, `server-key.pem` ni `data/identity.json`.
