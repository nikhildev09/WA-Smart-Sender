const STORAGE_KEY = "waSmartSenderState";
const ALARM_NAME = "wa-smart-sender-next";
const LOG_LIMIT = 240;
const CONTENT_SCRIPT_VERSION = "1.5.7";
let queueSendInProgress = false;

const DEFAULT_TEMPLATES = [
  "Hello {name}, we have an offer for you.",
  "Hi {name}, sharing a quick update from our team.",
  "Hello {name}, we thought this might be useful for you.",
  "Hi {name}, here is the information you requested.",
  "Hello {name}, thank you for staying connected with us."
];

const DEFAULT_STATE = {
  status: "idle",
  queue: [],
  skippedContacts: [],
  current: null,
  counters: {
    sent: 0,
    failed: 0,
    skipped: 0
  },
  settings: {
    minDelaySeconds: 10,
    maxDelaySeconds: 25,
    dailyLimit: 75,
    breakEvery: 20,
    breakMinSeconds: 300,
    breakMaxSeconds: 600,
    typingMinMs: 30,
    typingMaxMs: 110,
    requireOptIn: true
  },
  templates: DEFAULT_TEMPLATES,
  attachment: null,
  logs: [],
  run: {
    id: null,
    nextAt: null,
    processedInRun: 0,
    lastError: null,
    templateOrder: [],
    templateCursor: 0,
    lastTemplateIndex: null
  },
  daily: {
    date: todayKey(),
    sent: 0
  }
};

chrome.runtime.onInstalled.addListener(() => {
  initializeState();
});

chrome.runtime.onStartup.addListener(() => {
  resumeScheduledQueue();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    processNextQueuedContact("alarm");
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleRuntimeMessage(message, sender)
    .then(sendResponse)
    .catch((error) => sendResponse({ ok: false, error: error.message || "Unexpected background error." }));
  return true;
});

async function initializeState() {
  const state = await getState();
  await saveState(state);
}

async function resumeScheduledQueue() {
  const state = await getState();
  if (state.status === "running") {
    scheduleNext(Math.max(1000, (state.run.nextAt || Date.now()) - Date.now()));
  }
}

async function handleRuntimeMessage(message) {
  switch (message?.type) {
    case "GET_STATE":
      return { ok: true, state: await getState() };
    case "SAVE_SETTINGS":
      return saveSettings(message.settings);
    case "SAVE_TEMPLATES":
      return saveTemplates(message.templates);
    case "SET_ATTACHMENT":
      return setAttachment(message.attachment);
    case "CLEAR_ATTACHMENT":
      return clearAttachment();
    case "ADD_CONTACTS":
      return addContacts(message.contacts || [], message.source || "manual");
    case "CLEAR_QUEUE":
      return clearQueue();
    case "CLEAR_LOGS":
      return clearLogs();
    case "START_QUEUE":
      return startQueue(Boolean(message.optInConfirmed));
    case "PAUSE_QUEUE":
      return pauseQueue();
    case "RESUME_QUEUE":
      return resumeQueue();
    case "STOP_QUEUE":
      return stopQueue();
    default:
      return { ok: false, error: "Unknown action." };
  }
}

async function saveSettings(incoming = {}) {
  const state = await getState();
  const minDelay = clampInteger(incoming.minDelaySeconds, 10, 3600, DEFAULT_STATE.settings.minDelaySeconds);
  const maxDelay = clampInteger(incoming.maxDelaySeconds, minDelay, 7200, Math.max(minDelay, DEFAULT_STATE.settings.maxDelaySeconds));
  const breakMin = clampInteger(incoming.breakMinSeconds, 60, 7200, DEFAULT_STATE.settings.breakMinSeconds);
  const breakMax = clampInteger(incoming.breakMaxSeconds, breakMin, 14400, Math.max(breakMin, DEFAULT_STATE.settings.breakMaxSeconds));

  state.settings = {
    ...state.settings,
    minDelaySeconds: minDelay,
    maxDelaySeconds: maxDelay,
    dailyLimit: clampInteger(incoming.dailyLimit, 1, 300, DEFAULT_STATE.settings.dailyLimit),
    breakEvery: clampInteger(incoming.breakEvery, 1, 100, DEFAULT_STATE.settings.breakEvery),
    breakMinSeconds: breakMin,
    breakMaxSeconds: breakMax,
    requireOptIn: incoming.requireOptIn !== false
  };
  addLog(state, "info", "Delay and safety settings saved.");
  await saveState(state);
  return { ok: true, state };
}

async function saveTemplates(templates = []) {
  const state = await getState();
  state.templates = normalizeTemplates(templates);
  addLog(state, "info", "Message templates saved.");
  await saveState(state);
  return { ok: true, state };
}

async function setAttachment(attachment) {
  const state = await getState();
  if (!attachment?.dataUrl || !attachment?.name) {
    return { ok: false, error: "Attachment data is missing." };
  }

  state.attachment = {
    name: String(attachment.name).slice(0, 160),
    type: String(attachment.type || "application/octet-stream"),
    size: Number(attachment.size || 0),
    dataUrl: String(attachment.dataUrl)
  };
  addLog(state, "info", `Attachment saved: ${state.attachment.name}.`);
  await saveState(state);
  return { ok: true, state };
}

async function clearAttachment() {
  const state = await getState();
  state.attachment = null;
  addLog(state, "info", "Attachment cleared.");
  await saveState(state);
  return { ok: true, state };
}

async function addContacts(contacts, source) {
  const state = await getState();
  const existingPhones = new Set(state.queue.map((item) => item.phone));
  const batchPhones = new Set();
  let added = 0;
  let skipped = 0;

  for (const contact of contacts) {
    const normalized = normalizePhone(contact.phone);
    const name = sanitizeName(contact.name);

    if (!normalized.valid) {
      skipped += 1;
      state.counters.skipped += 1;
      rememberSkippedContact(state, {
        phone: String(contact.phone || ""),
        name,
        source,
        reason: "Invalid phone number."
      });
      addLog(state, "warn", `Skipped invalid number from ${source}.`, String(contact.phone || ""));
      continue;
    }

    if (existingPhones.has(normalized.phone) || batchPhones.has(normalized.phone)) {
      skipped += 1;
      state.counters.skipped += 1;
      rememberSkippedContact(state, {
        phone: normalized.phone,
        name,
        source,
        reason: "Duplicate number."
      });
      addLog(state, "warn", "Skipped duplicate number.", normalized.phone);
      continue;
    }

    const now = Date.now();
    state.queue.push({
      id: makeId(),
      name,
      phone: normalized.phone,
      status: "pending",
      attempts: 0,
      error: null,
      source,
      createdAt: now,
      updatedAt: now
    });
    existingPhones.add(normalized.phone);
    batchPhones.add(normalized.phone);
    added += 1;
  }

  if (added) addLog(state, "success", `${added} contact${added === 1 ? "" : "s"} added from ${source}.`);
  if (skipped && !added) addLog(state, "warn", `${skipped} contact${skipped === 1 ? "" : "s"} skipped.`);
  await saveState(state);
  return { ok: true, added, skipped, state };
}

