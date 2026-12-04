/* Turns a deal into a Telegram post and works out what has to change in the channel.
   Pure functions only: the CI sync (sync.mjs), the admin panel preview and the tests
   all use this file, so a post looks the same everywhere it is shown. */
import { popularity } from '../lib/deals.mjs';

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: false,
  chatId: '',
  postSince: '',
  withPhoto: true,
  silent: false,
  editOnChange: true,
  onRemove: 'mark',
  skipTelegramSourced: true,
  popularOnly: true,
  maxPerRun: 10,
  postEveryMinutes: 0,
  buttonText: 'Buy on Amazon',
  /* Amazon Associates tracking ID for channel posts, so Telegram clicks show apart from the site's */
  trackingTag: '',
  footer: 'More checked deals: https://dibyajyotikabi.com/deals/',
});

export const ON_REMOVE = ['mark', 'delete', 'keep'];
export const TRACKING_TAG_RE = /^[a-z0-9][a-z0-9-]{0,38}-\d{2}$/i;
const AMAZON_HOST_RE = /(^|\.)amazon\.in$/i;
const CAPTION_LIMIT = 1024;
const TEXT_LIMIT = 4096;
const TRIM_STEP = 40;
/* GitHub starts scheduled runs a few minutes late, so a slot opens a little early */
const SLOT_SLACK_MIN = 5;
const MINUTE_MS = 60e3;
const ENDED_PREFIX = '❌ <b>Deal ended</b>\n\n';

const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const rupees = (n) => '₹' + Number(n).toLocaleString('en-IN');

const EMOJI = [
  [/phone|mobile|smartphone/i, '📱'], [/audio|earbud|headphone|speaker|sound/i, '🎧'],
  [/monitor|gaming/i, '🖥️'], [/laptop|computer|tablet/i, '💻'], [/watch|wearable|fitness/i, '⌚'],
  [/power|charg|cable|battery/i, '🔋'], [/tv|television/i, '📺'], [/camera/i, '📷'],
  [/kitchen|home|appliance/i, '🏠'], [/beauty|grooming|personal/i, '🪒'],
];
const emojiFor = (category) => (EMOJI.find(([re]) => re.test(category || '')) || [null, '🛍️'])[1];

export const mergeSettings = (saved) => ({ ...DEFAULT_SETTINGS, ...(saved || {}) });

/* Bigger than the site's 400px card image, small enough to load fast in the app */
const photoUrl = (url) => (url ? String(url).replace(/\._[A-Z]{2}\d+_\./, '._SL1000_.') : null);

const lowest = (d) => (Number(d.best) > 0 && Number(d.best) < Number(d.price) ? Number(d.best) : 0);
const offPct = (mrp, price) => (mrp > price ? Math.round(((mrp - price) / mrp) * 100) : 0);

/* The first line people see in the channel and in notifications: the lowest price */
const hookLine = (d) => {
  const best = lowest(d), pct = offPct(Number(d.mrp), best);
  const prime = d.nonPrime && Number(d.nonPrime.best) > best ? ' with Prime' : '';
  return best ? `🔥 <b>${rupees(best)}</b> lowest price${prime}${pct ? ` · ${pct}% off` : ''}` : null;
};

const OFFER_LINE = {
  coupon: (o) => `🎟️ Coupon: ${rupees(o.save)} off`,
  bank: (o) => `💳 ${esc(o.card.charAt(0).toUpperCase() + o.card.slice(1))}: ${rupees(o.save)} off`,
  cashback: (o) => `💳 ${esc(o.card)}: ${rupees(o.save)} cashback`,
};

/* The price for buyers without Prime: the same coupon, and the card that gets them there */
const nonPrimeLine = (np, best, hasCoupon) => {
  if (!np || !(Number(np.best) > best)) return [];
  const card = OFFER_LINE[np.type] && Number(np.save) > 0 ? `${esc(np.card)} (${rupees(np.save)} ${np.type === 'bank' ? 'off' : 'cashback'})` : '';
  const how = [hasCoupon ? 'coupon' : '', card].filter(Boolean).join(' + ');
  return [`👤 Without Prime <b>${rupees(np.best)}</b>${how ? ` with ${how}` : ''}`];
};

