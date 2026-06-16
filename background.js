const JOB_KEY = "zhiliaoBatchJob";
const HISTORY_KEY = "zhiliaoBatchHistory";
const LOG_KEY = "zhiliaoBatchDiagnostics";
const HEARTBEAT_ALARM = "zhiliaoBatchHeartbeat";
const WORK_ALARM = "zhiliaoBatchWorker";
const PROJECT_CACHE_KEY = "zhiliaoProjectProfiles";
const PAGE_SIZE = 200;
const RECORDING_PAGE_SIZE = 200;
const MAX_SEARCH_PAGE_SIZE = 1000;
const PREVIEW_MAX_PAGES = 5;
const PREVIEW_MAX_ITEMS = 500;
const TODO_PREVIEW_LIMIT = 30;
const FAILED_PAYLOAD_LIMIT = 1000;
const MAX_HISTORY = 20;
const MAX_LOGS = 120;
const MAX_BATCH_SIZE = 20;
const MIN_SCAN_INTERVAL_SECONDS = 0.5;
const DEFAULT_SCAN_INTERVAL_SECONDS = 1;
const MIN_SUBMIT_INTERVAL_SECONDS = 1;
const SCHEDULE_JITTER_RATIO = 0.2;
const ANALYSIS_KEYS = [
  "asr",
  "smartTag",
  "translate",
  "knowledge",
  "knowledgeSummary",
  "word",
  "face",
  "contentSecurity",
  "summary",
  "PptScreen",
  "videoQualityCheck",
  "audioImprove",
  "smartVoiceOptimize",
  "videoRefine",
  "qa"
];
const RESULT_KEYS = [
  "asr",
  "smartTag",
  "knowledge",
  "knowledgeSummary",
  "contentSecurity",
  "summary",
  "PptScreen"
];
const RESULT_LABELS = {
  asr: "语音文本",
  smartTag: "关键词",
  knowledge: "知识点",
  knowledgeSummary: "知识要点",
  contentSecurity: "敏感内容",
  summary: "摘要",
  PptScreen: "PPT"
};
const PAGE_RESULT_FILTER_OPTIONS = [
  { value: "asr_status~2", label: "有语音文本" },
  { value: "labels~11", label: "有标签" },
  { value: "word~11", label: "有敏感内容" },
  { value: "describe~11", label: "有摘要" },
  { value: "ocr_status~2", label: "有知识点" },
  { value: "knowledge_point_key~2", label: "有知识要点" }
];
const PAGE_USE_STATUS_OPTIONS = [
  { value: "true", label: "已使用" },
  { value: "false", label: "未使用" }
];

const SOURCE_CONFIG = {
  personal: {
    label: "个人资源",
    endpoint: "/rman/v1/search/folder"
  },
  recording: {
    label: "录播资源",
    endpoint: "/rman/v1/search/all"
  }
};
const DISABLED_SEARCH_ENDPOINTS = new Set([
  "/unifiedplatform/v1/storage/search/all?exactSearch=true"
]);

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(HEARTBEAT_ALARM, { periodInMinutes: 1 });
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(HEARTBEAT_ALARM, { periodInMinutes: 1 });
  void wakeWorker();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if ([HEARTBEAT_ALARM, WORK_ALARM].includes(alarm.name)) {
    void wakeWorker();
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  void handleMessage(message)
    .then(sendResponse)
    .catch(async (error) => {
      await addDiagnostic("message.error", {
        type: message?.type || "unknown",
        error: normalizeError(error)
      });
      sendResponse({ ok: false, error: normalizeError(error) });
    });
  return true;
});

async function handleMessage(message) {
  switch (message?.type) {
    case "preview":
      return preview(message.config);
    case "filterOptions":
      return loadFilterOptions(message.config);
    case "apiProbe":
      return runApiProbe(message.config);
    case "start":
      return startJob(message.config);
    case "status":
      return getStatus();
    case "diagnostics":
      return getDiagnostics();
    case "clearDiagnostics":
      await clearDiagnostics();
      return { ok: true };
    case "currentPage":
      return getCurrentPageContext();
    case "currentPageProbe":
      return probeCurrentPage();
    case "projectProfile":
      return {
        ok: true,
        profile: await discoverProjectProfile(message.origin, Boolean(message.force))
      };
    case "auth":
      return checkAuth(message.origin);
    case "openLogin":
      await chrome.tabs.create({ url: buildLoginUrl(message.origin) });
      return { ok: true };
    case "pause":
      return updateJobStatus("paused");
    case "resume":
      await updateJobStatus("running");
      void processJob();
      return getStatus();
    case "cancel":
      return updateJobStatus("cancelled");
    case "retry":
      return retryFailed();
    default:
      throw new Error("未知操作");
  }
}

async function wakeWorker() {
  const job = await loadJob();
  if (job?.status === "auth_required") {
    const auth = await checkAuth(job.config.projectOrigin);
    if (auth.loggedIn) {
      job.status = "running";
      job.lastError = "";
      job.updatedAt = new Date().toISOString();
      await saveJob(job);
    }
  }
  await processJob();
}

async function checkAuth(origin) {
  try {
    const projectBase = normalizeProjectBase(origin);
    const granted = await hasOriginPermission(projectBase);
    if (!granted) {
      return { ok: true, loggedIn: false, permissionRequired: true, error: "尚未授权访问该项目" };
    }
    const response = await apiFetch(projectBase, "/rman/v1/folder/all/tree?level=2", {
      method: "GET"
    });
    return { ok: true, loggedIn: Boolean(response?.success), error: "" };
  } catch (error) {
    return { ok: true, loggedIn: false, error: normalizeError(error) };
  }
}

async function getCurrentPageContext() {
  const currentWindowTabs = await chrome.tabs.query({ currentWindow: true });
  const allTabs = await chrome.tabs.query({});
  const tabs = [...currentWindowTabs, ...allTabs.filter((tab) => !currentWindowTabs.some((item) => item.id === tab.id))];
  const activeTab = currentWindowTabs.find((tab) => tab.active);
  const tab = findLikelyResourceTab([activeTab, ...tabs].filter(Boolean));
  if (!tab?.url) throw new Error("无法读取当前资源页标签");

  let url;
  try {
    url = new URL(tab.url);
  } catch {
    throw new Error("当前标签页不是可识别的网页");
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("请先打开知了资源页面");
  }

  const likely = /知了|教学资源|资源管理/i.test(tab.title || "") ||
    /\/(rman|learn|terminator|unifiedplatform)(\/|$)/i.test(url.pathname);
  if (!likely) {
    throw new Error("当前页面不像知了资源页，请切换到资源页后再打开扩展");
  }

  return {
    ok: true,
    tabId: tab.id,
    title: tab.title || url.host,
    pageUrl: tab.url,
    projectBase: normalizeProjectBase(tab.url),
    permissionOrigin: `${url.origin}/*`
  };
}

async function probeCurrentPage() {
  const context = await getCurrentPageContext();
  if (!context.tabId) throw new Error("无法读取当前资源页标签");
  const apiPath = `${new URL(context.projectBase).pathname.replace(/\/+$/, "")}/rman/v1/folder/all/tree?level=2`;
  const [execution] = await chrome.scripting.executeScript({
    target: { tabId: context.tabId },
    func: async (path) => {
      const clean = (value) => String(value || "").replace(/\s+/g, " ").trim();
      const isVisible = (element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
      };
      const selectedText = clean([
        ...document.querySelectorAll(".ant-tree-node-selected, .ant-tree-treenode-selected, .ant-tree-node-content-wrapper-selected, .ant-tree-treenode-selected .ant-tree-title")
      ].filter(isVisible).map((element) => element.innerText || element.textContent || element.getAttribute("title")).join(" "));
      const currentSource = selectedText.includes("录播资源")
        ? "recording"
        : selectedText.includes("个人资源")
          ? "personal"
          : "";
      try {
        const response = await fetch(path, {
          method: "GET",
          credentials: "include",
          headers: { Accept: "application/json" }
        });
        const text = await response.text();
        let data = null;
        try {
          data = JSON.parse(text);
        } catch {
          // Keep a concise non-JSON response for diagnosis.
        }
        return {
          ok: response.ok,
          status: response.status,
          data,
          currentSource,
          contentType: response.headers.get("content-type") || "",
          responsePreview: data ? "" : text.slice(0, 120)
        };
      } catch (error) {
        return { ok: false, status: 0, error: String(error), currentSource };
      }
    },
    args: [apiPath]
  });
  const result = execution?.result;
  if (!result?.ok || !result?.data?.success) {
    return {
      ok: true,
      ...context,
      loggedIn: false,
      error: result?.status
        ? `页面登录检测失败（HTTP ${result.status}）`
        : result?.error || "页面登录检测失败"
    };
  }

  const candidates = collectDirectoryCandidates(result.data.data);
  const profile = {
    origin: context.projectBase,
    sources: {
      personal: findDirectory(candidates, "个人资源"),
      recording: findDirectory(candidates, "录播资源")
    },
    discoveredAt: new Date().toISOString()
  };
  await saveProjectProfile(profile);
  return { ok: true, ...context, loggedIn: true, profile, currentSource: result.currentSource || "" };
}

function findLikelyResourceTab(tabs) {
  return tabs.find((tab) => {
    try {
      const url = new URL(tab.url || "");
      return ["http:", "https:"].includes(url.protocol) &&
        (/知了|教学资源|资源管理|资源-/i.test(tab.title || "") ||
          /\/(rman|learn|terminator|unifiedplatform)(\/|$)/i.test(url.pathname));
    } catch {
      return false;
    }
  }) || null;
}