async function clearQueue() {
  await clearAlarm();
  await notifyContentScriptsToCancel();

  const state = await getState();
  state.status = "idle";
  state.queue = [];
  state.skippedContacts = [];
  state.current = null;
  state.counters = { sent: 0, failed: 0, skipped: 0 };
  state.run = {
    id: null,
    nextAt: null,
    processedInRun: 0,
    lastError: null,
    templateOrder: [],
    templateCursor: 0,
    lastTemplateIndex: null
  };
  addLog(state, "info", "Queue and counters cleared.");
  await saveState(state);
  return { ok: true, state };
}

async function clearLogs() {
  const state = await getState();
  state.logs = [];
  await saveState(state);
  return { ok: true, state };
}

async function startQueue(optInConfirmed) {
  const state = await getState();
  if (state.settings.requireOptIn && !optInConfirmed) {
    return { ok: false, error: "Opt-in confirmation is required before sending." };
  }

  const pending = state.queue.filter((item) => item.status === "pending");
  if (!pending.length) {
    return { ok: false, error: "Queue has no pending contacts." };
  }

  state.status = "running";
  state.current = null;
  state.run = {
    id: makeId(),
    nextAt: Date.now() + 1000,
    processedInRun: 0,
    lastError: null,
    templateOrder: [],
    templateCursor: 0,
    lastTemplateIndex: null
  };
  addLog(state, "success", `Queue started with ${pending.length} pending contact${pending.length === 1 ? "" : "s"}.`);
  await saveState(state);
  scheduleNext(1000);
  return { ok: true, state };
}

async function pauseQueue() {
  await clearAlarm();
  const state = await getState();
  if (!["running", "paused"].includes(state.status)) {
    return { ok: true, state };
  }

  state.status = "paused";
  state.run.nextAt = null;
  addLog(state, "warn", "Queue paused. Current send, if already in progress, may finish.");
  await saveState(state);
  return { ok: true, state };
}

async function resumeQueue() {
  const state = await getState();
  const pending = state.queue.some((item) => item.status === "pending");
  if (!pending) {
    state.status = "idle";
    state.run.nextAt = null;
    addLog(state, "info", "No pending contacts to resume.");
    await saveState(state);
    return { ok: true, state };
  }

  state.status = "running";
  state.run.id ||= makeId();
  state.run.nextAt = Date.now() + 1000;
  addLog(state, "success", "Queue resumed.");
  await saveState(state);
  scheduleNext(1000);
  return { ok: true, state };
}

async function stopQueue() {
  await clearAlarm();
  await notifyContentScriptsToCancel();

  const state = await getState();
  state.status = "stopped";
  state.current = null;
  state.run.nextAt = null;
  state.queue = state.queue.map((item) => {
    if (item.status === "sending") {
      return { ...item, status: "pending", updatedAt: Date.now(), error: "Stopped before completion." };
    }
    return item;
  });
  addLog(state, "warn", "Queue stopped.");
  await saveState(state);
  return { ok: true, state };
}

async function processNextQueuedContact(trigger) {
  if (queueSendInProgress) return;
  queueSendInProgress = true;

  try {
    await processNextQueuedContactLocked(trigger);
  } finally {
    queueSendInProgress = false;
  }
}

async function processNextQueuedContactLocked(trigger) {
  let state = await getState();
  state = resetDailyIfNeeded(state);

  if (state.status !== "running") return;

  if (state.daily.sent >= state.settings.dailyLimit) {
    state.status = "paused";
    state.run.nextAt = null;
    addLog(state, "warn", `Daily limit reached (${state.settings.dailyLimit}). Queue paused until tomorrow.`);
    await saveState(state);
    return;
  }

  const item = state.queue.find((entry) => entry.status === "pending");
  if (!item) {
    state.status = "idle";
    state.current = null;
    state.run.nextAt = null;
    addLog(state, "success", "Queue complete.");
    await saveState(state);
    return;
  }

  const runId = state.run.id || makeId();
  state.run.id = runId;
  state.run.nextAt = null;
  const selectedTemplate = pickTemplateForRun(state);
  state.current = {
    id: item.id,
    name: item.name,
    phone: item.phone,
    templateIndex: selectedTemplate.index,
    startedAt: Date.now()
  };
  item.status = "sending";
  item.attempts += 1;
  item.updatedAt = Date.now();
  item.error = null;
  addLog(state, "info", `Sending to ${item.phone}.`, item.phone);
  await saveState(state);

  const message = renderTemplate(selectedTemplate.template, item);
  let result;

  try {
    result = await deliverToWhatsApp({
      contact: item,
      message,
      attachment: state.attachment,
      settings: state.settings,
      runId,
      trigger
    });
  } catch (error) {
    result = {
      ok: false,
      skipped: Boolean(error.skipped) || isUnavailableNumberError(error),
      error: error.message || "Send failed."
    };
  }

  state = await getState();
  const freshItem = state.queue.find((entry) => entry.id === item.id);
  if (!freshItem || state.run.id !== runId) return;

  if (state.status === "stopped") {
    freshItem.status = "pending";
    freshItem.updatedAt = Date.now();
    state.current = null;
    await saveState(state);
    return;
  }

  if (result?.ok) {
    freshItem.status = "sent";
    freshItem.sentAt = Date.now();
    freshItem.updatedAt = Date.now();
    freshItem.error = null;
    state.counters.sent += 1;
    state.daily.sent += 1;
    state.run.processedInRun += 1;
    addLog(state, "success", `Sent to ${freshItem.phone}.`, freshItem.phone);
  } else if (result?.cancelled) {
    freshItem.status = "pending";
    freshItem.updatedAt = Date.now();
    addLog(state, "warn", `Send cancelled for ${freshItem.phone}.`, freshItem.phone);
  } else if (result?.skipped || isUnavailableNumberError(result?.error)) {
    const reason = normalizeSkipReason(result?.error);
    freshItem.status = "skipped";
    freshItem.updatedAt = Date.now();
    freshItem.error = reason;
    state.counters.skipped += 1;
    state.run.processedInRun += 1;
    addLog(state, "warn", `Skipped ${freshItem.phone}: ${reason}`, freshItem.phone);
  } else {
    freshItem.status = "failed";
    freshItem.updatedAt = Date.now();
    freshItem.error = result?.error || "Unknown send error.";
    state.counters.failed += 1;
    state.run.lastError = freshItem.error;
    addLog(state, "error", `Failed ${freshItem.phone}: ${freshItem.error}`, freshItem.phone);
  }

  state.current = null;
  await saveState(state);

  if (state.status === "running") {
    await planNextSend(state);
  }
}