/* How to get the lowest price, step by step, after the Amazon price */
const priceBlock = (d) => {
  const mrp = Number(d.mrp), price = Number(d.price), best = lowest(d);
  const strike = mrp > price ? ` <s>${rupees(mrp)}</s>` : '';
  if (!best) return `<blockquote>💰 <b>${rupees(price)}</b>${strike}${strike ? ` · ${offPct(mrp, price)}% off` : ''}</blockquote>`;
  const offers = (Array.isArray(d.offers) ? d.offers : []).filter((o) => OFFER_LINE[o?.type] && Number(o.save) > 0);
  const others = nonPrimeLine(d.nonPrime, best, offers.some((o) => o.type === 'coupon'));
  const steps = offers.length
    ? [...offers.map((o) => OFFER_LINE[o.type](o)), `✅ Effective price <b>${rupees(best)}</b>${others.length ? ' with Prime' : ''}`, ...others]
    : [`✅ <b>${rupees(best)}</b> with ${esc(d.bestVia || 'bank and coupon offers')}`];
  return `<blockquote>${[`💰 ${rupees(price)} on Amazon${strike}`, ...steps].join('\n')}</blockquote>`;
};

/* A deal's own Telegram text (set in the admin panel) replaces the bullet notes */
const bodyLines = (d, notes) => {
  if (d.telegramText) return ['', esc(d.telegramText)];
  return [
    ...(notes.length ? ['', ...notes.map((n) => `• ${esc(n)}`)] : []),
    ...(d.rating && !notes.some((n) => /rated/i.test(n)) ? ['', `⭐ ${Number(d.rating)} on Amazon`] : []),
  ];
};

const assemble = (d, notes, footer) => [
  ...(hookLine(d) ? [hookLine(d)] : []),
  `${emojiFor(d.category)} <b>${esc(d.fullName && d.fullName.length <= 90 ? d.fullName : d.name)}</b>`,
  '',
  priceBlock(d),
  ...bodyLines(d, notes),
  ...(footer ? ['', esc(footer)] : []),
].join('\n');

/* The post body, trimmed note by note until it fits Telegram's caption or text limit
   (with room left for the "Deal ended" line that may be added later). */
export const postText = (deal, settings) => {
  const s = mergeSettings(settings);
  const limit = (s.withPhoto && deal.image ? CAPTION_LIMIT : TEXT_LIMIT) - ENDED_PREFIX.length;
  let notes = (Array.isArray(deal.notes) ? deal.notes : []).map(String).filter(Boolean).slice(0, 4);
  let text = assemble(deal, notes, s.footer);
  while (text.length > limit && notes.length) {
    notes = notes.slice(0, -1);
    text = assemble(deal, notes, s.footer);
  }
  /* only a very long custom text gets here; shorten the raw text, so tags and escapes stay whole */
  let custom = String(deal.telegramText || '');
  while (text.length > limit && custom) {
    custom = custom.slice(0, -TRIM_STEP).trimEnd();
    text = assemble({ ...deal, telegramText: custom ? `${custom}...` : '' }, [], s.footer);
  }
  return text;
};

/* Puts the channel's own tracking ID on Amazon links; any other link is left as it is */
export const withTrackingTag = (link, tag) => {
  if (!TRACKING_TAG_RE.test(String(tag || ''))) return link;
  try {
    const url = new URL(link);
    if (!AMAZON_HOST_RE.test(url.hostname)) return link;
    url.searchParams.set('tag', tag);
    return url.href;
  } catch { return link; }
};

export const postPayload = (deal, settings) => {
  const s = mergeSettings(settings);
  return {
    text: postText(deal, s),
    photo: s.withPhoto ? photoUrl(deal.image) : null,
    button: { text: s.buttonText || DEFAULT_SETTINGS.buttonText, url: withTrackingTag(deal.buyUrl, s.trackingTag) },
  };
};

export const endedText = (text) => (text.startsWith(ENDED_PREFIX) ? text : ENDED_PREFIX + text);

