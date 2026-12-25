# vid-translate

An Express API that takes a public video link (TikTok, YouTube, Instagram, Facebook, Threads, X, Vimeo, Reddit, and the [1,800+ sites yt-dlp supports](https://github.com/yt-dlp/yt-dlp/blob/master/supportedsites.md)), then:

1. **Downloads** the media with `yt-dlp` (it grabs an audio-only stream when the site has one)
2. **Extracts the audio** with `ffmpeg` (mono, 16 kHz, 32 kbps MP3, about 14 MB per hour), cutting low rumble and boosting quiet speech (see `AUDIO_CLEANUP` under [Configuration](#configuration))
3. **Transcribes** it with Whisper, with timestamps. It uses Groq's hosted Whisper by default, or your own self-hosted Whisper server (see [Docker](#docker)), or any OpenAI-compatible speech-to-text API. The text is cut into subtitle-sized lines at word timestamps (see [Subtitle timing](#subtitle-timing))
4. **Translates** it line by line with Claude, Gemini or a model on Groq (see [Translation provider](#translation-provider)), keeping each line's timing. The video's title, uploader and description go along as background, so names and terms come out right
5. **Returns** the result as timestamped text or as downloadable subtitles (`.srt`, `.vtt`, `.txt`), or as a [link](#shared-links) to watch the video with its subtitles

**Privacy by plan:**
- **Every plan:** each finished translation is saved to the user's **history** for a set number of days (30 on Free), so they can reopen it, re-download subtitles and share it. Users can delete items at any time.
- **Shared links** keep their own copy, for 90 days or until the user stops sharing (see [Shared links](#shared-links)).
- **To store nothing on a plan,** clear its `history_days` in the `plans` table. The result then goes back on the request that asked for it, and it's gone unless the user presses **Share**.

The database also keeps job metadata (status, video title, duration) for usage limits.

## Requirements

- Node.js 20+
- A [Supabase](https://supabase.com) project (the free tier is fine to start)
- [`yt-dlp`](https://github.com/yt-dlp/yt-dlp#installation) and `ffmpeg` on `PATH`. Keep yt-dlp updated (`yt-dlp -U`): sites change often.
- An Anthropic or [Gemini](https://aistudio.google.com/apikey) API key (for translation) and a [Groq API key](https://console.groq.com/keys) (for transcription). You don't need the Groq key if you self-host Whisper.

Or skip the local installs and use Docker (see [Docker](#docker)).

## Docker

Docker Compose files are included:

```bash
cp .env.example .env    # fill it in

# App only. Transcription goes to Groq.
docker compose up --build

# App + self-hosted Whisper server (CPU). No audio leaves your servers.
docker compose -f compose.yaml -f compose.whisper.yaml up --build

# Same, on an NVIDIA GPU (needs the NVIDIA Container Toolkit)
docker compose -f compose.yaml -f compose.whisper.yaml -f compose.whisper-gpu.yaml up --build
```

The self-hosted option runs [speaches](https://github.com/speaches-ai/speaches), an open-source, OpenAI-compatible faster-whisper server, next to the app:

- **First start:** the model downloads on first start and is cached in a Docker volume. The app waits until the server is healthy.
- **Choosing a model:** set `WHISPER_MODEL` in `.env`. `Systran/faster-whisper-small` (the default) is fine on a CPU. `Systran/faster-whisper-large-v3` is the most accurate and needs a GPU to be fast.
- **Network:** the Whisper server isn't exposed to the outside; only the app can reach it.
- **Image version:** the image is pinned to `0.9.0-rc.3`, the first release that downloads models at startup. It's a release candidate, so move to a stable tag with `WHISPER_IMAGE_TAG` when one is available.

**Groq or self-hosted?** Groq costs nothing to run and is fast, and you pay per audio minute (its free tier has low rate limits). A self-hosted server has no per-minute cost, but a GPU machine costs the same whether or not it's busy. On a CPU it's free but slow, roughly real-time or slower for the larger models. Start with Groq, and self-host once you have steady volume.

## Supabase setup

1. Create a project at supabase.com.
2. Apply the schema in `supabase/migrations/`. Either paste each file, in name order, into the dashboard's **SQL Editor** and run it, or use the CLI, which tracks what has already run: `supabase link --project-ref <ref> && supabase db push`.
3. Copy the **Project URL**, the **service_role** key and the **anon** (publishable) key (Project Settings → API) into `.env` as `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` and `SUPABASE_ANON_KEY`.
4. Set up [Google sign-in](#google-sign-in).

The service-role key bypasses row-level security, so keep it on the server only. The `anon` key is public: the web page uses it to sign people in. The tables have RLS turned on with no policies, so it can't read or write them.

## Google sign-in

Accounts are Google accounts, handled by Supabase Auth. There are no passwords or API keys.

1. **Google Cloud console** ([APIs & Services](https://console.cloud.google.com/apis/credentials)): configure the OAuth consent screen, then create an **OAuth client ID** of type **Web application**. As the authorized redirect URI, add `https://<project-ref>.supabase.co/auth/v1/callback`. While the consent screen is in testing, only the test users you list can sign in; publish it before launch.
2. **Supabase → Authentication → Sign In / Providers:** turn on **Google** and paste the client ID and secret. Turn off the **Email** provider.
3. **Supabase → Authentication → URL Configuration:** set the **Site URL** to your app's address, and add it with a trailing slash to **Redirect URLs** (for example `http://localhost:3000/`).
4. Run `npm run health`. The `Google sign-in` check confirms that Google is on.

The server accepts only sessions created by Google sign-in with a verified email. Other Supabase sessions are rejected, even if another provider is left on.

Accounts made before Google sign-in keep their plan, usage, history and subscription: the first Google sign-in with the same email takes them over.

## Run

```bash
npm install
cp .env.example .env   # fill in the Supabase, translation and transcription keys, plus ADMIN_USERNAME and ADMIN_PASSWORD
npm run dev
```

Open http://localhost:3000 for a simple web UI, or call the API.

`npm test` runs the unit tests. They make no calls to transcription or translation APIs.

## Admin dashboard

A page that shows how the site is used and chooses which models translate and transcribe. Nothing on the site links to it.

1. In `.env`, set `ADMIN_USERNAME` and `ADMIN_PASSWORD` (at least 12 characters). Pick your own `ADMIN_PATH` too: the default, `l0g1n--`, is public in this repository.
2. Restart the server. It prints the dashboard's address, for example `http://localhost:3000/l0g1n--/`.
3. Sign in. A session lasts 12 hours, and changing the password signs every session out.

**Analytics.** Totals, daily charts and top lists for the last 7, 30 or 90 days (in UTC), compared with the period before:

- **Visits:** visitors, page views, pages, devices, and the sites visitors come from. Add `?utm_source=newsletter` to a link you share to see it listed by that name.
- **Use:** sign-ups, active users, finished translations and minutes of video, target languages, video sites, why translations failed, and accounts by plan.

Visits are counted by `public/visit.js` and stored in the `page_views` table for 400 days, without cookies or another company's service. Visitors are counted by a one-way code of their IP address and browser that changes every day, so someone who comes back on another day counts again. Two people with the same address and browser count as one. Bots aren't counted, nor is a browser that is signed in to the dashboard. The numbers start when the `analytics` migration and this version are both live; sign-ups and translations go back to the beginning.

**Visitors by IP address** lists the 100 addresses seen most recently, with their last visit, device, source and page views. Run the `visitor_ips` migration before you deploy this version: without it, visits aren't recorded. Addresses are personal data in many countries, so they're erased after 30 days, and the [privacy policy](public/privacy.html) says so.

**Behind a reverse proxy, set `TRUST_PROXY`** to the number of proxies in front of the server (usually `1`). Otherwise every visitor seems to come from the proxy's address, and visitors with the same browser are counted as one. Leave it unset if the server is reached directly: anyone could then make up an address.

**Models.** For each task (translation and transcription), the dashboard shows the model in use and the others you can switch to. They're rows in the `models` table.

- **Use this model** makes a model the one new jobs get. Every server picks up the switch within 30 seconds; a job that is already running finishes on the model it started with.
- **Test** asks the provider whether it accepts the key and offers that model. It only reads the provider's model list, so nothing is billed.
- **Thinking level** is a translation model's reasoning effort: low, medium, high or the model's default. It's saved as soon as you change it. For any other level a model takes, use the [API](#admin-endpoints).
- **Add a model that isn't listed** takes any model id the provider offers, and tests it once it's added.
- API keys stay in `.env`. A model whose provider has no key can't be chosen.

**Before you choose a model** for a task, the server behaves as it did before: it uses the older `.env` settings if they're set (`TRANSLATE_PROVIDER`, `CLAUDE_MODEL`, `CLAUDE_EFFORT`, `GEMINI_MODEL`, `GEMINI_REASONING_EFFORT`, `TRANSCRIBE_PROVIDER`, `GEMINI_TRANSCRIBE_MODEL`). Otherwise it translates with Claude when its key is set (Gemini when only Gemini's is) and transcribes with Groq's `whisper-large-v3-turbo`. Once you choose a model, those settings no longer apply, and the server says at startup which ones you can delete. Until the `models` migration has run, jobs use these defaults too.

**`TRANSCRIBE_MODEL`** fixes transcription to one Whisper model, whatever the dashboard says. The self-hosted compose file sets it, so audio stays on your servers.

**Security.** The secret path only keeps the page out of sight. The protection comes from the rest:

- the password, compared in constant time
- at most 5 sign-in attempts per IP address in 15 minutes, counting successful ones, so guessing past the limit can't reveal the right password
- a signed session cookie, `HttpOnly` and `SameSite=Strict`, and `Secure` when `APP_URL` starts with `https://`
- a request header that the dashboard sends and other sites can't, so a signed-in browser can't be made to change anything from elsewhere
- a page that loads nothing from other sites (so its address never leaks in a `Referer` header), can't be framed, and asks search engines not to index it

Behind a reverse proxy, set `TRUST_PROXY`. Without it every request seems to come from the proxy's address, so the sign-in limit counts everyone together: 5 attempts per 15 minutes in total.

## Subtitle timing

Whisper's segment times are loose: a segment can start during the silence before it and run up to 30 seconds. The app also asks for word timestamps and re-cuts the text at pauses and sentence ends. The text, with its punctuation, still comes from the segments, and the words supply only the timing. A segment whose words don't match its text keeps Whisper's timing, and so does every segment if the server returns no word timestamps.

## Videos that mix languages

A transcriber can leave out the lines in one of the languages, and lines that aren't transcribed can't be translated. Saying which languages are spoken, under **Spoken in the video** on the page or with `sourceLanguage` in the API, may help:

- **Gemini** gets all of them as `language_codes`. If one isn't on [Google's list](https://ai.google.dev/gemini-api/docs/transcribe#supported-languages), none are sent and it detects the languages itself.
- **Whisper** takes only one language, so with several it gets none and detects one itself. Choose Gemini for these videos.
- The translator is told the languages too.

## Speakers and overlapping dialog

Whisper writes a single stream of text, so when two people talk at once, their lines get mixed or one is lost. Choose `gemini-3.5-transcribe` for transcription in the [admin dashboard](#admin-dashboard) (with `GEMINI_API_KEY` set). It labels who is speaking:

- Lines that two people say at the same time, or trade in quick succession, share one subtitle cue, each starting with a dash. This applies to `.srt`, `.vtt`, `.txt` and the web UI.
- Each JSON segment also has a `speaker` label. Labels only tell voices apart; they can be wrong, and they don't carry over between parts of a long video.
- Google's documentation doesn't say how overlapping speech is handled, so check the results on your own videos. It marks telling apart three or more speakers as experimental.
- Audio longer than 14 minutes is split into parts, because `gemini-transcribe-1` labels speakers in at most 15 minutes of audio.
- Without a `sourceLanguage` hint, the result's `sourceLanguage` is `null`.
- The privacy note under [Translation provider](#translation-provider) applies to the audio too: on the free tier, Google uses it to improve its products.

## Translation provider

The app translates with Claude, Gemini or a model on Groq. Each has its own request flow in `src/services/translators/`; the prompt, segment alignment and retry of missing lines are shared. Which model translates is chosen in the [admin dashboard](#admin-dashboard). The server prints the models at startup, and `GET /health` shows them.

- **Claude:** up to 4 requests in parallel per job.
- **Gemini:** called through Google's [OpenAI-compatible endpoint](https://aistudio.google.com/docs/openai), up to 2 requests in parallel per job, with extra retries for rate limits (a used-up daily quota fails at once).
- **Groq:** uses the same `GROQ_API_KEY` as transcription, up to 2 requests in parallel per job. Choose it in the dashboard: it's never the default, even when it's the only key set. The model must support [strict structured outputs](https://console.groq.com/docs/structured-outputs), such as `openai/gpt-oss-120b` or `qwen/qwen3.8-27b`. Groq can't stream those, so progress moves one part (up to 100 lines) at a time. Its free plan's limits per minute are low, so long videos may wait or fail there.
- **Privacy:** on Gemini's free tier, Google uses the content to improve its products. Use a paid key if you promise users their transcripts aren't kept.
- **Long videos** (more than 100 lines) are translated in parts of 100 lines at the same time. So that the parts agree, one request first reads the whole transcript and writes short notes that every part gets: the topic, how people address each other, the gender of speakers where the target language marks it, and how to translate names and recurring terms. Each part also sees the 5 lines before and after it. The notes add one request per long video, with the whole transcript as input; if it fails, the video is translated without them.

## Plans and limits

Every request to `/api/jobs` needs a signed-in user. Each user is on a plan, and the plan sets the limits:

| Plan | Minutes of video | Longest video | History | Ads |
|---|---|---|---|---|
| `free` (the default for new accounts) | 5 a day, up to 30 a month | 5 min | kept 30 days | yes, once [set up](#ads-free-plan) |
| `pro` | 300 a month | 30 min | kept 90 days | no |
| `business` | 1,200 a month | 2 h, once `MAX_DURATION_SEC` allows it (1 h by default) | kept 365 days | no |

Users compare and buy plans and minute packs at `/plans`, once [payments are on](#stripe-billing). The tiers are rows in the `plans` table. Edit them in the Supabase table editor and the change takes effect immediately, with no deploy.

- **Monthly minutes:** API costs grow with video length, so plans limit minutes, not the number of translations. A job takes its video's full length (at least 10 seconds), also when it only translates an earlier transcript into another language. The length is checked against the minutes left as soon as it's known, before downloading. If the job fails for any reason (a bad link, a video over the length limit, a download or API error), the minutes are refunded. They reset on the 1st of each month (UTC).
- **Daily minutes:** a plan can also limit minutes per day, within the monthly ones (`plans.daily_minutes`; empty means no daily limit). Only Free has one. The day resets at midnight UTC, and a job counts on the day it was started. Pack minutes cover whatever the day can't.
- **Running out:** once a user has no minutes left for the day or the month, `POST /api/jobs` returns `402`.
- **Jobs at once:** a user can have 10 unfinished jobs, so nobody fills the queue alone. `POST /api/jobs` returns `429` beyond that.
- **Video length:** checked from the site's metadata before downloading. If the site doesn't report a length, it's checked again on the extracted audio, before any paid transcription.
- **Storage:** users, plans and jobs live in Supabase. The `jobs` table doubles as the usage ledger: every job that didn't end in `error` counts toward the monthly minutes.
- **Atomic checks:** account creation and the quota checks (`reserve_job` when a job is created, `charge_minutes` once its length is known) run inside Postgres functions. They stay correct however many app servers you run. In a test, 10 simultaneous 3-minute jobs from a user with 15 minutes left got exactly 5 through.
- **Upgrades:** handled by Stripe subscriptions (see below). The admin endpoint can still change a plan by hand, for example to give someone free access.
- **Free-plan abuse:** the free quota belongs to a Google account, so a made-up email no longer gets one. Someone with several Google accounts still gets a quota for each.

### Minute packs

People who don't want a subscription can buy minutes once: 100 or 300 (the `packs` table), on any plan.

- **Order:** a job uses the plan's minutes first, then pack minutes for the rest. When the plan's minutes have run out, a job uses pack minutes only.
- **Length and ads:** while there are pack minutes left, videos can be up to 1 hour (`PACK_MAX_VIDEO_SEC` in `src/config.js`) and there are no ads. History still depends on the plan.
- **Balance:** pack minutes don't expire. The balance isn't stored: it's worked out from `pack_purchases` and the jobs that used them, so a failed job gives its minutes back.
- **Refunds:** refund the payment in Stripe and the same share of the pack's minutes is taken back. If they were already used, the balance goes below zero and the next pack makes up for it. A chargeback doesn't remove minutes by itself.

### Long videos

The server refuses videos over 1 hour (`MAX_DURATION_SEC`), whatever the plan. The plan cards show the lower of the two limits, so Business says 60 min until you raise it.

What a 2-hour video needs, measured on synthetic audio on a desktop PC (one codec thread):

- **CPU:** about 50 seconds of processor time to convert the audio. A server with a tenth of that speed would take about 8 minutes.
- **Memory:** about 60 MB for `ffmpeg`, on top of Node and `yt-dlp`.
- **Disk:** about 150 MB while the job runs. Sites with no audio-only stream send the whole video instead, which can be several GB.
- **Time:** the download and the conversion are each stopped after 15 minutes. The browser also has to stay connected until the job ends, so the host mustn't cut long requests or go to sleep.

To find out whether your host copes, set `MAX_DURATION_SEC=7200` there and translate one video of nearly 2 hours from an account on Business. This uses your real API quota. If it fails, remove the setting.

## Stripe billing

**Payments are off by default.** Until you set `PAYMENTS_ENABLED=1`, the Plans and Billing links are hidden, `/plans` and `/billing` redirect to the home page, checkout and the portal answer `503`, and the limit messages don't suggest upgrading. The webhook still works, so anything already paid for keeps being recorded. Before you turn payments on, add terms for them to `public/terms.html` and the payment provider to `public/privacy.html`. Don't turn them off while people have active subscriptions, as they couldn't cancel in the app.

Paid plans are monthly Stripe subscriptions ([minute packs](#minute-packs) are one-time payments through the same checkout and webhook):

1. A user clicks **Upgrade**. `POST /api/billing/checkout` sends them to a Stripe Checkout page.
2. After they pay, Stripe calls `POST /api/stripe/webhook`. The app fetches the subscription from Stripe and sets the user's plan.
3. **Manage subscription**, on `/billing` (`POST /api/billing/portal`), opens Stripe's Customer Portal, where users switch plans, cancel, update their card and download invoices. Each change comes back through the webhook.

How each subscription state maps to a plan:

| Subscription state | Plan |
|---|---|
| `active`, `trialing` | The paid plan |
| `past_due` | The paid plan is kept while Stripe retries the card |
| `canceled`, `unpaid`, `incomplete_expired` | `free` |
| Cancelled "at period end" | The paid plan is kept until the period ends, then drops to `free` |

### Setup

1. **Create the products.** In the Stripe dashboard (start in **test mode**), create a product for each paid plan with a recurring monthly price, and one for each minute pack with a **one-time** price.
2. **Link the prices.** Copy each price ID into the `plans` and `packs` tables:
   ```sql
   update plans set stripe_price_id = 'price_...' where id = 'pro';
   update plans set stripe_price_id = 'price_...' where id = 'business';
   update packs set stripe_price_id = 'price_...' where id = 'pack100';
   update packs set stripe_price_id = 'price_...' where id = 'pack300';
   ```
   Amounts and currency come from Stripe, so you change prices there. A plan with no `stripe_price_id`, like `free`, can't be bought.
3. **Add the webhook.** Under **Developers → Webhooks**, add an endpoint at `https://<your-app>/api/stripe/webhook` with these events:
   - `checkout.session.completed`, `checkout.session.async_payment_succeeded`
   - `charge.refunded`
   - `customer.subscription.created`, `.updated`, `.deleted`, `.paused`, `.resumed`

   Put its signing secret in `STRIPE_WEBHOOK_SECRET`.
4. **Set up the portal.** Under **Settings → Billing → Customer portal**, enable it, allow customers to switch between your plan products, and allow cancellations.
5. **Add the keys.** Set `STRIPE_SECRET_KEY` and `APP_URL` in `.env`.

### Testing locally

Install the [Stripe CLI](https://docs.stripe.com/stripe-cli) and run:

```bash
npm run stripe   # forwards webhooks to localhost:3000, and prints a whsec_... for STRIPE_WEBHOOK_SECRET
```

Then subscribe through the UI using the test card `4242 4242 4242 4242`, any future expiry date and any CVC.

### Notes

- The webhook verifies Stripe's signature. It always re-fetches the subscription from Stripe rather than trusting the event body, so retried and out-of-order events are handled safely.
- If the webhook fails (for example, a price ID isn't linked to a plan), it returns `500` and Stripe retries for up to 3 days.
- A user with an active subscription who tries to check out again is sent to the portal instead, so nobody gets billed twice.

## Ads (Free plan)

Users on plans with `plans.show_ads` (only `free`, by default) see one Google AdSense unit, below the progress and result area. Paid plans see no ads there, and neither do signed-out visitors.

[Shared pages](#shared-links) (`/w/…`) show the same unit below the transcript, to everyone who opens them, if the person who shared the link is on a plan with ads and has no pack minutes. This is checked on every visit, so upgrading removes the ads from existing links too. Pages with an ad get a looser Content-Security-Policy, the only kind AdSense supports (`adPolicy` in `src/share.js`); the others keep the strict one.

The AdSense script at the top of `public/index.html`, there for AdSense's site review, still loads for everyone who opens the home page, and the privacy policy says so. Once the site is approved you can remove it, because the page loads the script itself when it shows an ad; then update the privacy policy too. Paid plan cards list "No ads" as a feature.

1. **Apply to AdSense** at [adsense.google.com](https://adsense.google.com) with your public domain. AdSense won't approve a site without a privacy policy and terms, so finish `public/privacy.html` and `public/terms.html` first (see below). Set `ADSENSE_CLIENT` before you apply, so that `/ads.txt` answers. Google's reviewers don't sign in, so what they judge is the text on the home page, `/guide` and the legal pages. Approval can take days to weeks.
2. **Create an ad unit.** Under **Ads → By ad unit**, create a **Display ad** (responsive). From its code, copy `data-ad-client` into `ADSENSE_CLIENT` and `data-ad-slot` into `ADSENSE_SLOT`, then restart the server.
3. **Turn off Auto ads** for the site (**Ads → By site**). Otherwise AdSense places extra ads anywhere on the page.
4. **Set up consent.** Under **Privacy & messaging**, publish a **European regulations** message. Google requires a certified consent banner for visitors from the EEA, the UK and Switzerland, and this one needs no code.
5. **Check `ads.txt`.** The server answers `/ads.txt` from `ADSENSE_CLIENT`. AdSense checks it, and may hold back ads until it finds it.

Notes:

- **Previewing locally:** AdSense doesn't serve ads on `localhost`, and serves none at all before your site is approved. Set `ADS_PREVIEW=1` to show a placeholder of the same size where the ad goes, without loading AdSense. It overrides `ADSENSE_CLIENT`, so remove it before you deploy. The server logs which ad mode it started in.
- Run on `localhost`, the unit is marked as a test ad (`data-adtest="on"`), so testing doesn't earn money or count as invalid clicks. Never click ads on your live site yourself, since AdSense can close your account for it.
- If an ad blocker blocks the script, or AdSense has no ad to show, the slot is hidden.
- **YouTube's rules:** a page with a YouTube player may only carry ads if it has [enough of value besides the YouTube content](https://developers.google.com/youtube/terms/developer-policies). Shared pages rely on the transcript and translation for that. Keep the ad off the player and away from its buttons.
- To show ads on another plan, or stop them on Free, change `show_ads` in the `plans` table.

**Privacy Policy and Terms.** `public/privacy.html` and `public/terms.html` are served at `/privacy` and `/terms`, and linked from the footer and the sign-in card. Google's OAuth consent screen also asks for these links before you publish it. They say an independent developer runs the site, and give a contact email. If you deploy your own copy, change that email. The privacy page describes the current setup (Groq for transcription, Gemini on its free tier for translation, Supabase, AdSense), so update it if you change providers or move to a paid Gemini key. These pages are a starting point, not legal advice.

## Scaling

The app servers keep no state, so you can run as many as you like behind a load balancer:

- Each job runs on the server that received the request and streams its result back over that connection, so no shared result storage is needed. Job status is in the database, so any server can answer `GET /api/jobs/:id`.
- Each server runs up to `MAX_CONCURRENT_JOBS` at a time, using its local disk for temporary files, which are deleted when the job ends.
- Load balancer idle timeouts must allow for the 15-second keep-alive comments on the event stream (most default to 60 seconds).
- If a server dies mid-job, a sweep marks the job as failed (which refunds its minutes) once it has made no progress for an hour. Every server runs the sweep every 10 minutes, and running it more than once is harmless.
For heavy traffic, the next step is to split API servers from worker servers, with a proper queue between them (for example pg-boss on the same Postgres, or BullMQ with Redis), so a burst of jobs doesn't slow down API responses.

## API

Send the signed-in user's Supabase access token as `Authorization: Bearer <token>`. The web page does this for you. Tokens expire after an hour by default and are renewed by the Supabase client, so the API is meant for apps that sign users in, not for long-lived scripts.

### `GET /api/config`

Public. Returns `{ supabaseUrl, supabaseAnonKey, ads, payments }`. A client needs the first two to [sign in with Google](https://supabase.com/docs/guides/auth/social-login/auth-google). `ads` is `{ client, slot }`, the AdSense unit, `{ preview: true }` with `ADS_PREVIEW`, or `null` when ads are off. `payments` says whether plans are for sale.

### `GET /api/me`

Shows your plan and usage: `used` (translations this month, not a limit), `monthlyMinutes`, `minutesRemaining`, `packMinutes`, `secondsRemaining` and `packSeconds` (the same two balances, to the second), `dailyMinutes`, `secondsRemainingToday` and `dayResetsAt` (null on plans without a daily limit), `maxVideoSec`, `minutesProcessed` (finished jobs only), `resetsAt`, and `showAds` (whether this plan shows ads).

### `GET /api/plans`

Lists the plans with their limits and their Stripe price (`amount` in cents, `currency`, `interval`).

### `GET /api/packs`

Lists the minute packs with their minutes and Stripe price.

### `POST /api/billing/checkout`

`{ "plan": "pro" }` or `{ "pack": "pack100" }` returns `{ url }` for a Stripe Checkout page. For a plan, returns `409` if you're already subscribed; use the portal instead.

### `POST /api/billing/portal`

Returns `{ url }` for the Stripe Customer Portal.

### `GET /api/billing/history`

The signed-in user's own payments, for plans and minute packs, newest first: `{ payments, next }`. Each payment has its `title`, `amount` and `refunded` (in cents), `currency`, `createdAt` and `receiptUrl`. Pass `next` as `?after=` for the next page. The payments are read from Stripe each time and aren't stored; failed payments are left out. Users see them at `/billing`.

### `POST /api/preview`

`{ "url": "…" }` returns `{ video: { title, uploader, platform, durationSec, thumbnail, caption } }`, with `null` for anything the site doesn't say. The web UI shows this under the form after **Check video**, and the job starts from the **Translate** button next to it, in case the wrong link was pasted. Nothing is stored and no minutes are used. A link that can't be read returns `422` with the reason, and a user can check 3 links at once (`429` beyond that).

The server keeps what it looked up in memory for 10 minutes, so the job that follows doesn't ask the site again. If another server gets the job, it looks the video up itself. API clients can skip this step.

The browser loads the thumbnail straight from the video's site. If the site doesn't allow that, the preview shows only the text.

### `POST /api/jobs`

```json
{ "url": "https://www.tiktok.com/@user/video/123", "targetLanguage": "English", "sourceLanguage": "es" }
```

- `targetLanguage`: optional, defaults to `"English"`. Any language name works.
- `sourceLanguage`: optional hint for the languages spoken in the video: an ISO-639-1 code, or a list of up to 3 when it mixes languages, such as `["en", "tl"]` for English and Filipino. Leave it out to auto-detect. The result's `sourceLanguage` then gives them by name. See [Videos that mix languages](#videos-that-mix-languages).

The result comes back on this same request, in one of three ways:

**1. Download subtitles directly:** add `?format=srt`, `vtt` or `txt`:

```bash
curl -X POST 'localhost:3000/api/jobs?format=srt' \
  -H 'Content-Type: application/json' -H "Authorization: Bearer $ACCESS_TOKEN" \
  -d '{"url":"https://youtu.be/jNQXAC9IVRw","targetLanguage":"Spanish"}' -OJ
```

`&track=` chooses the text: `translation` (the default), `original`, or `bilingual` (translation above the original). Long lines are split into subtitle-sized cues of at most 2 lines of about 42 characters, with the timing shared out.

**2. JSON** (the default) returns timestamped segments:

```json
{
  "id": "…",
  "video": { "title": "…", "platform": "TikTok", "durationSec": 31 },
  "sourceLanguage": "spanish",
  "targetLanguage": "English",
  "segments": [
    { "start": 0, "end": 3.2, "text": "Hola a todos.", "translation": "Hi everyone." }
  ],
  "shareToken": "…",
  "usage": { … }
}
```

**3. Live progress** with `Accept: text/event-stream` (Server-Sent Events), which the web UI uses:

- `job`: `{ id, usage }`
- `status`: one per step (`queued`, `fetching_info`, `downloading`, `extracting_audio`, `transcribing`, `translating`)
- `progress`: `{ stage, fraction?, detail?, warning? }`, movement within a step. `fraction` is 0 to 1, or `null` when the step can't be measured. `warning` reports a slow or rate-limited service being retried
- `result`: the same JSON as above, or `error`: `{ error }`
- `usage`: the updated quota

A comment line is sent every 5 seconds so proxies keep the connection open. The web UI warns if nothing arrives for 20 seconds.

**What each progress bar measures:** downloading counts bytes, extracting audio counts seconds converted, translating counts lines as the model streams them, and transcribing counts the parts of long audio (a single-part file has no percentage, because the API reports nothing while it works). Reading the link has no percentage either.

Calls to the transcription and translation APIs are retried when they are rate-limited, overloaded or silent for too long, and each retry is reported. If a quota is used up (for example a daily free-tier limit), the job fails at once and says when to try again, if the service gave a time.

If the client disconnects before the result is ready, the job is cancelled and its minutes are refunded. Since nothing is stored, a dropped connection loses the result, so long videos are safer over the event stream. If a job fails, you get `422` with the error, and its minutes are refunded.

### `POST /api/jobs/:id/retranslate`

Translates an earlier job's transcript into another language. Nothing is downloaded or transcribed again, so it takes only as long as the translation. It uses the video's minutes again, like any job.

```json
{ "targetLanguage": "German", "sourceLanguage": "spanish", "segments": [{ "start": 0, "end": 3.2, "text": "Hola a todos." }] }
```

- `:id`: the `id` of an earlier result or history item. It must be one of your jobs, and it must have finished.
- `segments`: the earlier result's segments, sent back as they came (`translation` is ignored). Transcripts aren't stored on every plan, so the client keeps them. `text` is always the original, so every language is translated from the source, never from another translation.
- `sourceLanguage`: optional, the earlier result's `sourceLanguage`.

So that this endpoint can't be used to translate any text, the segments must fit the earlier video: none may end after it, and there can be at most 40 characters and 2 segments per second of video (with at least a minute's allowance). The body can be up to 2 MB. The plan's video length limit still applies, and the translator gets the video's title and uploader but not its description, which isn't kept.

The result comes back in the same three ways as `POST /api/jobs`. The event stream has only the `queued` and `translating` steps.

In the web UI, every result has an **Also translate into** menu below the transcript. The new translation appears above the one it came from, which stays on the page.

### History

On plans with history (`plans.history_days`; every plan by default), a finished job is saved, and its result includes `"history": { "saved": true, "expiresAt": "…" }`. On plans without history, these endpoints return `402` with `"upgrade": true`.

- `GET /api/history`: saved translations, newest first, without segments. Use `?limit=` (up to 100) and `?before=<createdAt of the last item>` to page through.
- `GET /api/history/:id`: one item with its `segments`. Add `?format=srt|vtt|txt&track=…` to download it as a file.
- `DELETE /api/history/:id`, or `DELETE /api/history` to delete everything. Their shared links are deleted too. Deleting works on any plan, so users can remove their data after downgrading.

Items expire after the plan's `history_days`, and every server deletes expired items every 10 minutes. If a user downgrades, their saved items are kept until they expire but locked. They come back if the user upgrades again. Change retention per plan in the `plans` table.

### Shared links

**Share** on a result creates a link such as `/w/Zk3…`, on any plan. Anyone who has it can watch the video with its subtitles, without signing in. **Watch** on a result does the same privately, without storing anything. It has its own address, `/watch/<job id>`, so the browser's Back button (or **Close video**) returns to the translation alone. Only its owner can open that address, and only while the translation is in their history.

- **YouTube, Vimeo, TikTok and Facebook:** the video plays in its own site's player, and the subtitles follow it below the player (YouTube's rules don't allow anything on top). Clicking a timestamp jumps there. **Full screen** takes the subtitles along, except in browsers that can't do that, such as Safari on iPhone. Facebook links must be to a video or reel, not a post.
- **Instagram, Threads and X:** these embed the whole post and don't say how far its video is, so the subtitles run on a timer. The user plays the video, presses **Start subtitles**, and lines them up with **−0.5s**, **+0.5s** or by clicking the line they hear. Instagram shows some posts only as a preview that opens Instagram.
- **Other sites:** the page shows the transcript and a link to the original. `src/lib/embed.js` recognizes the links, and `public/player.js` has the players.
- **What is stored:** the transcript and translation, for 90 days (`SHARE_DAYS` in `src/share.js`) or until the user stops sharing. In **History** on the home page, a shared translation has a **Copy link** button, and its ⋮ menu has **Stop sharing**. On plans without history, the list shows only the shared ones. Deleting a translation ends its link too.
- **Ads:** links shared from the Free plan show one, once [ads are set up](#ads-free-plan).
- **What the page shows:** never who shared it. Personal tracking parts of the video's link are removed. Search engines are asked not to index it.
- **Takedowns:** `DELETE /api/admin/shares/:id` removes anyone's link; the id is the last part of its address. Shared pages link to the takedown section of the terms, which gives the contact email.
- **Analytics:** visits to shared pages are counted together as `/w`.

The endpoints:

- `POST /api/jobs/:id/share` with the result's `sourceLanguage`, `targetLanguage`, `segments` and `shareToken`, unchanged, returns `{ share: { id, jobId, path, title, targetLanguage, createdAt, expiresAt } }`. Sharing a result again returns the same link. `shareToken` is a signature that comes with every JSON result and history item, so nobody can publish text that the server didn't produce. It stops matching if `SUPABASE_SERVICE_ROLE_KEY` changes.
- `GET /api/shares` lists the user's links.
- `DELETE /api/shares/:id` stops sharing. The link stops working at once.

### `GET /api/jobs` and `GET /api/jobs/:id`

A log of every job on any plan, newest first (`?limit=` up to 100), and a single job. These return metadata only: URL, target language, status, video title, duration and error. Saved results are under `/api/history`.


Only the user who created a job can read it.

### Admin endpoints

These need `Authorization: Bearer $ADMIN_TOKEN`, or a signed-in admin dashboard session.

- `GET /api/admin/users?email=...` looks up a user and their usage.
- `POST /api/admin/users/:id/plan` with `{ "plan": "pro" }` changes a user's plan.
- `DELETE /api/admin/shares/:id` takes down a [shared link](#shared-links).
- `GET /api/admin/health` reports whether each service works (see [Health check](#health-check)). Returns `503` if any check fails.
- `GET /api/admin/analytics?days=30` returns what the dashboard's Analytics view shows, including visitors' IP addresses, for up to 180 days.
- `GET /api/admin/models` lists the models, which one each task uses now and where that choice comes from (`inUse.<task>.source`: `dashboard`, `default` or `locked`), and which providers have a key.
- `POST /api/admin/models` with `{ "task": "translation", "provider": "gemini", "model": "gemini-3.6-flash", "effort": "medium" }` adds a model. `task` is `translation` (providers `claude`, `gemini`, `groq`) or `transcription` (`whisper`, `gemini`); `effort` is optional and only for translation.
- `POST /api/admin/models/:id/activate` makes new jobs use that model. `409` if its provider has no key, or for transcription while `TRANSCRIBE_MODEL` is set.
- `PATCH /api/admin/models/:id` with `{ "effort": "low" }` (or `""` for the model's default) changes a translation model's effort.
- `GET /api/admin/models/:id/check` asks the provider whether it accepts the key and offers the model. Nothing is billed.
- `DELETE /api/admin/models/:id` removes a model. `409` for the one in use.

The [admin dashboard](#admin-dashboard) calls the same endpoints with its session cookie instead of the token.

### Health check

```bash
npm run health              # read-only checks, nothing billed
npm run health -- --live    # also sends one short translation and 1 second of audio
```

It checks `yt-dlp`, `ffmpeg`, `ffprobe`, the Supabase tables, Google sign-in, which models are in use, the transcription model, Claude, Gemini, Groq and Stripe. Each one is reported as `ok`, `warn`, `fail` or `off` (not set up, and not needed), and the command exits with code 1 if anything failed. The default checks confirm that keys are accepted and models are listed; only `--live` (or `?live=1` on the endpoint) catches an exhausted quota or a rejected request.

### `GET /health`

Shows whether yt-dlp and ffmpeg are installed, which models are in use, and whether their API keys are set.

## Configuration

See `.env.example`. The main settings:

| Variable | Default | |
|---|---|---|
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | (none) | Sign-in for the [admin dashboard](#admin-dashboard), which chooses the models. Without them, the dashboard is off |
| `ADMIN_PATH` | `l0g1n--` | Where the dashboard is served. Pick your own |
| `ADMIN_TOKEN` | (none) | Bearer token for the admin endpoints, for scripts |
| `TRUST_PROXY` | `0` | How many reverse proxies are in front of the server, so it sees visitors' own IP addresses. Used to count visitors and to limit dashboard sign-ins |
| `ANTHROPIC_API_KEY` / `GEMINI_API_KEY` | (none) | Translation keys; at least one is required, unless you choose a Groq model in the dashboard. Gemini's also enables speaker-labelled transcription |
| `GROQ_API_KEY` | (none) | Key for Whisper transcription on Groq (the default), and for translating with a Groq model |
| `TRANSCRIBE_BASE_URL` | `https://api.groq.com/openai/v1` | Where Whisper models run: any OpenAI-compatible speech-to-text API, for example `https://api.openai.com/v1`. A Whisper model must support `verbose_json` for line-level timestamps (Groq `whisper-large-v3*`, OpenAI `whisper-1`, faster-whisper models). OpenAI's `gpt-4o-*-transcribe` works, but gives one cue per 10-minute chunk |
| `TRANSCRIBE_API_KEY` | `GROQ_API_KEY` | Key for a non-Groq Whisper provider |
| `TRANSCRIBE_MODEL` | (none) | Fixes transcription to this Whisper model, whatever the dashboard says. Set by `compose.whisper.yaml` |
| `TRANSCRIBE_EXTRA_FIELDS` | (none) | JSON object of extra form fields to send. The self-hosted compose file sets `{"without_timestamps":"false"}` |
| `WHISPER_MODEL` / `WHISPER_IMAGE_TAG` | `Systran/faster-whisper-small` / `0.9.0-rc.3-cpu` | Only used by `compose.whisper.yaml` |
| `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` / `SUPABASE_ANON_KEY` | (none) | Required |
| `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` | (none) | Billing. Without them, paid plans can't be bought |
| `PAYMENTS_ENABLED` | (off) | `1` turns on selling plans and minute packs. See [Stripe billing](#stripe-billing) |
| `APP_URL` | `http://localhost:3000` | Where Checkout and the portal send users back to |
| `ADSENSE_CLIENT` / `ADSENSE_SLOT` | (none) | The AdSense ad unit shown on the Free plan and on links shared from it (see [Ads](#ads-free-plan)). Without both, no ads are shown. `ADSENSE_CLIENT` alone turns on `/ads.txt`, for the site review |
| `ADS_PREVIEW` | (off) | `1` shows a placeholder where the ad goes, to check the layout locally |
| `AUDIO_CLEANUP` | `light` | Audio processing before transcription. `light` cuts rumble below 80 Hz and boosts quiet speech. `denoise` also reduces steady noise such as hiss or fans; speech models often do worse on denoised audio, so compare on your own videos first. `off` skips both |
| `MAX_DURATION_SEC` | `3600` | A global cap on video length, applied on top of each plan's limit. The plan cards show the lower of the two. See [Long videos](#long-videos) before raising it |
| `MAX_CONCURRENT_JOBS` | `2` | |
| `YT_DLP_COOKIES` | (none) | A cookies.txt file, which helps with Instagram and Facebook |
| `YOUTUBE_PROXY` | (none) | A proxy for YouTube links only, such as `http://host:port` or `socks5://host:port`, for servers whose address YouTube blocks |

## Notes

- **Threads** isn't supported by yt-dlp, so `src/services/threads.js` reads the post's public page itself. If the post has no video of its own, it takes the one from a post it attaches, quotes or reposts. If Threads changes its pages, this is the file to fix.
- **Error messages** shown to users don't name the tools or models behind the site (`src/lib/publicMessages.js`). The full error is in the server log and under **Why translations failed** in the admin dashboard. Links that already fail in the web UI's check (`POST /api/preview`) never become jobs, so they aren't listed there.
- **Only public videos.** Instagram and Facebook sometimes block anonymous downloads from server or datacenter IPs. If they fail, set `YT_DLP_COOKIES`.
- **Long audio** is split into chunks, and timestamps are re-based across them: 10-minute chunks to stay under Whisper's 25 MB upload limit, or 14-minute chunks for Gemini's length limit.
- **Video descriptions** go to the translation provider with the transcript (only the first 1,000 characters) and are never stored. The title, uploader and duration are kept with the job, as before.
- **Short subtitle cues** stay on screen for at least 0.8 seconds, unless the next cue starts sooner.
- **SSRF protection:** only public `http(s)` URLs are accepted, and hosts that resolve to private or loopback addresses are rejected.
- Respect each platform's terms of service and copyright when downloading content.