async function planNextSend(state) {
  const hasPending = state.queue.some((item) => item.status === "pending");
  if (!hasPending) {
    state.status = "idle";
    state.run.nextAt = null;
    addLog(state, "success", "Queue complete.");
    await saveState(state);
    return;
  }

  let delaySeconds = randomInteger(state.settings.minDelaySeconds, state.settings.maxDelaySeconds);
  const breakEvery = Math.max(1, state.settings.breakEvery);

  if (state.run.processedInRun > 0 && state.run.processedInRun % breakEvery === 0) {
    delaySeconds = randomInteger(state.settings.breakMinSeconds, state.settings.breakMaxSeconds);
    addLog(state, "warn", `Taking a scheduled break for ${formatDuration(delaySeconds)}.`);
  } else {
    addLog(state, "info", `Next send in ${formatDuration(delaySeconds)}.`);
  }

  state.run.nextAt = Date.now() + delaySeconds * 1000;
  await saveState(state);
  scheduleNext(delaySeconds * 1000);
}

async function deliverToWhatsApp(payload) {
  const tab = await ensureWhatsAppTab();
  await ensureContentScriptAvailable(tab.id);

  try {
    await prepareChatInTab(tab.id, payload.contact.phone);
  } catch (error) {
    throw new Error(error.message || "Unable to prepare WhatsApp chat.");
  }

  const message = {
    type: "WA_SEND_MESSAGE",
    payload: {
      ...payload,
      preparedChat: true
    }
  };

  return sendTabMessage(tab.id, message);
}

async function ensureWhatsAppTab() {
  const url = "https://web.whatsapp.com/";
  const tabs = await queryTabs({ url: "https://web.whatsapp.com/*" });
  let tab;

  if (tabs.length) {
    tab = await updateTab(tabs[0].id, { active: true });
  } else {
    tab = await createTab({ url, active: true });
  }

  await waitForTabComplete(tab.id, 45000);
  return tab;
}

async function ensureContentScriptAvailable(tabId) {
  try {
    const response = await sendTabMessage(tabId, { type: "WA_PING" });
    if (response?.version === CONTENT_SCRIPT_VERSION) return;
    await injectContentScript(tabId);
    await delay(1000);
  } catch (error) {
    await injectContentScript(tabId);
    await delay(1000);
  }
}

async function prepareChatInTab(tabId, phone) {
  const message = { type: "WA_PREPARE_CHAT", phone };
  await safeSendTabMessage(tabId, { type: "WA_SHOW_LOADING", message: `Opening chat ${phone}`, phone });

  try {
    const direct = await openChatUsingMainWorld(tabId, phone);
    if (direct?.ok) {
      const confirmed = await confirmChatInContent(tabId, phone);
      if (confirmed?.ok) return { ...confirmed, direct };
      if (confirmed?.skipped || isUnavailableNumberError(confirmed?.error)) {
        throw makeUnavailableNumberError(confirmed?.error);
      }
    }

    const response = await sendTabMessage(tabId, message);
    if (response?.ok) return response;
    if (response?.skipped || isUnavailableNumberError(response?.error)) {
      throw makeUnavailableNumberError(response?.error);
    }
    const routeFallback = await openChatByPersistentTabRoute(tabId, phone);
    if (routeFallback?.ok) return routeFallback;
    if (routeFallback?.skipped || isUnavailableNumberError(routeFallback?.error)) {
      throw makeUnavailableNumberError(routeFallback?.error);
    }
    throw new Error(routeFallback?.error || response?.error || "Unable to prepare WhatsApp chat through the internal route.");
  } catch (error) {
    if (isUnavailableNumberError(error)) throw makeUnavailableNumberError(error);

    await waitForTabComplete(tabId, 45000);
    await injectContentScript(tabId);
    await delay(1200);

    const directRetry = await openChatUsingMainWorld(tabId, phone);
    if (directRetry?.ok) {
      const confirmed = await confirmChatInContent(tabId, phone);
      if (confirmed?.ok) return { ...confirmed, direct: directRetry };
      if (confirmed?.skipped || isUnavailableNumberError(confirmed?.error)) {
        throw makeUnavailableNumberError(confirmed?.error);
      }
    }

    const retry = await sendTabMessage(tabId, message);
    if (retry?.ok) return retry;
    if (retry?.skipped || isUnavailableNumberError(retry?.error)) {
      throw makeUnavailableNumberError(retry?.error);
    }
    const routeFallback = await openChatByPersistentTabRoute(tabId, phone);
    if (routeFallback?.ok) return routeFallback;
    if (routeFallback?.skipped || isUnavailableNumberError(routeFallback?.error)) {
      throw makeUnavailableNumberError(routeFallback?.error);
    }
    throw new Error(routeFallback?.error || retry?.error || error.message || "Internal WhatsApp route could not open the chat.");
  } finally {
    await safeSendTabMessage(tabId, { type: "WA_HIDE_LOADING" });
  }
}

async function confirmChatInContent(tabId, phone, options = {}) {
  return sendTabMessage(tabId, {
    type: "WA_CONFIRM_CHAT",
    phone,
    allowRouteMatch: Boolean(options.allowRouteMatch)
  });
}

async function openChatByPersistentTabRoute(tabId, phone) {
  try {
    const url = `https://web.whatsapp.com/send?phone=${encodeURIComponent(phone)}&app_absent=0`;
    await updateTab(tabId, { url, active: true });
    await waitForTabComplete(tabId, 60000);
    await delay(2500);
    await ensureContentScriptAvailable(tabId);
    return confirmChatInContent(tabId, phone, { allowRouteMatch: true });
  } catch (error) {
    return {
      ok: false,
      skipped: Boolean(error.skipped) || isUnavailableNumberError(error),
      error: error.message || "Persistent tab route fallback failed."
    };
  }
}

async function openChatUsingMainWorld(tabId, phone) {
  try {
    const [result] = await executeMainWorld(tabId, mainWorldOpenWhatsAppChat, [phone]);
    return result?.result || { ok: false, error: "No main-world result returned." };
  } catch (error) {
    return { ok: false, error: error.message || "Main-world chat route failed." };
  }
}

