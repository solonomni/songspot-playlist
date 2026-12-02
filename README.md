# Songspot · Playlist Mode

A recreation of [songspot.net](https://songspot.net): you guess the song from a **0.1-second** clip. The difference is that the songs come from **any public Spotify playlist or album** you paste in.

## Host it for free (GitHub Pages + Cloudflare Worker)

The site is static: HTML/CSS/JS in `public/`. Audio previews, cover art and Apple fallbacks are all fetched by the browser directly.
One part has to run on a server: **reading the playlist's track list**, because Spotify's embed page blocks cross-origin requests.
That part is the ~100-line Cloudflare Worker in `worker/`. It runs on Cloudflare's free tier (100k requests/day) and doesn't need a credit card.

### 1. Deploy the Worker (one time, ~2 min)

Pick one:

- **Dashboard (no install):** go to [dash.cloudflare.com](https://dash.cloudflare.com) → *Workers & Pages* → *Create* → *Create Worker* → name it `songspot-api` → *Deploy* → *Edit code*. Paste in all of `worker/worker.js` → *Deploy*.
- **CLI:**
  ```bash
  cd worker
  npx wrangler login
  npx wrangler deploy
  ```

You'll get a URL like `https://songspot-api.<you>.workers.dev`.

### 2. Point the site at it

Edit `public/config.js`:

```js
window.SONGSPOT_API = 'https://songspot-api.<you>.workers.dev';
```

### 3. Publish to GitHub Pages

1. Push this folder to a GitHub repo, on the `main` branch.
2. Open the repo's **Settings → Pages → Source** and choose **GitHub Actions**.
3. The included workflow (`.github/workflows/pages.yml`) publishes `public/` on every push. The site goes live at `https://<you>.github.io/<repo>/`.

> Other free static hosts work too: Netlify, Cloudflare Pages, Vercel. Point them at the `public/` folder; there's no build step.

## Run it locally (optional)

```bash
npm start          # or: node server.js → http://localhost:5173
```

The local server serves `public/` and runs the Worker's code at `/api/playlist`, so you don't need to deploy anything. Leave `SONGSPOT_API` empty when running locally.

## How to play

1. Paste a Spotify playlist/album link (or a `spotify.link` share link) and hit **Load**.
2. Hit **Start**. A game is 5 levels: **Easy → Medium → Hard → Expert → Impossible**, one song per level.
3. Every level starts at 0.1s. Search the playlist and guess, or **Skip**.
   - **Wrong guess or skip:** you stay on the same level and hear more of the same song (0.5s → 2s → 8s → 15s).
   - **Right guess:** *Level passed!* Hit **Next level** for a new song on the next level.
   - **Out of clips** (missed at 15s): *Level failed*. Hit **Retry level** for a new song on the same level.

Points per level by clip: 0.1s = 1000 · 0.5s = 700 · 2s = 450 · 8s = 250 · 15s = 100 (max 5,000 per game).

**Shortcuts:**
- `Space` replays the clip (when the search box is empty).
- `↑/↓` + `Enter` pick a suggestion.
- `Enter` submits your guess, and continues from the level passed/failed screen.

To share a ready-to-play link, add `?list=<spotify url>` to the site URL.

## Limitations

- Playlists must be **public**. For larger playlists, Spotify's embed page only exposes the **first 100 tracks**.
- Clips come from Spotify's 30-second preview. It usually starts partway into the song, not at the intro.
