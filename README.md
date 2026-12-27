# EchoBuddy

A small, free, open-source chat for you and your friends: text channels, direct
messages, voice channels, screen share (from computers). MIT licensed, no npm packages.

## Host it free (works from a phone)

Free = GitHub (code) + Turso (database) + Render (server). Check each site's
current free limits before you rely on it.

1. **GitHub**: make an account, create a new repository named `echobuddy`, then
   "uploading an existing file" and upload all the files from this folder
   (unzip first).
2. **Turso** (https://app.turso.tech): sign up, create a database. Copy its
   URL (starts with `libsql://`) and create a token with read and write access.
3. **Render** (https://render.com): sign up, New > Web Service, pick your repo.
   - Language: Node
   - Build command: `echo ok`
   - Start command: `node server.js`
   - Instance type: Free
4. Add these environment variables:
   - `TURSO_DATABASE_URL` = the URL
   - `TURSO_AUTH_TOKEN` = the token
   - `INVITE_CODE` = a secret word your friends need to sign up
   - `NODE_VERSION` = `22`
5. Deploy, open your `https://....onrender.com` link and create your account
   right away. **The first account is the admin.**

Do not skip Turso on Render: without it, accounts and messages are erased
whenever the free server sleeps or restarts.

The free server sleeps after 15 quiet minutes and takes about a minute to wake.

## Run on your own computer

Install Node 22.13 or newer, then `node server.js` and open http://localhost:3000.
Data is saved in `echobuddy.db`. Voice needs https (or localhost).

## Limits

- One community per install.
- No file uploads, push notifications, roles beyond admin, or password reset.
- Voice connects people directly (others in a call can see your IP address).
  Best for about 6 people. Some strict networks block it; fixing that needs a
  TURN server (add it to `ICE` in `index.html`).
- Messages are not end-to-end encrypted: whoever runs the server can read them.
