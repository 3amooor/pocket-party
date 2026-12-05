# Pocket Party room server

One Cloudflare Durable Object per game room (addressed by the 4-character code).
The game rules live in `../src/shared/logic.ts` and are shared with the website.

1. Create a free Cloudflare account.
2. From this folder: `npx wrangler login`, then `npx wrangler deploy`.
3. Copy the `https://pocket-party-rooms.<you>.workers.dev` address it prints.
4. In `../src/config.ts` set `ROOM_SERVER` to that address with `wss://` instead of `https://`,
   then rebuild the site. Optionally list the site address in `ALLOWED_ORIGINS` in `wrangler.toml`.

Until `ROOM_SERVER` is set, the site runs rooms in "test mode": every tab in the
same browser on one device can join, which is enough to try the whole flow.