async function preview(config) {
  validateConfig(config, true);
  await addDiagnostic("preview.start", summarizeConfig(config));
  const scan = await scanAllResources(config, {
    maxPages: PREVIEW_MAX_PAGES,
    maxItems: PREVIEW_MAX_ITEMS
  });
  await addDiagnostic("preview.done", {
    source: config.source,
    total: scan.total,
    scanned: scan.scanned,
    matched: scan.payloads.length,
    partial: scan.partial,
    ruleStats: scan.ruleStats,
    scanStats: scan.scanStats
  });
  return {
    ok: true,
    sourceLabel: SOURCE_CONFIG[config.source].label,
    total: scan.total,
    scanned: scan.scanned,
    matched: scan.payloads.length,
    ruleStats: scan.ruleStats,
    scanStats: scan.scanStats,
    pageSize: getSearchPageSize(config),
    samples: scan.samples,
    partial: scan.partial,
    previewMaxPages: PREVIEW_MAX_PAGES,
    previewMaxItems: PREVIEW_MAX_ITEMS
  };
}

async function loadFilterOptions(config) {
  validateConfig(config, false, true);
  await addDiagnostic("filterOptions.start", summarizeConfig(config));
  const recordingOptions = config.source === "recording";
  const [pageFilterResult, semesterResult, seatResult] = await Promise.allSettled([
    probePageFilterOptions(config.projectOrigin, config.source),
    recordingOptions
      ? pageFirstApiFetch(config.projectOrigin, "/unifiedplatform/v1/base/data/database/get/semester/by/name", {
          method: "GET"
        })
      : Promise.resolve(null),
    recordingOptions
      ? pageFirstApiFetch(config.projectOrigin, "/rman/v1/review/video/seats", { method: "GET" })
      : Promise.resolve(null)
  ]);

  const pageFilters = settledValue(pageFilterResult) || {};
  const semesterResponse = settledValue(semesterResult);
  const seatResponse = settledValue(seatResult);

  const semesters = filterSemesterOptions(mergeOptions([
    ...(pageFilters.semesters || []),
    ...normalizeSemesterOptions(semesterResponse)
  ]));
  const seats = filterSeatOptions(mergeOptions([
    ...(pageFilters.seats || []),
    ...normalizeOptionList(seatResponse)
  ]));
  const analysisTypes = mergeOptions([
    ...normalizePageResultFilterOptions(pageFilters.analysisTypes || []),
    ...PAGE_RESULT_FILTER_OPTIONS
  ]);
  const useStatuses = mergeOptions([
    ...normalizeUseStatusOptions(pageFilters.useStatuses || []),
    ...PAGE_USE_STATUS_OPTIONS
  ]);
  const warnings = [
    rejectedReason(pageFilterResult, "页面筛选项"),
    rejectedReason(semesterResult, "学期接口"),
    rejectedReason(seatResult, "机位接口")
  ].filter(Boolean);
  await addDiagnostic("filterOptions.done", {
    source: config.source,
    semesters: semesters.length,
    seats: seats.length,
    analysisTypes: analysisTypes.length,
    useStatuses: useStatuses.length,
    pageFilterControls: pageFilters.controls || [],
    warning: warnings.join("；")
  });

  return {
    ok: true,
    semesters,
    seats,
    analysisTypes,
    useStatuses,
    warning: warnings.join("；")
  };
}

async function runApiProbe(config) {
  validateConfig(config, false, true);
  const projectOrigin = normalizeProjectBase(config.projectOrigin);
  const startedAt = Date.now();
  const steps = [];
  const addStep = (name, detail) => {
    steps.push({
      name,
      ok: true,
      detail: sanitizeForLog(detail)
    });
  };

  await addDiagnostic("apiProbe.start", summarizeConfig(config));

  const profile = await discoverProjectProfile(projectOrigin, true);
  const directory = profile.sources?.[config.source];
  if (!directory?.folderPath) {
    throw new Error(`接口探针未识别到“${SOURCE_CONFIG[config.source].label}”目录`);
  }
  addStep("目录树", {
    endpoint: "/rman/v1/folder/all/tree?level=2",
    source: config.source,
    directory
  });

  let filterOptions = null;
  try {
    filterOptions = await loadFilterOptions(config);
    addStep("筛选项", {
      semesters: filterOptions.semesters?.length || 0,
      seats: filterOptions.seats?.length || 0,
      analysisTypes: filterOptions.analysisTypes?.length || 0,
      useStatuses: filterOptions.useStatuses?.length || 0,
      warning: filterOptions.warning || ""
    });
  } catch (error) {
    steps.push({
      name: "筛选项",
      ok: false,
      detail: { error: normalizeError(error) }
    });
  }

  const endpoint = getSearchEndpoints(config.source)[0];
  const folderPath = getFolderPathCandidates(config.source, directory.folderPath)[0];
  const searchRequest = buildSearchRequest(config, 1, folderPath);
  addStep("搜索请求", {
    endpoint,
    body: summarizeSearchRequest(searchRequest)
  });

  const searchResponse = await pageFirstApiFetch(projectOrigin, endpoint, {
    method: "POST",
    body: JSON.stringify(searchRequest),
    logDiagnostics: true
  });
  const page = extractSearchData(searchResponse);
  const videoItems = page.items.filter(isVideoResource);
  addStep("搜索响应", {
    total: page.total,
    pageItems: page.items.length,
    videoItems: videoItems.length,
    responseShape: describeResponseShape(searchResponse),
    sampleKeys: Object.keys(page.items[0] || {}).slice(0, 40)
  });

  const probeScan = await scanProbePayloadSummary(config);
  addStep("完整规则扫描", {
    total: probeScan.total,
    scanned: probeScan.scanned,
    pagesScanned: probeScan.pagesScanned,
    pageCount: probeScan.pageCount,
    matched: probeScan.matched,
    scanStats: probeScan.scanStats,
    ruleStats: probeScan.ruleStats,
    samples: probeScan.samples,
    payloadPreview: probeScan.payloadPreview
  });

  const sampleItem = videoItems.find((item) => matchesClientSideResourceFilters(item, config)) || videoItems[0] || page.items[0] || null;
  const plan = sampleItem ? buildResourcePlan(sampleItem, config) : null;
  const fallbackPayload = sampleItem && !plan
    ? buildAnalysisPayload(sampleItem, buildProbeAnalysis(config))
    : null;
  addStep("提交请求预览", {
    endpoint: "/rman/v1/intelligent/smart/flow",
    sent: false,
    reason: "智能分析提交接口会创建后台任务，探针只构建 body，不实际发送。",
    payloadCount: probeScan.matched,
    samples: probeScan.samples,
    body: probeScan.payloadPreview.length ? probeScan.payloadPreview : plan ? [plan.payload] : fallbackPayload ? [fallbackPayload] : []
  });

  const result = {
    ok: true,
    durationMs: Date.now() - startedAt,
    sourceLabel: SOURCE_CONFIG[config.source].label,
    projectOrigin,
    probeScan,
    steps,
    filterOptions
  };
  await addDiagnostic("apiProbe.done", {
    durationMs: result.durationMs,
    source: config.source,
    steps: steps.map((step) => ({
      name: step.name,
      ok: step.ok
    }))
  });
  return result;
}

async function scanProbePayloadSummary(config) {
  let pageIndex = 1;
  let total = 0;
  let scanned = 0;
  let pageCount = 1;
  let pagesScanned = 0;
  let matched = 0;
  const samples = [];
  const payloadPreview = [];
  const ruleStats = Object.fromEntries((config.rules || []).map((rule) => [rule.id, 0]));
  const scanStats = createScanStats();

  while (true) {
    const response = await searchPage(config, pageIndex);
    const page = extractSearchData(response);
    total = page.total;
    scanned += page.items.length;
    pagesScanned = pageIndex;

    for (const item of page.items) {
      if (!isVideoResource(item)) {
        scanStats.nonVideo += 1;
        continue;
      }
      scanStats.video += 1;
      recordResultStateStats(scanStats.resultStates, item);
      const filterReason = getClientSideFilterMissReason(item, config);
      if (filterReason) {
        scanStats.clientFiltered += 1;
        scanStats.filterReasons[filterReason] = (scanStats.filterReasons[filterReason] || 0) + 1;
        continue;
      }

      const plan = buildResourcePlan(item, config);
      if (!plan) {
        scanStats.ruleSkipped += 1;
        continue;
      }

      matched += 1;
      for (const ruleId of plan.ruleIds) {
        ruleStats[ruleId] = (ruleStats[ruleId] || 0) + 1;
      }
      if (samples.length < 10) {
        samples.push({
          ...toSample(item),
          ruleNames: plan.ruleNames
        });
      }
      if (payloadPreview.length < 3) {
        payloadPreview.push(plan.payload);
      }
    }

    pageCount = Math.max(1, Math.ceil(total / getSearchPageSize(config)));
    if (pageIndex >= pageCount || page.items.length === 0) break;
    pageIndex += 1;
  }

  return {
    total,
    scanned,
    pageSize: getSearchPageSize(config),
    pageCount,
    pagesScanned,
    matched,
    scanStats,
    ruleStats,
    samples,
    payloadPreview
  };
}

async function startJob(config) {
  validateConfig(config, true);
  await addDiagnostic("job.start", summarizeConfig(config));
  const existing = await loadJob();
  if (existing && ["running", "paused"].includes(existing.status)) {
    throw new Error("已有任务正在运行或暂停，请先取消或等待完成");
  }

  const now = new Date().toISOString();
  const job = {
    id: crypto.randomUUID(),
    status: "running",
    phase: "scanning",
    config,
    page: 1,
    pageSize: getSearchPageSize(config),
    total: null,
    scanned: 0,
    matched: 0,
    submitted: 0,
    failed: [],
    failedPayloadCount: 0,
    failedOverflow: 0,
    skipped: 0,
    pendingPayloads: [],
    inFlightBatch: null,
    todoItems: [],
    pageCount: null,
    scanComplete: false,
    ruleStats: Object.fromEntries(config.rules.map((rule) => [rule.id, 0])),
    createdAt: now,
    updatedAt: now,
    lastError: ""
  };
  await saveJob(job);
  void processJob();
  return { ok: true, job };
}

