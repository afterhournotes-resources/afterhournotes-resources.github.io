/**
 * Cloudflare Worker: Telegram Two-Way Comments Relay for @after_hour.notes
 *
 * Required Secrets / Env Vars in Cloudflare Worker:
 * - TELEGRAM_BOT_TOKEN : Bot token from @BotFather (secret)
 * - TELEGRAM_CHAT_ID   : Your Telegram user/group/channel chat ID (secret)
 * - TELEGRAM_WEBHOOK_SECRET : Random secret string to verify Telegram webhook calls (secret)
 * - ALLOWED_ORIGIN     : e.g. "https://afterhournotes-resources.github.io" (var)
 * - AUTO_PUBLISH       : "true" to publish immediately + notify Telegram, or "false" for Approve/Reject buttons (var)
 *
 * Required KV Namespace Binding:
 * - COMMENTS_KV
 */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const allowedOrigin = env.ALLOWED_ORIGIN || '*';

    const corsHeaders = {
      'Access-Control-Allow-Origin': allowedOrigin === '*' ? '*' : origin === allowedOrigin ? allowedOrigin : allowedOrigin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // 1. Fetch comments for a resource slug
    if (request.method === 'GET' && url.pathname === '/comments') {
      const slug = sanitizeSlug(url.searchParams.get('slug') || '');
      if (!slug) {
        return json({ error: 'Missing slug' }, 400, corsHeaders);
      }
      const comments = (await env.COMMENTS_KV.get(`published:${slug}`, 'json')) || [];
      return json({ slug, comments }, 200, corsHeaders);
    }

    // 2. Submit a new comment from the website -> forwards to Telegram
    if (request.method === 'POST' && url.pathname === '/comments') {
      let payload;
      try {
        payload = await request.json();
      } catch {
        return json({ error: 'Invalid JSON body' }, 400, corsHeaders);
      }

      const slug = sanitizeSlug(payload.slug || '');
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

      // Store pending for 30 days & send Approve/Reject inline buttons to Pawan on Telegram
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

    // 3. Telegram Webhook: handles Approve/Reject clicks AND direct Telegram replies/commands
    if (request.method === 'POST' && url.pathname === '/telegram-webhook') {
      const secretHeader = request.headers.get('X-Telegram-Bot-Api-Secret-Token');
      if (env.TELEGRAM_WEBHOOK_SECRET && secretHeader !== env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response('Unauthorized', { status: 401 });
      }

      const update = await request.json().catch(() => null);
      if (!update) return new Response('OK', { status: 200 });

      // Handle inline button click (Approve / Reject)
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

      // Handle direct message from Pawan in Telegram: `/post <slug> | <comment text>`
      const msg = update.message || update.channel_post;
      if (msg && String(msg.chat?.id) === String(env.TELEGRAM_CHAT_ID) && typeof msg.text === 'string') {
        const match = msg.text.match(/^\/post\s+([a-z0-9-]+)\s*\|\s*(.+)$/is);
        if (match) {
          const slug = sanitizeSlug(match[1]);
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

function sanitizeSlug(raw) {
  return String(raw).toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 80);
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
