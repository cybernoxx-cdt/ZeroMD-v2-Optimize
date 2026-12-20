import { Button, Carousel } from '@dnuzi/baileys';
import { prepareButtonImage } from '../lib/dnuz-compat.js';
import { sendReply, sendButton } from '../lib/reply.js';
import { sendNativeMenuIntro, getMenuImage } from '../lib/menu-media.js';

const MENU_TTL_MS = 10 * 60 * 1000;
const MENU_MAX_RECORDS = 200;
// Last main-menu record per chat: { keys: ['all', ...categoryKeysInOrder], sentAt }.
// A bare number is claimed ONLY when a fresh record exists for this chat.
const lastMenuByChat = new Map();

function pruneExpiredMenus(now = Date.now()) {
  for (const [chat, record] of lastMenuByChat) {
    if (now - record.sentAt > MENU_TTL_MS) lastMenuByChat.delete(chat);
  }
}

function storeMenuRecord(jid, keys) {
  const now = Date.now();
  pruneExpiredMenus(now);
  while (lastMenuByChat.size >= MENU_MAX_RECORDS) {
    lastMenuByChat.delete(lastMenuByChat.keys().next().value);
  }
  lastMenuByChat.set(jid, { keys, sentAt: now });
}

const ORDER = ['call', 'ai', 'download', 'fun', 'general', 'group', 'media', 'owner', 'search', 'status', 'tools', 'adult18'];
const LABELS = {
  call: '📞 Call Control',
  ai: '🤖 AI & Chat',
  download: '🎬 Movies & Downloads',
  fun: '🎭 Fun & Stickers',
  general: '📌 General',
  group: '👥 Group Management',
  media: '🎧 Media & Audio',
  owner: '👑 Owner Controls',
  search: '🔎 Search',
  status: '📢 Status',
  tools: '🛠️ Tools',
  'adult18': '🔞 ADULT 18+'
};
const ALIASES = {
  chatbot: 'ai', movie: 'download', movies: 'download', downloader: 'download',
  groups: 'group', admin: 'group', moderation: 'group',
  settings: 'owner', audio: 'media', sticker: 'fun', tool: 'tools',
  utility: 'tools', utilities: 'tools', voip: 'call', main: 'general', info: 'general'
};
const HIDDEN = new Set(['menu', 'allcmds', 'hentai', 'porn', 'adult', 'nsfw', 'richtest']);