async function sendTextUsingMainWorld(tabId, payload) {
  if (payload.attachment?.dataUrl) {
    return { ok: false, skipped: true, error: "Attachments require DOM fallback." };
  }

  const phone = normalizePhone(payload.contact?.phone).phone;
  const text = String(payload.message || "");
  if (!phone || !text.trim()) {
    return { ok: false, error: "Missing phone number or message text." };
  }

  await safeSendTabMessage(tabId, { type: "WA_SHOW_LOADING", message: `Sending to ${phone}`, phone });

  try {
    const [result] = await executeMainWorld(tabId, mainWorldSendWhatsAppText, [phone, text]);
    return result?.result || { ok: false, error: "No main-world send result returned." };
  } catch (error) {
    return { ok: false, error: error.message || "Main-world text send failed." };
  } finally {
    await safeSendTabMessage(tabId, { type: "WA_HIDE_LOADING" });
  }
}

function executeMainWorld(tabId, func, args = []) {
  return new Promise((resolve, reject) => {
    chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func,
      args
    }, (results) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
        return;
      }
      resolve(results || []);
    });
  });
}

function safeSendTabMessage(tabId, message) {
  return sendTabMessage(tabId, message).catch(() => null);
}

async function mainWorldOpenWhatsAppChat(rawPhone) {
  const phone = String(rawPhone || "").replace(/\D/g, "");
  const timeout = (promise, ms) => Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => setTimeout(() => reject(new Error("Timed out.")), ms))
  ]);

  if (!phone) return { ok: false, error: "Missing phone number." };

  try {
    const webpackRequire = getWebpackRequire();
    if (!webpackRequire) {
      return { ok: false, error: "WhatsApp module loader not found." };
    }

    const modules = getLoadedExports(webpackRequire);
    const candidates = expandExports(modules);
    const widFactory = findWidFactory(candidates);
    const cmd = findCommandModule(candidates);
    const chatStore = findChatStore(candidates);
    const queryFns = findQueryFunctions(candidates);
    const widValues = buildWidValues(phone, widFactory);
    const existingWid = await findExistingWid(widValues, queryFns, timeout);
    const targetWid = existingWid || widValues[0];
    const chat = await findChat(targetWid, chatStore, timeout);
    const opened = await openChat(targetWid, chat, cmd, timeout);

    if (!opened) {
      return { ok: false, error: "WhatsApp internal openChat command was not found." };
    }

    return {
      ok: true,
      method: "main-world-store",
      hasChat: Boolean(chat),
      hasExistingWid: Boolean(existingWid)
    };
  } catch (error) {
    return { ok: false, error: error.message || "WhatsApp internal route failed." };
  }

  function getWebpackRequire() {
    const chunkNames = [
      "webpackChunkwhatsapp_web_client",
      "webpackChunkbuild",
      "webpackChunk_N_E"
    ];

    for (const name of chunkNames) {
      const chunk = window[name];
      if (!Array.isArray(chunk) || typeof chunk.push !== "function") continue;

      let captured = null;
      const id = `wa-smart-sender-${Date.now()}-${Math.random()}`;
      try {
        chunk.push([[id], {}, (require) => {
          captured = require;
        }]);
      } catch (error) {
        continue;
      }

      if (captured) return captured;
    }

    return null;
  }

  function getLoadedExports(require) {
    const cache = require.c || {};
    return Object.values(cache)
      .map((module) => module && module.exports)
      .filter(Boolean);
  }

  function expandExports(exportsList) {
    const seen = new Set();
    const output = [];

    const add = (value) => {
      if (!value || seen.has(value)) return;
      const type = typeof value;
      if (type !== "object" && type !== "function") return;
      seen.add(value);
      output.push(value);

      if (value.default) add(value.default);
      if (value.__esModule && value.default) add(value.default);

      for (const key of Object.keys(value).slice(0, 60)) {
        const child = value[key];
        if (child && (typeof child === "object" || typeof child === "function")) {
          if (key === "default" ||
            /Store|Chat|Cmd|Wid|Contact|Query|Exists|Collection/i.test(key) ||
            hasKnownWhatsAppShape(child)) {
            add(child);
          }
        }
      }
    };

    exportsList.forEach(add);
    return output;
  }

  function hasKnownWhatsAppShape(value) {
    return Boolean(value) &&
      (typeof value.openChatAt === "function" ||
        typeof value.openChatBottom === "function" ||
        typeof value.createWid === "function" ||
        typeof value.createUserWid === "function" ||
        (typeof value.find === "function" && typeof value.get === "function"));
  }

  function findWidFactory(items) {
    return items.find((item) => {
      return item &&
        (typeof item.createWid === "function" ||
          typeof item.createWidFromWidLike === "function" ||
          typeof item.createUserWid === "function" ||
          typeof item.toWid === "function");
    }) || null;
  }

  function findCommandModule(items) {
    return items.find((item) => {
      return item &&
        (typeof item.openChatAt === "function" ||
          typeof item.openChatBottom === "function" ||
          typeof item.openChat === "function" ||
          typeof item.default?.openChatAt === "function" ||
          Object.keys(item).some((key) => typeof item[key] === "function" && /open.*chat|chat.*open/i.test(key)));
    }) || null;
  }

  function findChatStore(items) {
    return items.find((item) => {
      return item &&
        typeof item.find === "function" &&
        (typeof item.get === "function" ||
          typeof item.getModelsArray === "function" ||
          Array.isArray(item.models));
    }) || null;
  }

  function findQueryFunctions(items) {
    const fns = [];

    for (const item of items) {
      if (!item) continue;
      for (const [key, value] of Object.entries(item)) {
        if (typeof value !== "function") continue;
        if (/(query|exist|exists|wid|phone|contact|user)/i.test(key) &&
          /(exist|exists|query|phone|wid|user)/i.test(key)) {
          fns.push({ owner: item, fn: value, name: key });
        }
      }
    }

    return fns;
  }

  function buildWidValues(phoneNumber, factory) {
    const serialized = `${phoneNumber}@c.us`;
    const values = [serialized];
    const makers = [
      "createWid",
      "createWidFromWidLike",
      "createWidFromString",
      "createUserWid",
      "toWid"
    ];

    if (factory) {
      for (const name of makers) {
        if (typeof factory[name] !== "function") continue;
        for (const input of [serialized, phoneNumber]) {
          try {
            const wid = factory[name](input);
            if (wid) values.unshift(wid);
          } catch (error) {
            // Try the next constructor shape.
          }
        }
      }
    }

    return dedupeByString(values);
  }

  async function findExistingWid(wids, queryFns, timeoutFn) {
    for (const { owner, fn } of queryFns.slice(0, 30)) {
      for (const wid of wids) {
        for (const input of widInputs(wid)) {
          try {
            const result = await timeoutFn(fn.call(owner, input), 8000);
            const extracted = extractWid(result);
            if (extracted) return extracted;
          } catch (error) {
            // Some query functions are unrelated or require different arguments.
          }
        }
      }
    }
    return null;
  }

  async function findChat(wid, chatStore, timeoutFn) {
    if (!chatStore) return null;
    const methods = ["find", "get", "getChatById"];
    for (const method of methods) {
      if (typeof chatStore[method] !== "function") continue;
      for (const input of widInputs(wid)) {
        try {
          const chat = await timeoutFn(chatStore[method].call(chatStore, input), 8000);
          if (chat) return chat;
        } catch (error) {
          // Try another method/argument.
        }
      }
    }
    return null;
  }

  async function openChat(wid, chat, cmd, timeoutFn) {
    if (!cmd) return false;
    const dynamicMethods = Object.keys(cmd)
      .filter((key) => typeof cmd[key] === "function" && /open.*chat|chat.*open/i.test(key));
    const calls = [
      ["openChatAt", [chat]],
      ["openChatAt", [chat, { focus: true }]],
      ["openChatAt", [wid]],
      ["openChatBottom", [chat]],
      ["openChatBottom", [wid]],
      ["openChat", [chat]],
      ["openChat", [wid]],
      ...dynamicMethods.flatMap((method) => [[method, [chat]], [method, [wid]]])
    ];

    for (const [method, args] of calls) {
      if (!args[0] || typeof cmd[method] !== "function") continue;
      try {
        await timeoutFn(cmd[method].apply(cmd, args), 8000);
        return true;
      } catch (error) {
        // Try the next command shape.
      }
    }

    return false;
  }

  function extractWid(value) {
    if (!value) return null;
    if (typeof value === "string" && value.includes("@")) return value;
    if (value.wid) return value.wid;
    if (value.jid) return value.jid;
    if (value.id?._serialized) return value.id;
    if (value.contact?.id) return value.contact.id;
    if (value.chat?.id) return value.chat.id;
    if (value.user && value.server) return value;
    if (value.result) return extractWid(value.result);
    return null;
  }

  function widInputs(wid) {
    const values = [wid];
    if (wid?._serialized) values.push(wid._serialized);
    if (wid?.toString) {
      try {
        values.push(wid.toString());
      } catch (error) {
        // Ignore custom toString failures.
      }
    }
    return dedupeByString(values.filter(Boolean));
  }

  function dedupeByString(values) {
    const seen = new Set();
    const output = [];
    for (const value of values) {
      const key = typeof value === "string"
        ? value
        : value?._serialized || `${value?.server || ""}:${value?.user || ""}:${String(value)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      output.push(value);
    }
    return output;
  }
}

async function mainWorldSendWhatsAppText(rawPhone, rawText) {
  const phone = String(rawPhone || "").replace(/\D/g, "");
  const text = String(rawText || "");
  const timeout = (promise, ms) => Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => setTimeout(() => reject(new Error("Timed out.")), ms))
  ]);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  if (!phone) return { ok: false, error: "Missing phone number." };
  if (!text.trim()) return { ok: false, error: "Missing message text." };

  try {
    const webpackRequire = getWebpackRequire();
    if (!webpackRequire) {
      return { ok: false, error: "WhatsApp module loader not found." };
    }

    const modules = getLoadedExports(webpackRequire);
    const candidates = expandExports(modules);
    const widFactory = findWidFactory(candidates);
    const chatStore = findChatStore(candidates);
    const queryFns = findQueryFunctions(candidates);
    const sendFns = findSendFunctions(candidates);

    if (!sendFns.length) {
      return { ok: false, error: "WhatsApp internal SendMessage module was not found." };
    }

    const widValues = buildWidValues(phone, widFactory);
    const existingWid = await findExistingWid(widValues, queryFns, timeout);
    const targetWid = existingWid || widValues[0];
    const chat = await findChat(targetWid, chatStore, timeout);

    if (!chat) {
      return { ok: false, error: `Could not resolve WhatsApp chat object for ${phone}.` };
    }

    const sent = await sendTextToChat(chat, targetWid, text, sendFns, timeout, sleep);
    if (!sent.ok) {
      return { ok: false, error: sent.error || "WhatsApp internal SendMessage call failed." };
    }

    return {
      ok: true,
      status: "sent-internal-api",
      method: sent.method,
      hasExistingWid: Boolean(existingWid)
    };
  } catch (error) {
    return { ok: false, error: error.message || "WhatsApp internal text send failed." };
  }

  function getWebpackRequire() {
    const chunkNames = [
      "webpackChunkwhatsapp_web_client",
      "webpackChunkbuild",
      "webpackChunk_N_E"
    ];

    for (const name of chunkNames) {
      const chunk = window[name];
      if (!Array.isArray(chunk) || typeof chunk.push !== "function") continue;

      let captured = null;
      const id = `wa-smart-sender-send-${Date.now()}-${Math.random()}`;
      try {
        chunk.push([[id], {}, (require) => {
          captured = require;
        }]);
      } catch (error) {
        continue;
      }

      if (captured) return captured;
    }

    return null;
  }

  function getLoadedExports(require) {
    const cache = require.c || {};
    return Object.values(cache)
      .map((module) => module && module.exports)
      .filter(Boolean);
  }

  function expandExports(exportsList) {
    const seen = new Set();
    const output = [];

    const add = (value) => {
      if (!value || seen.has(value)) return;
      const type = typeof value;
      if (type !== "object" && type !== "function") return;
      seen.add(value);
      output.push(value);

      if (value.default) add(value.default);
      if (value.__esModule && value.default) add(value.default);

      for (const key of Object.keys(value).slice(0, 80)) {
        const child = value[key];
        if (!child || (typeof child !== "object" && typeof child !== "function")) continue;
        if (key === "default" ||
          /Store|Chat|Cmd|Wid|Contact|Query|Exists|Collection|Send|Message|Msg/i.test(key) ||
          hasKnownWhatsAppShape(child)) {
          add(child);
        }
      }
    };

    exportsList.forEach(add);
    return output;
  }

  function hasKnownWhatsAppShape(value) {
    return Boolean(value) &&
      (typeof value.openChatAt === "function" ||
        typeof value.openChatBottom === "function" ||
        typeof value.createWid === "function" ||
        typeof value.createUserWid === "function" ||
        typeof value.sendTextMsgToChat === "function" ||
        typeof value.addAndSendMsgToChat === "function" ||
        (typeof value.find === "function" && typeof value.get === "function"));
  }

  function findWidFactory(items) {
    return items.find((item) => {
      return item &&
        (typeof item.createWid === "function" ||
          typeof item.createWidFromWidLike === "function" ||
          typeof item.createUserWid === "function" ||
          typeof item.toWid === "function");
    }) || null;
  }

  function findChatStore(items) {
    return items.find((item) => {
      return item &&
        typeof item.find === "function" &&
        (typeof item.get === "function" ||
          typeof item.getModelsArray === "function" ||
          Array.isArray(item.models));
    }) || null;
  }

  function findQueryFunctions(items) {
    const fns = [];

    for (const item of items) {
      if (!item) continue;
      for (const [key, value] of Object.entries(item)) {
        if (typeof value !== "function") continue;
        if (/(query|exist|exists|wid|phone|contact|user)/i.test(key) &&
          /(exist|exists|query|phone|wid|user)/i.test(key)) {
          fns.push({ owner: item, fn: value, name: key });
        }
      }
    }

    return fns;
  }

  function findSendFunctions(items) {
    const matches = [];
    const seen = new Set();
    const wanted = /^(sendTextMsgToChat|addAndSendMsgToChat|sendMsgToChat|sendMessage|sendTextMessage|sendText|addAndSendMessageToChat)$/i;
    const loose = /^(send.*(text|msg|message).*chat|add.*send.*(msg|message).*chat)$/i;

    const addMatch = (owner, fn, name) => {
      if (typeof fn !== "function") return;
      if (!wanted.test(name) && !loose.test(name)) return;
      const key = `${name}:${fn.toString().slice(0, 80)}`;
      if (seen.has(key)) return;
      seen.add(key);
      matches.push({ owner, fn, name, priority: sendPriority(name) });
    };

    for (const item of items) {
      if (!item) continue;
      if (typeof item === "function") addMatch(null, item, item.name || "anonymous");
      for (const [key, value] of functionEntries(item)) {
        addMatch(item, value, key);
      }
    }

    return matches.sort((left, right) => right.priority - left.priority).slice(0, 30);
  }

  function sendPriority(name) {
    if (/sendTextMsgToChat/i.test(name)) return 120;
    if (/addAndSendMsgToChat/i.test(name)) return 110;
    if (/sendMsgToChat/i.test(name)) return 100;
    if (/add.*send/i.test(name)) return 90;
    if (/sendMessage/i.test(name)) return 80;
    if (/sendText/i.test(name)) return 70;
    return 10;
  }

  function buildWidValues(phoneNumber, factory) {
    const serialized = `${phoneNumber}@c.us`;
    const values = [serialized];
    const makers = [
      "createWid",
      "createWidFromWidLike",
      "createWidFromString",
      "createUserWid",
      "toWid"
    ];

    if (factory) {
      for (const name of makers) {
        if (typeof factory[name] !== "function") continue;
        for (const input of [serialized, phoneNumber]) {
          try {
            const wid = factory[name](input);
            if (wid) values.unshift(wid);
          } catch (error) {
            // Try another constructor shape.
          }
        }
      }
    }

    return dedupeByString(values);
  }

  async function findExistingWid(wids, queryFns, timeoutFn) {
    for (const { owner, fn } of queryFns.slice(0, 30)) {
      for (const wid of wids) {
        for (const input of widInputs(wid)) {
          try {
            const result = await timeoutFn(fn.call(owner, input), 8000);
            const extracted = extractWid(result);
            if (extracted) return extracted;
          } catch (error) {
            // Some query functions are unrelated or require different arguments.
          }
        }
      }
    }
    return null;
  }

  async function findChat(wid, chatStore, timeoutFn) {
    if (!chatStore) return null;
    const methods = ["find", "get", "getChatById"];
    for (const method of methods) {
      if (typeof chatStore[method] !== "function") continue;
      for (const input of widInputs(wid)) {
        try {
          const result = await timeoutFn(chatStore[method].call(chatStore, input), 10000);
          const chat = extractChat(result);
          if (chat) return chat;
        } catch (error) {
          // Try another method/argument.
        }
      }
    }
    return null;
  }

  function extractChat(value) {
    if (!value) return null;
    if (value.id && (value.msgs || value.contact || value.formattedTitle || value.__x_formattedTitle)) return value;
    if (value.chat) return extractChat(value.chat);
    if (value.model) return extractChat(value.model);
    if (value.result) return extractChat(value.result);
    return null;
  }

  async function sendTextToChat(chat, wid, body, sendFns, timeoutFn, sleepFn) {
    let lastError = "";

    const directChatCalls = functionEntries(chat || {})
      .filter(([key, value]) => typeof value === "function" && /send.*(text|message|msg)/i.test(key))
      .map(([key, value]) => ({ owner: chat, fn: value, name: key, priority: 130 }));

    for (const entry of [...directChatCalls, ...sendFns]) {
      const calls = buildSendCalls(entry.name, chat, wid, body);
      for (const args of calls) {
        try {
          const result = await timeoutFn(entry.fn.apply(entry.owner || null, args), 12000);
          await settleSendResult(result, timeoutFn);

          if (sendResultContainsBody(result, body) ||
            await chatContainsBody(chat, body, sleepFn)) {
            return { ok: true, method: entry.name };
          }
        } catch (error) {
          lastError = error.message || String(error);
        }
      }
    }

    return {
      ok: false,
      error: lastError || "No compatible WhatsApp internal text sender accepted the chat/message arguments."
    };
  }

  function buildSendCalls(name, chat, wid, body) {
    const payloads = [
      { type: "chat", body },
      { type: "chat", body, isNewMsg: true },
      { body, type: "chat", text: body }
    ];

    const calls = [];
    if (/sendText/i.test(name)) {
      calls.push([chat, body], [chat, body, {}], [wid, body], [wid, body, {}]);
    }

    if (/add.*send/i.test(name)) {
      for (const payload of payloads) calls.push([chat, payload], [wid, payload]);
    }

    calls.push([chat, body], [chat, body, {}]);
    for (const payload of payloads) calls.push([chat, payload]);
    calls.push([wid, body]);

    return calls.filter((args) => args.every((arg) => arg !== null && arg !== undefined));
  }

  async function settleSendResult(result, timeoutFn) {
    if (!Array.isArray(result)) return;

    const pending = result.filter((item) => item && typeof item.then === "function");
    if (pending.length) {
      await timeoutFn(Promise.allSettled(pending), 12000);
    }
  }

  async function chatContainsBody(chat, body, sleepFn) {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      if (messagesFromChat(chat).some((message) => sameMessageBody(messageBody(message), body))) return true;
      await sleepFn(350);
    }
    return false;
  }

  function messagesFromChat(chat) {
    const collections = [
      chat?.msgs?.models,
      chat?.msgs?._models,
      safeCall(chat?.msgs, "getModelsArray"),
      chat?.msgs?._modelsArray
    ];

    return collections
      .filter(Array.isArray)
      .flat()
      .slice(-30);
  }

  function functionEntries(value) {
    const entries = [];
    const seen = new Set();

    let cursor = value;
    while (cursor && cursor !== Object.prototype) {
      for (const key of Object.getOwnPropertyNames(cursor)) {
        if (key === "constructor" || seen.has(key)) continue;
        seen.add(key);
        let candidate;
        try {
          candidate = value[key];
        } catch (error) {
          continue;
        }
        if (typeof candidate === "function") entries.push([key, candidate]);
      }
      cursor = Object.getPrototypeOf(cursor);
    }

    return entries;
  }

  function safeCall(owner, method) {
    try {
      return typeof owner?.[method] === "function" ? owner[method]() : null;
    } catch (error) {
      return null;
    }
  }

  function messageBody(message) {
    return String(message?.body || message?.text || message?.caption || message?.conversation || "");
  }

  function sendResultContainsBody(value, body, depth = 0) {
    if (!value || depth > 3) return false;
    if (typeof value === "string") return sameMessageBody(value, body);
    if (typeof value !== "object") return false;
    if (sameMessageBody(messageBody(value), body)) return true;
    if (Array.isArray(value)) return value.some((item) => sendResultContainsBody(item, body, depth + 1));
    return ["message", "msg", "result", "model"].some((key) => sendResultContainsBody(value[key], body, depth + 1));
  }

  function sameMessageBody(actual, expected) {
    const normalizedActual = normalizeMessageBody(actual);
    const normalizedExpected = normalizeMessageBody(expected);
    return normalizedActual === normalizedExpected || normalizedActual.trim() === normalizedExpected.trim();
  }

  function normalizeMessageBody(value) {
    return String(value || "")
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n")
      .replace(/\u00a0/g, " ")
      .replace(/\u200b/g, "");
  }

  function extractWid(value) {
    if (!value) return null;
    if (typeof value === "string" && value.includes("@")) return value;
    if (value.wid) return value.wid;
    if (value.jid) return value.jid;
    if (value.id?._serialized) return value.id;
    if (value.contact?.id) return value.contact.id;
    if (value.chat?.id) return value.chat.id;
    if (value.user && value.server) return value;
    if (value.result) return extractWid(value.result);
    return null;
  }

  function widInputs(wid) {
    const values = [wid];
    if (wid?._serialized) values.push(wid._serialized);
    if (wid?.toString) {
      try {
        values.push(wid.toString());
      } catch (error) {
        // Ignore custom toString failures.
      }
    }
    return dedupeByString(values.filter(Boolean));
  }

  function dedupeByString(values) {
    const seen = new Set();
    const output = [];
    for (const value of values) {
      const key = typeof value === "string"
        ? value
        : value?._serialized || `${value?.server || ""}:${value?.user || ""}:${String(value)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      output.push(value);
    }
    return output;
  }
}

