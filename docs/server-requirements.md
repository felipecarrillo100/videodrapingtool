# What a web server needs to host a bundle

For whoever sets up the server that hosts `video.json`, `telemetry.csv` and `video.mp4` for MapEvolution.

It reflects MapEvolution as of commit `3ace8b18` (merged to `main` on 2026-12-15), which loads the video
in CORS mode and can send credentials. Before that commit, only same-origin hosting worked.

## 1. Always required

| Requirement | Why |
|---|---|
| **Byte-range requests** on the mp4: `Accept-Ranges: bytes`, and a `206 Partial Content` answer with `Content-Range` to a `Range` request | This is what lets a viewer play and seek without downloading the file. Without it, Chrome fetched a whole 789 MB file and seeks stalled (measured, see [video-streaming.md](video-streaming.md)) |
| **`HEAD` requests answered** on the mp4 | MapEvolution probes the video's server with `HEAD` to decide how to request it. If `HEAD` gives 405 or 501 it falls back to a one-byte `GET` |
| **Content types**: `video/mp4`, `application/json`, `text/csv` | So the browser treats each file as what it is |
| **No compression on the mp4** (`Content-Encoding`) | It is already compressed, and compressed responses commonly break range requests. Compressing the JSON and CSV is fine and worthwhile |
| **Same scheme as the viewer** | A viewer served over HTTPS cannot load media over plain HTTP |

Most static file servers do the first three out of the box (nginx, Apache, S3, `serve`).

## 2. Depending on where the viewer is

| Situation | What the server must add |
|---|---|
| **Viewer on the same origin** as the bundle | Nothing |
| **Viewer on another origin, public files** | `Access-Control-Allow-Origin` on **every** answer for all three files, including `206` and `HEAD`. `*` is fine. If the server names origins instead of `*`, also send `Vary: Origin` |
| **Viewer on another origin, protected files** (Basic, bearer token, API key) | See section 3 |
| **Viewer on another origin, cookie login** | As section 3, and the user picks "With credentials" in MapEvolution. The cookie itself must be allowed cross-site (`SameSite=None; Secure`) |

A different port counts as another origin: `localhost:3000` and `localhost:5175` are two origins.

If the server sends no CORS headers at all, MapEvolution cannot drape the video. It can still play it in
its window ("Not draped").

## 3. Protected files on another origin

MapEvolution's design document states these requirements:

1. `Access-Control-Allow-Origin` names the viewer's **exact origin**. `*` is refused by browsers when
   credentials are involved.
2. `Access-Control-Allow-Credentials: true`.
3. `Access-Control-Allow-Headers` lists the headers in use: `Authorization` (or the API-key header) and
   `Range`.
4. **The preflight (`OPTIONS`) is answered without asking for credentials.** Browsers never send
   credentials with a preflight, so a server that checks the login first answers 401 and everything fails.
   `http-server --username` behaves this way and cannot be used.
5. `Vary: Origin`.

Two rules on the MapEvolution side also shape the hosting:

- **Keep the three files on one origin.** When a layer carries credentials, MapEvolution refuses to send
  them to any origin other than the one of the manifest URL. The tool writes relative URLs, so a bundle
  hosted as one folder already satisfies this.
- **The viewer application must be able to add headers to the video's requests.** A `<video>` cannot send
  an `Authorization` header by itself. MapEvolution's demo does it with a Service Worker, and Service
  Workers only run on HTTPS or `localhost`.

## 4. Check a server

Replace the two URLs. A public, cross-origin setup should pass the first check; a protected one should
pass both.

```sh
# Range + CORS: expect 206, Content-Range, Accept-Ranges, Content-Type: video/mp4, Access-Control-Allow-Origin
curl -s -o /dev/null -D - \
  -H "Range: bytes=0-99" -H "Origin: https://viewer.example" \
  https://media.example/flight/video.mp4

# Preflight: expect 200 or 204 (not 401), with Allow-Origin, Allow-Credentials and Allow-Headers
curl -s -o /dev/null -D - -X OPTIONS \
  -H "Origin: https://viewer.example" \
  -H "Access-Control-Request-Method: GET" \
  -H "Access-Control-Request-Headers: authorization,range" \
  https://media.example/flight/video.mp4
```

## 5. Example: nginx, public files

Not tested here; it is the standard way to add these headers. nginx serves byte ranges for static files by
default.

```nginx
location /bundles/ {
    add_header Access-Control-Allow-Origin  "*"                 always;
    add_header Access-Control-Allow-Headers "Range"             always;
    add_header Access-Control-Allow-Methods "GET, HEAD, OPTIONS" always;
    if ($request_method = OPTIONS) { return 204; }

    gzip_types application/json text/csv;   # never video/mp4
}
```

For local testing, `npx serve -C <folder>` meets sections 1 and 2 (checked with `curl`: ranges, `206`, and
`Access-Control-Allow-Origin: *`).

## 6. What was and wasn't verified

- **Measured by us:** range requests and seeking on a 2 h file in Chrome, and what happens without range
  support.
- **Taken from MapEvolution's code and design document, not run by us:** the cross-origin and protected
  cases in sections 2 and 3. MapEvolution has its own end-to-end test for them (`117-video-cross-origin`).
- **Reasoned, not tested:** the compression and mixed-content rows, the cookie attributes, and the nginx
  example.
- **Not covered:** Firefox and Safari, CDNs, and signed URLs.
