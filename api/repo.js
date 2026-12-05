// /api/repo.js - Resilient Edge-cached proxy for AltSquad/MoltenGram & MoltenGram-Desktop
// Combines GitHub REST API (with optional GITHUB_TOKEN), in-memory stale fallback,
// and zero-rate-limit fallbacks (raw.githubusercontent.com & jsDelivr) for files/trees/README.

const REPOS = {
  android: { owner: 'AltSquad', name: 'MoltenGram' },
  desktop: { owner: 'AltSquad', name: 'MoltenGram-Desktop' }
};

const MEM_CACHE = globalThis.__mgRepoMemCache || (globalThis.__mgRepoMemCache = new Map());
const MEM_CACHE_MAX_ENTRIES = 120;

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico', 'avif', 'bmp']);
const BINARY_EXTS = new Set([
  'apk', 'aab', 'jar', 'zip', 'tar', 'gz', '7z', 'rar', 'xz', 'bz2',
  'exe', 'msi', 'dmg', 'pkg', 'deb', 'rpm', 'appimage',
  'so', 'dll', 'dylib', 'a', 'o', 'class', 'dex',
  'ttf', 'otf', 'woff', 'woff2', 'eot',
  'mp3', 'ogg', 'wav', 'flac', 'mp4', 'webm', 'mov', 'avi', 'mkv',
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'keystore', 'jks'
]);

function setMemCache(key, data) {
  if (MEM_CACHE.size >= MEM_CACHE_MAX_ENTRIES) {
    const firstKey = MEM_CACHE.keys().next().value;
    if (firstKey) MEM_CACHE.delete(firstKey);
  }
  MEM_CACHE.set(key, { ts: Date.now(), data });
}

function getMemCache(key) {
  return MEM_CACHE.get(key) || null;
}

