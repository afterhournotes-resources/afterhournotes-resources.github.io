/**
 * Cloudflare Worker: Telegram Comments + Funnel Analytics Relay for @after_hour.notes
 *
 * Required Secrets / Env Vars in Cloudflare Worker:
 * - TELEGRAM_BOT_TOKEN      : Bot token from @BotFather (secret)
 * - TELEGRAM_CHAT_ID        : Your Telegram numeric chat ID (secret)
 * - TELEGRAM_WEBHOOK_SECRET : Secret string to verify Telegram webhook & /stats JSON calls (secret)
 * - ALLOWED_ORIGIN          : e.g. "https://afterhournotes-resources.github.io" (var)
 * - AUTO_PUBLISH            : "true" or "false" (var)
 *
 * Required KV Namespace Binding:
 * - COMMENTS_KV
 */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const allowedOrigin = env.ALLOWED_ORIGIN || '*';

    const corsHeaders = {
      'Access-Control-Allow-Origin':
        allowedOrigin === '*' ? '*' : origin === allowedOrigin ? allowedOrigin : allowedOrigin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // 1. Fetch approved comments for a resource slug
    if (request.method === 'GET' && url.pathname === '/comments') {
      const slug = sanitizeKey(url.searchParams.get('slug') || '');
      if (!slug) {
        return json({ error: 'Missing slug' }, 400, corsHeaders);
      }
      const comments = (await env.COMMENTS_KV.get(`published:${slug}`, 'json')) || [];
      return json({ slug, comments }, 200, corsHeaders);
    }

    // 2. Track page views & Flipkart / IG clicks (non-blocking)
    if (request.method === 'POST' && url.pathname === '/track') {
      let payload;
      try {
        payload = await request.json();
      } catch {
        return new Response(null, { status: 400, headers: corsHeaders });
      }

      const type = String(payload.type || '');
      if (!['view', 'flipkart_click', 'ig_click'].includes(type)) {
        return new Response(null, { status: 400, headers: corsHeaders });
      }

      const event = {
        type,
        page: sanitizePath(payload.page || '/'),
        src: sanitizeKey(payload.src || 'direct') || 'direct',
        product: sanitizeKey(payload.product || ''),
      };

      ctx.waitUntil(recordEvent(env.COMMENTS_KV, event));
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // 3. Protected JSON stats endpoint
    if (request.method === 'GET' && url.pathname === '/stats') {
      const secret = url.searchParams.get('secret') || '';
      if (!env.TELEGRAM_WEBHOOK_SECRET || secret !== env.TELEGRAM_WEBHOOK_SECRET) {
        return json({ error: 'Unauthorized' }, 401, corsHeaders);
      }
      const todayKey = getIstDateKey();
      const [today, total] = await Promise.all([
        env.COMMENTS_KV.get(`stats:day:${todayKey}`, 'json'),
        env.COMMENTS_KV.get('stats:total', 'json'),
      ]);
      return json({ date_ist: todayKey, today: today || emptyStats(), total: total || emptyStats() }, 200, corsHeaders);
    }

    // 4. Submit a new comment -> forwards to Telegram
    if (request.method === 'POST' && url.pathname === '/comments') {
      let payload;
      try {
        payload = await request.json();
      } catch {
        return json({ error: 'Invalid JSON body' }, 400, corsHeaders);
      }

      const slug = sanitizeKey(payload.slug || '');
      const title = String(payload.title || slug).slice(0, 120);
      const author = String(payload.author || '').trim().slice(0, 50);
      const body = String(payload.body || '').trim().slice(0, 600);

      if (!slug || !author || !body) {
        return json({ error: 'slug, author, and body are required' }, 400, corsHeaders);
      }

      const id = crypto.randomUUID().slice(0, 8);
      const comment = {
        id,
        slug,
        author,
        body,
        createdAt: new Date().toISOString(),
        source: 'web',
      };

      const autoPublish = String(env.AUTO_PUBLISH || 'false').toLowerCase() === 'true';

      if (autoPublish) {
        await appendPublishedComment(env.COMMENTS_KV, slug, comment);
        await sendTelegramMessage(env, formatCommentMessage(comment, title, true));
        return json({ ok: true, status: 'published', comment }, 201, corsHeaders);
      }

      await env.COMMENTS_KV.put(`pending:${id}`, JSON.stringify(comment), {
        expirationTtl: 60 * 60 * 24 * 30,
      });

      await sendTelegramMessage(env, formatCommentMessage(comment, title, false), {
        inline_keyboard: [
          [
            { text: '✅ Approve & Publish', callback_data: `approve:${id}` },
            { text: '🗑️ Reject', callback_data: `reject:${id}` },
          ],
        ],
      });

      return json({ ok: true, status: 'pending' }, 202, corsHeaders);
    }

    // 5. Telegram Webhook: Approve/Reject + /post + /stats
    if (request.method === 'POST' && url.pathname === '/telegram-webhook') {
      const secretHeader = request.headers.get('X-Telegram-Bot-Api-Secret-Token');
      if (env.TELEGRAM_WEBHOOK_SECRET && secretHeader !== env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response('Unauthorized', { status: 401 });
      }

      const update = await request.json().catch(() => null);
      if (!update) return new Response('OK', { status: 200 });

      if (update.callback_query) {
        const cq = update.callback_query;
        const fromChatId = String(cq.message?.chat?.id || '');
        if (fromChatId !== String(env.TELEGRAM_CHAT_ID)) {
          return new Response('Forbidden', { status: 403 });
        }

        const [action, id] = String(cq.data || '').split(':');
        const pending = await env.COMMENTS_KV.get(`pending:${id}`, 'json');

        if (!pending) {
          await answerCallback(env, cq.id, 'Already handled or expired.');
          return new Response('OK', { status: 200 });
        }

        if (action === 'approve') {
          await appendPublishedComment(env.COMMENTS_KV, pending.slug, pending);
          await env.COMMENTS_KV.delete(`pending:${id}`);
          await editTelegramReplyMarkup(env, cq.message.chat.id, cq.message.message_id, '✅ Published to website');
          await answerCallback(env, cq.id, 'Published!');
        } else if (action === 'reject') {
          await env.COMMENTS_KV.delete(`pending:${id}`);
          await editTelegramReplyMarkup(env, cq.message.chat.id, cq.message.message_id, '🗑️ Rejected');
          await answerCallback(env, cq.id, 'Rejected.');
        }

        return new Response('OK', { status: 200 });
      }

      const msg = update.message || update.channel_post;
      if (msg && String(msg.chat?.id) === String(env.TELEGRAM_CHAT_ID) && typeof msg.text === 'string') {
        const text = msg.text.trim();

        // /stats command -> replies with Today + Total Views, CTR & Flipkart product clicks
        if (/^\/stats\b/i.test(text)) {
          const todayKey = getIstDateKey();
          const [today, total] = await Promise.all([
            env.COMMENTS_KV.get(`stats:day:${todayKey}`, 'json'),
            env.COMMENTS_KV.get('stats:total', 'json'),
          ]);
          await sendTelegramMessage(env, formatStatsReport(todayKey, today || emptyStats(), total || emptyStats()));
          return new Response('OK', { status: 200 });
        }

        // /post <slug> | <comment text>
        const match = text.match(/^\/post\s+([a-z0-9-]+)\s*\|\s*(.+)$/is);
        if (match) {
          const slug = sanitizeKey(match[1]);
          const body = match[2].trim().slice(0, 600);
          if (slug && body) {
            await appendPublishedComment(env.COMMENTS_KV, slug, {
              id: crypto.randomUUID().slice(0, 8),
              slug,
              author: '@after_hour.notes (Pawan)',
              body,
              createdAt: new Date().toISOString(),
              source: 'telegram',
            });
            await sendTelegramMessage(env, `✅ Posted directly to /guides/${slug}`);
          }
        }
      }

      return new Response('OK', { status: 200 });
    }

    return json({ error: 'Not found' }, 404, corsHeaders);
  },
};

