const RESULT_FIELDS = [
  { key: "asr", label: "语音文本" },
  { key: "smartTag", label: "关键词" },
  { key: "knowledge", label: "知识点" },
  { key: "knowledgeSummary", label: "知识要点" },
  { key: "contentSecurity", label: "敏感内容" },
  { key: "summary", label: "摘要" },
  { key: "PptScreen", label: "PPT" }
];

const formIds = [
  "projectOrigin",
  "source",
  "keyword",
  "nameContains",
  "createdFrom",
  "createdTo",
  "useStatus",
  "searchPageSize",
  "batchSize",
  "scanIntervalSeconds",
  "submitIntervalSeconds"
];

const statusLabels = {
  running: "运行中",
  paused: "已暂停",
  auth_required: "需登录",
  completed: "已完成",
  completed_with_errors: "部分失败",
  cancelled: "已取消"
};

const viewMode = new URLSearchParams(location.search).get("view");
const dashboardView = viewMode === "dashboard";

let restoredConfig = null;
let resultCounts = {};
let optionsLoaded = false;
let statusRefreshTimer = null;
let refreshingStatus = false;

document.addEventListener("DOMContentLoaded", async () => {
  initializeViewMode();
  bindEvents();
  await restoreForm();
  renderRules(restoredConfig?.rules?.length ? restoredConfig.rules : defaultRules());
  updateAdaptiveFields();
  const page = await initializeCurrentPage();
  if (page?.loggedIn) await autoLoadFilterOptions();
  await refreshStatus();
  startStatusAutoRefresh();
  await refreshDiagnostics();
});

function bindEvents() {
  document.querySelector("#source").addEventListener("change", () => {
    updateAdaptiveFields();
    resetFilterOptions();
    void saveForm();
    void autoLoadFilterOptions();
  });
  document.querySelectorAll("input, select").forEach((element) => {
    element.addEventListener("change", () => void saveForm());
  });
  document.querySelector("#rulesContainer").addEventListener("change", () => void saveForm());
  document.querySelector("#rulesContainer").addEventListener("input", () => void saveForm());
  document.querySelector("#rulesContainer").addEventListener("click", (event) => {
    const button = event.target.closest("[data-remove-rule]");
    if (!button) return;
    button.closest(".rule-card").remove();
    void saveForm();
  });

  document.querySelector("#addRuleButton").addEventListener("click", () => {
    const rules = collectRules();
    rules.push(createEmptyRule(`规则 ${rules.length + 1}`));
    renderRules(rules);
    void saveForm();
  });
  document.querySelector("#loadOptionsButton").addEventListener("click", loadFilterOptions);
  document.querySelector("#clearAnalysisTypesButton").addEventListener("click", () => clearMultiSelect("analysisTypes"));
  document.querySelector("#clearSemestersButton").addEventListener("click", () => clearMultiSelect("semesters"));
  document.querySelector("#clearSeatsButton").addEventListener("click", () => clearMultiSelect("seats"));
  document.querySelector("#dashboardButton").addEventListener("click", openDashboard);
  document.querySelector("#previewButton").addEventListener("click", () => runAction("preview"));
  document.querySelector("#startButton").addEventListener("click", () => runAction("start"));
  document.querySelector("#refreshButton").addEventListener("click", refreshStatus);
  document.querySelector("#loginButton").addEventListener("click", openProject);
  document.querySelector("#pauseButton").addEventListener("click", () => runControl("pause"));
  document.querySelector("#resumeButton").addEventListener("click", () => runControl("resume"));
  document.querySelector("#retryButton").addEventListener("click", () => runControl("retry"));
  document.querySelector("#cancelButton").addEventListener("click", () => runControl("cancel"));
  document.querySelector("#apiProbeButton").addEventListener("click", runApiProbe);
  document.querySelector("#refreshLogsButton").addEventListener("click", refreshDiagnostics);
  document.querySelector("#copyLogsButton").addEventListener("click", copyDiagnostics);
  document.querySelector("#clearLogsButton").addEventListener("click", clearDiagnostics);
}