let processing = false;

async function processJob() {
  if (processing) return;
  processing = true;

  try {
    let job = await loadJob();
    if (!job || job.status !== "running") return;
    if (job.inFlightBatch?.payloads?.length) {
      job.status = "paused";
      job.lastError = "检测到上次中断时存在未确认提交批次。为避免重复发起，已暂停；确认后点“继续”会将该批次放回待提交队列。";
      job.updatedAt = new Date().toISOString();
      await saveJob(job);
      return;
    }

    if (job.phase === "scanning") {
      if (shouldLogPage(job.page)) {
        await addDiagnostic("scan.page.start", {
          jobId: job.id,
          source: job.config.source,
          page: job.page
        });
      }
      const response = await searchPage(job.config, job.page);
      const page = extractSearchData(response);
      job.total = page.total;
      job.pageSize = getSearchPageSize(job.config);
      job.pageCount = Math.max(1, Math.ceil(page.total / job.pageSize));
      job.scanned += page.items.length;

      for (const item of page.items) {
        if (!matchesClientSideResourceFilters(item, job.config)) {
          job.skipped += 1;
          continue;
        }
        const plan = buildResourcePlan(item, job.config);
        if (!plan) {
          job.skipped += 1;
          continue;
        }
        job.pendingPayloads.push(plan.payload);
        job.todoItems = appendTodoItem(job.todoItems, toTodoItem(item, plan), TODO_PREVIEW_LIMIT);
        job.matched += 1;
        for (const ruleId of plan.ruleIds) {
          job.ruleStats[ruleId] = (job.ruleStats[ruleId] || 0) + 1;
        }
      }
      if (shouldLogPage(job.page)) {
        await addDiagnostic("scan.page.done", {
          jobId: job.id,
          page: job.page,
          total: job.total,
          pageItems: page.items.length,
          scanned: job.scanned,
          matched: job.matched,
          skipped: job.skipped,
          pending: job.pendingPayloads.length
        });
      }

      const scanFinished = job.page >= job.pageCount || page.items.length === 0;
      if (scanFinished) {
        job.scanComplete = true;
      } else {
        job.page += 1;
      }

      let delaySeconds = getScanIntervalSeconds(job.config);
      if (job.scanComplete) {
        if (!job.pendingPayloads.length) {
          await completeJob(job);
          return;
        }
        job.phase = "submitting";
        delaySeconds = getSubmitIntervalSeconds(job.config);
        await addDiagnostic("scan.complete", {
          jobId: job.id,
          total: job.total,
          scanned: job.scanned,
          matched: job.matched,
          skipped: job.skipped,
          pageCount: job.pageCount,
          pending: job.pendingPayloads.length
        });
      }
      job.updatedAt = new Date().toISOString();
      await saveJob(job);
      scheduleNext(delaySeconds);
      return;
    }

    if (job.phase === "submitting") {
      if (!job.scanComplete) {
        job.phase = "scanning";
        job.updatedAt = new Date().toISOString();
        await saveJob(job);
        await addDiagnostic("submit.deferUntilScanComplete", {
          jobId: job.id,
          page: job.page,
          scanned: job.scanned,
          matched: job.matched,
          pending: job.pendingPayloads?.length || 0
        });
        scheduleNext(getScanIntervalSeconds(job.config));
        return;
      }

      if (!job.inFlightBatch && !job.pendingPayloads?.length) {
        await completeJob(job);
        return;
      }

      if (!job.inFlightBatch) {
        const payloads = job.pendingPayloads.splice(0, getBatchSize(job.config));
        job.inFlightBatch = {
          id: crypto.randomUUID(),
          payloads,
          startedAt: new Date().toISOString()
        };
        job.updatedAt = new Date().toISOString();
        await saveJob(job);
      }

      const batch = job.inFlightBatch.payloads || [];
      let submitDurationSeconds = 0;
      try {
        const submittedAt = Date.now();
        await addDiagnostic("submit.batch.start", {
          jobId: job.id,
          batchId: job.inFlightBatch.id,
          batchSize: batch.length,
          pendingAfterTake: job.pendingPayloads.length
        });
        const result = await apiFetch(job.config.projectOrigin, "/rman/v1/intelligent/smart/flow", {
          method: "POST",
          body: JSON.stringify(batch)
        });
        submitDurationSeconds = (Date.now() - submittedAt) / 1000;
        if (!result?.success || !result?.data) {
          throw new Error(result?.message || "服务端未接受智能分析任务");
        }
        job.submitted += batch.length;
        job.inFlightBatch = null;
        job.lastSubmitDurationSeconds = roundTenths(submitDurationSeconds);
        await addDiagnostic("submit.batch.done", {
          jobId: job.id,
          batchSize: batch.length,
          durationSeconds: job.lastSubmitDurationSeconds,
          submitted: job.submitted
        });
      } catch (error) {
        await addDiagnostic("submit.batch.error", {
          jobId: job.id,
          batchSize: batch.length,
          error: normalizeError(error)
        });
        if (isAuthError(error)) {
          job.pendingPayloads.unshift(...batch);
          job.inFlightBatch = null;
          job.status = "auth_required";
          job.lastError = normalizeError(error);
          job.updatedAt = new Date().toISOString();
          await saveJob(job);
          return;
        }
        job.inFlightBatch = null;
        if (!recordFailedBatch(job, batch, normalizeError(error))) {
          job.updatedAt = new Date().toISOString();
          await saveJob(job);
          return;
        }
      }
      job.updatedAt = new Date().toISOString();
      await saveJob(job);

      if (job.pendingPayloads.length) {
        scheduleNext(getSubmitIntervalSeconds(job.config, submitDurationSeconds));
        return;
      }

      if (job.scanComplete) {
        await completeJob(job);
        return;
      }

      job.phase = "scanning";
      job.updatedAt = new Date().toISOString();
      await saveJob(job);
      scheduleNext(getScanIntervalSeconds(job.config));
      return;
    }
  } catch (error) {
    await addDiagnostic("job.error", {
      error: normalizeError(error)
    });
    const job = await loadJob();
    if (job) {
      job.status = isAuthError(error) ? "auth_required" : "paused";
      job.lastError = normalizeError(error);
      job.updatedAt = new Date().toISOString();
      await saveJob(job);
    }
  } finally {
    processing = false;
  }
}

function appendTodoItem(items, item, limit) {
  const list = Array.isArray(items) ? items : [];
  return [...list, item].slice(-limit);
}

function shouldLogPage(pageIndex) {
  return pageIndex <= 3 || pageIndex % 10 === 0;
}

function getFailedPayloadCount(job) {
  return (job.failed || []).reduce((count, entry) => count + (entry.payloads?.length || 0), 0);
}

function recordFailedBatch(job, batch, error) {
  const storedFailed = getFailedPayloadCount(job);
  if (storedFailed + batch.length > FAILED_PAYLOAD_LIMIT) {
    job.pendingPayloads.unshift(...batch);
    job.failedPayloadCount = storedFailed;
    job.failedOverflow = (job.failedOverflow || 0) + batch.length;
    job.status = "paused";
    job.lastError = `失败批次过多，已暂停以避免本地存储膨胀。已保留 ${storedFailed} 条失败 payload，请先排查接口错误后再继续。`;
    return false;
  }
  job.failed.push({
    payloads: batch,
    error,
    at: new Date().toISOString()
  });
  job.failedPayloadCount = storedFailed + batch.length;
  return true;
}

async function retryFailed() {
  const job = await loadJob();
  if (!job || !job.failed?.length) {
    throw new Error("没有可重试的失败批次");
  }

  const failed = job.failed.flatMap((entry) => entry.payloads || []);
  job.failed = [];
  job.failedPayloadCount = 0;
  job.failedOverflow = 0;
  job.pendingPayloads = failed;
  job.status = "running";
  job.phase = "submitting";
  job.inFlightBatch = null;
  job.updatedAt = new Date().toISOString();
  await saveJob(job);
  scheduleNext(getSubmitIntervalSeconds(job.config));
  return { ok: true, job };
}

async function searchPage(config, pageIndex) {
  const source = SOURCE_CONFIG[config.source];
  const profile = await discoverProjectProfile(config.projectOrigin);
  const directory = profile.sources[config.source];
  if (!directory?.folderPath) {
    throw new Error(`未能在该项目目录树中识别“${source.label}”`);
  }

  const errors = [];
  const logPage = shouldLogPage(pageIndex);
  for (const endpoint of getSearchEndpoints(config.source)) {
    for (const folderPath of getFolderPathCandidates(config.source, directory.folderPath)) {
      const request = buildSearchRequest(config, pageIndex, folderPath);
      if (logPage) {
        await addDiagnostic("search.try", {
          source: config.source,
          endpoint,
          pageIndex,
          folderPath,
          request: summarizeSearchRequest(request)
        });
      }
      try {
        const response = await pageFirstApiFetch(config.projectOrigin, endpoint, {
          method: "POST",
          body: JSON.stringify(request),
          logDiagnostics: logPage
        });
        const page = extractSearchData(response);
        if (logPage) {
          await addDiagnostic("search.ok", {
            source: config.source,
            endpoint,
            pageIndex,
            folderPath,
            items: page.items.length,
            total: page.total
          });
        }
        return response;
      } catch (error) {
        const message = normalizeError(error);
        errors.push(`${endpoint} / ${folderPath}：${message}`);
        await addDiagnostic("search.fail", {
          source: config.source,
          endpoint,
          pageIndex,
          folderPath,
          error: message
        });
      }
    }
  }

  throw new Error(`搜索接口请求失败：${errors.join("；")}`);
}