function sanitizeKey(raw) {
  return String(raw).toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 80);
}

function sanitizePath(raw) {
  const cleaned = String(raw).split('?')[0].split('#')[0].slice(0, 120);
  return cleaned.startsWith('/') ? cleaned : '/';
}

function getIstDateKey() {
  const nowIst = new Date(Date.now() + 330 * 60 * 1000);
  return nowIst.toISOString().slice(0, 10);
}

function emptyStats() {
  return {
    views: 0,
    flipkart_clicks: 0,
    ig_clicks: 0,
    by_page: {},
    by_src: {},
    by_product: {},
  };
}

function applyEventToBucket(bucket, event) {
  const next = bucket ? { ...emptyStats(), ...bucket } : emptyStats();
  next.by_page = { ...(next.by_page || {}) };
  next.by_src = { ...(next.by_src || {}) };
  next.by_product = { ...(next.by_product || {}) };

  if (event.type === 'view') {
    next.views += 1;
    next.by_page[event.page] = (next.by_page[event.page] || 0) + 1;
    next.by_src[event.src] = (next.by_src[event.src] || 0) + 1;
  } else if (event.type === 'flipkart_click') {
    next.flipkart_clicks += 1;
    const prod = event.product || 'unknown';
    next.by_product[prod] = (next.by_product[prod] || 0) + 1;
  } else if (event.type === 'ig_click') {
    next.ig_clicks += 1;
  }

  return next;
}

