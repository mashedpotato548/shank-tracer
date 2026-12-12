# Shank Tracer

Trace le vol de la balle de golf sur une vidéo de swing, directement sur l'iPhone.

- **Importer une vidéo** de la photothèque, ou **filmer** dans l'application : le tracé se fait tout seul.
- Le tracé avance **à la vitesse réelle de la balle**, image par image, et se pose **au niveau du sol**.
  Si la vidéo s'arrête avant la chute, le tracé s'arrête en l'air : aucun atterrissage n'est inventé.
- Export en MP4 avec le tracé incrusté, puis « Enregistrer la vidéo » dans Photos.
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
- Balle blanche. Sur un ciel blanc ou gris clair elle disparaît vite, la suite du vol est alors calculée.

## Comment ça marche

1. **Balle à l'adresse** : ce qui est blanc et rond avant la frappe et n'y est plus après. Sa taille donne la distance à la caméra.
2. **Impact** : l'instant où la balle quitte sa place, affiné par le son.
3. **Suivi** : chaque image est comparée à ses voisines après compensation du mouvement de caméra ; les points qui bougent
   comme une balle sont reliés entre eux.
4. **Modèle de vol** : vitesse, angle, direction, effet et inclinaison de l'axe sont ajustés pour que la trajectoire physique
   (traînée + portance de l'effet) passe par tous les points vus. La partie non vue du vol est la suite de cette trajectoire.

Les chiffres affichés (portée, hauteur, vitesse) sont des estimations : comptez environ ±15 %, davantage quand la balle
n'est visible que quelques dixièmes de seconde. Le panneau **Ajuster** permet d'indiquer le club (bois / fer), de corriger la
hauteur, la courbe et la ligne d'horizon ; **Balle** permet de la désigner à la main si elle n'a pas été trouvée.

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