function initializeViewMode() {
  document.body.classList.toggle("dashboard-page", dashboardView);
  if (dashboardView) {
    document.title = "知了批量智能分析控制台";
    const heading = document.querySelector("h1");
    if (heading) heading.textContent = "知了批量智能分析控制台";
  }
}

async function openDashboard() {
  const url = chrome.runtime.getURL("popup.html?view=dashboard");
  await chrome.tabs.create({ url });
  if (!dashboardView) window.close();
}

async function initializeCurrentPage() {
  const title = document.querySelector("#currentPageTitle");
  const auth = document.querySelector("#authStatus");
  try {
    const response = await chrome.runtime.sendMessage({ type: "currentPageProbe" });
    if (!response?.ok) throw new Error(response?.error || "无法识别当前资源页");
    document.querySelector("#projectOrigin").value = response.projectBase;
    title.textContent = `${response.title} · ${response.projectBase}`;
    if (!response.loggedIn) {
      auth.textContent = response.error || "当前页面登录状态无效";
      auth.className = "auth-status offline";
      return;
    }
    if (response.currentSource && document.querySelector(`#source option[value="${response.currentSource}"]`)) {
      document.querySelector("#source").value = response.currentSource;
      updateAdaptiveFields();
    }
    auth.textContent = "当前页面登录状态有效";
    auth.className = "auth-status online";
    renderDirectoryProfile(response.profile);
    return response;
  } catch (error) {
    title.textContent = "未识别到当前资源页";
    auth.textContent = "请在知了资源页打开扩展";
    auth.className = "auth-status offline";
    showMessage(error.message, true);
    return null;
  }
}

async function refreshAuth() {
  const status = document.querySelector("#authStatus");
  const origin = normalizeOriginInput(false);
  if (!origin) return;
  const response = await chrome.runtime.sendMessage({ type: "auth", origin });
  status.textContent = response?.loggedIn
    ? "登录状态有效，可执行后台任务"
    : response?.error || "网页登录状态无效";
  status.className = `auth-status ${response?.loggedIn ? "online" : "offline"}`;
}

async function openProject() {
  const origin = normalizeOriginInput(true);
  await chrome.runtime.sendMessage({ type: "openLogin", origin });
  window.close();
}

function updateAdaptiveFields() {
  const recording = value("source") === "recording";
  document.querySelector("#recordingFields").hidden = !recording;
  document.querySelector("#adaptiveHint").textContent = recording
    ? "学期、机位和已有结果筛选由当前页面动态提取"
    : "个人资源使用通用条件筛选";
}

async function autoLoadFilterOptions() {
  if (!normalizeOriginInput(false)) return;
  await loadFilterOptions({ quiet: true, skipPermission: true });
}

async function loadFilterOptions(options = {}) {
  const quiet = Boolean(options.quiet);
  if (!quiet) clearMessage();
  const button = document.querySelector("#loadOptionsButton");
  button.disabled = true;
  try {
    const config = collectConfig();
    const preferredSemesters = optionSelection("semesters", "semesters");
    const preferredSeats = optionSelection("seats", "seats");
    const preferredAnalysisTypes = optionSelection("analysisTypes", "analysisTypes", "recordingSources");
    const preferredUseStatus = value("useStatus");
    if (!options.skipPermission) {
      await ensureOriginPermission(config.projectOrigin);
      await refreshProjectProfile(false);
    }
    const response = await chrome.runtime.sendMessage({ type: "filterOptions", config });
    if (!response?.ok) throw new Error(response?.error || "读取页面筛选框失败");

    populateSelect("semesters", response.semesters, preferredSemesters);
    populateSelect("seats", response.seats, preferredSeats);
    populateSelect("analysisTypes", response.analysisTypes, preferredAnalysisTypes);
    populateUseStatus(response.useStatuses, preferredUseStatus);
    resultCounts = response.resultCounts || {};
    optionsLoaded = true;
    renderRules(collectRules());
    const sourceLabel = config.source === "recording" ? "录播资源" : "个人资源";
    document.querySelector("#optionSummary").textContent =
      response.warning
        ? `已读取${sourceLabel}页面筛选框，部分接口未返回`
        : `已读取${sourceLabel}页面筛选框`;
    if (!quiet || response.warning) {
      showMessage(response.warning
        ? `筛选选项已更新；${response.warning}`
        : "筛选选项已更新。");
    }
    restoredConfig = null;
    await saveForm();
  } catch (error) {
    if (!quiet) showMessage(error.message, true);
    if (quiet) {
      document.querySelector("#optionSummary").textContent = `自动读取筛选框失败：${error.message}`;
    }
    await refreshDiagnostics();
  } finally {
    button.disabled = false;
  }
}

