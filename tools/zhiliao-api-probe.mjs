#!/usr/bin/env node

const PAGE_SIZE = 200;
const RECORDING_PAGE_SIZE = 200;
const MAX_SEARCH_PAGE_SIZE = 1000;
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

const args = parseArgs(process.argv.slice(2));
const fixtureMode = Boolean(args.fixture || !args.origin);
const source = SOURCE_CONFIG[args.source] ? args.source : "personal";
const config = {
  projectOrigin: args.origin || "https://example.com",
  source,
  keyword: args.keyword || "",
  nameContains: args.name || "",
  createdFrom: args.from || "",
  createdTo: args.to || "",
  useStatus: args.useStatus || "",
  semesters: splitList(args.semesters),
  seats: splitList(args.seats),
  analysisTypes: splitList(args.analysisTypes),
  searchPageSize: args.pageSize ? Number(args.pageSize) : undefined,
  actions: splitList(args.actions || "asr")
};

try {
  const result = fixtureMode ? await runFixtureProbe(config) : await runLiveProbe(config);
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: error.message || String(error) }, null, 2));
  process.exitCode = 1;
}

async function runLiveProbe(config) {
  const projectOrigin = normalizeProjectBase(config.projectOrigin);
  const cookie = args.cookie || process.env.ZHILIAO_COOKIE || "";
  const authorization = args.authorization || process.env.ZHILIAO_AUTHORIZATION || "";
  const fetchJsonWithAuth = (path, init = {}) => fetchJson(projectOrigin, path, {
    ...init,
    cookie,
    authorization
  });

  const tree = await fetchJsonWithAuth("/rman/v1/folder/all/tree?level=2");
  const candidates = collectDirectoryCandidates(tree?.data);
  const directory = findDirectory(candidates, SOURCE_CONFIG[config.source].label);
  if (!directory?.folderPath) {
    throw new Error(`未识别到${SOURCE_CONFIG[config.source].label}目录`);
  }

  const folderPath = getFolderPathCandidates(config.source, directory.folderPath)[0];
  const searchRequest = buildSearchRequest(config, 1, folderPath);
  const searchResponse = await fetchJsonWithAuth(SOURCE_CONFIG[config.source].endpoint, {
    method: "POST",
    body: JSON.stringify(searchRequest)
  });
  const page = extractSearchData(searchResponse);
  const sampleItem = page.items.find(isVideoResource) || page.items[0] || null;
  const submitPayload = sampleItem ? [buildAnalysisPayload(sampleItem, buildProbeAnalysis(config))] : [];

  return {
    ok: true,
    mode: "live",
    submitted: false,
    note: "smart/flow 会创建智能分析任务，本脚本只构建提交 body，不发送。",
    projectOrigin,
    source: config.source,
    directory,
    search: {
      endpoint: SOURCE_CONFIG[config.source].endpoint,
      request: searchRequest,
      total: page.total,
      pageItems: page.items.length,
      sampleKeys: Object.keys(page.items[0] || {}).slice(0, 40)
    },
    submitPreview: {
      endpoint: "/rman/v1/intelligent/smart/flow",
      body: submitPayload
    }
  };
}

async function runFixtureProbe(config) {
  const fixtureTree = {
    success: true,
    data: [
      { showName: "个人资源", path: "/root/个人资源" },
      { showName: "录播资源", path: "/root/录播资源" }
    ]
  };
  const fixtureSearch = {
    success: true,
    data: {
      recordTotal: 1,
      rows: [
        {
          contentId_: "fixture-content-id",
          name_: "fixture-video.mp4",
          type_: "biz_sobey_video",
          createDate_: "2026-06-16 10:00:00",
          asr_status: "0"
        }
      ]
    }
  };
  const directory = findDirectory(
    collectDirectoryCandidates(fixtureTree.data),
    SOURCE_CONFIG[config.source].label
  );
  const folderPath = getFolderPathCandidates(config.source, directory.folderPath)[0];
  const searchRequest = buildSearchRequest(config, 1, folderPath);
  const page = extractSearchData(fixtureSearch);
  const submitPayload = [buildAnalysisPayload(page.items[0], buildProbeAnalysis(config))];

  return {
    ok: true,
    mode: "fixture",
    submitted: false,
    note: "未提供 --origin，使用 fixture 验证本地请求拼装；提供 --origin 和 ZHILIAO_COOKIE 可真实调用接口。",
    source: config.source,
    directory,
    search: {
      endpoint: SOURCE_CONFIG[config.source].endpoint,
      request: searchRequest,
      total: page.total,
      pageItems: page.items.length
    },
    submitPreview: {
      endpoint: "/rman/v1/intelligent/smart/flow",
      body: submitPayload
    }
  };
}

async function fetchJson(origin, path, init = {}) {
  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json",
    ...(init.headers || {})
  };
  if (init.cookie) headers.Cookie = init.cookie;
  if (init.authorization) headers.Authorization = init.authorization;

  const response = await fetch(`${normalizeProjectBase(origin)}${path}`, {
    method: init.method || "GET",
    body: init.body,
    headers
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`接口返回非 JSON（HTTP ${response.status}）：${text.slice(0, 120)}`);
  }
  if (!response.ok) {
    throw new Error(`接口请求失败（HTTP ${response.status}）：${data?.message || text.slice(0, 160)}`);
  }
  if (data?.success === false) {
    throw new Error(data?.message || "知了接口返回失败");
  }
  return data;
}