function getGitHubHeaders(accept) {
  const headers = {
    'User-Agent': 'MoltenStar-Site-RepoProxy/2.0',
    'Accept': accept || 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  return headers;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 9500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchGitHubJson(url, cacheKey) {
  const res = await fetchWithTimeout(url, { headers: getGitHubHeaders('application/vnd.github+json') });
  if (res.ok) {
    const data = await res.json();
    if (cacheKey) setMemCache(cacheKey, data);
    return { ok: true, status: res.status, data, stale: false };
  }
  const cached = cacheKey ? getMemCache(cacheKey) : null;
  if (cached) {
    return { ok: true, status: res.status, data: cached.data, stale: true, error: `HTTP ${res.status}` };
  }
  return { ok: false, status: res.status, data: null, stale: false, error: `HTTP ${res.status}` };
}

function sanitizePath(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .join('/');
}

function encodePathSegments(p) {
  if (!p) return '';
  return p.split('/').map(encodeURIComponent).join('/');
}

function sanitizeRef(ref) {
  const cleaned = String(ref || '').trim();
  if (!cleaned) return '';
  return /^[a-zA-Z0-9._/@-]+$/.test(cleaned) ? cleaned : '';
}

function getExt(path) {
  const base = path.split('/').pop() || '';
  const idx = base.lastIndexOf('.');
  return idx > 0 ? base.slice(idx + 1).toLowerCase() : '';
}

function sendJson(res, statusCode, body, cacheControl) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (cacheControl) res.setHeader('Cache-Control', cacheControl);
  res.statusCode = statusCode;
  return res.end(JSON.stringify(body));
}

async function handleOverview(cfg, repoKey, req, res) {
  const ref = sanitizeRef(req.query.ref);
  const base = `https://api.github.com/repos/${cfg.owner}/${cfg.name}`;
  const commitsUrl = ref
    ? `${base}/commits?per_page=20&sha=${encodeURIComponent(ref)}`
    : `${base}/commits?per_page=20`;

  const [
    repoR,
    langsR,
    contribsR,
    commitsR,
    issuesR,
    releasesR,
    runsR,
    branchesR
  ] = await Promise.all([
    fetchGitHubJson(base, `repo:${repoKey}`),
    fetchGitHubJson(`${base}/languages`, `langs:${repoKey}`),
    fetchGitHubJson(`${base}/contributors?per_page=12`, `contribs:${repoKey}`),
    fetchGitHubJson(commitsUrl, `commits:${repoKey}:${ref || 'default'}`),
    fetchGitHubJson(`${base}/issues?state=open&per_page=25`, `issues:${repoKey}`),
    fetchGitHubJson(`${base}/releases?per_page=25`, `releases:${repoKey}`),
    fetchGitHubJson(`${base}/actions/runs?per_page=25`, `runs:${repoKey}`),
    fetchGitHubJson(`${base}/branches?per_page=25`, `branches:${repoKey}`)
  ]);

  const anyFresh = [repoR, langsR, contribsR, commitsR, issuesR, releasesR, runsR, branchesR].some(
    (r) => r.ok && !r.stale
  );
  const anyStale = [repoR, langsR, contribsR, commitsR, issuesR, releasesR, runsR, branchesR].some(
    (r) => r.stale
  );

  const runsList = (runsR.data && Array.isArray(runsR.data.workflow_runs))
    ? runsR.data.workflow_runs.map((r) => ({
        id: r.id,
        name: r.name || r.display_title || 'Workflow',
        display_title: r.display_title || r.name || '',
        status: r.status,
        conclusion: r.conclusion,
        head_branch: r.head_branch,
        head_sha: r.head_sha,
        event: r.event,
        run_number: r.run_number,
        created_at: r.created_at,
        run_started_at: r.run_started_at || r.created_at,
        updated_at: r.updated_at,
        html_url: r.html_url,
        actor: r.actor ? { login: r.actor.login, avatar_url: r.actor.avatar_url, html_url: r.actor.html_url } : null
      }))
    : [];

  const hasActiveRuns = runsList.some((r) => r.status === 'in_progress' || r.status === 'queued' || r.status === 'waiting');

  const payload = {
    repoKey,
    owner: cfg.owner,
    name: cfg.name,
    fetchedAt: Date.now(),
    stale: anyStale || !anyFresh,
    rateLimited: !repoR.ok && (repoR.status === 403 || repoR.status === 429),
    repo: repoR.data || null,
    languages: langsR.data || {},
    contributors: Array.isArray(contribsR.data) ? contribsR.data : [],
    commits: Array.isArray(commitsR.data) ? commitsR.data : [],
    issues: Array.isArray(issuesR.data) ? issuesR.data : [],
    releases: Array.isArray(releasesR.data) ? releasesR.data : [],
    runs: runsList,
    branches: Array.isArray(branchesR.data)
      ? branchesR.data.map((b) => ({ name: b.name, protected: !!b.protected }))
      : []
  };

  if (anyFresh) {
    setMemCache(`overview:${repoKey}:${ref || 'default'}`, payload);
  } else {
    const prev = getMemCache(`overview:${repoKey}:${ref || 'default'}`);
    if (prev && prev.data && prev.data.repo) {
      return sendJson(res, 200, { ...prev.data, stale: true }, 'public, s-maxage=15, stale-while-revalidate=120');
    }
  }

  const cacheHdr = !anyFresh
    ? 'public, s-maxage=10, stale-while-revalidate=60'
    : hasActiveRuns
      ? 'public, s-maxage=15, stale-while-revalidate=60'
      : 'public, s-maxage=45, stale-while-revalidate=300';

  return sendJson(res, 200, payload, cacheHdr);
}

async function handleRuns(cfg, repoKey, req, res) {
  const runId = String(req.query.run_id || '').trim();
  const base = `https://api.github.com/repos/${cfg.owner}/${cfg.name}`;

  if (runId && /^\d+$/.test(runId)) {
    const jobsR = await fetchGitHubJson(`${base}/actions/runs/${runId}/jobs?per_page=30`, `jobs:${repoKey}:${runId}`);
    if (!jobsR.ok && !jobsR.data) {
      return sendJson(res, jobsR.status || 502, { error: jobsR.error || 'Failed to load jobs' }, 'no-store');
    }
    const jobs = (jobsR.data && Array.isArray(jobsR.data.jobs))
      ? jobsR.data.jobs.map((j) => ({
          id: j.id,
          name: j.name,
          status: j.status,
          conclusion: j.conclusion,
          started_at: j.started_at,
          completed_at: j.completed_at,
          html_url: j.html_url,
          steps: (j.steps || []).map((s) => ({
            number: s.number,
            name: s.name,
            status: s.status,
            conclusion: s.conclusion
          }))
        }))
      : [];
    return sendJson(res, 200, { run_id: Number(runId), jobs, stale: jobsR.stale }, 'public, s-maxage=12, stale-while-revalidate=45');
  }

  const runsR = await fetchGitHubJson(`${base}/actions/runs?per_page=25`, `runs:${repoKey}`);
  const runs = (runsR.data && Array.isArray(runsR.data.workflow_runs))
    ? runsR.data.workflow_runs.map((r) => ({
        id: r.id,
        name: r.name || r.display_title || 'Workflow',
        display_title: r.display_title || r.name || '',
        status: r.status,
        conclusion: r.conclusion,
        head_branch: r.head_branch,
        head_sha: r.head_sha,
        event: r.event,
        run_number: r.run_number,
        created_at: r.created_at,
        run_started_at: r.run_started_at || r.created_at,
        updated_at: r.updated_at,
        html_url: r.html_url,
        actor: r.actor ? { login: r.actor.login, avatar_url: r.actor.avatar_url, html_url: r.actor.html_url } : null
      }))
    : [];

  return sendJson(
    res,
    200,
    { runs, stale: runsR.stale, fetchedAt: Date.now() },
    'public, s-maxage=12, stale-while-revalidate=45'
  );
}

async function handleReadme(cfg, repoKey, req, res) {
  const ref = sanitizeRef(req.query.ref) || 'main';
  const cacheKey = `readme:${repoKey}:${ref}`;
  const apiUrl = `https://api.github.com/repos/${cfg.owner}/${cfg.name}/readme?ref=${encodeURIComponent(ref)}`;

  try {
    const ghRes = await fetchWithTimeout(apiUrl, { headers: getGitHubHeaders('application/vnd.github.html+json') });
    if (ghRes.ok) {
      const html = await ghRes.text();
      const payload = { format: 'html', content: html, ref, stale: false };
      setMemCache(cacheKey, payload);
      return sendJson(res, 200, payload, 'public, s-maxage=120, stale-while-revalidate=600');
    }
  } catch (e) {}

  // Fallback 1: raw.githubusercontent.com (no GitHub API rate limit)
  const rawCandidates = [
    `https://raw.githubusercontent.com/${cfg.owner}/${cfg.name}/${encodeURIComponent(ref)}/README.md`,
    `https://cdn.jsdelivr.net/gh/${cfg.owner}/${cfg.name}@${encodeURIComponent(ref)}/README.md`
  ];
  for (const url of rawCandidates) {
    try {
      const r = await fetchWithTimeout(url, { headers: { 'User-Agent': 'MoltenStar-Site-RepoProxy/2.0' } });
      if (r.ok) {
        const md = await r.text();
        const payload = { format: 'markdown', content: md, ref, stale: false };
        setMemCache(cacheKey, payload);
        return sendJson(res, 200, payload, 'public, s-maxage=120, stale-while-revalidate=600');
      }
    } catch (e) {}
  }

  const cached = getMemCache(cacheKey);
  if (cached) {
    return sendJson(res, 200, { ...cached.data, stale: true }, 'public, s-maxage=30, stale-while-revalidate=120');
  }

  return sendJson(res, 404, { error: 'README not found' }, 'public, s-maxage=15');
}

async function fetchJsDelivrDirectory(cfg, ref, dirPath) {
  const cacheKey = `jsd_tree:${cfg.owner}/${cfg.name}@${ref}`;
  let treeData = null;
  const mem = getMemCache(cacheKey);
  if (mem && Date.now() - mem.ts < 5 * 60 * 1000) {
    treeData = mem.data;
  } else {
    const url = `https://data.jsdelivr.com/v1/packages/gh/${cfg.owner}/${cfg.name}@${encodeURIComponent(ref)}?structure=tree`;
    const r = await fetchWithTimeout(url, { headers: { 'User-Agent': 'MoltenStar-Site-RepoProxy/2.0' } }, 10000);
    if (!r.ok) return null;
    treeData = await r.json();
    setMemCache(cacheKey, treeData);
  }

  let nodes = treeData && Array.isArray(treeData.files) ? treeData.files : [];
  if (dirPath) {
    const parts = dirPath.split('/');
    for (const seg of parts) {
      const found = nodes.find((n) => n.type === 'directory' && n.name === seg);
      if (!found || !Array.isArray(found.files)) return [];
      nodes = found.files;
    }
  }

  return nodes.map((n) => {
    const isDir = n.type === 'directory';
    const itemPath = dirPath ? `${dirPath}/${n.name}` : n.name;
    return {
      name: n.name,
      path: itemPath,
      type: isDir ? 'dir' : 'file',
      size: isDir ? 0 : (n.size || 0),
      html_url: `https://github.com/${cfg.owner}/${cfg.name}/${isDir ? 'tree' : 'blob'}/${encodeURIComponent(ref)}/${encodePathSegments(itemPath)}`
    };
  });
}

async function handleTree(cfg, repoKey, req, res) {
  const dirPath = sanitizePath(req.query.path);
  const ref = sanitizeRef(req.query.ref) || 'main';
  const cacheKey = `tree:${repoKey}:${ref}:${dirPath}`;
  const encodedPath = encodePathSegments(dirPath);
  const apiUrl = `https://api.github.com/repos/${cfg.owner}/${cfg.name}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`;

  const ghR = await fetchGitHubJson(apiUrl, cacheKey);
  if (ghR.ok && Array.isArray(ghR.data)) {
    const items = ghR.data.map((item) => ({
      name: item.name,
      path: item.path,
      type: item.type === 'dir' ? 'dir' : (item.type === 'submodule' ? 'submodule' : 'file'),
      size: item.size || 0,
      html_url: item.html_url || `https://github.com/${cfg.owner}/${cfg.name}/${item.type === 'dir' ? 'tree' : 'blob'}/${encodeURIComponent(ref)}/${encodePathSegments(item.path)}`
    }));
    return sendJson(res, 200, { path: dirPath, ref, items, source: 'github', stale: ghR.stale }, 'public, s-maxage=60, stale-while-revalidate=300');
  }

  // Fallback to jsDelivr tree API (no GitHub REST API rate limits!)
  try {
    const jsdItems = await fetchJsDelivrDirectory(cfg, ref, dirPath);
    if (Array.isArray(jsdItems)) {
      return sendJson(res, 200, { path: dirPath, ref, items: jsdItems, source: 'jsdelivr', stale: false }, 'public, s-maxage=60, stale-while-revalidate=300');
    }
  } catch (e) {}

  return sendJson(res, ghR.status || 502, { error: ghR.error || 'Failed to load directory' }, 'no-store');
}

async function handleFile(cfg, repoKey, req, res) {
  const filePath = sanitizePath(req.query.path);
  const ref = sanitizeRef(req.query.ref) || 'main';
  if (!filePath) {
    return sendJson(res, 400, { error: 'Missing path parameter' }, 'no-store');
  }

  const ext = getExt(filePath);
  const encodedPath = encodePathSegments(filePath);
  const rawUrl = `https://raw.githubusercontent.com/${cfg.owner}/${cfg.name}/${encodeURIComponent(ref)}/${encodedPath}`;
  const jsdUrl = `https://cdn.jsdelivr.net/gh/${cfg.owner}/${cfg.name}@${encodeURIComponent(ref)}/${encodedPath}`;
  const htmlUrl = `https://github.com/${cfg.owner}/${cfg.name}/blob/${encodeURIComponent(ref)}/${encodedPath}`;

  if (IMAGE_EXTS.has(ext)) {
    return sendJson(
      res,
      200,
      { path: filePath, ref, ext, isImage: true, isBinary: false, rawUrl, fallbackUrl: jsdUrl, htmlUrl },
      'public, s-maxage=300, stale-while-revalidate=600'
    );
  }

  if (BINARY_EXTS.has(ext)) {
    return sendJson(
      res,
      200,
      { path: filePath, ref, ext, isImage: false, isBinary: true, rawUrl, fallbackUrl: jsdUrl, htmlUrl },
      'public, s-maxage=300, stale-while-revalidate=600'
    );
  }

  const MAX_TEXT_BYTES = 512 * 1024;
  const sources = [rawUrl, jsdUrl];

  for (const url of sources) {
    try {
      const r = await fetchWithTimeout(url, { headers: { 'User-Agent': 'MoltenStar-Site-RepoProxy/2.0' } }, 10000);
      if (!r.ok) continue;
      const buf = Buffer.from(await r.arrayBuffer());
      const size = buf.length;

      // Detect NUL bytes in first 4KB to identify binary files without known extensions
      const probeLen = Math.min(size, 4096);
      let isBinary = false;
      for (let i = 0; i < probeLen; i++) {
        if (buf[i] === 0) {
          isBinary = true;
          break;
        }
      }
      if (isBinary) {
        return sendJson(
          res,
          200,
          { path: filePath, ref, ext, size, isImage: false, isBinary: true, rawUrl, fallbackUrl: jsdUrl, htmlUrl },
          'public, s-maxage=120, stale-while-revalidate=600'
        );
      }

      const truncated = size > MAX_TEXT_BYTES;
      const text = (truncated ? buf.subarray(0, MAX_TEXT_BYTES) : buf).toString('utf-8');
      return sendJson(
        res,
        200,
        {
          path: filePath,
          ref,
          ext,
          size,
          truncated,
          isImage: false,
          isBinary: false,
          content: text,
          rawUrl,
          fallbackUrl: jsdUrl,
          htmlUrl
        },
        'public, s-maxage=120, stale-while-revalidate=600'
      );
    } catch (e) {}
  }

  return sendJson(res, 404, { error: 'File not found', rawUrl, htmlUrl }, 'public, s-maxage=15');
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');

  if (req.method === 'OPTIONS') {
    res.statusCode = 200;
    return res.end();
  }

  const repoKey = (req.query.repo || 'android').toString().toLowerCase().trim() === 'desktop' ? 'desktop' : 'android';
  const cfg = REPOS[repoKey];
  const action = (req.query.action || 'overview').toString().toLowerCase().trim();

  try {
    if (action === 'runs') return await handleRuns(cfg, repoKey, req, res);
    if (action === 'readme') return await handleReadme(cfg, repoKey, req, res);
    if (action === 'tree') return await handleTree(cfg, repoKey, req, res);
    if (action === 'file') return await handleFile(cfg, repoKey, req, res);
    return await handleOverview(cfg, repoKey, req, res);
  } catch (err) {
    return sendJson(res, 502, { error: err.message || 'Upstream error' }, 'no-store');
  }
};