async function runAction(type) {
  clearMessage();
  const button = document.querySelector(type === "preview" ? "#previewButton" : "#startButton");
  button.disabled = true;
  try {
    showMessage(type === "preview" ? "正在抽样预览前几页，请稍候..." : "正在创建后台任务...");
    const config = collectConfig();
    await ensureOriginPermission(config.projectOrigin);
    await refreshProjectProfile(false);
    const response = await chrome.runtime.sendMessage({ type, config });
    if (!response?.ok) throw new Error(response?.error || "操作失败");
    if (type === "preview") {
      renderPreview(response, config.rules);
      showMessage(response.partial
        ? `抽样扫描 ${response.scanned} / ${response.total} 条，二次筛选后匹配 ${response.matched} 条视频。正式任务会后台全量分页扫描。`
        : `扫描 ${response.scanned} 条记录，二次筛选后匹配 ${response.matched} 条视频。`);
    } else {
      showMessage("后台任务已创建，将先扫描全部分页，再开始分批提交。");
      await Promise.all([refreshAuth(), refreshStatus()]);
    }
  } catch (error) {
    showMessage(error.message, true);
    await refreshDiagnostics();
  } finally {
    button.disabled = false;
  }
}

async function runControl(type) {
  clearMessage();
  const response = await chrome.runtime.sendMessage({ type });
  if (!response?.ok) {
    showMessage(response?.error || "操作失败", true);
    await refreshDiagnostics();
    return;
  }
  await Promise.all([refreshAuth(), refreshStatus()]);
  await refreshDiagnostics();
}

async function runApiProbe() {
  clearMessage();
  const button = document.querySelector("#apiProbeButton");
  button.disabled = true;
  try {
    showMessage("正在调用目录、筛选项和搜索接口，并构建提交请求预览...");
    const config = collectConfig();
    await ensureOriginPermission(config.projectOrigin);
    const response = await chrome.runtime.sendMessage({ type: "apiProbe", config });
    if (!response?.ok) throw new Error(response?.error || "接口探针失败");
    renderApiProbe(response);
    showMessage(`接口探针完成：${response.sourceLabel}，耗时 ${Math.round(response.durationMs || 0)} ms。提交接口仅构建 body，未实际发送。`);
    await refreshDiagnostics();
  } catch (error) {
    showMessage(error.message, true);
    await refreshDiagnostics();
  } finally {
    button.disabled = false;
  }
}

function collectConfig(requireProject = true) {
  return {
    projectOrigin: normalizeOriginInput(requireProject),
    source: value("source"),
    keyword: value("keyword"),
    nameContains: value("nameContains"),
    createdFrom: value("createdFrom"),
    createdTo: value("createdTo"),
    types: ["biz_sobey_video"],
    useStatus: value("useStatus"),
    semesters: optionSelection("semesters", "semesters"),
    seats: optionSelection("seats", "seats"),
    analysisTypes: optionSelection("analysisTypes", "analysisTypes", "recordingSources"),
    recordingSources: [],
    ocrStatus: "",
    searchPageSize: Number(value("searchPageSize")),
    batchSize: Number(value("batchSize")),
    scanIntervalSeconds: Number(value("scanIntervalSeconds")),
    submitIntervalSeconds: Number(value("submitIntervalSeconds")),
    rules: collectRules()
  };
}