function sendTabMessage(tabId, message) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, message, (response) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
        return;
      }
      resolve(response);
    });
  });
}

function injectContentScript(tabId) {
  return new Promise((resolve, reject) => {
    chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] }, () => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
        return;
      }
      resolve();
    });
  });
}

function queryTabs(queryInfo) {
  return new Promise((resolve, reject) => {
    chrome.tabs.query(queryInfo, (tabs) => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve(tabs);
    });
  });
}

function updateTab(tabId, updateProperties) {
  return new Promise((resolve, reject) => {
    chrome.tabs.update(tabId, updateProperties, (tab) => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve(tab);
    });
  });
}

function createTab(createProperties) {
  return new Promise((resolve, reject) => {
    chrome.tabs.create(createProperties, (tab) => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve(tab);
    });
  });
}

function waitForTabComplete(tabId, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();

    const finish = () => {
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    };

    const timer = setInterval(() => {
      if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        finish();
      }
    }, 500);

    const listener = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === "complete") {
        clearInterval(timer);
        finish();
      }
    };

    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId, (tab) => {
      if (!chrome.runtime.lastError && tab?.status === "complete") {
        clearInterval(timer);
        finish();
      }
    });
  });
}

async function notifyContentScriptsToCancel() {
  const tabs = await queryTabs({ url: "https://web.whatsapp.com/*" });
  await Promise.allSettled(tabs.map((tab) => sendTabMessage(tab.id, { type: "WA_CANCEL" })));
}