/* FNV-1a over the payload, so an edit is sent only when the post would actually change */
export const fingerprint = (payload) => {
  let h = 0x811c9dc5;
  const str = JSON.stringify(payload);
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
};

const isTelegramSourced = (d) => /^https:\/\/t\.me\//.test(String(d.post || ''));

/* Why a deal will or will not be posted. Shown in the admin panel next to each deal. */
export const eligibility = (deal, settings) => {
  const s = mergeSettings(settings);
  if (!s.enabled) return { ok: false, reason: 'Auto-post is off in settings' };
  if (deal.telegram === false) return { ok: false, reason: 'Turned off for this deal' };
  /* checked before the per-deal "on" switch, so nothing unpopular reaches the channel */
  const pop = popularity(deal);
  if (s.popularOnly && !pop.ok) return { ok: false, reason: `Not popular enough: ${pop.misses.join('; ')}` };
  if (deal.telegram === true) return { ok: true, reason: 'Turned on for this deal' };
  if (s.skipTelegramSourced && isTelegramSourced(deal)) return { ok: false, reason: 'Already came from a Telegram post' };
  const since = Date.parse(s.postSince);
  if (since && !(Date.parse(deal.date) >= since)) return { ok: false, reason: 'Older than the "post deals from" date' };
  return { ok: true, reason: 'New deal' };
};

const editAction = (deal, entry, payload, fp) => ({
  type: 'edit', id: deal.id, payload, fp,
  media: entry.kind === 'photo' && payload.photo && payload.photo !== entry.photo,
});

const removeAction = (id, entry, mode) => (mode === 'delete'
  ? { type: 'delete', id }
  : { type: 'end', id, text: endedText(entry.text || '') });

const lastPostAt = (posted) => Math.max(0, ...Object.values(posted).map((e) => Date.parse(e.postedAt) || 0));

/* How many new deals this run may post. With "post every N minutes" on, that is one deal,
   and only when the last post is old enough. Otherwise up to maxPerRun at once. */
export const postSlots = (posted, settings, now = Date.now()) => {
  const every = Math.max(0, Number(settings.postEveryMinutes) || 0);
  if (!every) return Math.max(1, Math.min(50, Number(settings.maxPerRun) || DEFAULT_SETTINGS.maxPerRun));
  const waited = (now - lastPostAt(posted)) / MINUTE_MS;
  return waited >= Math.max(0, every - SLOT_SLACK_MIN) ? 1 : 0;
};

/* Compares the deals on the site with what is already in the channel and returns the
   Telegram calls to make: post new deals, edit changed ones, end or delete removed ones. */
export const planSync = (deals, ledger, settings, now = Date.now()) => {
  const s = mergeSettings(settings);
  const posted = ledger || {};
  const live = new Set(deals.map((d) => d.id));
  const posts = [], edits = [], removals = [];
  for (const deal of deals) {
    const entry = posted[deal.id];
    const payload = postPayload(deal, s);
    const fp = fingerprint(payload);
    if (!entry) {
      if (eligibility(deal, s).ok) posts.push({ type: 'post', id: deal.id, payload, fp, date: Date.parse(deal.date) || 0 });
    } else if (entry.state === 'posted' && deal.telegram === false && s.onRemove !== 'keep') {
      removals.push(removeAction(deal.id, entry, s.onRemove));
    } else if (entry.state === 'posted' && s.editOnChange && entry.fp !== fp) {
      edits.push(editAction(deal, entry, payload, fp));
    }
  }
  for (const [id, entry] of Object.entries(posted)) {
    if (!live.has(id) && entry.state === 'posted' && s.onRemove !== 'keep') removals.push(removeAction(id, entry, s.onRemove));
  }
  const queued = posts.sort((a, b) => a.date - b.date).slice(0, postSlots(posted, s, now));
  return [...queued, ...edits, ...removals];
};

/* Public link to a channel message, from the chat Telegram returns with each send */
export const messageLink = (chat, messageId) => {
  if (chat && chat.username) return `https://t.me/${chat.username}/${messageId}`;
  const id = String(chat && chat.id || '');
  return id.startsWith('-100') ? `https://t.me/c/${id.slice(4)}/${messageId}` : '';
};