function collectRules() {
  return [...document.querySelectorAll(".rule-card")].map((card) => {
    const conditions = {};
    card.querySelectorAll("[data-condition]").forEach((select) => {
      conditions[select.dataset.condition] = select.value;
    });
    const actions = {};
    card.querySelectorAll("[data-action]").forEach((checkbox) => {
      actions[checkbox.dataset.action] = checkbox.checked;
    });
    return {
      id: card.dataset.ruleId,
      name: card.querySelector("[data-rule-name]").value.trim(),
      conditions,
      actions,
      missingOnly: card.querySelector("[data-missing-only]").checked
    };
  });
}

function renderRules(rules) {
  const container = document.querySelector("#rulesContainer");
  container.innerHTML = rules.map(ruleTemplate).join("");
}

function ruleTemplate(rule) {
  const conditionHtml = RESULT_FIELDS.map((field) => {
    const counts = resultCounts[field.key];
    const countText = counts ? `有 ${counts.present} / 缺 ${counts.missing}` : "待提取";
    return `
      <label class="rule-condition">
        <span>${field.label}<br><small>${countText}</small></span>
        <select data-condition="${field.key}">
          ${conditionOption("any", "不限", rule.conditions?.[field.key])}
          ${conditionOption("present", "已有", rule.conditions?.[field.key])}
          ${conditionOption("missing", "缺失", rule.conditions?.[field.key])}
        </select>
      </label>
    `;
  }).join("");

  const actionHtml = RESULT_FIELDS.map((field) => `
    <label>
      <input type="checkbox" data-action="${field.key}" ${rule.actions?.[field.key] ? "checked" : ""}>
      ${field.label}
    </label>
  `).join("");

  return `
    <article class="rule-card" data-rule-id="${escapeHtml(rule.id)}">
      <div class="rule-head">
        <input type="text" data-rule-name value="${escapeHtml(rule.name)}" placeholder="规则名称">
        <button type="button" class="danger" data-remove-rule>删除</button>
      </div>
      <div class="rule-subtitle">二次筛选条件（同时满足）</div>
      <div class="rule-conditions">${conditionHtml}</div>
      <div class="rule-subtitle">命中后发起</div>
      <div class="rule-actions">${actionHtml}</div>
      <div class="rule-footer">
        <label>
          <input type="checkbox" data-missing-only ${rule.missingOnly !== false ? "checked" : ""}>
          已有对应结果时不重复发起
        </label>
      </div>
    </article>
  `;
}

function conditionOption(value, label, selected) {
  return `<option value="${value}" ${selected === value ? "selected" : ""}>${label}</option>`;
}

function defaultRules() {
  const knowledgeRule = createEmptyRule("补知识要点");
  knowledgeRule.conditions.asr = "present";
  knowledgeRule.conditions.knowledgeSummary = "missing";
  knowledgeRule.actions.knowledgeSummary = true;

  const asrRule = createEmptyRule("补语音文本");
  asrRule.conditions.asr = "missing";
  asrRule.actions.asr = true;
  return [knowledgeRule, asrRule];
}

function createEmptyRule(name) {
  return {
    id: crypto.randomUUID(),
    name,
    conditions: Object.fromEntries(RESULT_FIELDS.map((field) => [field.key, "any"])),
    actions: Object.fromEntries(RESULT_FIELDS.map((field) => [field.key, false])),
    missingOnly: true
  };
}