function buildSearchRequest(config, pageIndex, folderPath) {
  const pageSize = getSearchPageSize(config);
  const searchRequest = {
    folderId: "",
    folderPath,
    sortFields: [{ field: "createDate_", isDesc: true }],
    pageIndex,
    pageSize,
    conditions: buildConditions(config)
  };

  if (config.source === "recording") {
    // Some deployments validate `path`, while older search APIs read `folderPath`.
    // Supplying both keeps the request compatible with the real page and the old rman API.
    searchRequest.path = folderPath;
    searchRequest.contentId = "";
  }

  const keyword = String(config.keyword || "").trim();
  if (keyword) {
    searchRequest.keyword = [keyword];
  }
  return searchRequest;
}

function getSearchEndpoints(sourceKey) {
  const source = SOURCE_CONFIG[sourceKey];
  return distinctValues([source.endpoint, ...(source.fallbackEndpoints || [])])
    .filter((endpoint) => !DISABLED_SEARCH_ENDPOINTS.has(endpoint));
}

function getFolderPathCandidates(source, rawPath) {
  const formatted = formatFolderPath(source, rawPath);
  if (source !== "recording") return [formatted];

  const normalized = String(rawPath || "").replace(/\/+$/, "");
  return distinctValues([normalized, formatted].filter(Boolean));
}

async function scanAllResources(config, options = {}) {
  let pageIndex = 1;
  let total = 0;
  let scanned = 0;
  let partial = false;
  const items = [];
  const payloads = [];
  const samples = [];
  const ruleStats = Object.fromEntries((config.rules || []).map((rule) => [rule.id, 0]));
  const scanStats = createScanStats();
  const maxPages = Number.isFinite(options.maxPages) ? Math.max(1, Math.floor(options.maxPages)) : Infinity;
  const maxItems = Number.isFinite(options.maxItems) ? Math.max(1, Math.floor(options.maxItems)) : Infinity;

  while (true) {
    const response = await searchPage(config, pageIndex);
    const page = extractSearchData(response);
    total = page.total;
    scanned += page.items.length;

    for (const item of page.items) {
      if (!isVideoResource(item)) {
        scanStats.nonVideo += 1;
        continue;
      }
      scanStats.video += 1;
      recordResultStateStats(scanStats.resultStates, item);
      const filterReason = getClientSideFilterMissReason(item, config);
      if (filterReason) {
        scanStats.clientFiltered += 1;
        scanStats.filterReasons[filterReason] = (scanStats.filterReasons[filterReason] || 0) + 1;
        continue;
      }
      items.push(item);
      if (options.collectOnly) continue;
      const plan = buildResourcePlan(item, config);
      if (!plan) {
        scanStats.ruleSkipped += 1;
        continue;
      }
      payloads.push(plan.payload);
      for (const ruleId of plan.ruleIds) {
        ruleStats[ruleId] = (ruleStats[ruleId] || 0) + 1;
      }
      if (samples.length < 10) {
        samples.push({
          ...toSample(item),
          ruleNames: plan.ruleNames
        });
      }
    }

    const pageCount = Math.max(1, Math.ceil(total / getSearchPageSize(config)));
    if (pageIndex >= maxPages || scanned >= maxItems) {
      partial = pageIndex < pageCount && page.items.length > 0;
      break;
    }
    if (pageIndex >= pageCount || page.items.length === 0) break;
    pageIndex += 1;
  }

  return { total, scanned, items, payloads, samples, ruleStats, partial, scanStats };
}

async function discoverProjectProfile(origin, force = false) {
  const projectOrigin = normalizeProjectBase(origin);
  if (!force) {
    const cached = await loadProjectProfile(projectOrigin);
    if (cached?.sources?.personal?.folderPath && cached?.sources?.recording?.folderPath) {
      return cached;
    }
  }

  const response = await apiFetch(projectOrigin, "/rman/v1/folder/all/tree?level=2", {
    method: "GET"
  });
  const candidates = collectDirectoryCandidates(response?.data);
  const profile = {
    origin: projectOrigin,
    sources: {
      personal: findDirectory(candidates, "个人资源"),
      recording: findDirectory(candidates, "录播资源")
    },
    discoveredAt: new Date().toISOString()
  };

  await saveProjectProfile(profile);
  return profile;
}

function buildConditions(config) {
  const conditions = [];
  const add = (field, value, searchRelation = 0) => {
    if (Array.isArray(value) ? value.length : value !== "" && value != null) {
      conditions.push({ field, searchRelation, value });
    }
  };

  if (config.createdTo) {
    add("createDate_", [`${config.createdTo} 23:59:59`], 6);
  }
  if (config.createdFrom) {
    add("createDate_", [`${config.createdFrom} 00:00:00`], 4);
  }
  const nameContains = String(config.nameContains || "").trim();
  if (nameContains) {
    add("name_", [nameContains], 2);
  }
  if (config.source !== "recording") {
    add("type_", ["biz_sobey_video"]);
  }
  add("usestatus", config.useStatus ? [config.useStatus] : []);

  if (config.source !== "recording") {
    conditions.push(...buildPageResultFilterConditions(config.analysisTypes));
  }

  if (config.source === "recording") {
    add("seat", config.seats);
    add("semester", config.semesters);
  }

  return conditions;
}

function buildPageResultFilterConditions(values) {
  const conditions = [];
  const selected = Array.isArray(values) ? values : [];
  for (const value of selected) {
    const [field, relation] = String(value || "").split("~");
    if (field === "asr_status") {
      conditions.push({ field: "asr_status", searchRelation: 0, value: [relation || "2"] });
    } else if (field === "ocr_status") {
      conditions.push({ field: "intelliState", searchRelation: 0, value: [relation || "2"] });
    } else if (field === "labels") {
      conditions.push({ field: "labels", searchRelation: Number(relation || 11), value: [] });
    } else if (field === "word") {
      conditions.push({ field: "word", searchRelation: Number(relation || 11), value: [] });
    } else if (field === "describe") {
      conditions.push({ field: "describe", searchRelation: Number(relation || 11), value: [] });
    } else if (field === "knowledge_point_key") {
      conditions.push({ field: "knowledge_point_key", searchRelation: 0, value: [relation || "2"] });
    }
  }
  return conditions;
}

function createScanStats() {
  return {
    video: 0,
    nonVideo: 0,
    clientFiltered: 0,
    ruleSkipped: 0,
    filterReasons: {},
    resultStates: {
      asrPresent: 0,
      asrMissing: 0,
      knowledgePresent: 0,
      knowledgeMissing: 0,
      knowledgeSummaryPresent: 0,
      knowledgeSummaryMissing: 0,
      smartTagPresent: 0,
      smartTagMissing: 0
    }
  };
}

function recordResultStateStats(stats, item) {
  const states = getResultStates(item);
  stats.asrPresent += states.asr ? 1 : 0;
  stats.asrMissing += states.asr ? 0 : 1;
  stats.knowledgePresent += states.knowledge ? 1 : 0;
  stats.knowledgeMissing += states.knowledge ? 0 : 1;
  stats.knowledgeSummaryPresent += states.knowledgeSummary ? 1 : 0;
  stats.knowledgeSummaryMissing += states.knowledgeSummary ? 0 : 1;
  stats.smartTagPresent += states.smartTag ? 1 : 0;
  stats.smartTagMissing += states.smartTag ? 0 : 1;
}

function matchesClientSideResourceFilters(item, config) {
  if (getPageResultFilterMissReason(item, config.analysisTypes)) return false;
  if (config.source !== "recording") return true;
  const keyword = String(config.keyword || "").trim().toLowerCase();
  if (!keyword) return true;
  const haystack = [
    getResourceName(item),
    getCreator(item),
    getResourceType(item),
    item?.description,
    item?.describe,
    item?.summary
  ].filter(Boolean).join(" ").toLowerCase();
  return haystack.includes(keyword);
}

function getClientSideFilterMissReason(item, config) {
  const pageResultReason = getPageResultFilterMissReason(item, config.analysisTypes);
  if (pageResultReason) return pageResultReason;
  if (config.source !== "recording") return "";
  const keyword = String(config.keyword || "").trim().toLowerCase();
  if (!keyword) return "";
  const haystack = [
    getResourceName(item),
    getCreator(item),
    getResourceType(item),
    item?.description,
    item?.describe,
    item?.summary
  ].filter(Boolean).join(" ").toLowerCase();
  return haystack.includes(keyword) ? "" : "关键词本地筛选";
}

function matchesPageResultFilters(item, values) {
  return !getPageResultFilterMissReason(item, values);
}

function getPageResultFilterMissReason(item, values) {
  const selected = Array.isArray(values) ? values.filter(Boolean) : [];
  if (!selected.length) return "";
  const states = getResultStates(item);
  for (const value of selected) {
    const [field] = String(value || "").split("~");
    if (field === "asr_status" && states.asr !== true) return "已有结果筛选：有语音文本";
    if (field === "labels" && states.smartTag !== true) return "已有结果筛选：有标签";
    if (field === "word" && states.contentSecurity !== true) return "已有结果筛选：有敏感内容";
    if (field === "describe" && states.summary !== true) return "已有结果筛选：有摘要";
    if (field === "ocr_status" && states.knowledge !== true) return "已有结果筛选：有知识点";
    if (field === "knowledge_point_key" && states.knowledgeSummary !== true) return "已有结果筛选：有知识要点";
  }
  return "";
}