function buildSearchRequest(config, pageIndex, folderPath) {
  const searchRequest = {
    folderId: "",
    folderPath,
    sortFields: [{ field: "createDate_", isDesc: true }],
    pageIndex,
    pageSize: getSearchPageSize(config),
    conditions: buildConditions(config)
  };
  if (config.source === "recording") {
    searchRequest.path = folderPath;
    searchRequest.contentId = "";
  }
  const keyword = String(config.keyword || "").trim();
  if (keyword) searchRequest.keyword = [keyword];
  return searchRequest;
}

function buildConditions(config) {
  const conditions = [];
  const add = (field, value, searchRelation = 0) => {
    if (Array.isArray(value) ? value.length : value !== "" && value != null) {
      conditions.push({ field, searchRelation, value });
    }
  };
  if (config.createdTo) add("createDate_", [`${config.createdTo} 23:59:59`], 6);
  if (config.createdFrom) add("createDate_", [`${config.createdFrom} 00:00:00`], 4);
  if (config.nameContains) add("name_", [config.nameContains], 2);
  if (config.source !== "recording") add("type_", ["biz_sobey_video"]);
  add("usestatus", config.useStatus ? [config.useStatus] : []);
  if (config.source !== "recording") conditions.push(...buildPageResultFilterConditions(config.analysisTypes));
  if (config.source === "recording") {
    add("seat", config.seats);
    add("semester", config.semesters);
  }
  return conditions;
}

function buildPageResultFilterConditions(values) {
  const conditions = [];
  for (const value of values || []) {
    const [field, relation] = String(value || "").split("~");
    if (field === "asr_status") conditions.push({ field: "asr_status", searchRelation: 0, value: [relation || "2"] });
    if (field === "ocr_status") conditions.push({ field: "intelliState", searchRelation: 0, value: [relation || "2"] });
    if (field === "labels") conditions.push({ field: "labels", searchRelation: Number(relation || 11), value: [] });
    if (field === "word") conditions.push({ field: "word", searchRelation: Number(relation || 11), value: [] });
    if (field === "describe") conditions.push({ field: "describe", searchRelation: Number(relation || 11), value: [] });
    if (field === "knowledge_point_key") conditions.push({ field: "knowledge_point_key", searchRelation: 0, value: [relation || "2"] });
  }
  return conditions;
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
  for (const key of config.actions || []) {
    if (key in analysis) analysis[key] = true;
  }
  if (!Object.values(analysis).some(Boolean)) analysis.asr = true;
  return analysis;
}

function extractSearchData(response) {
  const data = response?.data ?? response;
  const items = findFirstArray(data) || [];
  const total = Number(findFirstTotal(data) ?? items.length);
  return { items, total };
}

function findFirstArray(value, seen = new Set()) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== "object" || seen.has(value)) return null;
  seen.add(value);
  const keys = ["data", "result", "results", "rows", "list", "records", "items", "content"];
  for (const key of keys) if (Array.isArray(value[key])) return value[key];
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
  return candidates.find((item) => item.name === label) ||
    candidates.find((item) => item.folderPath.split("/").pop() === label) ||
    null;
}

function getFolderPathCandidates(source, rawPath) {
  const formatted = formatFolderPath(source, rawPath);
  if (source !== "recording") return [formatted];
  const normalized = String(rawPath || "").replace(/\/+$/, "");
  return [...new Set([normalized, formatted].filter(Boolean))];
}

function formatFolderPath(source, path) {
  const normalized = String(path || "").replace(/\/+$/, "");
  if (source === "personal") return `${normalized}/`;
  return normalized ? `${normalized}/` : "";
}

function isVideoResource(item) {
  if (!getContentId(item)) return false;
  const type = String(item?.type_ ?? item?.type ?? item?.resourceType ?? item?.contentType ?? "").trim().toLowerCase();
  if (!type) return true;
  return type === "biz_sobey_video" || type.includes("video") || type.includes("视频");
}

function getContentId(item) {
  return item?.contentId_ ?? item?.contentId ?? item?.contentID ?? item?.content_id ?? item?.resourceId ?? item?.resource_id ?? item?.id ?? "";
}

function getSearchPageSize(config) {
  const value = Number(config.searchPageSize);
  if (Number.isInteger(value)) {
    return Math.min(MAX_SEARCH_PAGE_SIZE, Math.max(1, value));
  }
  return config.source === "recording" ? RECORDING_PAGE_SIZE : PAGE_SIZE;
}

function normalizeProjectBase(value) {
  const raw = String(value || "").trim();
  if (!raw) throw new Error("请提供 --origin");
  const url = new URL(raw.includes("://") ? raw : `https://${raw}`);
  const moduleMatch = url.pathname.match(/\/(rman|learn|terminator|unifiedplatform)(?:\/|$)/i);
  const prefix = moduleMatch ? url.pathname.slice(0, moduleMatch.index) : url.pathname;
  return `${url.origin}${prefix.replace(/\/+$/, "")}`;
}

function parseArgs(argv) {
  const parsed = {};
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith("--")) continue;
    const key = item.slice(2);
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) {
      parsed[key] = true;
    } else {
      parsed[key] = next;
      index += 1;
    }
  }
  return parsed;
}

function splitList(value) {
  if (!value || value === true) return [];
  return String(value).split(",").map((item) => item.trim()).filter(Boolean);
}
