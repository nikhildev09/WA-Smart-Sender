(() => {
  const CONTENT_VERSION = "1.5.7";
  const previousContent = window.__waSmartSenderContent;

  if (previousContent?.version === CONTENT_VERSION) return;

  if (previousContent?.listener) {
    try {
      chrome.runtime.onMessage.removeListener(previousContent.listener);
    } catch (error) {
      // A previous listener may belong to an older extension context after reload.
    }
  }

  const runtime = {
    cancelled: Boolean(previousContent?.runtime?.cancelled),
    sending: false,
    preparedPhone: "",
    preparedMarker: "",
    openingPhone: "",
    openingMarker: ""
  };

  const messageListener = (message, sender, sendResponse) => {
    if (message?.type === "WA_PING") {
      sendResponse({ ok: true, version: CONTENT_VERSION });
      return false;
    }

    if (message?.type === "WA_CANCEL") {
      runtime.cancelled = true;
      hideLoadingOverlay();
      sendResponse({ ok: true });
      return false;
    }

    if (message?.type === "WA_SHOW_LOADING") {
      runtime.openingPhone = normalizePhone(message.phone || "");
      runtime.openingMarker = getActiveChatMarker();
      runtime.preparedPhone = "";
      runtime.preparedMarker = "";
      showLoadingOverlay(message.message || "Opening chat");
      sendResponse({ ok: true });
      return false;
    }

    if (message?.type === "WA_HIDE_LOADING") {
      hideLoadingOverlay();
      sendResponse({ ok: true });
      return false;
    }

    if (message?.type === "WA_CONFIRM_CHAT") {
      runtime.cancelled = false;
      confirmPreparedChat(message.phone, {
        allowRouteMatch: Boolean(message.allowRouteMatch)
      })
        .then((result) => sendResponse(result))
        .catch((error) => {
          sendResponse({
            ok: false,
            cancelled: Boolean(error.cancelled),
            skipped: isUnavailableNumberError(error),
            error: error.message || "Unable to confirm WhatsApp chat."
          });
        });
      return true;
    }

    if (message?.type === "WA_PREPARE_CHAT") {
      runtime.cancelled = false;
      prepareChat(message.phone)
        .then((result) => sendResponse(result))
        .catch((error) => {
          sendResponse({
            ok: false,
            cancelled: Boolean(error.cancelled),
            skipped: isUnavailableNumberError(error),
            error: error.message || "Unable to prepare WhatsApp chat."
          });
        });
      return true;
    }

    if (message?.type === "WA_SEND_MESSAGE") {
      if (runtime.sending) {
        sendResponse({ ok: false, error: "A WhatsApp send is already in progress." });
        return false;
      }

      runtime.cancelled = false;
      runtime.sending = true;
      sendWhatsAppMessage(message.payload)
        .then((result) => sendResponse(result))
        .catch((error) => {
          sendResponse({
            ok: false,
            cancelled: Boolean(error.cancelled),
            skipped: isUnavailableNumberError(error),
            error: error.message || "WhatsApp automation failed."
          });
        })
        .finally(() => {
          runtime.sending = false;
        });
      return true;
    }

    return false;
  };

  chrome.runtime.onMessage.addListener(messageListener);
  window.__waSmartSenderContent = {
    version: CONTENT_VERSION,
    listener: messageListener,
    runtime
  };

  async function sendWhatsAppMessage(payload) {
    assertAllowedPage();
    const phone = normalizePhone(payload.contact?.phone);
    if (!phone) {
      throw new Error("Missing phone number.");
    }

    if (payload.preparedChat && isPreparedForPhone(phone)) {
      await waitForChatComposer({ ignoreInvalid: true });
    } else {
      await prepareChat(phone);
    }

    await waitForChatComposer({ ignoreInvalid: true });
    ensureNotCancelled();

    if (payload.attachment?.dataUrl) {
      const attached = await attachFile(payload.attachment);
      ensureNotCancelled();

      const captionBox = findCaptionComposer();
      if (captionBox && payload.message) {
        await clearAndPaste(captionBox, payload.message);
        await ensureSingleComposerMessage(captionBox, payload.message);
      }

      const sendButton = await waitFor(() => findAttachmentSendButton(), {
        timeoutMs: 30000,
        label: "attachment send button"
      });
      safeClick(sendButton);
      await waitForAttachmentToLeave();
      await waitAfterSend();

      if (!captionBox && payload.message) {
        await waitForChatComposer({ ignoreInvalid: true });
        const composer = await waitFor(() => findMessageComposer(), {
          timeoutMs: 30000,
          label: "message composer after attachment",
          ignoreInvalid: true
        });
        await clearAndPaste(composer, payload.message);
        await ensureSingleComposerMessage(composer, payload.message);
        const textSend = await waitFor(() => {
          const button = findSendButton(document);
          return button && composerHasText(composer) ? button : null;
        }, {
          timeoutMs: 15000,
          label: "message send button"
        });
        safeClick(textSend);
        await waitForTextMessageSent(composer, payload.message);
        await waitAfterSend();
      }

      return { ok: true, status: attached ? "sent-with-attachment" : "sent" };
    }

    const composer = await waitFor(() => findMessageComposer(), {
      timeoutMs: 30000,
      label: "message composer",
      ignoreInvalid: true
    });
    await clearAndPaste(composer, payload.message);
    await ensureSingleComposerMessage(composer, payload.message);
    const sendButton = await waitFor(() => {
      const button = findSendButton(document);
      return button && composerHasText(composer) ? button : null;
    }, {
      timeoutMs: 15000,
      label: "send button"
    });
    safeClick(sendButton);
    await waitForTextMessageSent(composer, payload.message);
    await waitAfterSend();
    return { ok: true, status: "sent" };
  }

  async function prepareChat(phone) {
    assertAllowedPage();
    ensureNotCancelled();

    const normalized = normalizePhone(phone);
    if (!normalized) {
      throw new Error("Missing phone number.");
    }

    if (isPreparedForPhone(normalized)) {
      return { ok: true, reused: true, method: "persistent-current-chat" };
    }

    await waitUntilLoggedIn();
    await closeCommonDialogs();

    const opened = await openChatWithInternalRouting(normalized);
    if (!opened) {
      throw new Error(`WhatsApp internal route could not open chat for ${normalized}.`);
    }

    rememberPreparedChat(normalized);
    return { ok: true, method: "internal-direct-route" };
  }

  async function confirmPreparedChat(phone, options = {}) {
    const normalized = normalizePhone(phone);
    if (!normalized) {
      throw new Error("Missing phone number.");
    }

    const previousMarker = runtime.openingPhone === normalized ? runtime.openingMarker : "";
    await waitForVerifiedChatOpen(normalized, previousMarker, {
      timeoutMs: 30000,
      allowRouteMatch: options.allowRouteMatch
    });
    rememberPreparedChat(normalized);
    hideLoadingOverlay();
    return { ok: true, method: "confirmed-open-chat" };
  }

  async function openChatWithInternalRouting(phone) {
    showLoadingOverlay(`Opening chat ${phone}`);
    const previousMarker = getActiveChatMarker();
    runtime.openingPhone = phone;
    runtime.openingMarker = previousMarker;
    try {
      const errors = [];

      try {
        if (await routeByHistoryApi(phone, previousMarker)) return true;
      } catch (error) {
        errors.push(error);
      }

      try {
        if (await routeBySameOriginAnchor(phone, previousMarker)) return true;
      } catch (error) {
        errors.push(error);
      }

      if (errors.length) throw errors[errors.length - 1];
      return false;
    } finally {
      hideLoadingOverlay();
    }
  }

  async function routeByHistoryApi(phone, previousMarker) {
    const previousUrl = location.href;
    const targetPath = `/send?phone=${encodeURIComponent(phone)}&app_absent=0`;
    const targetUrl = `${location.origin}${targetPath}`;

    if (location.href !== targetUrl) {
      history.pushState({ ...(history.state || {}), waSmartSender: true, phone }, "", targetPath);
      window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
      window.dispatchEvent(new Event("locationchange"));
    }

    await humanPause(500, 1200);
    try {
      const opened = await waitForDirectChatOpen(phone, previousMarker, {
        timeoutMs: 8000
      });

      if (!opened && location.href === targetUrl && previousUrl !== targetUrl) {
        history.replaceState(history.state, "", previousUrl);
      }

      return Boolean(opened);
    } catch (error) {
      if (location.href === targetUrl && previousUrl !== targetUrl) {
        history.replaceState(history.state, "", previousUrl);
      }
      throw error;
    }
  }

  async function routeBySameOriginAnchor(phone, previousMarker) {
    const link = document.createElement("a");
    link.href = `${location.origin}/send?phone=${encodeURIComponent(phone)}&app_absent=0`;
    link.target = "_self";
    link.rel = "noopener";
    link.style.cssText = "position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;";
    document.body.appendChild(link);
    safeClick(link);
    link.remove();

    return Boolean(await waitForDirectChatOpen(phone, previousMarker, {
      timeoutMs: 12000
    }));
  }

  async function waitForDirectChatOpen(phone, previousMarker, options = {}) {
    return waitForVerifiedChatOpen(phone, previousMarker, {
      timeoutMs: options.timeoutMs || 12000
    });
  }

  async function waitForVerifiedChatOpen(phone, previousMarker, options = {}) {
    const normalized = normalizePhone(phone);
    return waitForDomResult(() => {
      const invalid = detectInvalidChat();
      if (invalid) throw new Error(invalid);

      return findVerifiedChatComposer(normalized, previousMarker, options);
    }, {
      timeoutMs: options.timeoutMs || 12000,
      label: `direct WhatsApp chat route for ${normalized}`
    }).catch((error) => {
      throw error;
    });
  }

  async function waitForChatComposer(options = {}) {
    const start = Date.now();
    return waitFor(() => {
      const composer = findMessageComposer();
      if (composer) return composer;

      if (Date.now() - start > 12000 && detectLoggedOut()) {
        throw new Error("WhatsApp Web is not logged in. Scan the QR code and try again.");
      }

      return null;
    }, {
      timeoutMs: 90000,
      label: "WhatsApp chat composer",
      ignoreInvalid: options.ignoreInvalid
    });
  }

  async function waitUntilLoggedIn() {
    const started = Date.now();
    while (Date.now() - started < 90000) {
      ensureNotCancelled();
      if (!detectLoggedOut() && document.body?.innerText) return;
      await sleep(500);
    }

    throw new Error("Timed out waiting for WhatsApp login.");
  }

  async function attachFile(attachment) {
    const file = await dataUrlToFile(attachment);
    let input = chooseAttachmentInput(file);

    if (!input) {
      const attachButton = await waitFor(() => findAttachButton(), {
        timeoutMs: 20000,
        label: "attach button"
      });

      safeClick(attachButton);
      await sleep(900);
      ensureNotCancelled();
      input = await waitFor(() => chooseAttachmentInput(file), {
        timeoutMs: 15000,
        label: "attachment file input"
      });
    }

    setInputFiles(input, file);

    await waitFor(() => findAttachmentPreviewRoot() || findAttachmentSendButton(), {
      timeoutMs: 45000,
      label: "attachment preview"
    });
    await sleep(1000);
    return true;
  }

  async function clearAndPaste(editable, text) {
    ensureNotCancelled();
    const targetText = String(text || "");
    focusEditable(editable);
    await clearEditable(editable);

    if (!targetText) {
      dispatchInput(editable, "", "deleteContentBackward");
      await sleep(150);
      return;
    }

    insertPlainText(editable, targetText);
    await sleep(250);

    if (!composerHasText(editable)) {
      forceSetEditableText(editable, targetText);
    }

    await ensureSingleComposerMessage(editable, targetText);
    dispatchInput(editable, targetText, "insertText");
    await sleep(250);
  }

  async function ensureSingleComposerMessage(editable, targetText) {
    const target = String(targetText || "");
    if (!target || !composerHasRepeatedMessage(editable, target)) return;

    await clearEditable(editable);
    insertPlainText(editable, target);
    await sleep(200);

    if (composerHasRepeatedMessage(editable, target)) {
      forceSetEditableText(editable, target);
    }
  }

  async function waitForTextMessageSent(composer, message) {
    const target = normalizeComparableMessage(message);
    return waitFor(() => {
      const currentComposer = document.contains(composer) ? composer : findMessageComposer();
      const currentText = normalizedEditableText(currentComposer);
      if (!currentText) return true;
      if (target && outgoingMessageExists(target)) return true;
      return null;
    }, {
      timeoutMs: 25000,
      intervalMs: 300,
      label: "message to leave the composer",
      ignoreInvalid: true
    });
  }

  function insertPlainText(editable, text) {
    focusEditable(editable);
    if (!text) {
      dispatchInput(editable, "", "insertText");
      return;
    }

    for (const part of text.split(/(\n)/)) {
      if (!part) continue;
      if (part === "\n") {
        document.execCommand("insertLineBreak", false);
      } else {
        document.execCommand("insertText", false, part);
      }
    }
    dispatchInput(editable, text, "insertText");
  }

  function focusEditable(editable) {
    safeClick(editable);
    editable.focus();
  }

  async function clearEditable(editable) {
    selectEditableContents(editable);
    document.execCommand("delete", false);
    editable.dispatchEvent(new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Backspace",
      code: "Backspace",
      composed: true
    }));
    dispatchInput(editable, "", "deleteContentBackward");
    await sleep(80);

    if (!composerHasText(editable)) return;

    selectEditableContents(editable);
    document.execCommand("delete", false);
    dispatchInput(editable, "", "deleteContentBackward");
    await sleep(80);
  }

  function forceSetEditableText(editable, text) {
    editable.textContent = "";
    editable.appendChild(document.createTextNode(text));
    dispatchInput(editable, text, "insertText");
  }

  function findMessageComposer() {
    const direct = firstVisible([
      'footer div[contenteditable="true"][role="textbox"]',
      'footer [contenteditable="true"][data-lexical-editor="true"]',
      'footer div[contenteditable="true"][data-tab]',
      'div[aria-label="Type a message"]'
    ]);
    if (direct && isLikelyMessageComposer(direct)) return direct;

    return Array.from(document.querySelectorAll('div[contenteditable="true"][role="textbox"], div[contenteditable="true"][data-tab]'))
      .filter(isVisible)
      .find(isLikelyMessageComposer) || null;
  }

  function isLikelyMessageComposer(element) {
    if (!element) return false;
    const label = elementLabel(element);
    if (label.includes("search") || label.includes("find") || label.includes("name or number")) return false;
    if (label.includes("message")) return true;
    if (element.closest("footer")) return true;
    return Boolean(element.closest("main") && !element.closest("#side, [data-testid='chat-list']"));
  }

  function findCaptionComposer() {
    const root = findAttachmentPreviewRoot();
    if (!root) return null;
    return firstVisible([
      'div[contenteditable="true"][role="textbox"]',
      '[contenteditable="true"][data-lexical-editor="true"]',
      'div[contenteditable="true"][data-tab]'
    ], root);
  }

  function findAttachButton() {
    const direct = firstVisible([
      'button[aria-label="Attach"]',
      'button[title="Attach"]',
      'button[aria-label="More"]',
      'button[title="More"]',
      'button[aria-label="Menu"]',
      'button[title="Attach"]',
      'div[title="Attach"][role="button"]',
      'div[aria-label="Attach"][role="button"]',
      'div[aria-label="More"][role="button"]',
      'span[data-icon="clip"]',
      'span[data-icon="plus"]',
      'span[data-icon="attach-menu-plus"]',
      'span[data-icon="plus-rounded"]'
    ]);
    return direct ? nearestClickable(direct) : null;
  }

  function chooseAttachmentInput(file) {
    const inputs = Array.from(document.querySelectorAll('input[type="file"]'))
      .filter((input) => !input.disabled);
    if (!inputs.length) return null;

    const ranked = inputs
      .map((input) => ({ input, score: scoreAttachmentInput(input, file) }))
      .filter((entry) => entry.score > 0)
      .sort((left, right) => right.score - left.score);

    return ranked[0]?.input || null;
  }

  function scoreAttachmentInput(input, file) {
    const accept = String(input.accept || "").toLowerCase();
    const type = String(file.type || "").toLowerCase();
    const name = String(file.name || "").toLowerCase();
    const isImage = type.startsWith("image/") || /\.(png|jpe?g|gif|webp|bmp)$/i.test(name);
    const isPdf = type === "application/pdf" || name.endsWith(".pdf");
    const isDocument = !isImage || isPdf;

    if (isImage && accept.includes("image")) return 100;
    if (isDocument && (accept.includes("*") || accept.includes("application") || accept.includes(".pdf") || accept.includes(".doc"))) return 95;
    if (isPdf && accept.includes("pdf")) return 100;
    if (!accept) return 40;
    if (accept.includes("*")) return 35;
    return 0;
  }

  function findAttachmentPreviewRoot() {
    const specific = firstVisible([
      '[data-testid="media-editor"]',
      '[data-testid="document-editor"]',
      '[data-animate-media-viewer="true"]',
      '[data-animate-modal-popup="true"]',
      '[data-animate-modal-body="true"]'
    ]);

    if (specific && previewLooksLikeAttachment(specific)) return specific;

    return Array.from(document.querySelectorAll('[role="dialog"]'))
      .filter(isVisible)
      .find(previewLooksLikeAttachment) || null;
  }

  function previewLooksLikeAttachment(root) {
    return Boolean(root.querySelector(
      'span[data-icon="send"], button[aria-label="Send"], button[aria-label="Send message"], [data-testid="send"], [data-testid="compose-btn-send"], [contenteditable="true"], img, video'
    ));
  }

  function findAttachmentSendButton() {
    const previewRoot = findAttachmentPreviewRoot();
    if (!previewRoot) return null;
    return findSendButton(previewRoot);
  }

  function findSendButton(root = document) {
    const direct = firstVisible([
      'button[aria-label="Send"]',
      'button[aria-label="Send message"]',
      'button[data-testid="compose-btn-send"]',
      'button[data-testid="send"]',
      'div[role="button"][aria-label="Send"]',
      'div[role="button"][aria-label="Send message"]',
      '[data-testid="compose-btn-send"]',
      '[data-testid="send"]',
      'span[data-icon="send"]'
    ], root);
    return direct ? nearestClickable(direct) : null;
  }

  function setInputFiles(input, file) {
    const transfer = new DataTransfer();
    transfer.items.add(file);

    try {
      input.files = transfer.files;
    } catch (error) {
      Object.defineProperty(input, "files", {
        configurable: true,
        get: () => transfer.files
      });
    }

    input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    input.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  }

  function normalizePhone(value) {
    return String(value || "").replace(/\D/g, "");
  }

  function isPreparedForPhone(phone) {
    const composer = findMessageComposer();
    if (!composer || runtime.preparedPhone !== phone || !runtime.preparedMarker) return false;
    return runtime.preparedMarker === getActiveChatMarker();
  }

  function rememberPreparedChat(phone) {
    runtime.preparedPhone = phone;
    runtime.preparedMarker = getActiveChatMarker();
    runtime.openingPhone = "";
    runtime.openingMarker = "";
  }

  function findVerifiedChatComposer(phone, previousMarker, options = {}) {
    const composer = findMessageComposer();
    if (!composer) return null;

    if (activeChatMatchesPhone(phone)) return composer;

    const nextMarker = getActiveChatMarker();
    if (previousMarker && nextMarker && nextMarker !== previousMarker) {
      return composer;
    }

    if (options.allowRouteMatch && routeMatchesPhone(phone)) {
      return composer;
    }

    return null;
  }

  function activeChatMatchesPhone(phone) {
    const target = normalizePhone(phone);
    if (!target) return false;

    return getConversationHeaderCandidates().some((value) => {
      const digits = normalizePhone(value);
      return digits.length >= 7 && phonesLookSame(digits, target);
    });
  }

  function routeMatchesPhone(phone) {
    const routePhone = getRoutePhone();
    return Boolean(routePhone && phonesLookSame(routePhone, phone));
  }

  function phonesLookSame(candidate, target) {
    const left = normalizePhone(candidate);
    const right = normalizePhone(target);
    if (!left || !right) return false;
    if (left === right) return true;
    if (left.length >= 10 && right.length >= 10) {
      return left.slice(-10) === right.slice(-10);
    }
    return left.length >= 7 && right.length >= 7 && (left.endsWith(right) || right.endsWith(left));
  }

  function getRoutePhone() {
    try {
      return normalizePhone(new URL(location.href).searchParams.get("phone"));
    } catch (error) {
      return "";
    }
  }

  function findConversationHeader() {
    return firstVisible([
      'main header',
      '[data-testid="conversation-header"]',
      'header'
    ]);
  }

  function getConversationHeaderCandidates() {
    const header = findConversationHeader();
    if (!header) return [];

    const values = [
      getConversationHeaderTitle(header),
      normalizedVisibleText(header),
      elementLabel(header)
    ];

    Array.from(header.querySelectorAll("[title], [aria-label]"))
      .slice(0, 80)
      .forEach((element) => {
        values.push(element.getAttribute("title"));
        values.push(element.getAttribute("aria-label"));
      });

    return values
      .map((value) => String(value || "").trim())
      .filter(Boolean);
  }

  function getConversationHeaderTitle(header = findConversationHeader()) {
    if (!header) return "";

    const ignored = /\b(search|menu|more|close|back|profile|contact info|voice call|video call|new chat)\b/i;
    const titled = Array.from(header.querySelectorAll("[title]"))
      .map((element) => String(element.getAttribute("title") || "").trim())
      .find((value) => value && !ignored.test(value));

    if (titled) return titled;

    return normalizedVisibleText(header)
      .replace(/\b(last seen|online|typing|click here for contact info).*$/i, "")
      .trim();
  }

  function getActiveChatMarker() {
    const header = findConversationHeader();
    const composer = findMessageComposer();
    return `${getConversationHeaderTitle(header)}|${Boolean(composer)}`;
  }

  async function closeCommonDialogs() {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const button = findDialogAction(["ok", "continue", "close", "got it"]);
      if (!button) return;
      safeClick(button);
      await humanPause(250, 650);
    }
  }

  function findDialogAction(labels) {
    const actions = Array.from(document.querySelectorAll('button, [role="button"]'))
      .filter(isVisible)
      .filter((element) => {
        const text = normalizedVisibleText(element).toLowerCase();
        const label = elementLabel(element);
        return labels.some((value) => text === value || label === value);
      });
    return actions[0] || null;
  }

  function showLoadingOverlay(message) {
    let overlay = document.getElementById("wa-smart-sender-overlay");
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.id = "wa-smart-sender-overlay";
      overlay.style.cssText = [
        "position:fixed",
        "right:20px",
        "bottom:20px",
        "z-index:2147483647",
        "max-width:260px",
        "border:1px solid rgba(16,185,129,.45)",
        "border-radius:8px",
        "background:rgba(2,6,23,.94)",
        "color:#ecfeff",
        "font:500 13px/1.4 system-ui,-apple-system,Segoe UI,sans-serif",
        "box-shadow:0 18px 40px rgba(0,0,0,.35)",
        "padding:10px 12px",
        "pointer-events:none"
      ].join(";");
      document.documentElement.appendChild(overlay);
    }
    overlay.textContent = message || "Opening chat";
  }

  function hideLoadingOverlay() {
    const overlay = document.getElementById("wa-smart-sender-overlay");
    if (overlay) overlay.remove();
  }

  async function waitForAttachmentToLeave() {
    const started = Date.now();
    while (Date.now() - started < 30000) {
      ensureNotCancelled();
      if (!findAttachmentPreviewRoot()) return;
      await sleep(400);
    }

    throw new Error("Attachment preview did not close after clicking send.");
  }

  function firstVisible(selectors, root = document) {
    for (const selector of selectors) {
      const elements = Array.from(root.querySelectorAll(selector));
      const visible = elements.find(isVisible);
      if (visible) return visible;
    }
    return null;
  }

  function nearestClickable(element) {
    return element.closest('button,[role="button"],[tabindex]') || element;
  }

  function safeClick(element) {
    ensureNotCancelled();
    element.scrollIntoView({ block: "center", inline: "center" });
    element.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    element.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    element.click();
  }

  function selectEditableContents(editable) {
    const range = document.createRange();
    range.selectNodeContents(editable);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }

  function dispatchInput(element, data, inputType) {
    element.dispatchEvent(new InputEvent("input", {
      bubbles: true,
      cancelable: true,
      composed: true,
      data,
      inputType
    }));
  }

  function composerHasText(editable) {
    return normalizedEditableText(editable).length > 0;
  }

  function composerHasRepeatedMessage(editable, targetText) {
    const current = normalizeDuplicateCheck(editable?.innerText || editable?.textContent || "");
    const target = normalizeDuplicateCheck(targetText);
    if (!current || !target || current === target) return false;
    if (current.length % target.length !== 0) return false;

    const repeatCount = current.length / target.length;
    return repeatCount > 1 && target.repeat(repeatCount) === current;
  }

  function normalizeDuplicateCheck(value) {
    return String(value || "")
      .replace(/\u200b/g, "")
      .replace(/\u00a0/g, " ")
      .replace(/\s+/g, "");
  }

  function normalizedEditableText(editable) {
    return String(editable?.innerText || editable?.textContent || "")
      .replace(/\u200b/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function outgoingMessageExists(targetMessage) {
    const target = normalizeComparableMessage(targetMessage);
    if (!target) return false;

    const messageNodes = Array.from(document.querySelectorAll([
      ".message-out",
      '[data-testid="msg-container"]',
      '[role="row"]',
      "main [data-pre-plain-text]",
      "main [data-id]"
    ].join(","))).filter(isVisible);

    return messageNodes.slice(-35).some((node) => {
      const text = normalizeComparableMessage(normalizedVisibleText(node));
      return text && (text.includes(target) || target.includes(text));
    });
  }

  function normalizeComparableMessage(value) {
    return String(value || "")
      .replace(/\u200b/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 500);
  }

  function elementLabel(element) {
    return [
      element?.getAttribute?.("aria-label"),
      element?.getAttribute?.("placeholder"),
      element?.getAttribute?.("title"),
      element?.getAttribute?.("data-testid"),
      element?.getAttribute?.("role")
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
  }

  function normalizedVisibleText(element) {
    return String(element?.innerText || element?.textContent || "")
      .replace(/\u200b/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  async function waitForDomResult(check, options = {}) {
    const timeoutMs = options.timeoutMs || 15000;
    const label = options.label || "DOM result";
    const root = document.body || document.documentElement;
    const started = Date.now();

    return new Promise((resolve, reject) => {
      let settled = false;
      let observer = null;
      let timer = null;
      let interval = null;

      const cleanup = () => {
        if (observer) observer.disconnect();
        if (timer) clearTimeout(timer);
        if (interval) clearInterval(interval);
      };

      const finish = (value, error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve(value);
      };

      const runCheck = () => {
        if (settled) return;
        try {
          ensureNotCancelled();
          const result = check();
          if (result) finish(result);
          if (result === false) finish(null);
        } catch (error) {
          finish(null, error);
        }
      };

      observer = new MutationObserver(runCheck);
      observer.observe(root, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ["aria-label", "title", "data-testid", "role"]
      });

      interval = setInterval(runCheck, 400);
      timer = setTimeout(() => {
        finish(null, new Error(`Timed out waiting for ${label}.`));
      }, Math.max(1000, timeoutMs - (Date.now() - started)));

      runCheck();
    });
  }

  async function dataUrlToFile(attachment) {
    const response = await fetch(attachment.dataUrl);
    const blob = await response.blob();
    return new File([blob], attachment.name, {
      type: attachment.type || blob.type || "application/octet-stream",
      lastModified: Date.now()
    });
  }

  async function waitFor(condition, options = {}) {
    const timeoutMs = options.timeoutMs || 30000;
    const intervalMs = options.intervalMs || 350;
    const label = options.label || "condition";
    const started = Date.now();

    while (Date.now() - started < timeoutMs) {
      ensureNotCancelled();
      if (!options.ignoreInvalid) {
        const invalid = detectInvalidChat();
        if (invalid) throw new Error(invalid);
      }

      const result = condition();
      if (result) return result;
      await sleep(intervalMs);
    }

    throw new Error(`Timed out waiting for ${label}. WhatsApp UI may have changed.`);
  }

  function detectInvalidChat() {
    const text = document.body?.innerText?.toLowerCase() || "";
    const patterns = [
      "phone number shared via url is invalid",
      "phone number shared via url is invalid.",
      "phone number shared via url is not valid",
      "invalid phone number",
      "number is not available on whatsapp",
      "couldn't find this account",
      "could not find this account",
      "couldn't find this phone number",
      "could not find this phone number",
      "this phone number is not on whatsapp",
      "isn't on whatsapp",
      "is not on whatsapp",
      "not a whatsapp user"
    ];
    return patterns.some((pattern) => text.includes(pattern))
      ? "Invalid or unavailable WhatsApp number."
      : "";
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

  function detectLoggedOut() {
    const text = document.body?.innerText?.toLowerCase() || "";
    return Boolean(
      document.querySelector('canvas[aria-label*="Scan"]') ||
      text.includes("use whatsapp on your computer") ||
      text.includes("scan this qr code")
    );
  }

  function assertAllowedPage() {
    if (location.hostname !== "web.whatsapp.com") {
      throw new Error("WA Smart Sender only runs on WhatsApp Web.");
    }
  }

  function ensureNotCancelled() {
    if (runtime.cancelled) {
      const error = new Error("Send cancelled.");
      error.cancelled = true;
      throw error;
    }
  }

  function isVisible(element) {
    if (!element || !(element instanceof Element)) return false;
    const style = window.getComputedStyle(element);
    if (style.visibility === "hidden" || style.display === "none" || Number(style.opacity) === 0) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function waitAfterSend() {
    return sleep(randomInteger(900, 1800));
  }

  function humanPause(minMs, maxMs) {
    return sleep(randomInteger(minMs, maxMs));
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function randomInteger(min, max) {
    const low = Math.ceil(Math.min(min, max));
    const high = Math.floor(Math.max(min, max));
    return Math.floor(Math.random() * (high - low + 1)) + low;
  }

})();
