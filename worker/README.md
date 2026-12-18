# Telegram Comments Relay Setup (Free Cloudflare Worker)

Because GitHub Pages hosts static HTML/JS, putting a Telegram Bot Token directly in frontend JavaScript would expose your token publicly.  
This lightweight **Cloudflare Worker** (`telegram-comments-worker.js`) sits safely in the middle (free tier: 100,000 requests/day):

- **Website → Telegram:** Student submits a comment on any guide → Worker sends it to your Telegram chat with **✅ Approve** / **🗑️ Reject** buttons (or auto-publishes if `AUTO_PUBLISH=true`).
- **Telegram → Website:** You can also post an answer directly from Telegram using:
  ```text
  /post engineering-grade-prompting | Quick update: check step 4 before writing your refusal rule!
  ```
- **Website Fetch:** Each guide page calls `GET /comments?slug=<guide-slug>` so comments load dynamically per resource.
- **Traffic & Flipkart Conversion Funnel:** Every live page view (`?src=bio`, `?src=dm`, `?src=story`, or referrer) and outbound Flipkart / Follow-IG click is logged to `COMMENTS_KV` via `POST /track`. Message **`/stats`** to your Telegram bot anytime for Today's + All-Time Views, Flipkart Click-Through Rate (`CTR %`), and top clicked products.

## 5-Minute Setup

1. **Create a Telegram Bot:** Message `@BotFather` on Telegram → `/newbot` → copy the **Bot Token**.
2. **Get your Telegram Chat ID:** Message `@userinfobot` (or send a message to your bot and check `getUpdates`) to get your numeric `chat_id`.
3. **Create a Cloudflare Worker + KV:**
   - In Cloudflare Dashboard → **Workers & Pages** → Create Worker → paste `worker/telegram-comments-worker.js`.
   - Create a **KV Namespace** named `COMMENTS_KV` and bind it in **Worker Settings → Bindings** as `COMMENTS_KV`.
   - In **Worker Settings → Variables and Secrets**, add:
     - `TELEGRAM_BOT_TOKEN` (Secret)
     - `TELEGRAM_CHAT_ID` (Secret)
     - `TELEGRAM_WEBHOOK_SECRET` (Secret — any random string)
     - `ALLOWED_ORIGIN` = `https://afterhournotes-resources.github.io`
     - `AUTO_PUBLISH` = `false` (recommended, so you get Approve/Reject buttons in Telegram)
4. **Register the Telegram Webhook** (run once in browser/curl):
   ```text
   https://api.telegram.org/bot<YOUR_BOT_TOKEN>/setWebhook?url=https://<YOUR_WORKER_URL>/telegram-webhook&secret_token=<YOUR_WEBHOOK_SECRET>
   ```
5. **Connect to GitHub Pages:**
   - In your GitHub repo **Settings → Secrets and variables → Actions → Variables**, add:
     - `PUBLIC_COMMENTS_API_URL` = `https://<YOUR_WORKER_URL>`
   - Update `.github/workflows/deploy.yml` `npm run build` step to pass `PUBLIC_COMMENTS_API_URL: ${{ vars.PUBLIC_COMMENTS_API_URL }}` (already wired below once you add the variable).
