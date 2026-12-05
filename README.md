# Instagram + Claude connector

Run your own Instagram account from Claude: ask for your insights, reply to comments, and schedule reels, carousels and stories by chatting.

It runs on **your own free Cloudflare account**. Your Instagram token never leaves it. No monthly tool, no third-party server.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/oneplacedigital/instagram-claude-connector)

## What you can ask Claude after setup

- "Show my last 10 posts and tell me which one did best, and why."
- "Schedule this reel for 8 PM tomorrow with this caption and a first comment."
- "Read the comments on my latest reel and draft replies."
- "How did my reach change this week compared with last week?"

## Setup: 4 steps, about 15 minutes

You need three free accounts: **Instagram** (Business or Creator), **Cloudflare**, and **GitHub**. Claude needs a plan that allows custom connectors.

### 1. Get your Instagram token (about 10 minutes)

1. Go to [developers.facebook.com](https://developers.facebook.com) → **My Apps** → **Create app**. Pick the use case **Manage messaging & content on Instagram** and finish the form.
2. Open **Use cases** → **Instagram API** → **API setup**. If Meta asks for a business portfolio, click **+ Business portfolio** and connect yours.
3. **Step 1 (Configure your app):** click **Create new configuration** → **Create from template**.
4. **Step 2 (Generate access tokens):** click **Add account** → choose **Instagram Tester** → type your Instagram username → **Add**.
5. On your phone: Instagram → profile → ☰ → **Website permissions** → **Apps and websites** → **Tester invites** → **Accept**.
6. Back in step 2, click **Generate token** next to your account and copy it. It starts with `IGAA` or `EA` (EAA, EAG...); both work. Also note the long number under your username (your Instagram account ID, it starts with 1784): the setup page may ask for it. Keep it private, like a password.

Your app can stay in development mode. You are only connecting your own account.

### 2. Click **Deploy to Cloudflare** (about 3 minutes)

Click the button at the top of this page, sign in to Cloudflare and GitHub when asked, and click **Deploy**. Cloudflare copies this code into your own account and creates the storage it needs.

### 3. Open your setup page and paste the token (1 minute)

When the deploy finishes, open your worker's address and add `/setup`:

```
https://instagram-claude-connector.<your-name>.workers.dev/setup
```

Paste your token and click **Connect**. The page checks the token with Instagram and shows **your private Claude link**. Copy it now: it is shown only once.

### 4. Add the link in Claude (1 minute)

Claude → **Settings** → **Connectors** → **Add custom connector** → name it `Instagram` → paste the link → **Add**.

Then ask in a new chat: *"Show my last 5 Instagram posts and which one did best."*

## Is this safe?

- **Your token stays with you.** It is stored in your own Cloudflare account. The code only talks to Meta's own `graph.instagram.com` and `graph.facebook.com`. You can read all of it in [`src/index.js`](src/index.js): it is one file.
- **Your Claude link is a password.** Anyone who has it can post to your account. Do not share it or show it in a screen recording.
- **You stay in control.** The connector tells Claude to confirm captions, replies and times with you before anything goes live.
- **To disconnect:** delete the `cfg` key in your worker's KV storage (Cloudflare → Storage & Databases → KV), or delete the worker. To revoke the token itself, remove the app in Instagram → Settings → Website permissions → Apps and websites.

## Good to know

- **Time zone:** times without a zone are read as India time. Change `TZ_OFFSET_MINUTES` in the worker's settings (for example `0` for UK winter time).
- **Posting your own photos and videos:** Instagram only accepts files from a public link. Ask Claude to post a photo or video and it gives you a one-time **upload page** link: open it, pick the file, click Upload, then tell Claude "uploaded".
  - **Images:** up to 25 MB, kept 30 days.
  - **Videos:** up to **300 MB** (Instagram's reel limit). Videos over 25 MB are sent in 20 MB parts automatically: keep the page open until it says **Uploaded**. Big videos are kept 14 days.
  - Cloudflare's free storage is 1 GB in total, so delete or wait out old big videos if you upload a lot. You can also give Claude a public link to the video instead.
- **Token life:** `IGAA` tokens last 60 days and the worker refreshes them every week. `EAA` tokens from Meta's newer setup do not expire.
- **Not included:** automatic DMs to people who comment a keyword. Meta may require app review before an app can message the public, so it is left out of this simple version.
- **Story stickers** (polls, links, questions) cannot be added through Instagram's API.
- **Free plan limits:** Cloudflare's free plan is enough for one account's normal posting (1 GB storage, 1,000 storage writes a day; a 300 MB reel uses about 45).
- **Updating from an older version:** the Deploy button made your own copy of this repo on GitHub. Open it → `src/index.js` → ✏️ Edit → replace everything with the new [`src/index.js`](src/index.js) → **Commit changes**. Cloudflare redeploys by itself in about a minute. Your token and Claude link stay the same.

## Tools Claude gets

`ig_profile` · `ig_media_list` · `ig_media_insights` · `ig_account_insights` · `ig_audience` · `ig_comments` · `ig_reply_comment` · `ig_comment` · `media_upload` · `media_upload_result` · `schedule_post` · `list_scheduled` · `cancel_scheduled` · `ig_publish_now` · `ig_publish_container` · `connector_status`

## For developers

```
npm install
npm test        # offline tests with a fake Instagram API
npm run deploy  # deploy with Wrangler
```

This project is not affiliated with Instagram, Meta, Anthropic or Cloudflare. You are responsible for following Instagram's platform terms on your own account.

Made by [OnePlace Digital Academy](https://oneplacedigital.com), Nashik. MIT licence.
