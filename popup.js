const dom = {};
let latestState = null;
let queueDetailFilter = "all";

document.addEventListener("DOMContentLoaded", () => {
  cacheDom();
  createTemplateInputs();
  bindEvents();
  refreshState();
  setInterval(refreshState, 2000);
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === "STATE_UPDATED") {
    latestState = message.state;
    renderState(message.state);
  }
});

function cacheDom() {
  [
    "statusPill",
    "startBtn",
    "pauseBtn",
    "stopBtn",
    "clearQueueBtn",
    "optInCheck",
    "nextRunText",
    "pendingCount",
    "sentCount",
    "failedCount",
    "skippedCount",
    "currentNumber",
    "queueDetailsSummary",
    "queueDetailsList",
    "csvInput",
    "manualPhones",
    "addManualBtn",
    "minDelay",
    "maxDelay",
    "dailyLimit",
    "breakEvery",
    "breakMin",
    "breakMax",
    "saveSettingsBtn",
    "templatesWrap",
    "saveTemplatesBtn",
    "attachmentInput",
    "attachmentInfo",
    "clearAttachmentBtn",
    "logsArea",
    "clearLogsBtn"
  ].forEach((id) => {
    dom[id] = document.getElementById(id);
  });
}

function createTemplateInputs() {
  dom.templatesWrap.innerHTML = "";
  for (let index = 0; index < 5; index += 1) {
    const label = document.createElement("label");
    label.className = "field-label";
    label.textContent = `Template ${index + 1}`;

    const textarea = document.createElement("textarea");
    textarea.id = `template-${index}`;
    textarea.className = "textarea mt-1";
    textarea.rows = 3;
    textarea.title = "Write a message template. {name} uses the CSV name or 'there' for manually pasted numbers.";
    textarea.placeholder = "Hello {name}, we have an offer for you.";
    label.appendChild(textarea);
    dom.templatesWrap.appendChild(label);
  }
}

function bindEvents() {
  dom.startBtn.addEventListener("click", async () => {
    if (!dom.optInCheck.checked) {
      toast("Please confirm opt-in before starting.", "warn");
      return;
    }
    await saveSettings();
    await saveTemplates();
    const response = await sendMessage("START_QUEUE", { optInConfirmed: true });
    handleResponse(response, "Queue started.");
  });

  dom.pauseBtn.addEventListener("click", async () => {
    const type = latestState?.status === "paused" ? "RESUME_QUEUE" : "PAUSE_QUEUE";
    const label = latestState?.status === "paused" ? "Queue resumed." : "Queue paused.";
    handleResponse(await sendMessage(type), label);
  });

  dom.stopBtn.addEventListener("click", async () => {
    handleResponse(await sendMessage("STOP_QUEUE"), "Queue stopped.");
  });

  dom.clearQueueBtn.addEventListener("click", async () => {
    handleResponse(await sendMessage("CLEAR_QUEUE"), "Queue cleared.");
  });

  dom.csvInput.addEventListener("change", handleCsvUpload);
  bindQueueDetailFilters();
  dom.addManualBtn.addEventListener("click", handleManualAdd);
  dom.saveSettingsBtn.addEventListener("click", async () => handleResponse(await saveSettings(), "Settings saved."));
  dom.saveTemplatesBtn.addEventListener("click", async () => handleResponse(await saveTemplates(), "Templates saved."));
  dom.attachmentInput.addEventListener("change", handleAttachmentUpload);
  dom.clearAttachmentBtn.addEventListener("click", async () => {
    dom.attachmentInput.value = "";
    handleResponse(await sendMessage("CLEAR_ATTACHMENT"), "Attachment cleared.");
  });
  dom.clearLogsBtn.addEventListener("click", async () => handleResponse(await sendMessage("CLEAR_LOGS"), "Logs cleared."));
}

function bindQueueDetailFilters() {
  document.querySelectorAll(".queue-filter").forEach((button) => {
    button.addEventListener("click", () => {
      queueDetailFilter = button.dataset.filter || "all";
      renderQueueDetails(latestState?.queue || [], latestState?.skippedContacts || []);
    });
  });
}