function scheduleNext(delayMs) {
  const when = Date.now() + Math.max(1000, delayMs);
  chrome.alarms.create(ALARM_NAME, { when });
}

function clearAlarm() {
  return new Promise((resolve) => {
    chrome.alarms.clear(ALARM_NAME, () => resolve());
  });
}

async function getState() {
  const stored = await storageGet(STORAGE_KEY);
  const state = normalizeState(stored || {});
  return resetDailyIfNeeded(state);
}

async function saveState(state) {
  const normalized = normalizeState(state);
  await storageSet(STORAGE_KEY, normalized);
  chrome.runtime.sendMessage({ type: "STATE_UPDATED", state: normalized }, () => {
    void chrome.runtime.lastError;
  });
}

function storageGet(key) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.get(key, (items) => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve(items[key]);
    });
  });
}

function storageSet(key, value) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.set({ [key]: value }, () => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve();
    });
  });
}

function normalizeState(stored) {
  const state = {
    ...DEFAULT_STATE,
    ...stored,
    counters: { ...DEFAULT_STATE.counters, ...(stored.counters || {}) },
    settings: { ...DEFAULT_STATE.settings, ...(stored.settings || {}) },
    run: { ...DEFAULT_STATE.run, ...(stored.run || {}) },
    daily: { ...DEFAULT_STATE.daily, ...(stored.daily || {}) },
    templates: normalizeTemplates(stored.templates || DEFAULT_TEMPLATES),
    queue: Array.isArray(stored.queue) ? stored.queue.map(normalizeQueueItem) : [],
    skippedContacts: Array.isArray(stored.skippedContacts) ? stored.skippedContacts.map(normalizeSkippedContact) : [],
    logs: Array.isArray(stored.logs) ? stored.logs.slice(0, LOG_LIMIT) : [],
    attachment: stored.attachment || null,
    current: stored.current || null
  };

  const now = Date.now();
  state.run.templateOrder = normalizeTemplateOrder(state.run.templateOrder);
  state.run.templateCursor = clampInteger(state.run.templateCursor, 0, 5, 0);
  state.run.lastTemplateIndex = Number.isInteger(state.run.lastTemplateIndex) &&
    state.run.lastTemplateIndex >= 0 &&
    state.run.lastTemplateIndex < 5
    ? state.run.lastTemplateIndex
    : null;

  state.queue = state.queue.map((item) => {
    if (item.status === "sending" && now - (item.updatedAt || now) > 5 * 60 * 1000) {
      return { ...item, status: "pending", error: "Recovered from interrupted send." };
    }
    return item;
  });

  return state;
}