function categoryOf(plugin) {
  const raw = String(plugin.category || 'general').toLowerCase().trim();
  if (LABELS[raw]) return raw;
  if (ALIASES[raw]) return ALIASES[raw];
  const name = String(plugin.name || '').toLowerCase();
  if (/call|vcall|acall/.test(name)) return 'call';
  if (/gemini|deepseek|\bai\b/.test(name)) return 'ai';
  if (/movie|cinesubz|sinhalasub|modapk|video|yt/.test(name)) return 'download';
  if (/group|kick|hidetag|antilink/.test(name)) return 'group';
  if (/owner|restart|offline|settings|sudo/.test(name)) return 'owner';
  if (/search|pinterest|npm/.test(name)) return 'search';
  if (/sticker|saudio|sa2/.test(name)) return 'fun';
  if (/convert|audio|voice|media|tourl|link|tts|sinhala/.test(name)) return 'media';
  return 'general';
}
const clean = value => String(value || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
const safeName = value => clean(value).slice(0, 60) || 'there';

// Greeting name (batch 14): m.pushName is the sender's OWN WhatsApp
// profile name — it can differ from the name the owner saved in their
// address book ("Vihaga Dhilhan" vs the contact "Dila Mc Dhilshan").
// The bot's synced contact store (sock.contacts, a Map keyed by JID,
// fed by contacts.upsert / messaging-history.set) carries the saved
// contact `name` when WhatsApp synced it — prefer that, then the push
// name, then the verified business name, then no name at all. Every
// candidate is an identity of THIS message's sender (participant / PN
// alternates / chat JID), so a wrong person's name can never leak in.
export function resolveDisplayName(sock, m, jid) {
    const candidates = [
        m?.key?.participant,
        m?.key?.participantAlt,
        m?.participant,
        m?.participantPn,
        m?.senderPn,
        m?.key?.remoteJidAlt,
        jid,
    ].filter(v => typeof v === 'string' && v);
    const contacts = sock?.contacts;
    if (contacts?.get) {
        for (const id of candidates) {
            const name = contacts.get(id)?.name;
            if (typeof name === 'string' && name.trim()) return safeName(name);
        }
    }
    return safeName(m?.pushName || m?.verifiedBizName);
}

// Same visibility filter as run(): hidden plugins and adult categories never
// appear in the menu (or in a numeric-reply submenu).
function visiblePlugins(plugins) {
  return (plugins || []).filter(plugin =>
    plugin?.name &&
    !plugin.hidden &&
    !HIDDEN.has(String(plugin.name).toLowerCase()) &&
    !['adult', 'nsfw', 'hentai', 'porn'].includes(String(plugin.category || '').toLowerCase())
  );
}

function orderedCategoryKeys(groups) {
  return [...groups.entries()]
    .filter(([key, list]) => list.length || key === 'call')
    .sort(([a], [b]) => ORDER.indexOf(a) - ORDER.indexOf(b))
    .map(([key]) => key);
}

function makeGroups(plugins) {
  const groups = new Map();
  for (const plugin of plugins) {
    const category = categoryOf(plugin);
    if (!groups.has(category)) groups.set(category, []);
    groups.get(category).push(plugin);
  }
  if (!groups.has('call')) groups.set('call', []);
  for (const list of groups.values()) {
    list.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }
  return groups;
}

function categoryRows(groups, prefix) {
  const rows = [{
    title: '📚 All Commands',
    description: 'View every command with its details',
    rowId: prefix + 'menu all'
  }];
  rows.push(...orderedCategoryKeys(groups).map(key => {
    const list = groups.get(key) || [];
    return {
      title: LABELS[key] || key,
      description: key === 'call' ? 'Call settings and controls' : String(list.length) + ' commands',
      rowId: prefix + 'menu ' + key
    };
  }));
  // Number the titles (rowId unchanged). The text fallback in
  // lib/menu-media.js sendNativeMenuIntro builds its lines from row.title,
  // so the numbers flow through to the fallback automatically.
  return rows.map((row, i) => ({ ...row, title: (i + 1) + '. ' + row.title }));
}

function buildAllCommands(plugins, prefix, botName) {
  const lines = [
    '╭━━〔 📚 ALL COMMANDS 〕━━╮',
    '',
    'Every available command with its details:',
    ''
  ];
  for (const plugin of plugins) {
    const name = clean(plugin.name);
    const details = clean(plugin.desc || plugin.description || 'No description available.');
    lines.push('▫️ ' + details);
    lines.push('   `' + prefix + name + '`');
    lines.push('');
  }
  lines.push('╰━━〔 ' + clean(botName || 'Zero MD') + ' 〕━━╯');
  return lines.join('\n');
}

function buildSubmenu(key, groups, prefix, botName) {
  const commands = groups.get(key) || [];
  const lines = [
    '╭━━〔 ' + (LABELS[key] || key) + ' 〕━━╮',
    ''
  ];
  if (key === 'call') {
    lines.push('▫️ `' + prefix + 'call`');
    lines.push('▫️ `' + prefix + 'call on`');
    lines.push('▫️ `' + prefix + 'call off`');
  }
  for (const plugin of commands) lines.push('▫️ `' + prefix + clean(plugin.name) + '`');
  if (commands.length === 0 && key !== 'call') lines.push('No commands in this category yet.');
  lines.push('', '╰━━〔 ' + clean(botName || 'Zero MD') + ' 〕━━╯');
  return lines.join('\n');
}

// One-line command list for a carousel card caption (inline call commands
// are not plugins, so the 'call' card lists them explicitly).
function categoryCaption(key, groups, prefix) {
  const names = (groups.get(key) || []).map(plugin => '`' + prefix + clean(plugin.name) + '`');
  if (key === 'call') {
    names.unshift('`' + prefix + 'vcall`', '`' + prefix + 'acall`', '`' + prefix + 'gcall`', '`' + prefix + 'call`', '`' + prefix + 'call-menu`', '`' + prefix + 'c-ping`');
  }
  const text = names.join(' ');
  return text.length > 220 ? text.slice(0, 217) + '…' : (text || 'No commands yet.');
}

// `.menu all` as a Dnuz Carousel (one card per category, image + Open
// button). Falls back to the plain text list whenever the carousel
// cannot be built or sent — the text list is the proven path and must
// never be lost to a richer card.
// Library notes (verified against @dnuzi/baileys src/foundation/builders.js):
// - Carousel has no .setBody() — caption goes via .setCaption().
// - Cards are built with the Button builder (.toCard()) and added with
//   .card() (there is no addCard()).
// - A card's header must carry media: send() uploads c.image/c.video
//   when the header has none, so every card carries the menu image
//   (Button.setImage(url, imageMessage) — the Buffer is uploaded once
//   here via prepareButtonImage and the uploaded header is reused).
// - Button.setTitle() is the card header title; setBody() is the card text.
async function sendAllCommandsCarousel({ sock, jid, m, prefix, config }, groups) {
  const keys = orderedCategoryKeys(groups).filter(key => key !== 'all');
  if (keys.length < 2 || keys.length > 10) return false;
  const image = await getMenuImage();
  const headerImage = await prepareButtonImage(sock, image);
  const carousel = new Carousel(sock)
    .setCaption('📚 *All Commands* — pick a category to open it.')
    .setFooter('▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱');
  for (const key of keys) {
    const card = new Button(sock)
      .setTitle(LABELS[key] || key)
      .setBody(categoryCaption(key, groups, prefix))
      .setImage(headerImage.url, headerImage)
      .reply('▶ Open', prefix + 'menu ' + key)
      .toCard();
    carousel.card(card);
  }
  await sendButton(carousel, jid, m);
  return true;
}

export default {
  name: 'menu',
  aliases: ['help', 'commands'],
  desc: 'Open the native categorized Zero MD menu',
  category: 'general',
  ownerOnly: false,
  reactEmojis: ['📋', '✨', '🌟'],

  async run({ config, prefix, state, sock, jid, m, args = [], reply }) {
    const plugins = visiblePlugins(state.plugins);
    const groups = makeGroups(plugins);
    const selected = String(args[0] || '').toLowerCase();
    const category = ALIASES[selected] || selected;

    if (selected) {
      if (selected === 'all' || selected === 'allcmd' || selected === 'allcmds') {
        // Richer first: a category carousel (Dnuz Carousel builder).
        // Any failure — too few categories, image or send error — falls
        // back to the plain text list below, which is the proven path.
        try {
          if (await sendAllCommandsCarousel({ sock, jid, m, prefix, config }, groups)) return;
        } catch (error) {
          console.log('[MENU] All-commands carousel failed, using text list:', error?.message || error);
        }
        return sendReply(sock, jid, {
          text: buildAllCommands(plugins, prefix, config.botName),
          footer: '▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱'
        }, m);
      }
      if (!LABELS[category] || !groups.has(category)) {
        return reply('❌ Invalid category. Type ' + prefix + 'menu to open categories.');
      }
      return sendReply(sock, jid, {
        text: buildSubmenu(category, groups, prefix, config.botName),
        footer: '▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱'
      }, m);
    }

    const rows = categoryRows(groups, prefix);
    const sections = [];
    for (let i = 0; i < rows.length; i += 10) {
      sections.push({ title: i === 0 ? 'COMMAND CATEGORIES' : 'MORE CATEGORIES', rows: rows.slice(i, i + 10) });
    }

    const displayName = resolveDisplayName(sock, m, jid);
    const caption = [
      '👋 Hello ' + displayName + '!',
      '',
      '✨ *' + clean(config.botName || 'Zero MD') + ' — Command Center*',
      'Select a category from the native menu below.',
      'Reply with a number (1–' + rows.length + ') to open a category.',
      '',
      '✨ Menu Category Are Loaded Successfully ✨',
    ].join('\n');

    // Record the menu BEFORE sending, so the text fallback path (which still
    // lists the numbered rows) also leaves a claimable record. Submenu
    // sends (.menu <category>) never overwrite this record.
    storeMenuRecord(jid, ['all', ...orderedCategoryKeys(groups)]);

    await sendNativeMenuIntro(sock, jid, m, caption, sections, prefix);
  },

  // Plain-text router: a bare number typed after .menu opens that category.
  // Only claims the message when a fresh menu record exists for this chat.
  async onMessage({ sock, m, jid, config, prefix, reply, text, state }) {
    if (!/^\d{1,2}$/.test(String(text || '').trim())) return false;
    const record = lastMenuByChat.get(jid);
    if (!record || Date.now() - record.sentAt > MENU_TTL_MS) {
      if (record) lastMenuByChat.delete(jid);
      return false;
    }
    const keys = record.keys;
    const n = Number(String(text).trim());
    if (n < 1 || n > keys.length) {
      await reply('❌ Reply with a number from the menu above (1–' + keys.length + ').');
      return true;
    }
    const plugins = visiblePlugins(state?.plugins);
    const groups = makeGroups(plugins);
    const key = keys[n - 1];
    if (key === 'all') {
      try {
        if (await sendAllCommandsCarousel({ sock, jid, m, prefix, config }, groups)) return true;
      } catch (error) {
        console.log('[MENU] All-commands carousel failed, using text list:', error?.message || error);
      }
    }
    const body = key === 'all'
      ? buildAllCommands(plugins, prefix, config.botName)
      : buildSubmenu(key, groups, prefix, config.botName);
    await sendReply(sock, jid, {
      text: body,
      footer: '▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱'
    }, m);
    return true;
  }
};
