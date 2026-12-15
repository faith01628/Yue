import fs from 'fs';
import path from 'path';

const TREE_CACHE_TTL_MS = 30 * 60 * 1000;
let cachedTree = { key: '', files: [], fetchedAt: 0 };

function listLocalSrcFiles(dirPath = path.resolve('src'), baseDir = path.resolve('.')) {
    const results = [];
    if (!fs.existsSync(dirPath)) return results;

    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        const full = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
            if (entry.name === 'node_modules' || entry.name === 'data' || entry.name === '.git') continue;
            results.push(...listLocalSrcFiles(full, baseDir));
        } else if (entry.isFile() && entry.name.endsWith('.js')) {
            results.push(path.relative(baseDir, full).replace(/\\/g, '/'));
        }
    }
    return results;
}

/**
 * Đọc cây thư mục `src/` (chỉ đọc) từ GitHub nhánh dev, có fallback quét local `src/`
 */
export async function fetchDevRepoTree(repo = 'faith01628/Yue', branch = 'dev') {
    const cacheKey = `${repo}:${branch}`;
    if (cachedTree.key === cacheKey && cachedTree.files.length > 0 && (Date.now() - cachedTree.fetchedAt < TREE_CACHE_TTL_MS)) {
        return cachedTree.files;
    }

    try {
        const headers = {
            'Accept': 'application/vnd.github+json',
            'User-Agent': 'Yue-SelfEvolution-Reader'
        };
        if (process.env.GITHUB_TOKEN) {
            headers['Authorization'] = `Bearer ${process.env.GITHUB_TOKEN}`;
        }

        const url = `https://api.github.com/repos/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`;
        const res = await fetch(url, { headers });
        if (res.ok) {
            const json = await res.json();
            const files = (json.tree || [])
                .filter(node => node.type === 'blob' && typeof node.path === 'string')
                .map(node => node.path)
                .filter(p => p.startsWith('src/') && p.endsWith('.js'));

            if (files.length > 0) {
                cachedTree = { key: cacheKey, files, fetchedAt: Date.now() };
                return files;
            }
        }
    } catch (err) {
        console.warn('[SelfEvolution RepoReader] GitHub tree fallback to local src/:', err.message);
    }

    const localFiles = listLocalSrcFiles();
    cachedTree = { key: cacheKey, files: localFiles, fetchedAt: Date.now() };
    return localFiles;
}

/**
 * Trích xuất các file & số dòng trong `src/...js(:line)` từ nội dung log / stack trace
 * @returns {Array<{ filePath: string, line: number|null }>}
 */