function renderPreview(response, rules) {
  const preview = document.querySelector("#preview");
  const ruleNames = Object.fromEntries(rules.map((rule) => [rule.id, rule.name]));
  const stats = Object.entries(response.ruleStats || {})
    .map(([id, count]) => `${escapeHtml(ruleNames[id] || id)}：${count} 条`)
    .join("<br>");
  const funnel = renderPreviewFunnel(response.scanStats);
  const samples = response.samples.map((sample) => `
    <div class="sample">
      <strong>${escapeHtml(sample.name || "未命名")}</strong><br>
      ${escapeHtml(sample.creator)} · ${escapeHtml(sample.createdAt)}<br>
      命中：${escapeHtml((sample.ruleNames || []).join("、"))}
    </div>
  `).join("");
  preview.innerHTML = `
    <strong>${escapeHtml(response.sourceLabel)}</strong>：基础候选 ${response.total} 条，
    ${response.partial ? `抽样预览 ${response.scanned} 条` : `已扫描 ${response.scanned} 条`}，
    二次筛选后 ${response.matched} 条。<br>${funnel}${stats}${samples}
  `;
  preview.hidden = false;
}

function renderApiProbe(response) {
  const preview = document.querySelector("#preview");
  const lines = (response.steps || []).map((step) => {
    const detail = step.detail || {};
    let summary = "";
    if (step.name === "目录树") {
      summary = detail.directory?.folderPath || "未识别目录";
    } else if (step.name === "筛选项") {
      summary = `学期 ${detail.semesters || 0}，机位 ${detail.seats || 0}，已有结果 ${detail.analysisTypes || 0}`;
    } else if (step.name === "搜索请求") {
      summary = `${detail.endpoint || ""} · 第 ${detail.body?.pageIndex || 1} 页`;
    } else if (step.name === "搜索响应") {
      summary = `总数 ${detail.total || 0}，本页 ${detail.pageItems || 0}，视频 ${detail.videoItems || 0}`;
    } else if (step.name === "完整规则扫描") {
      summary = `扫描 ${detail.pagesScanned || 0}/${detail.pageCount || 0} 页，命中 ${detail.matched || 0} 条`;
    } else if (step.name === "提交请求预览") {
      summary = `待提交 ${detail.payloadCount || 0} 条，预览 body ${detail.body?.length || 0} 条，未发送`;
    }
    return `${step.ok ? "OK" : "FAIL"} ${escapeHtml(step.name)}：${escapeHtml(summary || detail.error || "")}`;
  });
  preview.innerHTML = `
    <strong>接口探针</strong>：${escapeHtml(response.sourceLabel || "")}<br>
    ${lines.join("<br>")}
  `;
  preview.hidden = false;
}

function renderPreviewFunnel(scanStats = {}) {
  const states = scanStats.resultStates || {};
  const reasons = Object.entries(scanStats.filterReasons || {})
    .map(([reason, count]) => `${escapeHtml(reason)} ${count} 条`)
    .join("；");
  const lines = [
    `视频资源 ${scanStats.video || 0} 条，非视频跳过 ${scanStats.nonVideo || 0} 条`,
    `已有语音文本 ${states.asrPresent || 0} 条，缺失语音文本 ${states.asrMissing || 0} 条`,
    `已有知识要点 ${states.knowledgeSummaryPresent || 0} 条，缺失知识要点 ${states.knowledgeSummaryMissing || 0} 条`,
    `页面筛选剔除 ${scanStats.clientFiltered || 0} 条${reasons ? `（${reasons}）` : ""}`,
    `规则条件剔除 ${scanStats.ruleSkipped || 0} 条`
  ];
  return `<span class="preview-funnel">${lines.join("<br>")}</span><br>`;
}

async function refreshStatus() {
  if (refreshingStatus) return;
  refreshingStatus = true;
  try {
    const response = await chrome.runtime.sendMessage({ type: "status" });
    if (response?.ok) renderJob(response.job);
  } finally {
    refreshingStatus = false;
  }
}

function startStatusAutoRefresh() {
  if (statusRefreshTimer) return;
  statusRefreshTimer = setInterval(() => void refreshStatus(), 2000);
}

