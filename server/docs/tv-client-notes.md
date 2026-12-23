# Notes for the TV client

- **Base URL.** Every URL the server returns (`streamUrl`, subtitle `url`, image paths like `/api/images/w500/x.jpg`) is relative to the server base, e.g. `http://192.168.1.20:8765`. Prefix it; never hard-code a host.
- **Address check.** `GET /api/info` returns `{ "name": "Pixel Pantry", "version": "1", "serverId": "<32 hex>" }`. Use it to confirm that an address found via mDNS or typed in by hand really is a Pixel Pantry server, and compare `serverId` with the stored pairing before sending the token anywhere.
- **Pairing.** Every other `/api` route needs `Authorization: Bearer <token>`; without it the answer is `401 {"error":"Pairing required"}`. The token comes from `POST /api/pair` with `{ "pin": "123456" }` (the 6-digit code the admin page shows as the "TV code"), answered with `{ "token", "serverId" }`; a wrong PIN is 403, five wrong PINs lock pairing for a minute (429). Store the token with the `serverId` it came from; a 401 later means the pairing was reset on the admin page, so ask for the PIN again. Images, the stream and sidecar URLs need the header too (an OkHttp interceptor covers Coil and ExoPlayer).
- **Host header.** Requests must address the server by IP literal, `<name>.local` or `localhost` (any other Host is 403). Plain `http://<ip>:<port>` URLs do that by themselves.
- **Progress.** `POST /api/items/:id/progress` with `{ position, duration, sessionId }` at most every 30 s while playing (plus once on pause and stop). Always send the `sessionId` from the previous response for the same item; send none for the first report of a new playback. Watch time per report is capped at 30 s, so reporting less often undercounts history and stats.
- **Subtitle ids.** Sidecar ids are `sidecar:<URL-encoded file name>` and embedded ones `embedded:<stream index>`. Both stay valid when other subtitle files are added, so a saved `subtitleChoice` can be matched against `ItemDetail.subtitles` on the next play. `ItemDetail.subtitles` already lists sidecars; `GET /api/items/:id/subtitles` returns the same list as `{ "tracks": [...] }`.
- **Audio choice.** Audio ids are `audio:<stream index>`. `POST /api/items/:id/tracks` stores the pick for the item; sent **without** `subtitle`, a pick on an episode also sets the language of that track for the whole show (an untagged track sets none). So save only the choice the user just picked. A save that carries both choices sets the language only when it differs from the one the server takes to be playing (the item's reported choice, else the file's first default-flagged track); that guess is wrong whenever the player chose its track by something else (the TV's language, channel count, several default-flagged tracks), and the pick is then lost for the show. From then on `ItemDetail.audioChoice` of every episode of the show names the track of that language (the episode's own pick when it is in that language, else the default-flagged one, else the first); an episode without the language reports its own stored choice or null. Apply `audioChoice` as the track to start with whenever it names a track of `ItemDetail.audio`. Movies keep a per-item choice only.
- **Subtitle choice.** `POST /api/items/:id/tracks` with `subtitle` (a track id or `off`) stores the pick for the item. Sent **without** `audio`, a pick on an episode is also the show's pick from then on: `ItemDetail.subtitleChoice` of every episode names the matching track (`off` for off; else a track of the picked language: the episode's own pick when it is in that language, otherwise the same sort of track first, full subtitles or SDH/forced/signs, then embedded or a file like the pick, then the same label); an episode without the language reports its own stored choice or null. So save only the choice the user just picked, never both together: a save that carries both is stored for the item and sets no subtitle pick for the show (it may still set the show's audio language, see Audio choice). Apply `subtitleChoice` whenever it is `off` or names a track of `ItemDetail.subtitles`; with null the client's own default applies. Movies keep a per-item choice only.
- **Subtitle bytes.** A sidecar URL serves the file as stored (its own encoding). With `?shift=<ms>` the server re-times it and returns UTF-8.
- **App update.** `GET /api/app` returns `{ versionCode, versionName, size, sha256, url }` for the TV app this server carries (`url` is `/api/app/apk`, relative to the server base); `GET /api/app/apk` serves the APK. A 404 on either means this server carries no app, i.e. no update. Compare `versionCode` with the installed one; after the download check `size` and `sha256` (lowercase hex) before installing.
- **Keep-alive.** `GET /api/ping` answers `204` with no body and does nothing else; like every request with the token it tells the server the TV is still there, and with keep-awake on that holds the server's computer awake for 15 minutes. The TV calls it every 5 minutes while the player is on screen and not playing (paused, buffering), because no progress reports go out then, and at no other time. Not on the last frame after an item ended: that is not a pause, and a TV left there would hold the computer awake without limit. The TV's screensaver ends the pings too: on the Android TV 14 emulator it stopped the app (ON_STOP, as HOME does), so a pause is covered until the screensaver or standby takes over and the computer may sleep about 15 minutes later (a real TV may differ). Never call it from the background, in standby or from an idle screen (any screen but the player): any request with the token holds the computer awake for 15 minutes, so a stray periodic ping would keep it from ever sleeping. A failure is ignored (an older server answers 404, which is fine).

## Routes the TV uses

All under `/api`, all with the token except the first two.

| Route | What |
|-------|------|
| `GET /info`, `POST /pair` | Address check and pairing (above); no token |
| `GET /home` | Continue watching and the Home rows |
| `GET /categories/:category` | One section: `tv`, `anime` or `movies` |
| `GET /shows/:id`, `GET /items/:id` | A show with its seasons and episodes; one episode or movie (`ItemDetail`) |
| `GET /search?q=` | Shows and movies by title |
| `GET`/`HEAD /items/:id/stream` | The file as it is, with range requests |
| `GET /images/:size/:name` | Cached artwork |
| `POST /items/:id/progress` | Progress (above) |
| `POST /items/:id/watched`, `POST /shows/:id/watched` | Mark watched or unwatched; the show route takes an optional `season` |
| `POST /items/:id/tracks` | Audio and subtitle choice (above) |
| `GET /items/:id/subtitles`, `GET /items/:id/subtitles/sidecar/:name` | Subtitle list and a sidecar's bytes (`?shift=<ms>`) |
| `GET /items/:id/subtitles/search`, `POST /items/:id/subtitles/download` | OpenSubtitles search, and download with `{ fileId }` (saved beside the video as `<name>.en.srt`); 503 when OpenSubtitles is not set up or fails |
| `GET /history?limit=`, `GET /stats` | History and the hours watched |
| `GET`/`PUT /settings` | `skipBackSeconds`, `skipForwardSeconds` (1 to 300, default 10), `autoplayNext` (default on) |
| `DELETE /shows/:id`, `DELETE /movies/:id` | Delete to the Recycle Bin, answered with `{ trashed: [paths] }`; 500 with "Cannot move to Recycle Bin: …" on a network or removable drive |
| `POST /scan`, `GET /scan/status` | Start a rescan; its progress |
| `GET /app`, `GET /app/apk` | App update (above) |
| `GET /ping` | Keep-alive (above) |