function normalizeQueueItem(item) {
  return {
    id: item.id || makeId(),
    name: sanitizeName(item.name),
    phone: normalizePhone(item.phone).phone || "",
    status: ["pending", "sending", "sent", "failed", "skipped"].includes(item.status) ? item.status : "pending",
    attempts: Number.isFinite(item.attempts) ? item.attempts : 0,
    error: item.error || null,
    source: item.source || "manual",
    createdAt: item.createdAt || Date.now(),
    updatedAt: item.updatedAt || Date.now(),
    sentAt: item.sentAt || null
  };
}

function normalizeSkippedContact(item) {
  return {
    id: item.id || makeId(),
    name: sanitizeName(item.name),
    phone: String(item.phone || "").trim(),
    status: "skipped",
    reason: item.reason || item.error || "Skipped.",
    source: item.source || "manual",
    createdAt: item.createdAt || Date.now(),
    updatedAt: item.updatedAt || item.createdAt || Date.now()
  };
}

function resetDailyIfNeeded(state) {
  const key = todayKey();
  if (state.daily?.date !== key) {
    state.daily = { date: key, sent: 0 };
  }
  return state;
}

function normalizeTemplates(templates) {
  const cleaned = Array.from({ length: 5 }, (_, index) => {
    const template = String(templates[index] || "");
    return template.trim() ? template : DEFAULT_TEMPLATES[index];
  });
  return cleaned;
}