async function refreshDiagnostics() {
  const response = await chrome.runtime.sendMessage({ type: "diagnostics" });
  if (response?.ok) renderDiagnostics(response.logs || []);
}

async function copyDiagnostics() {
  const response = await chrome.runtime.sendMessage({ type: "diagnostics" });
  if (!response?.ok) {
    showMessage(response?.error || "读取日志失败", true);
    return;
  }
  const text = formatDiagnostics(response.logs || []);
  await copyText(text || "暂无日志");
  showMessage("诊断日志已复制，可直接粘贴发给我。");
}

async function clearDiagnostics() {
  const response = await chrome.runtime.sendMessage({ type: "clearDiagnostics" });
  if (!response?.ok) {
    showMessage(response?.error || "清空日志失败", true);
    return;
  }
  renderDiagnostics([]);
  showMessage("诊断日志已清空。");
}

function renderDiagnostics(logs) {
  document.querySelector("#diagnosticLogs").value = formatDiagnostics(logs);
}

function formatDiagnostics(logs) {
  return logs.map((log) => {
    const detail = JSON.stringify(log.detail || {}, null, 2);
    return `[${log.at}] ${log.event}\n${detail}`;
  }).join("\n\n");
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const textarea = document.querySelector("#diagnosticLogs");
    textarea.value = text;
    textarea.focus();
    textarea.select();
    document.execCommand("copy");
  }
}

function renderJob(job) {
  const empty = document.querySelector("#jobEmpty");
  const panel = document.querySelector("#jobPanel");
  const badge = document.querySelector("#statusBadge");
  if (!job) {
    empty.hidden = false;
    panel.hidden = true;
    badge.textContent = "空闲";
    badge.className = "badge idle";
    return;
  }

  empty.hidden = true;
  panel.hidden = false;
  badge.textContent = statusLabels[job.status] || job.status;
  badge.className = `badge ${job.status}`;
  const total = job.total || 0;
  const progress = total ? Math.min(100, Math.round((job.scanned / total) * 100)) : 0;
  const pageCount = job.pageCount || (total ? Math.max(1, Math.ceil(total / (job.pageSize || 100))) : 0);
  const pendingCount = job.pendingCount ?? job.pendingPayloads?.length ?? 0;
  const inFlightCount = job.inFlightCount || 0;
  const failedCount = job.failedCount ?? job.failed?.length ?? 0;
  const failedPayloadCount = job.failedPayloadCount || 0;
  const pagesDone = pageCount
    ? job.phase === "scanning"
      ? Math.max(0, Math.min((job.page || 1) - 1, pageCount))
      : pageCount
    : 0;
  const remainingPages = pageCount ? Math.max(0, pageCount - pagesDone) : "待获取";
  const currentPageText = job.phase === "scanning"
    ? `正在获取第 ${escapeHtml(job.page || 1)} 页`
    : "分页扫描已完成";
  document.querySelector("#progressBar").style.width = `${progress}%`;
  const phaseLabels = {
    scanning: "提取候选资源",
    submitting: "分批提交任务",
    completed: "已完成"
  };
  const phase = phaseLabels[job.phase] || "准备中";
  document.querySelector("#jobStats").innerHTML = `
    项目：${escapeHtml(job.config.projectOrigin)}<br>
    阶段：${phase}<br>
    资源进度：${job.scanned}/${total || "待获取"}（${progress}%）<br>
    分页进度：已获取 ${pagesDone}/${pageCount || "待获取"} 页，剩余 ${escapeHtml(remainingPages)} 页，${currentPageText}<br>
    二次筛选命中：${job.matched}，待提交：${pendingCount}，提交中：${inFlightCount}，已提交：${job.submitted}，跳过：${job.skipped}，失败批次：${failedCount}（${failedPayloadCount} 条）<br>
    上批响应：${job.lastSubmitDurationSeconds ? `${escapeHtml(job.lastSubmitDurationSeconds)} 秒` : "暂无"}
  `;
  renderTodoItems(job);

  const error = document.querySelector("#jobError");
  error.hidden = !job.lastError;
  error.textContent = job.lastError || "";
  renderJobControls(job, failedCount);
}