export function extractStackLocations(text) {
    if (!text) return [];
    const normalized = String(text).replace(/\\/g, '/');
    const regex = /(src\/[^\s:)"'`]+\.js)(?::(\d+))?/gi;
    const seen = new Map();
    let m;

    while ((m = regex.exec(normalized)) !== null) {
        const lineStart = normalized.lastIndexOf('\n', m.index) + 1;
        const beforeInLine = normalized.slice(lineStart, m.index);
        if (beforeInLine.includes('node_modules/')) continue;

        const filePath = m[1];
        const line = m[2] ? parseInt(m[2], 10) : null;
        if (!seen.has(filePath)) {
            seen.set(filePath, line);
        } else if (!seen.get(filePath) && line) {
            seen.set(filePath, line);
        }
    }

    return Array.from(seen.entries()).map(([filePath, line]) => ({ filePath, line }));
}

/**
 * Chọn tối đa `limit` file liên quan nhất trong `src/` theo stack trace & từ khóa chủ đề
 */
export function selectRelevantFiles(fileList, queryText, limit = 3) {
    if (!Array.isArray(fileList) || fileList.length === 0) return [];

    const stackLocs = extractStackLocations(queryText);
    const stackSet = new Set(stackLocs.map(loc => loc.filePath.toLowerCase()));

    const cleanedQuery = String(queryText || '')
        .toLowerCase()
        .replace(/đ/g, 'd')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();

    const tokens = Array.from(new Set(cleanedQuery.split(/\s+/).filter(w => w.length >= 2)));

    const scored = fileList.map((filePath) => {
        const lowerPath = filePath.toLowerCase();
        let score = 0;

        // File xuất hiện trực tiếp trong stack trace luôn được ưu tiên #1
        if (stackSet.has(lowerPath)) {
            score += 100;
        }

        for (const tok of tokens) {
            if (lowerPath.includes(tok)) {
                score += lowerPath.endsWith(`/${tok}.js`) ? 5 : 2;
            }
        }

        // Map một số từ khóa thường gặp sang đúng module
        if ((cleanedQuery.includes('pm') || cleanedQuery.includes('np') || cleanedQuery.includes('tin nhan rieng')) && lowerPath.includes('osupmassistant')) score += 4;
        if ((cleanedQuery.includes('bancho') || cleanedQuery.includes('irc') || cleanedQuery.includes('multi') || cleanedQuery.includes('reconnect') || cleanedQuery.includes('safeconnect')) && (lowerPath.includes('bancho') || lowerPath.includes('osuingame'))) score += 3;
        if ((cleanedQuery.includes('prompt') || cleanedQuery.includes('tinh cach') || cleanedQuery.includes('ai')) && (lowerPath.includes('prompts') || lowerPath.includes('aiservice'))) score += 3;
        if ((cleanedQuery.includes('tieng anh') || cleanedQuery.includes('tieng viet') || cleanedQuery.includes('ngon ngu') || cleanedQuery.includes('help')) && lowerPath.includes('locales')) score += 3;
        if ((cleanedQuery.includes('loc') || cleanedQuery.includes('tho tuc') || cleanedQuery.includes('spam')) && (lowerPath.includes('moderation') || lowerPath.includes('pmguard'))) score += 3;
        if ((cleanedQuery.includes('bxh') || cleanedQuery.includes('leaderboard') || cleanedQuery.includes('.me') || cleanedQuery.includes('top daily') || cleanedQuery.includes('top pp') || cleanedQuery.includes('embeds') || cleanedQuery.includes('fields')) && (lowerPath.includes('dailyleaderboard') || lowerPath.includes('setupleaderboard'))) score += 5;
        if ((cleanedQuery.includes('dm') || cleanedQuery.includes('tin nhan rieng discord')) && (lowerPath.includes('dmchathandler') || lowerPath.includes('dmmemorystore'))) score += 4;
        if ((cleanedQuery.includes('bridge') || cleanedQuery.includes('dong bo')) && lowerPath.includes('osubridge')) score += 4;

        return { filePath, score };
    });

    scored.sort((a, b) => b.score - a.score || a.filePath.localeCompare(b.filePath));
    return scored.filter(s => s.score > 0).slice(0, limit).map(s => s.filePath);
}

function buildFocusedSnippet(rawText, maxChars = 4500, targetLine = null) {
    if (!rawText) return null;
    if (rawText.length <= maxChars) return rawText;

    const lines = rawText.split(/\r?\n/);
    if (targetLine && targetLine > 0 && targetLine <= lines.length) {
        const headerCount = Math.min(18, Math.max(0, targetLine - 1));
        const headerText = lines.slice(0, headerCount).map((l, i) => `${i + 1}: ${l}`).join('\n');
        const notice = `\n// ... (tập trung quanh dòng lỗi ${targetLine}) ...\n`;
        const remainingBudget = Math.max(800, maxChars - headerText.length - notice.length - 32);

        const winStart = Math.max(headerCount + 1, targetLine - 55);
        const winEnd = Math.min(lines.length, targetLine + 35);
        const formattedWindow = [];
        for (let lineNum = winStart; lineNum <= winEnd; lineNum++) {
            const marker = lineNum === targetLine ? '>>> ' : '';
            formattedWindow.push(`${marker}${lineNum}: ${lines[lineNum - 1]}`);
        }

        // Thu gọn cân đối từ 2 đầu để luôn giữ được targetLine nằm ở vùng trung tâm
        let low = 0;
        let high = formattedWindow.length - 1;
        const targetRelIdx = targetLine - winStart;
        let currentText = formattedWindow.join('\n');

        while (currentText.length > remainingBudget && (low < targetRelIdx || high > targetRelIdx)) {
            if (targetRelIdx - low > (high - targetRelIdx) * 1.5 && low < targetRelIdx) {
                low++;
            } else if (high > targetRelIdx) {
                high--;
            } else {
                low++;
            }
            currentText = formattedWindow.slice(low, high + 1).join('\n');
        }

        const full = `${headerText}${notice}${currentText}`;
        return full.length > maxChars ? `${full.slice(0, maxChars)}\n// ... (truncated)` : full;
    }

    return `${rawText.slice(0, maxChars)}\n// ... (truncated)`;
}

function compareNormalizedCode(a, b) {
    const norm = s => String(s || '').replace(/\r\n/g, '\n').trim();
    return norm(a) === norm(b);
}

/**
 * Tải nội dung chỉ đọc của 1 file trên nhánh `dev` (hỗ trợ cắt tập trung quanh dòng lỗi & kiểm tra sync local vs remote)
 */
export async function fetchDevFileRaw(repo = 'faith01628/Yue', branch = 'dev', filePath) {
    if (!filePath || !filePath.startsWith('src/')) return { text: null, source: 'invalid', syncStatus: 'UNKNOWN' };

    let remoteText = null;
    try {
        const headers = { 'User-Agent': 'Yue-SelfEvolution-Reader' };
        if (process.env.GITHUB_TOKEN) {
            headers['Authorization'] = `Bearer ${process.env.GITHUB_TOKEN}`;
        }

        const rawUrl = `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/${filePath}`;
        const res = await fetch(rawUrl, { headers });
        if (res.ok) {
            remoteText = await res.text();
        }
    } catch {
        // Fallback sang đọc local
    }

    let localText = null;
    try {
        const localPath = path.resolve(filePath);
        if (fs.existsSync(localPath)) {
            localText = fs.readFileSync(localPath, 'utf-8');
        }
    } catch {}

    let syncStatus = 'UNKNOWN';
    if (remoteText !== null && localText !== null) {
        syncStatus = compareNormalizedCode(remoteText, localText) ? 'IN_SYNC' : 'OUT_OF_SYNC';
    }

    if (remoteText !== null) {
        return { text: remoteText, source: 'github', syncStatus };
    }
    if (localText !== null) {
        return { text: localText, source: 'local', syncStatus };
    }
    return { text: null, source: 'none', syncStatus: 'UNKNOWN' };
}

export async function fetchDevFileContent(repo = 'faith01628/Yue', branch = 'dev', filePath, maxChars = 4500, targetLine = null) {
    const { text } = await fetchDevFileRaw(repo, branch, filePath);
    return buildFocusedSnippet(text, maxChars, targetLine);
}

/**
 * Thu thập ngữ cảnh code trên nhánh `dev` cho 1 chủ đề nâng cấp (ưu tiên đọc đúng dòng gây lỗi trong stack trace)
 */
export async function gatherCodeContextForTopic(topicText, cfg = {}, extraHints = '') {
    const repo = cfg.githubRepo || 'faith01628/Yue';
    const branch = cfg.githubBranch || 'dev';
    const combinedQuery = `${topicText || ''} ${extraHints || ''}`.trim();

    const tree = await fetchDevRepoTree(repo, branch);
    const stackLocs = extractStackLocations(combinedQuery);
    const lineByFile = new Map(stackLocs.map(l => [l.filePath, l.line]));

    let selected = selectRelevantFiles(tree, combinedQuery, 3);
    if (selected.length === 0 && tree.length > 0) {
        selected = tree.slice(0, 2);
    }

    const snippets = [];
    const syncDetails = [];
    for (const filePath of selected) {
        const targetLine = lineByFile.get(filePath) || null;
        const { text, source, syncStatus } = await fetchDevFileRaw(repo, branch, filePath);
        if (text) {
            const snippet = buildFocusedSnippet(text, 3500, targetLine);
            const lineLabel = targetLine ? ` | focus line ${targetLine}` : '';
            snippets.push(`=== ${filePath} (branch: ${branch}, src: ${source}${lineLabel}) ===\n${snippet}`);
            syncDetails.push(`${filePath}: ${syncStatus}`);
        }
    }

    return {
        repo,
        branch,
        relatedFiles: selected,
        syncReport: syncDetails.join(', '),
        codeContext: snippets.length > 0
            ? snippets.join('\n\n')
            : `Các file liên quan trong repo: ${tree.slice(0, 25).join(', ')}`
    };
}