function buildResourcePlan(item, config) {
  if (!isVideoResource(item)) return null;
  const states = getResultStates(item);
  const analysis = Object.fromEntries(ANALYSIS_KEYS.map((key) => [key, false]));
  const matchedRules = [];

  for (const rule of config.rules || []) {
    if (!matchesRule(states, rule)) continue;
    let actionable = false;
    for (const [key, enabled] of Object.entries(rule.actions || {})) {
      if (!enabled || !(key in analysis)) continue;
      if (rule.missingOnly && states[key] === true) continue;
      analysis[key] = true;
      actionable = true;
    }
    if (actionable) matchedRules.push(rule);
  }

  if (!matchedRules.length) return null;
  return {
    payload: buildAnalysisPayload(item, analysis),
    ruleIds: matchedRules.map((rule) => rule.id),
    ruleNames: matchedRules.map((rule) => rule.name)
  };
}

function getResultStates(item) {
  return {
    asr: isDoneStatus(item.asr_status) ||
      isDoneStatus(item.asrStatus) ||
      isDoneStatus(item.asr_state) ||
      isDoneStatus(item.asrState) ||
      hasResultValue(item.asr_text) ||
      hasResultValue(item.asrText) ||
      hasResultValue(item.voiceText) ||
      hasResultValue(item.model_sobey_asr_text),
    smartTag: hasResultValue(item.model_sobey_keywords) ||
      hasResultValue(item.keywords) ||
      hasResultValue(item.keyword) ||
      (Array.isArray(item.labels) && item.labels.length > 0),
    translate: Boolean(item.model_sobey_translate_voice || isDoneStatus(item.translate_status)),
    knowledge: isDoneStatus(item.ocr_status) ||
      isDoneStatus(item.ocrStatus) ||
      isDoneStatus(item.intelliState) ||
      Number(item.knowledge || item.knowledgeCount || 0) > 0,
    word: Boolean(item.model_sobey_voice_knowledge),
    summary: hasResultValue(item.describe) ||
      hasResultValue(item.summary) ||
      hasResultValue(item.model_sobey_summary),
    PptScreen: Number(item.ppt_picture_count || item.pptPictureCount || item.ppt_count || 0) > 0,
    face: Boolean(item.model_sobey_sensitive_face || item.model_sobey_face),
    videoQualityCheck: Boolean(isDoneStatus(item.video_quality_status)),
    audioImprove: Boolean(isDoneStatus(item.audio_improve_status)),
    contentSecurity: hasResultValue(item.model_sobey_sensitive_word) ||
      hasResultValue(item.sensitiveWord) ||
      hasResultValue(item.sensitive_word),
    knowledgeSummary: hasResultValue(item.model_sobey_voice_knowledge) ||
      hasResultValue(item.knowledge_summary) ||
      hasResultValue(item.knowledgeSummary) ||
      hasResultValue(item.knowledge_point_key),
    smartVoiceOptimize: Boolean(isDoneStatus(item.smart_voice_optimize_status)),
    videoRefine: Boolean(isDoneStatus(item.video_refine_status)),
    qa: Boolean(isDoneStatus(item.qa_status))
  };
}

function isDoneStatus(value) {
  return String(value ?? "").trim() === "2";
}

function matchesRule(states, rule) {
  return Object.entries(rule.conditions || {}).every(([key, expected]) => {
    if (!expected || expected === "any") return true;
    return expected === "present" ? states[key] === true : states[key] !== true;
  });
}

function buildAnalysisPayload(item, analysis) {
  const payload = { contentId: getContentId(item) };
  for (const key of ANALYSIS_KEYS) payload[key] = Boolean(analysis[key]);
  if (analysis.translate) {
    payload.sourceId = "";
    payload.targetIds = [];
  }
  return payload;
}

function buildProbeAnalysis(config) {
  const analysis = Object.fromEntries(ANALYSIS_KEYS.map((key) => [key, false]));
  for (const rule of config.rules || []) {
    for (const [key, enabled] of Object.entries(rule.actions || {})) {
      if (enabled && key in analysis) analysis[key] = true;
    }
  }
  if (!Object.values(analysis).some(Boolean)) {
    analysis.asr = true;
  }
  return analysis;
}

function describeResponseShape(value, depth = 0, seen = new Set()) {
  if (value === null) return "null";
  if (Array.isArray(value)) {
    const first = value[0];
    return {
      type: "array",
      length: value.length,
      item: depth >= 2 ? typeof first : describeResponseShape(first, depth + 1, seen)
    };
  }
  if (typeof value !== "object") return typeof value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  const result = {};
  for (const [key, item] of Object.entries(value).slice(0, 20)) {
    if (Array.isArray(item)) {
      result[key] = {
        type: "array",
        length: item.length,
        item: depth >= 2 ? typeof item[0] : describeResponseShape(item[0], depth + 1, seen)
      };
    } else if (item && typeof item === "object") {
      result[key] = depth >= 2 ? "object" : describeResponseShape(item, depth + 1, seen);
    } else {
      result[key] = typeof item;
    }
  }
  return result;
}

function isVideoResource(item) {
  if (!getContentId(item)) return false;
  const type = String(getResourceType(item) || "").trim().toLowerCase();
  if (!type) return true;
  return type === "biz_sobey_video" || type.includes("video") || type.includes("视频");
}

function getContentId(item) {
  return item?.contentId_ ??
    item?.contentId ??
    item?.contentID ??
    item?.content_id ??
    item?.resourceId ??
    item?.resource_id ??
    item?.id ??
    "";
}

function getResourceType(item) {
  return item?.type_ ??
    item?.type ??
    item?.resourceType ??
    item?.contentType ??
    item?.materialType ??
    "";
}

function getResourceName(item) {
  return item?.name_ ?? item?.name ?? item?.title ?? item?.resourceName ?? "";
}

function getCreatedAt(item) {
  return item?.createDate_ ?? item?.createDate ?? item?.createdAt ?? item?.gmtCreate ?? "";
}

function getCreator(item) {
  return item?.importuser ?? item?.creator ?? item?.createUser_ ?? item?.createUser ?? item?.userName ?? "";
}

function hasResultValue(value) {
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === "object") return Object.keys(value).length > 0;
  return value !== null && value !== undefined && String(value).trim() !== "" && String(value) !== "0";
}

function distinctSorted(values) {
  return [...new Set(values.filter((value) => value !== null && value !== undefined).map((value) => String(value).trim()).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, "zh-CN"));
}

function distinctValues(values) {
  return [...new Set(values
    .filter((value) => value !== null && value !== undefined)
    .map((value) => String(value).trim())
    .filter(Boolean))];
}

function findFirstArray(value, seen = new Set()) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== "object" || seen.has(value)) return null;
  seen.add(value);
  const keys = ["data", "result", "results", "rows", "list", "records", "items", "content"];
  for (const key of keys) {
    if (Array.isArray(value[key])) return value[key];
  }
  for (const key of keys) {
    const nested = findFirstArray(value[key], seen);
    if (nested) return nested;
  }
  return null;
}

function findFirstTotal(value, seen = new Set()) {
  if (!value || typeof value !== "object" || seen.has(value)) return null;
  seen.add(value);
  const keys = ["recordTotal", "total", "totalCount", "recordsTotal", "rowCount", "count"];
  for (const key of keys) {
    const number = Number(value[key]);
    if (Number.isFinite(number)) return number;
  }
  for (const nested of Object.values(value)) {
    const number = findFirstTotal(nested, seen);
    if (number !== null) return number;
  }
  return null;
}

function normalizeOptionList(response) {
  const values = collectOptionCandidates(response);
  return values.map(readOptionValue);
}

function collectOptionCandidates(response) {
  if (Array.isArray(response)) return response;
  if (!response || typeof response !== "object") return [];
  const directKeys = ["data", "extendMessage", "result", "results", "rows", "list", "options", "seats", "sources"];
  for (const key of directKeys) {
    if (Array.isArray(response[key])) return response[key];
  }
  for (const key of directKeys) {
    if (response[key] && typeof response[key] === "object") {
      const nested = collectOptionCandidates(response[key]);
      if (nested.length) return nested;
    }
  }
  return [];
}

function normalizeSemesterOptions(response) {
  const values = Array.isArray(response)
    ? response
    : Array.isArray(response?.extendMessage)
      ? response.extendMessage
      : Array.isArray(response?.data)
        ? response.data
        : [];
  const seen = new Set();
  return values
    .map((item) => {
      if (item === null || item === undefined) return null;
      if (typeof item !== "object") {
        const value = String(item).trim();
        return value ? { value, label: value, current: false } : null;
      }
      const value = item.name ?? item.value ?? item.semester ?? item.id ?? "";
      const label = item.showSemester ?? item.label ?? item.name ?? item.value ?? item.semester ?? value;
      const normalizedValue = String(value).trim();
      if (!normalizedValue || seen.has(normalizedValue)) return null;
      seen.add(normalizedValue);
      return {
        value: normalizedValue,
        label: String(label || normalizedValue).trim(),
        current: Boolean(item.isCurrent || item.current)
      };
    })
    .filter(Boolean);
}

function normalizePageResultFilterOptions(options) {
  return (options || []).map((item) => {
    const option = readOptionObject(item);
    if (!option) return null;
    const text = `${option.value} ${option.label}`;
    if (/asr_status|语音文本/.test(text)) return { value: "asr_status~2", label: "有语音文本" };
    if (/knowledge_point_key|知识要点/.test(text)) return { value: "knowledge_point_key~2", label: "有知识要点" };
    if (/ocr_status|知识点/.test(text)) return { value: "ocr_status~2", label: "有知识点" };
    if (/labels|标签|关键词/.test(text)) return { value: "labels~11", label: "有标签" };
    if (/word|敏感内容/.test(text)) return { value: "word~11", label: "有敏感内容" };
    if (/describe|摘要/.test(text)) return { value: "describe~11", label: "有摘要" };
    return null;
  }).filter(Boolean);
}