function renderJobControls(job, failedCount) {
  const running = job.status === "running";
  const resumable = ["paused", "auth_required"].includes(job.status);
  const cancellable = ["running", "paused", "auth_required"].includes(job.status);
  setControlButton("pauseButton", running, running ? "暂停当前任务" : "只有运行中的任务可以暂停");
  setControlButton("resumeButton", resumable, resumable ? "继续当前任务" : "只有暂停或需登录的任务可以继续");
  setControlButton("retryButton", failedCount > 0, failedCount > 0 ? "把失败批次放回待提交队列" : "当前没有失败批次可重试");
  setControlButton("cancelButton", cancellable, cancellable ? "取消当前任务" : "任务已结束，不能取消");

  const hint = document.querySelector("#jobControlsHint");
  if (running) {
    hint.textContent = "任务运行中，可暂停或取消。";
  } else if (resumable) {
    hint.textContent = "任务已暂停，可继续或取消。";
  } else if (failedCount > 0) {
    hint.textContent = "任务已结束但存在失败批次，可重试失败。";
  } else if (["completed", "completed_with_errors", "cancelled"].includes(job.status)) {
    hint.textContent = "任务已结束，控制按钮会自动禁用。";
  } else {
    hint.textContent = "";
  }
}

function setControlButton(id, enabled, title) {
  const button = document.querySelector(`#${id}`);
  button.disabled = !enabled;
  button.title = title;
}

function renderTodoItems(job) {
  const panel = document.querySelector("#jobTodo");
  const summary = document.querySelector("#todoSummary");
  const list = document.querySelector("#todoList");
  const items = job.todoItems || [];
  panel.hidden = !items.length;
  if (!items.length) {
    list.innerHTML = "";
    summary.textContent = "";
    return;
  }
  const pendingCount = job.pendingCount ?? job.pendingPayloads?.length ?? 0;
  summary.textContent = `最近 ${items.length} 条 / 待提交 ${pendingCount} 条`;
  list.innerHTML = items.slice().reverse().map((item) => `
    <div class="todo-item">
      <strong>${escapeHtml(item.name || "未命名")}</strong>
      ${escapeHtml(item.creator || "未知上传人")} · ${escapeHtml(item.createdAt || "未知时间")}<br>
      命中：${escapeHtml((item.ruleNames || []).join("、") || "未命名规则")}
    </div>
  `).join("");
}

async function saveForm() {
  await chrome.storage.local.set({ zhiliaoBatchForm: collectConfig(false) });
}

async function restoreForm() {
  const result = await chrome.storage.local.get("zhiliaoBatchForm");
  restoredConfig = result.zhiliaoBatchForm || null;
  if (!restoredConfig) return;
  for (const id of formIds) {
    const element = document.querySelector(`#${id}`);
    if (element && restoredConfig[id] != null) element.value = restoredConfig[id];
  }
}

function populateSelect(id, options, selected) {
  const select = document.querySelector(`#${id}`);
  const normalized = options.map((option) =>
    typeof option === "string" ? { value: option, label: option } : option
  );
  select.innerHTML = normalized.map((option) =>
    `<option value="${escapeHtml(option.value)}">${escapeHtml(option.label)}${option.current ? "（当前）" : ""}</option>`
  ).join("");
  setSelectedValues(id, selected || []);
}

function clearMultiSelect(id) {
  setSelectedValues(id, []);
  optionsLoaded = true;
  if (restoredConfig) {
    restoredConfig = {
      ...restoredConfig,
      [id]: []
    };
  }
  void saveForm();
}