async function handleCsvUpload(event) {
  const [file] = event.target.files || [];
  if (!file) return;

  Papa.parse(file, {
    header: true,
    skipEmptyLines: "greedy",
    complete: async (result) => {
      if (result.errors?.length) {
        toast(`CSV warning: ${result.errors[0].message}`, "warn");
      }

      const contacts = result.data
        .map((row) => ({
          name: valueFromRow(row, "Name"),
          phone: valueFromRow(row, "Phone")
        }))
        .filter((contact) => contact.name || contact.phone);

      const response = await sendMessage("ADD_CONTACTS", { contacts, source: "csv" });
      handleResponse(response, `${response?.added || 0} contacts added from CSV.`);
      event.target.value = "";
    },
    error: (error) => toast(error.message || "Unable to parse CSV.", "error")
  });
}

async function handleManualAdd() {
  const contacts = parseBulkPhones(dom.manualPhones.value).map((phone) => ({ name: "", phone }));
  if (!contacts.length) {
    toast("Paste at least one phone number.", "warn");
    return;
  }

  const response = await sendMessage("ADD_CONTACTS", { contacts, source: "manual" });
  handleResponse(response, `${response?.added || 0} number${response?.added === 1 ? "" : "s"} added.`);
  if (response?.added) {
    dom.manualPhones.value = "";
  }
}

async function handleAttachmentUpload(event) {
  const [file] = event.target.files || [];
  if (!file) return;

  const maxBytes = 12 * 1024 * 1024;
  if (file.size > maxBytes) {
    event.target.value = "";
    toast("Attachment must be 12 MB or smaller for reliable extension storage.", "warn");
    return;
  }

  const dataUrl = await readFileAsDataUrl(file);
  const response = await sendMessage("SET_ATTACHMENT", {
    attachment: {
      name: file.name,
      type: file.type || guessMimeType(file.name),
      size: file.size,
      dataUrl
    }
  });
  handleResponse(response, "Attachment saved.");
}

async function saveSettings() {
  return sendMessage("SAVE_SETTINGS", {
    settings: {
      minDelaySeconds: numberValue(dom.minDelay, 10),
      maxDelaySeconds: numberValue(dom.maxDelay, 25),
      dailyLimit: numberValue(dom.dailyLimit, 75),
      breakEvery: numberValue(dom.breakEvery, 20),
      breakMinSeconds: numberValue(dom.breakMin, 300),
      breakMaxSeconds: numberValue(dom.breakMax, 600),
      requireOptIn: true
    }
  });
}

async function saveTemplates() {
  const templates = Array.from({ length: 5 }, (_, index) => {
    return document.getElementById(`template-${index}`).value;
  });
  return sendMessage("SAVE_TEMPLATES", { templates });
}

async function refreshState() {
  const response = await sendMessage("GET_STATE");
  if (response?.ok) {
    latestState = response.state;
    renderState(response.state);
  }
}

function renderState(state) {
  if (!state) return;

  const status = state.status || "idle";
  dom.statusPill.textContent = titleCase(status);
  dom.statusPill.className = `rounded-full border px-3 py-1 text-xs font-medium ${statusClass(status)}`;

  const counts = countQueue(state.queue || []);
  dom.pendingCount.textContent = String(counts.pending);
  dom.sentCount.textContent = String(state.counters?.sent || 0);
  dom.failedCount.textContent = String(state.counters?.failed || 0);
  dom.skippedCount.textContent = String(state.counters?.skipped || 0);
  dom.currentNumber.textContent = state.current?.phone ? `${state.current.phone}${state.current.name ? ` (${state.current.name})` : ""}` : "None";
  dom.nextRunText.textContent = state.run?.nextAt ? `Next: ${formatTime(state.run.nextAt)}` : "No scheduled send";

  dom.pauseBtn.textContent = status === "paused" ? "Resume" : "Pause";
  dom.startBtn.disabled = ["running", "paused"].includes(status);
  dom.pauseBtn.disabled = !["running", "paused"].includes(status);
  dom.stopBtn.disabled = !["running", "paused"].includes(status);

  const settings = state.settings || {};
  setIfNotFocused(dom.minDelay, settings.minDelaySeconds ?? 10);
  setIfNotFocused(dom.maxDelay, settings.maxDelaySeconds ?? 25);
  setIfNotFocused(dom.dailyLimit, settings.dailyLimit ?? 75);
  setIfNotFocused(dom.breakEvery, settings.breakEvery ?? 20);
  setIfNotFocused(dom.breakMin, settings.breakMinSeconds ?? 300);
  setIfNotFocused(dom.breakMax, settings.breakMaxSeconds ?? 600);

  (state.templates || []).slice(0, 5).forEach((template, index) => {
    const input = document.getElementById(`template-${index}`);
    setIfNotFocused(input, template);
  });

  if (state.attachment?.name) {
    dom.attachmentInfo.textContent = `${state.attachment.name} (${formatBytes(state.attachment.size)})`;
  } else {
    dom.attachmentInfo.textContent = "No attachment selected";
  }

  renderQueueDetails(state.queue || [], state.skippedContacts || []);
  renderLogs(state.logs || []);
}