function normalizeUseStatusOptions(options) {
  return (options || []).map((item) => {
    const option = readOptionObject(item);
    if (!option) return null;
    const text = `${option.value} ${option.label}`;
    if (/未使用/.test(text)) return { value: "false", label: option.label || "未使用", current: option.current };
    if (/已使用|使用中/.test(text)) return { value: "true", label: option.label || "已使用", current: option.current };
    return null;
  }).filter(Boolean);
}

function filterSemesterOptions(options) {
  return (options || []).filter((option) => {
    const text = `${option.value || ""} ${option.label || ""}`;
    return /学年|学期|春季|秋季|\d{4}/.test(text) &&
      !/画面|机位|语音文本|标签|敏感内容|摘要|知识点|知识要点|已使用|未使用/.test(text);
  });
}

function filterSeatOptions(options) {
  return (options || []).filter((option) => {
    const text = `${option.value || ""} ${option.label || ""}`;
    return /教师画面|学生画面|屏幕画面|机位/.test(text) &&
      !/学年|学期|春季|秋季|语音文本|标签|敏感内容|摘要|知识点|知识要点|已使用|未使用/.test(text);
  });
}

function readOptionValue(item) {
  if (item === null || item === undefined) return "";
  if (typeof item !== "object") return item;
  return item.value ?? item.name ?? item.label ?? item.source ?? item.seat ?? item.showName ?? item.title ?? "";
}

function readOptionObject(item) {
  if (item === null || item === undefined) return null;
  if (typeof item !== "object") {
    const value = String(item).trim();
    return value ? { value, label: value } : null;
  }
  const rawValue = item.value ?? item.name ?? item.label ?? item.source ?? item.seat ?? item.showName ?? item.title ?? "";
  const rawLabel = item.label ?? item.showName ?? item.name ?? item.title ?? item.value ?? rawValue;
  const value = String(rawValue || "").trim();
  const label = String(rawLabel || value).trim();
  if (!value) return null;
  return {
    value,
    label: label || value,
    current: Boolean(item.current || item.isCurrent)
  };
}

function mergeOptions(values) {
  const seen = new Set();
  return values
    .map(readOptionObject)
    .filter(Boolean)
    .filter((option) => {
      const key = option.value;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => a.label.localeCompare(b.label, "zh-CN"));
}

function inferRecordingSeats(items) {
  const seatNames = ["屏幕画面", "教师画面", "学生画面"];
  const values = [];
  for (const item of items || []) {
    const text = getResourceName(item);
    for (const seat of seatNames) {
      if (text.includes(seat)) values.push(seat);
    }
  }
  return values;
}

async function probePageFilterOptions(origin, sourceKey = "") {
  const projectBase = normalizeProjectBase(origin);
  const tab = await findProjectTab(projectBase);
  if (!tab?.id || !tab.url) throw new Error("未找到当前资源页标签");

  const [execution] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: async (requestedSource) => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const clean = (value) => String(value || "")
        .replace(/\s+/g, " ")
        .replace(/^(全部|请选择|选择|输入|清空)$/g, "")
        .trim();
      const isVisible = (element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
      };
      const sourceLabel = requestedSource === "recording" ? "录播资源" : requestedSource === "personal" ? "个人资源" : "";
      const selectedSourceText = () => clean([
        ...document.querySelectorAll(".ant-tree-node-selected, .ant-tree-treenode-selected, .ant-tree-node-content-wrapper-selected, .ant-tree-treenode-selected .ant-tree-title")
      ].filter(isVisible).map((element) => element.innerText || element.textContent || element.getAttribute("title")).join(" "));
      const findResourceNode = (label) => {
        const elements = [...document.querySelectorAll(".ant-tree-node-content-wrapper, .ant-tree-title, [role='treeitem'], [title], span, div")]
          .filter(isVisible)
          .filter((element) => clean(element.innerText || element.textContent || element.getAttribute("title")) === label);
        const element = elements[0];
        if (!element) return null;
        return element.closest(".ant-tree-node-content-wrapper") ||
          element.closest("[role='treeitem']") ||
          element;
      };
      if (sourceLabel && !selectedSourceText().includes(sourceLabel)) {
        const node = findResourceNode(sourceLabel);
        if (node) {
          node.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, view: window }));
          node.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, view: window }));
          node.click();
          await sleep(1200);
        }
      }
      const optionFromElement = (element) => {
        const optionElement = element.closest("[role='option'], .ant-select-item-option, .el-select-dropdown__item, .ivu-select-item, li") || element;
        const label = clean(
          optionElement.innerText ||
          optionElement.textContent ||
          optionElement.getAttribute("title") ||
          element.innerText ||
          element.textContent ||
          element.getAttribute("title") ||
          element.getAttribute("aria-label")
        );
        const value = clean(
          optionElement.getAttribute("data-value") ||
          optionElement.getAttribute("value") ||
          optionElement.getAttribute("title") ||
          optionElement.getAttribute("aria-label") ||
          label
        );
        return value && label ? {
          value,
          label,
          current: optionElement.getAttribute("aria-selected") === "true" || /\bselected\b/.test(String(optionElement.className || ""))
        } : null;
      };
      const unique = (options) => {
        const seen = new Set();
        return options.filter(Boolean).filter((option) => {
          const key = option.value || option.label;
          if (!key || seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      };
      const classify = (element, text) => {
        const input = element.matches("input") ? element : element.querySelector("input");
        const identity = [
          text,
          String(element.className || ""),
          element.getAttribute("aria-label"),
          element.getAttribute("title"),
          input?.getAttribute("aria-controls"),
          input?.getAttribute("aria-label"),
          input?.getAttribute("placeholder"),
          element.parentElement?.innerText
        ].filter(Boolean).join(" ");
        if (/semester|学期|学年/i.test(identity)) return "semesters";
        if (/seat|guideScreen|录制?机位|机位/i.test(identity)) return "seats";
        if (/usestatus|useStatus|资源使用状态|已使用|未使用/i.test(identity)) return "useStatuses";
        if (/analysis|智能分析|识别类型|分析类型|语音文本|标签|知识点|知识要点|敏感内容|字幕|摘要|PPT/i.test(identity)) return "analysisTypes";
        return "";
      };
      const readNativeOptions = (root) => {
        const nativeOptions = [...root.querySelectorAll("option")].map((option) => ({
          value: clean(option.value || option.textContent),
          label: clean(option.textContent || option.value)
        }));
        return unique(nativeOptions);
      };
      const getDropdownScore = (dropdown, controlRect) => {
        const rect = dropdown.getBoundingClientRect();
        const horizontalGap = Math.abs(rect.left - controlRect.left);
        const verticalGap = rect.top >= controlRect.top ? Math.abs(rect.top - controlRect.bottom) : Math.abs(controlRect.top - rect.bottom);
        const widthGap = Math.abs(rect.width - controlRect.width);
        return horizontalGap * 2 + verticalGap + widthGap * 0.2;
      };
      const findDropdownForControl = (controlElement) => {
        const input = controlElement.matches("input") ? controlElement : controlElement.querySelector("input");
        const controlledId = input?.getAttribute("aria-controls");
        if (controlledId) {
          const controlled = document.getElementById(controlledId);
          const dropdown = controlled?.closest(".ant-select-dropdown, .el-select-dropdown, .ivu-select-dropdown, [role='listbox'], .dropdown-menu");
          if (dropdown && isVisible(dropdown)) return dropdown;
        }
        const controlRect = controlElement.getBoundingClientRect();
        const dropdowns = [...document.querySelectorAll([
          ".ant-select-dropdown:not(.ant-select-dropdown-hidden)",
          ".el-select-dropdown:not([style*='display: none'])",
          ".ivu-select-dropdown",
          "[role='listbox']",
          ".dropdown-menu"
        ].join(","))]
          .filter(isVisible)
          .map((dropdown) => ({ dropdown, score: getDropdownScore(dropdown, controlRect) }))
          .sort((a, b) => a.score - b.score);
        return dropdowns[0]?.dropdown || null;
      };
      const readVisibleDropdownOptions = (controlElement) => {
        const dropdown = findDropdownForControl(controlElement);
        if (!dropdown) return [];
        const selectors = [
          "[role='option']",
          ".ant-select-item-option",
          ".ant-select-item-option-content",
          ".el-select-dropdown__item",
          ".ivu-select-item",
          "li"
        ];
        return unique(selectors.flatMap((selector) =>
          [...dropdown.querySelectorAll(selector)]
            .filter(isVisible)
            .map(optionFromElement)
        ));
      };
      const rawControls = [...document.querySelectorAll([
        "select",
        ".ant-select",
        ".el-select",
        ".ivu-select",
        "[role='combobox']"
      ].join(","))]
        .filter(isVisible)
        .map((element) =>
          element.matches("input.ant-select-selection-search-input, input[role='combobox']")
            ? element.closest(".ant-select, .el-select, .ivu-select") || element
            : element
        );
      const seenControls = new Set();
      const controls = rawControls
        .filter((element) => {
          if (!element || seenControls.has(element)) return false;
          seenControls.add(element);
          return true;
        })
        .map((element) => {
          const input = element.matches("input") ? element : element.querySelector("input");
          const text = clean([
            element.innerText,
            element.textContent,
            element.getAttribute("aria-label"),
            element.getAttribute("title"),
            input?.getAttribute("placeholder"),
            input?.value
          ].filter(Boolean).join(" "));
          return { element, text, type: classify(element, text), nativeOptions: readNativeOptions(element) };
        })
        .filter((control) => control.type);

      const result = { source: sourceLabel || "", semesters: [], seats: [], analysisTypes: [], useStatuses: [], controls: [] };
      for (const control of controls) {
        result.controls.push({ type: control.type, text: control.text.slice(0, 120) });
        let options = control.nativeOptions;
        if (!options.length) {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
          await sleep(80);
          const target = control.element.querySelector(".ant-select-selector") ||
            control.element.querySelector("input") ||
            control.element;
          target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, view: window }));
          target.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, view: window }));
          target.click();
          await sleep(260);
          options = readVisibleDropdownOptions(control.element);
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
          await sleep(60);
        }
        result[control.type].push(...options);
      }
      result.semesters = unique(result.semesters);
      result.seats = unique(result.seats);
      result.analysisTypes = unique(result.analysisTypes);
      result.useStatuses = unique(result.useStatuses);
      return result;
    },
    args: [sourceKey]
  });

  const result = execution?.result || {};
  await addDiagnostic("pageFilters.probe", {
    requestedSource: sourceKey,
    pageSource: result.source || "",
    semesters: result.semesters?.length || 0,
    seats: result.seats?.length || 0,
    analysisTypes: result.analysisTypes?.length || 0,
    useStatuses: result.useStatuses?.length || 0,
    controls: result.controls || []
  });
  return result;
}

