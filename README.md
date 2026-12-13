# Shank Tracer

Trace le vol de la balle de golf sur une vidéo de swing, directement sur l'iPhone.

- **Importer une vidéo** de la photothèque, ou **filmer** dans l'application : le tracé se fait tout seul.
- Le tracé avance **à la vitesse réelle de la balle**, image par image, et se pose **au niveau du sol**.
  Si la vidéo s'arrête avant la chute, le tracé s'arrête en l'air : aucun atterrissage n'est inventé.
- Export en MP4 avec le tracé incrusté, puis « Enregistrer la vidéo » dans Photos.
- La version installée se lit sur l'accueil (« v1.7 »). L'application se met à jour seule quand on revient sur l'accueil.
- Tout se passe sur le téléphone : aucune vidéo n'est envoyée sur un serveur. Gratuit, sans compte.

## Installer sur l'iPhone (sans Mac)

L'application est une web-app installable, hébergée gratuitement par GitHub Pages.

1. Une seule fois, sur github.com : **Settings → Pages → Build and deployment → Source : « GitHub Actions »**.
2. Onglet **Actions** : lancer (ou relancer) « Deploy to GitHub Pages ». Deux minutes plus tard le site est en ligne :
   `https://mashedpotato548.github.io/shank-tracer/`
3. Sur l'iPhone, ouvrir cette adresse dans **Safari** → bouton **Partager** → **« Sur l'écran d'accueil »**.

L'icône Shank Tracer apparaît alors comme une application, en plein écran, utilisable hors connexion.

## Bien filmer

- Derrière le joueur, dans l'axe de la cible, la balle visible au sol avant la frappe.
- Téléphone tenu fermement ou posé. Suivre la balle après la frappe est possible : le mouvement de caméra est compensé.
- Garder le son : le « clic » de l'impact sert à dater la frappe.
- Importer l'original de la photothèque plutôt qu'une copie passée par une messagerie : la compression efface la balle au loin.
- La balle peut être blanche, jaune, ou sombre à contre-jour. Sur un ciel de la même teinte qu'elle, elle disparaît vite :
  la suite du vol est alors calculée.

## Comment ça marche

1. **Balle à l'adresse** : ce qui est petit et rond aux pieds du joueur avant la frappe et n'y est plus après. L'image est
   lue de trois façons (blanc, jaune, clair/sombre) pour une balle blanche, colorée ou à contre-jour ; plusieurs endroits
   sont retenus, et celui qui se vide d'une image à la suivante, à l'instant de la frappe, est la balle.
2. **Impact** : l'instant où la balle quitte sa place, affiné par le son.
3. **Suivi** : chaque image est comparée à ses voisines après compensation du mouvement de caméra ; les points qui bougent
   comme une balle sont reliés entre eux.
4. **Modèle de vol** : vitesse, angle, direction, effet et inclinaison de l'axe sont ajustés pour que la trajectoire physique
   (traînée + portance de l'effet) passe par tous les points vus. La partie non vue du vol est la suite de cette trajectoire.

Aucune distance n'est affichée. Le temps de vol est une estimation : comptez environ ±15 %, davantage quand la balle
n'est visible que quelques dixièmes de seconde.

## Importer

« Importer » demande à iOS la vidéo telle qu'elle est dans la photothèque, sans la convertir : elle arrive plus vite et
garde toute sa finesse. Si iOS la prépare quand même (longue vidéo, vidéo restée sur iCloud), l'accueil l'indique et
l'écran suivant s'ouvre dès qu'elle arrive, sans limite de temps. Si un fichier ne peut pas être lu tel quel, l'écran
d'erreur propose de le **réimporter en version compatible** : iOS le convertit alors, ce qui est plus long.

## Raccourcir la vidéo

Après le choix d'une vidéo, un écran la montre avec deux fanions sur une réglette : les faire glisser pour ne garder que
le swing et le vol, puis toucher **Analyser**. Seule cette partie est analysée, lue et exportée ; le fichier d'origine
n'est pas réencodé. « Tout » revient à la vidéo entière. Quand une analyse échoue, « Raccourcir la vidéo » ramène à cet écran.

## Corriger le tracé

Si le tracé ne suit pas le vol réel, ouvrir **Ajuster**. La vidéo reste entièrement visible au-dessus d'une barre fine
et la ligne passe par des points :

- **toucher la vidéo** ajoute un point à cet endroit de la ligne ; **faire glisser** un point le déplace ; **Retirer le
  point** enlève celui qui vient d'être touché ;
- **Tout redessiner** efface la ligne et guide en quatre touches : la balle avant la frappe, ses premiers mètres, le point
  le plus haut, l'arrivée (ou le dernier endroit où la balle se voit). D'autres points peuvent suivre ;
- la réglette avance dans la vidéo : un anneau montre où la ligne place la balle à cet instant, pour la comparer à la vraie ;
- **Départ** décale l'instant de la frappe, **Durée** allonge ou raccourcit le vol ; **Tracé auto** revient au calcul.

L'export reprend le tracé corrigé. **Balle** permet de désigner la balle à la main si elle n'a pas été trouvée.

## Mes tracés

Chaque vidéo analysée est enregistrée automatiquement sur l'iPhone, avec sa vidéo, ses corrections et sa couleur. L'accueil
affiche alors **Mes tracés** : une galerie, du plus récent au plus ancien. Toucher un tracé le rouvre sans nouvelle analyse ;
les flèches ‹ › en haut de l'écran passent au tracé voisin. Toute modification est réenregistrée toute seule.

Les tracés vivent dans le stockage de l'application sur le téléphone : rien n'est envoyé ailleurs, et supprimer l'icône de
l'écran d'accueil les efface. Pour garder une vidéo, l'exporter dans Photos.

## Caméra

« Filmer » demande l'accès à la caméra et au micro : répondre « Autoriser ». iOS peut reposer la question à chaque
ouverture de l'application. En cas de refus, l'écran propose de réessayer ou de passer par l'appareil photo de l'iPhone.
Pour la meilleure précision, filmer avec l'appareil photo de l'iPhone puis **importer** reste le meilleur choix.

## Développement

```bash
npm install
```

```bash
npm run dev
```

```bash
npm test
```

```bash
npm run build
```

`scripts/run-video.ts` rejoue le moteur sur un fichier vidéo hors navigateur (ffmpeg requis) :

```bash
npx tsx scripts/run-video.ts swing.mov out/
```

Organisation : `src/core` (détection, stabilisation, suivi, physique), `src/video` (décodage et export, WebCodecs via Mediabunny),
`src/render` (dessin du tracé), `src/ui` (écrans).