function renderQueueDetails(queue, skippedContacts = []) {
  const items = normalizeQueueDetailItems(queue, skippedContacts);
  const counts = countDetailStatuses(items);
  const visible = items.filter((item) => detailMatchesFilter(item, queueDetailFilter));

  updateQueueFilterButtons(counts);
  dom.queueDetailsSummary.textContent = `${visible.length}/${items.length} shown`;
  dom.queueDetailsList.innerHTML = "";

  if (!visible.length) {
    const empty = document.createElement("p");
    empty.className = "p-3 text-xs text-slate-500";
    empty.textContent = items.length ? "No numbers in this status." : "No queue details yet.";
    dom.queueDetailsList.appendChild(empty);
    return;
  }

  visible.slice(0, 120).forEach((item) => {
    const row = document.createElement("div");
    row.className = "queue-detail-row";

    const content = document.createElement("div");
    content.className = "min-w-0";

    const phone = document.createElement("p");
    phone.className = "queue-detail-phone truncate";
    phone.textContent = item.phone || "Unknown number";

    const meta = document.createElement("p");
    meta.className = "queue-detail-meta truncate";
    meta.textContent = queueDetailMeta(item);

    content.append(phone, meta);

    const note = queueDetailNote(item);
    if (note) {
      const noteEl = document.createElement("p");
      noteEl.className = "queue-detail-note";
      noteEl.textContent = note;
      content.appendChild(noteEl);
    }

    const badge = document.createElement("span");
    badge.className = `queue-status-badge ${queueStatusClass(item.status)}`;
    badge.textContent = statusLabel(item.status);

    row.append(content, badge);
    dom.queueDetailsList.appendChild(row);
  });
}

function renderLogs(logs) {
  dom.logsArea.innerHTML = "";
  if (!logs.length) {
    const empty = document.createElement("p");
    empty.className = "p-3 text-xs text-slate-500";
    empty.textContent = "No logs yet.";
    dom.logsArea.appendChild(empty);
    return;
  }

  logs.slice(0, 80).forEach((log) => {
    const row = document.createElement("div");
    row.className = "log-row";

    const badge = document.createElement("span");
    badge.className = `log-badge ${logLevelClass(log.level)}`;
    badge.textContent = (log.level || "info").toUpperCase();

    const content = document.createElement("div");
    content.className = "min-w-0";

    const text = document.createElement("p");
    text.className = "truncate text-xs text-slate-200";
    text.textContent = log.message || "";

    const meta = document.createElement("p");
    meta.className = "mt-1 text-[11px] text-slate-500";
    meta.textContent = `${formatTime(log.at)}${log.phone ? ` - ${log.phone}` : ""}`;

    content.append(text, meta);
    row.append(badge, content);
    dom.logsArea.appendChild(row);
  });
}

function countQueue(queue) {
  return queue.reduce(
    (acc, item) => {
      if (item.status === "pending" || item.status === "sending") acc.pending += 1;
      return acc;
    },
    { pending: 0 }
  );
}

function normalizeQueueDetailItems(queue, skippedContacts) {
  const queued = queue.map((item) => ({
    ...item,
    status: item.status || "pending",
    updatedAt: item.updatedAt || item.createdAt || item.sentAt || Date.now()
  }));

  const skipped = skippedContacts.map((item) => ({
    ...item,
    status: "skipped",
    updatedAt: item.updatedAt || item.createdAt || Date.now()
  }));

  return [...queued, ...skipped].sort((left, right) => {
    const leftTime = left.sentAt || left.updatedAt || left.createdAt || 0;
    const rightTime = right.sentAt || right.updatedAt || right.createdAt || 0;
    return rightTime - leftTime;
  });
}

function countDetailStatuses(items) {
  return items.reduce((acc, item) => {
    const key = item.status === "sending" ? "pending" : item.status || "pending";
    acc.all += 1;
    acc[key] = (acc[key] || 0) + 1;
    return acc;
  }, { all: 0, pending: 0, sent: 0, failed: 0, skipped: 0 });
}

function detailMatchesFilter(item, filter) {
  if (filter === "all") return true;
  if (filter === "pending") return item.status === "pending" || item.status === "sending";
  return item.status === filter;
}

