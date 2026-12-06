import { syncMetrika } from './metrika.js';

const storageKey = 'optimus.cookie-preferences';
const endpoint = '/api/cookie-consent';
const changeEvent = 'optimus:cookie-preferences';
const locale = document.documentElement.lang.toLowerCase().startsWith('en') ? 'en' : 'ru';
const day = 86400000;
const categories = ['maps', 'analytics', 'replay'];
const selection = (value = false) => Object.fromEntries(categories.map(key => [
  key, typeof value === 'boolean' ? value : Boolean(value?.[key]),
]));
const hasOptional = value => categories.some(key => value?.[key]);
const receiptPattern = /^[a-f0-9]{48}$/;
let choice;
let notice;
let noticeHash;
let expiryTimer;
let mapsRequested = false;
let reloadScheduled = false;
let reloadNeeded = false;
let attempt = 0;

const allows = key => Boolean(choice?.[key] && readChoice()?.id === choice.id);
window.optimusConsent = Object.freeze({
  allowsMaps: () => allows('maps'),
  startMaps() {
    if (!this.allowsMaps()) return false;
    mapsRequested = true;
    return true;
  },
});

function readChoice() {
  try {
    const stored = JSON.parse(localStorage.getItem(storageKey));
    if (!stored || stored.version !== notice.version || stored.noticeHash !== noticeHash ||
        categories.some(key => typeof stored[key] !== 'boolean') || stored.replay && !stored.analytics ||
        !/^[\da-f-]{36}$/.test(stored.id) ||
        !Number.isFinite(stored.decidedAt) || stored.decidedAt > Date.now() + 5 * 60000 ||
        !Number.isFinite(stored.expiresAt) || stored.expiresAt <= Date.now() ||
        stored.expiresAt <= stored.decidedAt || stored.expiresAt > stored.decidedAt + notice.choiceDays * day ||
        (stored.receipt !== null && !receiptPattern.test(stored.receipt)) ||
        (stored.previous != null && !receiptPattern.test(stored.previous)) ||
        (stored.receipt === null && (!['reject', 'withdraw', 'update'].includes(stored.action) ||
          hasOptional(stored) && (stored.action !== 'update' || !stored.previous)))) return null;
    return stored;
  } catch {
    return null;
  }
}

function storeChoice(next, replacing = false) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(next));
    return true;
  } catch {
    if (replacing) {
      try { localStorage.removeItem(storageKey); } catch {}
    }
    return false;
  }
}

function commit(callback) {
  return navigator.locks ? navigator.locks.request(storageKey, callback) : Promise.resolve(callback());
}

function setChoice(next) {
  const hadMaps = Boolean(choice?.maps);
  choice = next;
  clearTimeout(expiryTimer);
  if (next) {
    expiryTimer = setTimeout(syncChoice, Math.min(2147483647, next.expiresAt - Date.now() + 10));
  }
  banner.hidden = Boolean(choice) || dialog.open;
  if (hadMaps !== Boolean(choice?.maps)) {
    window.dispatchEvent(new Event(changeEvent));
    if (hadMaps && mapsRequested) reloadNeeded = true;
  }
  if (syncMetrika(locale, allows('analytics') ? choice : null, () => allows('analytics'))) reloadNeeded = true;
  flushReload();
}

function flushReload() {
  if (!reloadNeeded || reloadScheduled || saving) return;
  reloadScheduled = true;
  setTimeout(() => location.reload(), 0);
}

function syncChoice() {
  const next = readChoice();
  if (choice?.id !== next?.id) {
    attempt++;
    setSaving(false);
  }
  setChoice(next);
}