async function recordEvent(kv, event) {
  const dayKey = `stats:day:${getIstDateKey()}`;
  const [dayRaw, totalRaw] = await Promise.all([kv.get(dayKey, 'json'), kv.get('stats:total', 'json')]);

  const nextDay = applyEventToBucket(dayRaw, event);
  const nextTotal = applyEventToBucket(totalRaw, event);

  await Promise.all([
    kv.put(dayKey, JSON.stringify(nextDay), { expirationTtl: 60 * 60 * 24 * 90 }),
    kv.put('stats:total', JSON.stringify(nextTotal)),
  ]);
}

function formatTopMap(mapObj, limit = 5) {
  const entries = Object.entries(mapObj || {}).sort((a, b) => b[1] - a[1]).slice(0, limit);
  if (!entries.length) return '  (none yet)';
  return entries.map(([k, v]) => `  • ${k}: ${v}`).join('\n');
}

function formatPct(num, den) {
  if (!den) return '0.0%';
  return `${((num / den) * 100).toFixed(1)}%`;
}

function formatStatsReport(dateIst, today, total) {
  return [
    `📊 @after_hour.notes Funnel Report`,
    ``,
    `📅 Today (${dateIst} IST):`,
    `• Views: ${today.views}`,
    `• Flipkart Clicks: ${today.flipkart_clicks} (${formatPct(today.flipkart_clicks, today.views)} CTR)`,
    `• Follow IG Clicks: ${today.ig_clicks}`,
    `Sources today:`,
    formatTopMap(today.by_src, 5),
    `Products clicked today:`,
    formatTopMap(today.by_product, 6),
    ``,
    `📈 All-Time Totals:`,
    `• Views: ${total.views}`,
    `• Flipkart Clicks: ${total.flipkart_clicks} (${formatPct(total.flipkart_clicks, total.views)} CTR)`,
    `• Follow IG Clicks: ${total.ig_clicks}`,
    `Top pages:`,
    formatTopMap(total.by_page, 5),
    `Top Flipkart products:`,
    formatTopMap(total.by_product, 6),
  ].join('\n');
}

async function appendPublishedComment(kv, slug, comment) {
  const key = `published:${slug}`;
  const existing = (await kv.get(key, 'json')) || [];
  const next = [comment, ...existing].slice(0, 100);
  await kv.put(key, JSON.stringify(next));
}

function formatCommentMessage(comment, title, autoPublished) {
  const statusLine = autoPublished ? '🟢 Auto-published to site' : '🟡 Waiting for your approval';
  return [
    `💬 New Comment on @after_hour.notes`,
    `Guide: ${title} (/guides/${comment.slug})`,
    `From: ${comment.author}`,
    ``,
    comment.body,
    ``,
    statusLine,
  ].join('\n');
}

async function sendTelegramMessage(env, text, replyMarkup) {
  const body = {
    chat_id: env.TELEGRAM_CHAT_ID,
    text,
  };
  if (replyMarkup) body.reply_markup = replyMarkup;

  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function answerCallback(env, callbackQueryId, text) {
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/answerCallbackQuery`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ callback_query_id: callbackQueryId, text }),
  });
}

async function editTelegramReplyMarkup(env, chatId, messageId, statusText) {
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/editMessageReplyMarkup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: [[{ text: statusText, callback_data: 'noop' }]] },
    }),
  });
}

function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...headers,
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}