function settledValue(result) {
  return result?.status === "fulfilled" ? result.value : null;
}

function rejectedReason(result, label) {
  if (result?.status !== "rejected") return "";
  return `${label}失败：${normalizeError(result.reason)}`;
}

async function pageFirstApiFetch(origin, path, init = {}) {
  const shouldLog = init.logDiagnostics !== false;
  try {
    return await pageApiFetch(origin, path, init);
  } catch (pageError) {
    if (shouldLog) {
      await addDiagnostic("api.pageFetch.fail", {
        path,
        method: init.method || "GET",
        error: normalizeError(pageError)
      });
    }
    try {
      return await apiFetch(origin, path, init);
    } catch (backgroundError) {
      if (shouldLog) {
        await addDiagnostic("api.backgroundFetch.fail", {
          path,
          method: init.method || "GET",
          error: normalizeError(backgroundError)
        });
      }
      throw new Error(`页面请求失败：${normalizeError(pageError)}；后台请求失败：${normalizeError(backgroundError)}`);
    }
  }
}

async function pageApiFetch(origin, path, init = {}) {
  const projectBase = normalizeProjectBase(origin);
  const tab = await findProjectTab(projectBase);
  if (!tab?.id || !tab.url) throw new Error("未找到当前资源页标签");

  const tabOrigin = new URL(tab.url).origin;
  const projectOrigin = new URL(projectBase).origin;
  if (tabOrigin !== projectOrigin) {
    throw new Error("当前标签页不是该项目页面");
  }

  const targetUrl = `${projectBase}${path}`;
  const requestInit = {
    method: init.method || "GET",
    body: init.body || null,
    headers: {
      "Content-Type": "application/json",
      ...(init.headers || {})
    }
  };
  const [execution] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: async (url, request) => {
      try {
        const response = await fetch(url, {
          ...request,
          body: request.body || undefined,
          credentials: "include"
        });
        const text = await response.text();
        let data = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch {
          return {
            ok: false,
            status: response.status,
            error: `接口返回非 JSON：${text.slice(0, 80)}`
          };
        }
        return {
          ok: response.ok,
          status: response.status,
          data,
          error: response.ok ? "" : data?.message || data?.error?.message || response.statusText
        };
      } catch (error) {
        return { ok: false, status: 0, error: String(error) };
      }
    },
    args: [targetUrl, requestInit]
  });

  const result = execution?.result;
  if (!result) throw new Error("页面请求没有返回结果");
  if (init.logDiagnostics !== false) {
    await addDiagnostic("api.pageFetch.result", {
      path,
      method: requestInit.method,
      status: result.status,
      ok: result.ok,
      error: result.error || ""
    });
  }
  if (result.status === 401 || result.status === 403) {
    throw new Error(`登录状态失效（HTTP ${result.status}）`);
  }
  if (!result.ok) {
    throw new Error(result.error || `接口请求失败（HTTP ${result.status}）`);
  }
  if (result.data?.success === false) {
    throw new Error(result.data?.message || result.data?.error?.message || "知了接口返回失败");
  }
  return result.data;
}

async function findProjectTab(projectBase) {
  const projectOrigin = new URL(projectBase).origin;
  const tabs = await chrome.tabs.query({});
  return tabs.find((tab) => {
    try {
      const url = new URL(tab.url || "");
      return url.origin === projectOrigin && /\/rman\//i.test(url.pathname + url.hash);
    } catch {
      return false;
    }
  }) || tabs.find((tab) => {
    try {
      return new URL(tab.url || "").origin === projectOrigin;
    } catch {
      return false;
    }
  }) || null;
}

async function apiFetch(origin, path, init = {}) {
  const { logDiagnostics: _logDiagnostics, ...requestOptions } = init;
  const response = await fetch(`${normalizeProjectBase(origin)}${path}`, {
    ...requestOptions,
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      ...(init.headers || {})
    }
  });

  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  const message = data?.message || data?.error?.message || (data ? JSON.stringify(data).slice(0, 160) : text.slice(0, 160));
  if (init.logDiagnostics !== false) {
    await addDiagnostic("api.backgroundFetch.result", {
      path,
      method: init.method || "GET",
      status: response.status,
      ok: response.ok,
      message: message || ""
    });
  }

  if (response.status === 401 || response.status === 403) {
    throw new Error(`登录状态失效（HTTP ${response.status}）`);
  }
  if (!response.ok) {
    throw new Error(`接口请求失败（HTTP ${response.status}）：${message || response.statusText}`);
  }

  if (data?.success === false) {
    throw new Error(data?.message || data?.error?.message || "知了接口返回失败");
  }
  return data;
}

function extractSearchData(response) {
  const data = response?.data ?? response;
  const items = findFirstArray(data) || [];
  const total = Number(findFirstTotal(data) ?? items.length);
  return { items, total };
}

function validateConfig(config, requireAnalysis, allowNoRules = false) {
  normalizeProjectBase(config?.projectOrigin);
  if (!SOURCE_CONFIG[config?.source]) throw new Error("请选择资源来源");
  const rules = config.rules || [];
  if (!allowNoRules && requireAnalysis && !rules.some((rule) => Object.values(rule.actions || {}).some(Boolean))) {
    throw new Error("至少配置一条包含发起流程的任务规则");
  }
  if (config.createdFrom && config.createdTo && config.createdFrom > config.createdTo) {
    throw new Error("开始日期不能晚于结束日期");
  }
  if (!Number.isInteger(config.batchSize) || config.batchSize < 1 || config.batchSize > MAX_BATCH_SIZE) {
    throw new Error(`每批数量必须在 1 到 ${MAX_BATCH_SIZE} 之间`);
  }
  const searchPageSize = config.searchPageSize ?? getDefaultSearchPageSize(config.source);
  if (!Number.isInteger(searchPageSize) || searchPageSize < 1 || searchPageSize > MAX_SEARCH_PAGE_SIZE) {
    throw new Error(`扫描每页数量必须在 1 到 ${MAX_SEARCH_PAGE_SIZE} 之间`);
  }
  if (!Number.isFinite(config.submitIntervalSeconds) || config.submitIntervalSeconds < 0 || config.submitIntervalSeconds > 3600) {
    throw new Error("发起间隔必须在 0 到 3600 秒之间");
  }
  const scanIntervalSeconds = config.scanIntervalSeconds ?? DEFAULT_SCAN_INTERVAL_SECONDS;
  if (!Number.isFinite(scanIntervalSeconds) || scanIntervalSeconds < 0 || scanIntervalSeconds > 3600) {
    throw new Error("扫描间隔必须在 0 到 3600 秒之间");
  }
  if (requireAnalysis) {
    for (const rule of rules) {
      if (!String(rule.name || "").trim()) throw new Error("任务规则名称不能为空");
      if (!Object.values(rule.actions || {}).some(Boolean)) {
        throw new Error(`规则“${rule.name}”至少选择一个发起流程`);
      }
    }
  }
}

function toSample(item) {
  return {
    id: getContentId(item),
    name: getResourceName(item),
    type: getResourceType(item),
    creator: getCreator(item),
    createdAt: getCreatedAt(item)
  };
}

function toTodoItem(item, plan) {
  return {
    id: getContentId(item),
    name: getResourceName(item),
    creator: getCreator(item),
    createdAt: getCreatedAt(item),
    ruleNames: plan.ruleNames || []
  };
}

async function getStatus() {
  const result = await chrome.storage.local.get([JOB_KEY, HISTORY_KEY]);
  const job = result[JOB_KEY] || null;
  return {
    ok: true,
    job: job ? summarizeJobForStatus(job) : null,
    history: result[HISTORY_KEY] || []
  };
}

function summarizeJobForStatus(job) {
  return {
    id: job.id,
    status: job.status,
    phase: job.phase,
    config: job.config,
    page: job.page,
    pageSize: job.pageSize || PAGE_SIZE,
    total: job.total,
    scanned: job.scanned || 0,
    matched: job.matched || 0,
    submitted: job.submitted || 0,
    skipped: job.skipped || 0,
    pendingCount: job.pendingPayloads?.length || 0,
    inFlightCount: job.inFlightBatch?.payloads?.length || 0,
    failedCount: job.failed?.length || 0,
    failedPayloadCount: job.failedPayloadCount ?? getFailedPayloadCount(job),
    failedOverflow: job.failedOverflow || 0,
    todoItems: job.todoItems || [],
    pageCount: job.pageCount,
    scanComplete: Boolean(job.scanComplete),
    ruleStats: job.ruleStats || {},
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    lastError: job.lastError || "",
    lastSubmitDurationSeconds: job.lastSubmitDurationSeconds
  };
}