function renderTemplate(template, contact) {
  const name = contact.name || "there";
  return String(template || DEFAULT_TEMPLATES[0])
    .replaceAll("{name}", name)
    .replaceAll("{phone}", contact.phone);
}

function pickTemplateForRun(state) {
  const templates = normalizeTemplates(state.templates);
  const available = templates
    .map((template, index) => ({ template, index }))
    .filter(({ template }) => String(template || "").trim());

  if (!available.length) {
    return { template: DEFAULT_TEMPLATES[0], index: 0 };
  }

  const availableIndexes = new Set(available.map(({ index }) => index));
  let order = normalizeTemplateOrder(state.run?.templateOrder)
    .filter((index) => availableIndexes.has(index));
  let cursor = clampInteger(state.run?.templateCursor, 0, order.length, 0);

  if (cursor >= order.length) {
    order = shuffledTemplateIndexes(available.map(({ index }) => index), state.run?.lastTemplateIndex);
    cursor = 0;
  }

  const index = order[cursor] ?? available[0].index;
  state.run.templateOrder = order;
  state.run.templateCursor = cursor + 1;
  state.run.lastTemplateIndex = index;

  return {
    template: templates[index] || DEFAULT_TEMPLATES[index] || DEFAULT_TEMPLATES[0],
    index
  };
}

function normalizeTemplateOrder(order) {
  if (!Array.isArray(order)) return [];
  const seen = new Set();
  const normalized = [];

  for (const value of order) {
    const index = Number(value);
    if (!Number.isInteger(index) || index < 0 || index >= 5 || seen.has(index)) continue;
    seen.add(index);
    normalized.push(index);
  }

  return normalized;
}

function shuffledTemplateIndexes(indexes, avoidFirstIndex = null) {
  const shuffled = [...indexes];

  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const swapIndex = randomInteger(0, index);
    [shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[index]];
  }

  if (shuffled.length > 1 && shuffled[0] === avoidFirstIndex) {
    const swapIndex = randomInteger(1, shuffled.length - 1);
    [shuffled[0], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[0]];
  }

  return shuffled;
}

function normalizePhone(value) {
  let phone = String(value || "").replace(/[^\d+]/g, "");
  if (phone.startsWith("+")) phone = phone.slice(1);
  if (phone.startsWith("00")) phone = phone.slice(2);
  phone = phone.replace(/\D/g, "");

  if (phone.length < 8 || phone.length > 15) {
    return { valid: false, phone };
  }

  return { valid: true, phone };
}

function sanitizeName(value) {
  return String(value || "").trim().replace(/\s+/g, " ").slice(0, 80);
}

function isUnavailableNumberError(error) {
  const message = String(error?.message || error || "").toLowerCase();
  return message.includes("invalid or unavailable whatsapp number") ||
    message.includes("phone number shared via url is invalid") ||
    message.includes("phone number shared via url is not valid") ||
    message.includes("number is not available on whatsapp") ||
    message.includes("invalid phone number") ||
    message.includes("couldn't find this account") ||
    message.includes("could not find this account") ||
    message.includes("couldn't find this phone number") ||
    message.includes("could not find this phone number") ||
    message.includes("isn't on whatsapp") ||
    message.includes("is not on whatsapp") ||
    message.includes("not a whatsapp user") ||
    message.includes("not on whatsapp");
}

function makeUnavailableNumberError(error) {
  const unavailable = new Error(normalizeSkipReason(error));
  unavailable.skipped = true;
  return unavailable;
}

function normalizeSkipReason(error) {
  const message = String(error?.message || error || "").trim();
  if (!message || isUnavailableNumberError(message)) {
    return "Number is not available on WhatsApp.";
  }
  return message.slice(0, 180);
}

function addLog(state, level, message, phone = "") {
  state.logs.unshift({
    id: makeId(),
    at: new Date().toISOString(),
    level,
    message,
    phone
  });
  state.logs = state.logs.slice(0, LOG_LIMIT);
}

function rememberSkippedContact(state, item) {
  const now = Date.now();
  state.skippedContacts ||= [];
  state.skippedContacts.unshift({
    id: makeId(),
    name: sanitizeName(item.name),
    phone: String(item.phone || "").trim(),
    status: "skipped",
    reason: item.reason || "Skipped.",
    source: item.source || "manual",
    createdAt: now,
    updatedAt: now
  });
  state.skippedContacts = state.skippedContacts.slice(0, 200);
}

function randomInteger(min, max) {
  const safeMin = Math.ceil(Math.min(min, max));
  const safeMax = Math.floor(Math.max(min, max));
  return Math.floor(Math.random() * (safeMax - safeMin + 1)) + safeMin;
}

function clampInteger(value, min, max, fallback) {
  const number = Number.parseInt(value, 10);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function formatDuration(seconds) {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return remainder ? `${minutes}m ${remainder}s` : `${minutes}m`;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function todayKey() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function makeId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