function updateQueueFilterButtons(counts) {
  document.querySelectorAll(".queue-filter").forEach((button) => {
    const filter = button.dataset.filter || "all";
    const label = statusLabel(filter);
    button.textContent = `${label} ${counts[filter] || 0}`;
    button.classList.toggle("active", filter === queueDetailFilter);
  });
}

function queueDetailMeta(item) {
  const parts = [];
  if (item.name) parts.push(item.name);
  if (item.source) parts.push(item.source);
  if (item.attempts) parts.push(`${item.attempts} attempt${item.attempts === 1 ? "" : "s"}`);
  const time = item.sentAt || item.updatedAt || item.createdAt;
  if (time) parts.push(formatTime(time));
  return parts.join(" - ") || "No extra details";
}

function queueDetailNote(item) {
  if (item.status === "failed") return item.error || "Failed without an error message.";
  if (item.status === "skipped") return item.reason || item.error || "Skipped.";
  if (item.status === "sending") return "Currently sending.";
  if (item.status === "pending") return "Waiting in queue.";
  if (item.status === "sent") return "Message sent successfully.";
  return "";
}

function statusLabel(status) {
  const labels = {
    all: "All",
    pending: "Pending",
    sending: "Sending",
    sent: "Sent",
    failed: "Failed",
    skipped: "Skipped"
  };
  return labels[status] || titleCase(status);
}

function queueStatusClass(status) {
  const classes = {
    sending: "bg-amber-950 text-amber-300",
    pending: "bg-slate-800 text-slate-300",
    sent: "bg-emerald-950 text-emerald-300",
    failed: "bg-rose-950 text-rose-300",
    skipped: "bg-amber-950 text-amber-300"
  };
  return classes[status] || classes.pending;
}

function valueFromRow(row, key) {
  const direct = row?.[key];
  if (direct !== undefined) return String(direct).trim();
  const lowerKey = key.toLowerCase();
  const found = Object.keys(row || {}).find((name) => name.toLowerCase().trim() === lowerKey);
  return found ? String(row[found]).trim() : "";
}

function parseBulkPhones(text) {
  return String(text || "")
    .split(/[\n,;\t]+/)
    .map((value) => value.trim())
    .filter(Boolean)
    .map((value) => value.replace(/[^\d+]/g, ""))
    .filter(Boolean);
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("Unable to read attachment."));
    reader.readAsDataURL(file);
  });
}

function sendMessage(type, payload = {}) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type, ...payload }, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(response);
    });
  });
}

function handleResponse(response, successMessage) {
  if (!response?.ok) {
    toast(response?.error || "Action failed.", "error");
    return;
  }
  if (response.state) {
    latestState = response.state;
    renderState(response.state);
  }
  if (successMessage) toast(successMessage, "success");
}

function toast(message, level = "info") {
  const log = {
    level,
    message,
    at: new Date().toISOString()
  };
  renderLogs([log, ...(latestState?.logs || [])]);
}

function numberValue(input, fallback) {
  const value = Number.parseInt(input.value, 10);
  return Number.isFinite(value) ? value : fallback;
}

function setIfNotFocused(input, value) {
  if (document.activeElement !== input) {
    input.value = value ?? "";
  }
}

function statusClass(status) {
  const classes = {
    running: "border-emerald-700 bg-emerald-950 text-emerald-200",
    paused: "border-amber-700 bg-amber-950 text-amber-200",
    stopped: "border-rose-700 bg-rose-950 text-rose-200",
    idle: "border-slate-700 bg-slate-900 text-slate-300"
  };
  return classes[status] || classes.idle;
}

function logLevelClass(level) {
  const classes = {
    success: "bg-emerald-950 text-emerald-300",
    warn: "bg-amber-950 text-amber-300",
    error: "bg-rose-950 text-rose-300",
    info: "bg-slate-800 text-slate-300"
  };
  return classes[level] || classes.info;
}

function titleCase(value) {
  return String(value || "idle").replace(/^\w/, (letter) => letter.toUpperCase());
}

function formatTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Unknown";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function formatBytes(bytes = 0) {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const power = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** power).toFixed(power ? 1 : 0)} ${units[power]}`;
}

function guessMimeType(fileName) {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".doc")) return "application/msword";
  if (lower.endsWith(".docx")) return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  if (lower.endsWith(".xls")) return "application/vnd.ms-excel";
  if (lower.endsWith(".xlsx")) return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  if (lower.endsWith(".txt")) return "text/plain";
  return "application/octet-stream";
}