async function getDiagnostics() {
  const result = await chrome.storage.local.get(LOG_KEY);
  return { ok: true, logs: result[LOG_KEY] || [] };
}

async function clearDiagnostics() {
  await chrome.storage.local.set({ [LOG_KEY]: [] });
}

async function addDiagnostic(event, detail = {}) {
  try {
    const result = await chrome.storage.local.get(LOG_KEY);
    const logs = result[LOG_KEY] || [];
    logs.push({
      at: new Date().toISOString(),
      event,
      detail: sanitizeForLog(detail)
    });
    await chrome.storage.local.set({ [LOG_KEY]: logs.slice(-MAX_LOGS) });
  } catch (error) {
    console.warn("[zhiliao-batch] diagnostic write failed", error);
  }
}

async function updateJobStatus(status) {
  const job = await loadJob();
  if (!job) throw new Error("当前没有任务");
  validateJobStatusTransition(job, status);
  if (status === "running" && job.inFlightBatch?.payloads?.length) {
    job.pendingPayloads = [...job.inFlightBatch.payloads, ...(job.pendingPayloads || [])];
    job.inFlightBatch = null;
    job.lastError = "";
  }
  job.status = status;
  job.updatedAt = new Date().toISOString();
  await saveJob(job);
  return { ok: true, job };
}

function validateJobStatusTransition(job, targetStatus) {
  const ended = ["completed", "completed_with_errors", "cancelled"].includes(job.status);
  if (ended) {
    throw new Error("任务已结束，不能再暂停、继续或取消");
  }
  if (targetStatus === "paused" && job.status !== "running") {
    throw new Error("只有运行中的任务可以暂停");
  }
  if (targetStatus === "running" && !["paused", "auth_required"].includes(job.status)) {
    throw new Error("只有暂停或需登录的任务可以继续");
  }
  if (targetStatus === "cancelled" && !["running", "paused", "auth_required"].includes(job.status)) {
    throw new Error("当前任务状态不能取消");
  }
}

async function loadJob() {
  const result = await chrome.storage.local.get(JOB_KEY);
  return result[JOB_KEY] || null;
}

async function saveJob(job) {
  await chrome.storage.local.set({ [JOB_KEY]: job });
}

async function appendHistory(job) {
  const result = await chrome.storage.local.get(HISTORY_KEY);
  const history = result[HISTORY_KEY] || [];
  const compact = {
    id: job.id,
    source: job.config.source,
    status: job.status,
    total: job.total,
    matched: job.matched,
    submitted: job.submitted,
    failed: job.failed?.length || 0,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt
  };
  await chrome.storage.local.set({
    [HISTORY_KEY]: [compact, ...history.filter((entry) => entry.id !== job.id)].slice(0, MAX_HISTORY)
  });
}

function isAuthError(error) {
  return /401|403|登录状态/.test(normalizeError(error));
}

function normalizeError(error) {
  return error instanceof Error ? error.message : String(error);
}

function summarizeConfig(config) {
  return sanitizeForLog({
    projectOrigin: config?.projectOrigin,
    source: config?.source,
    keyword: config?.keyword ? "[已填写]" : "",
    nameContains: config?.nameContains,
    createdFrom: config?.createdFrom,
    createdTo: config?.createdTo,
    useStatus: config?.useStatus,
    semesters: config?.semesters,
    seats: config?.seats,
    analysisTypes: config?.analysisTypes,
    recordingSources: config?.recordingSources,
    batchSize: config?.batchSize,
    searchPageSize: config?.searchPageSize,
    scanIntervalSeconds: config?.scanIntervalSeconds,
    submitIntervalSeconds: config?.submitIntervalSeconds,
    rules: (config?.rules || []).map((rule) => ({
      id: rule.id,
      name: rule.name,
      conditions: rule.conditions,
      actions: rule.actions,
      missingOnly: rule.missingOnly
    }))
  });
}

function summarizeSearchRequest(request) {
  return sanitizeForLog({
    folderId: request.folderId,
    folderPath: request.folderPath,
    path: request.path,
    contentId: request.contentId,
    pageIndex: request.pageIndex,
    pageSize: request.pageSize,
    keyword: request.keyword ? "[已填写]" : "",
    conditions: request.conditions
  });
}

function sanitizeForLog(value) {
  return JSON.parse(JSON.stringify(value, (_key, item) => {
    if (typeof item === "string" && item.length > 800) return `${item.slice(0, 800)}...`;
    return item;
  }));
}

function getBatchSize(config) {
  const value = Number(config?.batchSize);
  if (!Number.isInteger(value)) return 1;
  return Math.min(MAX_BATCH_SIZE, Math.max(1, value));
}

function getSearchPageSize(config) {
  const value = Number(config?.searchPageSize);
  if (Number.isInteger(value)) {
    return Math.min(MAX_SEARCH_PAGE_SIZE, Math.max(1, value));
  }
  return getDefaultSearchPageSize(config?.source);
}

function getDefaultSearchPageSize(source) {
  return source === "recording" ? RECORDING_PAGE_SIZE : PAGE_SIZE;
}

function getScanIntervalSeconds(config) {
  const value = Number(config?.scanIntervalSeconds ?? DEFAULT_SCAN_INTERVAL_SECONDS);
  if (!Number.isFinite(value)) return DEFAULT_SCAN_INTERVAL_SECONDS;
  return Math.max(MIN_SCAN_INTERVAL_SECONDS, value);
}

function getSubmitIntervalSeconds(config, previousSubmitDurationSeconds = 0) {
  const value = Number(config?.submitIntervalSeconds);
  const configured = Number.isFinite(value) ? value : MIN_SUBMIT_INTERVAL_SECONDS;
  const adaptive = Number.isFinite(previousSubmitDurationSeconds) ? Math.ceil(previousSubmitDurationSeconds) : 0;
  return Math.max(MIN_SUBMIT_INTERVAL_SECONDS, configured, adaptive);
}

function roundTenths(value) {
  return Math.round(Number(value || 0) * 10) / 10;
}

function normalizeProjectBase(value) {
  const raw = String(value || "").trim();
  if (!raw) throw new Error("请选择或填写项目地址");
  let url;
  try {
    url = new URL(raw.includes("://") ? raw : `https://${raw}`);
  } catch {
    throw new Error("项目地址格式无效");
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("项目地址只支持 HTTP 或 HTTPS");
  }
  const moduleMatch = url.pathname.match(/\/(rman|learn|terminator|unifiedplatform)(?:\/|$)/i);
  const prefix = moduleMatch ? url.pathname.slice(0, moduleMatch.index) : url.pathname;
  const normalizedPrefix = prefix.replace(/\/+$/, "");
  return `${url.origin}${normalizedPrefix}`;
}

function buildLoginUrl(origin) {
  const projectBase = normalizeProjectBase(origin);
  return `${new URL(projectBase).origin}/unifiedlogin/#/`;
}

async function hasOriginPermission(origin) {
  const projectBase = normalizeProjectBase(origin);
  return chrome.permissions.contains({ origins: [`${new URL(projectBase).origin}/*`] });
}

function collectDirectoryCandidates(root) {
  const candidates = [];
  const seen = new Set();
  const visit = (value) => {
    if (!value || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }

    const name = value.showName || value.name || value.title || value.label || value.value;
    const folderPath = value.path || value.folderPath || value.key;
    const folderId = value.folderId || value.id || value.valueId || "";
    if (typeof name === "string" && typeof folderPath === "string") {
      candidates.push({
        name: name.trim(),
        folderPath: folderPath.replace(/\/+$/, ""),
        folderId: String(folderId || "")
      });
    }
    Object.values(value).forEach(visit);
  };
  visit(root);
  return candidates;
}

function findDirectory(candidates, label) {
  const exact = candidates.find((item) => item.name === label);
  if (exact) return exact;
  const byPath = candidates.find((item) => item.folderPath.split("/").pop() === label);
  return byPath || null;
}

function formatFolderPath(source, path) {
  const normalized = String(path || "").replace(/\/+$/, "");
  if (source === "personal") return `${normalized}/`;
  return normalized ? `${normalized}/` : "";
}

async function loadProjectProfile(origin) {
  const result = await chrome.storage.local.get(PROJECT_CACHE_KEY);
  return result[PROJECT_CACHE_KEY]?.[normalizeProjectBase(origin)] || null;
}

async function saveProjectProfile(profile) {
  const result = await chrome.storage.local.get(PROJECT_CACHE_KEY);
  const profiles = result[PROJECT_CACHE_KEY] || {};
  profiles[profile.origin] = profile;
  await chrome.storage.local.set({ [PROJECT_CACHE_KEY]: profiles });
}

function scheduleNext(seconds) {
  const baseDelayMs = Math.max(100, Number(seconds || 0) * 1000);
  const jitterMs = baseDelayMs >= 1000 ? Math.random() * baseDelayMs * SCHEDULE_JITTER_RATIO : 0;
  chrome.alarms.create(WORK_ALARM, {
    when: Date.now() + baseDelayMs + jitterMs
  });
}

async function completeJob(job) {
  job.status = job.failed?.length ? "completed_with_errors" : "completed";
  job.phase = "completed";
  job.pendingPayloads = [];
  job.inFlightBatch = null;
  job.updatedAt = new Date().toISOString();
  await saveJob(job);
  await appendHistory(job);
}