function populateUseStatus(options, selected) {
  const select = document.querySelector("#useStatus");
  const fallback = [
    { value: "true", label: "已使用" },
    { value: "false", label: "未使用" }
  ];
  const normalized = (options?.length ? options : fallback).map((option) =>
    typeof option === "string" ? { value: option, label: option } : option
  );
  const seen = new Set([""]);
  const items = [{ value: "", label: "全部" }];
  for (const option of normalized) {
    if (!option?.value || seen.has(option.value)) continue;
    seen.add(option.value);
    items.push(option);
  }
  select.innerHTML = items.map((option) =>
    `<option value="${escapeHtml(option.value)}">${escapeHtml(option.label)}${option.current ? "（当前）" : ""}</option>`
  ).join("");
  select.value = items.some((option) => option.value === selected) ? selected : "";
}

function value(id) {
  return document.querySelector(`#${id}`).value.trim();
}

function selectedValues(id) {
  const element = document.querySelector(`#${id}`);
  return element ? [...element.selectedOptions].map((option) => option.value) : [];
}

function setSelectedValues(id, values) {
  document.querySelectorAll(`#${id} option`).forEach((option) => {
    option.selected = values.includes(option.value);
  });
}

function optionSelection(id, configKey, fallbackKey = "") {
  if (optionsLoaded) return selectedValues(id);
  if (restoredConfig && Object.prototype.hasOwnProperty.call(restoredConfig, configKey)) {
    return restoredConfig[configKey] || [];
  }
  if (fallbackKey && restoredConfig && Object.prototype.hasOwnProperty.call(restoredConfig, fallbackKey)) {
    return restoredConfig[fallbackKey] || [];
  }
  return selectedValues(id);
}

function resetFilterOptions() {
  resultCounts = {};
  optionsLoaded = false;
  if (restoredConfig) {
    restoredConfig = {
      ...restoredConfig,
      semesters: [],
      seats: [],
      analysisTypes: [],
      recordingSources: []
    };
  }
  for (const id of ["semesters", "seats", "analysisTypes"]) {
    document.querySelector(`#${id}`).innerHTML = "";
  }
  renderRules(collectRules());
  document.querySelector("#optionSummary").textContent =
    value("source") === "recording"
      ? "将自动读取录播资源页面筛选框"
      : "将自动读取个人资源页面筛选框";
}

function showMessage(text, isError = false) {
  const message = document.querySelector("#message");
  message.textContent = text;
  message.className = `message${isError ? " error" : ""}`;
}

function clearMessage() {
  showMessage("");
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function normalizeOriginInput(required) {
  const raw = value("projectOrigin");
  if (!raw) {
    if (required) throw new Error("请在知了资源页打开扩展");
    return "";
  }
  const url = new URL(raw.includes("://") ? raw : `https://${raw}`);
  const moduleMatch = url.pathname.match(/\/(rman|learn|terminator|unifiedplatform)(?:\/|$)/i);
  const prefix = moduleMatch ? url.pathname.slice(0, moduleMatch.index) : url.pathname;
  return `${url.origin}${prefix.replace(/\/+$/, "")}`;
}

async function ensureOriginPermission(origin) {
  const pattern = `${new URL(origin).origin}/*`;
  if (await chrome.permissions.contains({ origins: [pattern] })) return;
  if (!(await chrome.permissions.request({ origins: [pattern] }))) {
    throw new Error("未获得当前项目的后台访问权限");
  }
}

async function refreshProjectProfile(force) {
  const response = await chrome.runtime.sendMessage({
    type: "projectProfile",
    origin: normalizeOriginInput(true),
    force
  });
  if (!response?.ok) throw new Error(response?.error || "目录探测失败");
  renderDirectoryProfile(response.profile);
  return response.profile;
}

function renderDirectoryProfile(profile) {
  const status = document.querySelector("#directoryStatus");
  const personal = profile?.sources?.personal?.folderPath;
  const recording = profile?.sources?.recording?.folderPath;
  const found = [personal && "个人资源", recording && "录播资源"].filter(Boolean);
  status.textContent = found.length ? `已识别：${found.join("、")}` : "未识别到资源目录";
  status.className = `directory-status ${found.length ? "online" : "offline"}`;
}