async function recordDecision(options, action, previous, id) {
  const proofResponse = await fetch(endpoint, {
    credentials: 'same-origin', cache: 'no-store',
    headers: { 'X-Consent-Bootstrap': '1', 'X-Consent-Locale': locale },
    signal: AbortSignal.timeout(8000),
  });
  if (!proofResponse.ok) throw new Error('Consent challenge unavailable');
  const proof = await proofResponse.json();
  if (proof.version !== notice.version || proof.noticeHash !== noticeHash || typeof proof.csrf !== 'string') {
    throw new Error('Consent notice mismatch');
  }
  const response = await fetch(endpoint, {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', keepalive: true,
    headers: { 'Content-Type': 'application/json', 'X-Consent-CSRF': proof.csrf },
    body: JSON.stringify({ locale, version: notice.version, noticeHash, ...selection(options), action, previous, id }),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error('Consent decision unavailable');
  const saved = await response.json();
  const decidedAt = Date.parse(saved.decidedAt);
  const expiresAt = Date.parse(saved.expiresAt);
  if (saved.id !== id || categories.some(key => saved[key] !== options[key]) || !receiptPattern.test(saved.receipt) ||
      !Number.isFinite(decidedAt) || decidedAt > Date.now() + 5 * 60000 ||
      !Number.isFinite(expiresAt) || expiresAt <= Date.now() ||
      expiresAt - decidedAt !== notice.choiceDays * day) {
    throw new Error('Invalid consent receipt');
  }
  return { decidedAt, expiresAt, receipt: saved.receipt };
}

async function recordReduction(decision) {
  try {
    const saved = await recordDecision(decision, decision.action, decision.previous, decision.id);
    await commit(() => {
      const current = readChoice();
      if (current?.id !== decision.id || current.receipt) return;
      const acknowledged = { ...decision, ...saved };
      if (storeChoice(acknowledged)) setChoice(acknowledged);
    });
  } catch {
    // The local reduction is already effective. Retry on the next visit.
  }
}

let banner;
let dialog;
const toggles = {};
let opener;
let status;
let footerEntry;
let bannerStatus;
let approvalButtons;
let saving = false;

function setSaving(value) {
  saving = value;
  for (const button of approvalButtons) {
    button.setAttribute('aria-disabled', String(value));
  }
  if (!value) flushReload();
}

async function choose(options) {
  if (hasOptional(options) && saving) return;
  const ticket = ++attempt;
  status.textContent = bannerStatus.textContent = '';
  const fixed = { version: notice.version, noticeHash };
  let reduced;
  setSaving(true);
  try {
    const base = await commit(() => {
      if (ticket !== attempt) return null;
      const prior = readChoice();
      const previous = prior?.receipt ?? prior?.previous ?? null;
      const adds = categories.some(key => options[key] && !prior?.[key]);
      const removes = categories.some(key => prior?.[key] && !options[key]);
      if (removes || !adds) {
        const retained = Object.fromEntries(categories.map(key => [key, Boolean(prior?.[key] && options[key])]));
        const decidedAt = Date.now();
        const expiresAt = hasOptional(retained) ? prior.expiresAt : decidedAt + notice.choiceDays * day;
        reduced = {
          ...fixed, ...retained, decidedAt, expiresAt, receipt: null, previous, id: crypto.randomUUID(),
          action: removes && !hasOptional(retained) ? 'withdraw' : prior ? 'update' : 'reject',
        };
        storeChoice(reduced, true);
        setChoice(reduced);
      }
      return { prior, previous, adds, id: readChoice()?.id };
    });
    if (!base || ticket !== attempt) return;
    if (!base.adds) {
      dialog.close();
      if (reduced) void recordReduction(reduced);
      return;
    }

    const id = crypto.randomUUID();
    const saved = await recordDecision(options, base.prior ? 'update' : 'accept', base.previous, id);
    await commit(() => {
      if (ticket !== attempt || readChoice()?.id !== base.id) return;
      const next = { ...fixed, ...options, ...saved, id };
      if (!storeChoice(next)) throw new Error('Consent storage unavailable');
      setChoice(next);
      dialog.close();
    });
  } catch {
    if (ticket === attempt) {
      status.textContent = bannerStatus.textContent = notice.error;
      if (reduced) void recordReduction(reduced);
    }
  } finally {
    if (ticket === attempt) setSaving(false);
  }
}

function settings(trigger) {
  if (dialog.open) return;
  opener = trigger;
  for (const key of categories) toggles[key].checked = allows(key);
  syncReplayToggle();
  status.textContent = '';
  dialog.showModal();
  banner.hidden = true;
}

function syncReplayToggle() {
  toggles.replay.disabled = !toggles.analytics.checked;
  if (toggles.replay.disabled) toggles.replay.checked = false;
}

function textElement(tag, text) {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
}

function button(text, handler, className = 'cookie-button') {
  const element = textElement('button', text);
  element.type = 'button';
  element.className = className;
  element.addEventListener('click', handler);
  return element;
}

function message() {
  const element = document.createElement('p');
  element.className = 'cookie-status';
  element.setAttribute('role', 'status');
  return element;
}

function policyLink() {
  const policy = textElement('a', notice.policy);
  policy.href = notice.policyUrl;
  return policy;
}

function actions(...controls) {
  const element = document.createElement('div');
  element.className = 'cookie-actions';
  element.append(...controls);
  return element;
}

function optionalCategory(key) {
  const wrapper = document.createElement('label');
  wrapper.className = 'cookie-category cookie-category-optional';
  const label = document.createElement('div');
  const detail = textElement('p', notice[key + 'Description']);
  detail.id = `cookie-${key}-detail`;
  label.append(textElement('strong', notice[key]), detail);
  const toggle = document.createElement('input');
  toggle.type = 'checkbox';
  toggle.setAttribute('role', 'switch');
  toggle.setAttribute('aria-label', notice[key]);
  toggle.setAttribute('aria-describedby', detail.id);
  toggles[key] = toggle;
  wrapper.append(label, toggle);
  return wrapper;
}

function buildInterface() {
  const title = textElement('h2', notice.title);
  title.id = 'cookie-banner-title';
  banner = document.createElement('section');
  banner.className = 'cookie-banner';
  banner.hidden = true;
  banner.setAttribute('aria-labelledby', title.id);
  const customize = button(notice.configure, () => settings(customize), 'cookie-configure');
  const accept = button(notice.accept, () => void choose(selection(true)));
  const reject = button(notice.reject, () => void choose(selection(false)));
  bannerStatus = message();
  const summary = textElement('p', notice.summary + ' ');
  summary.append(policyLink());
  banner.append(title, summary, bannerStatus, actions(accept, reject, customize));

  dialog = document.createElement('dialog');
  dialog.className = 'cookie-dialog';
  const dialogTitle = textElement('h2', notice.title);
  dialogTitle.id = 'cookie-dialog-title';
  dialog.setAttribute('aria-labelledby', dialogTitle.id);
  const close = button('×', () => dialog.close(), 'cookie-close');
  close.setAttribute('aria-label', notice.close);
  close.autofocus = true;
  dialog.addEventListener('close', () => {
    banner.hidden = Boolean(choice);
    if (opener?.isConnected && !opener.closest('[hidden]')) opener.focus();
    else footerEntry?.focus({ preventScroll: true });
  });
  const necessary = document.createElement('div');
  necessary.className = 'cookie-category';
  necessary.append(textElement('strong', notice.essential), textElement('p', notice.essentialDescription));
  const optional = categories.map(optionalCategory);
  toggles.analytics.addEventListener('change', syncReplayToggle);
  status = message();
  const reload = textElement('p', notice.reload);
  reload.className = 'cookie-reload';
  const save = button(notice.save, () => void choose(Object.fromEntries(categories.map(key => [key, toggles[key].checked]))));
  approvalButtons = [accept];
  dialog.append(dialogTitle, close, necessary, ...optional, reload, status,
    actions(save, button(notice.reject, () => void choose(selection(false))), policyLink()));

  const footer = document.querySelector('.footer-legal') ?? document.querySelector('footer');
  footerEntry = textElement('a', notice.title);
  footerEntry.className = 'cookie-footer-entry';
  footerEntry.href = notice.policyUrl;
  footerEntry.setAttribute('aria-haspopup', 'dialog');
  footerEntry.addEventListener('click', event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    settings(footerEntry);
  });
  const legalLink = footer?.querySelector('a');
  if (legalLink) {
    const group = document.createElement('div');
    group.className = 'cookie-footer-controls';
    legalLink.before(group);
    group.append(legalLink, footerEntry);
  } else {
    footer?.append(footerEntry);
  }
  document.body.append(banner, dialog);
}

async function initialize() {
  const response = await fetch('/vendor/optimus-consent/notice.json', { cache: 'no-store' });
  if (!response.ok) return;
  const config = await response.json();
  notice = config.locales[locale];
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(notice)));
  noticeHash = [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  buildInterface();
  const stored = readChoice();
  setChoice(stored);
  if (stored && !stored.receipt) void recordReduction(stored);
  window.addEventListener('storage', event => {
    if (event.key === storageKey || event.key === null) syncChoice();
  });
  window.addEventListener('pageshow', syncChoice);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) syncChoice();
  });
}

void initialize().catch(() => {
  // When the notice or storage is unavailable, interactive integrations stay blocked.
});
