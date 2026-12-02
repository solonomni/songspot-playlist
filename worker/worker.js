// Songspot · Playlist Mode — playlist lookup API as a Cloudflare Worker (free tier).
//
// This is the ONLY server-side piece the static site needs: Spotify's public embed page
// doesn't allow cross-origin reads, so this worker fetches it and returns clean JSON
// with CORS enabled. Audio, cover art and Apple fallbacks are fetched by the browser directly.
//
// GET https://<your-worker>.workers.dev/?url=<spotify playlist/album link>

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
};

function json(status, body, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS, ...extra },
  });
}

/** Accepts open.spotify.com links, spotify: URIs, bare IDs and spotify.link short links. */
export async function parseSpotifyInput(input) {
  const s = String(input || '').trim();
  const direct = s.match(/(playlist|album)[/:]([A-Za-z0-9]{22})/);
  if (direct) return { type: direct[1], id: direct[2] };
  if (/^[A-Za-z0-9]{22}$/.test(s)) return { type: 'playlist', id: s };
  if (/^https?:\/\/(spotify\.link|spotify\.app\.link)\//.test(s)) {
    const r = await fetch(s, { headers: { 'User-Agent': UA }, redirect: 'follow' });
    const m = (r.url + ' ' + (await r.text())).match(
      /open\.spotify\.com\/(?:[a-z-]+\/)?(playlist|album)\/([A-Za-z0-9]{22})/
    );
    if (m) return { type: m[1], id: m[2] };
  }
  return null;
}

/** Reads a public playlist/album from Spotify's embed page. Throws { message, code } on failure. */
export async function loadCollection(type, id) {
  const r = await fetch(`https://open.spotify.com/embed/${type}/${id}`, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'en' },
  });
  if (r.status === 404) throw Object.assign(new Error('Playlist not found. Is it public?'), { code: 404 });
  const html = await r.text();
  const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!m) throw Object.assign(new Error('Could not read that playlist from Spotify.'), { code: 502 });

  const entity = JSON.parse(m[1])?.props?.pageProps?.state?.data?.entity;
  if (!entity?.trackList) throw Object.assign(new Error('Playlist is private or empty.'), { code: 404 });

  const cover =
    entity.coverArt?.sources?.sort((a, b) => (b.width || 0) - (a.width || 0))[0]?.url ||
    entity.visualIdentity?.image?.[0]?.url ||
    null;

  const tracks = entity.trackList
    .filter((t) => (t.entityType || 'track') === 'track' && t.title)
    .map((t) => ({
      id: (t.uri || '').split(':').pop() || t.uid,
      title: t.title,
      artist: t.subtitle || '',
      duration: t.duration || 0,
      explicit: !!t.isExplicit,
      preview: t.audioPreview?.url || null,
      art: type === 'album' ? cover : null,
      source: t.audioPreview?.url ? 'spotify' : null,
    }));

  return {
    type,
    id,
    name: entity.name || entity.title,
    owner: entity.subtitle || '',
    cover,
    url: `https://open.spotify.com/${type}/${id}`,
    tracks,
  };
}

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    if (request.method !== 'GET') return json(405, { error: 'Method not allowed' });

    const input = new URL(request.url).searchParams.get('url');
    const parsed = await parseSpotifyInput(input).catch(() => null);
    if (!parsed) return json(400, { error: "That doesn't look like a Spotify playlist or album link." });

    try {
      const data = await loadCollection(parsed.type, parsed.id);
      return json(200, data, { 'Cache-Control': 'public, max-age=600' });
    } catch (e) {
      return json(e.code || 500, { error: e.message || 'Something went wrong.' });
    }
  },
};
