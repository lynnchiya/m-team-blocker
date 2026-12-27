// ==UserScript==
// @name         M-Team AI破解屏蔽 / 时间筛选 / 本地NAS与种子目录查重器
// @namespace    https://kp.m-team.cc/
// @version      1.5.0
// @description  屏蔽 M-Team (kp.m-team.cc) 中带有「AI破解」等标记的种子，支持按发布时间筛选，并可分别扫描本地/NAS视频目录与已完成 .torrent 种子目录自动查重屏蔽
// @author       LynnChiya, Antigravity
// @homepageURL  https://github.com/Lynnchiya/m-team-blocker
// @supportURL   https://github.com/Lynnchiya/m-team-blocker/issues
// @updateURL    https://raw.githubusercontent.com/Lynnchiya/m-team-blocker/main/m-team-ai-blocker.user.js
// @downloadURL  https://raw.githubusercontent.com/Lynnchiya/m-team-blocker/main/m-team-ai-blocker.user.js
// @license      MIT
// @match        https://kp.m-team.cc/*
// @match        https://*.m-team.cc/*
// @match        https://*.m-team.io/*
// @icon         https://kp.m-team.cc/favicon.ico
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// @grant        unsafeWindow
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    const SCRIPT_VERSION = '1.5.0';
    const STORAGE_KEY = 'mt_ai_blocker_config_v1';
    const NAS_INDEX_STORAGE_KEY = 'mt_ai_blocker_nas_index_v1';
    const TORRENT_INDEX_STORAGE_KEY = 'mt_ai_blocker_torrent_index_v1';
    const NAS_IDB_NAME = 'mt_ai_blocker_nas_db';
    const NAS_IDB_VERSION = 1;
    const NAS_MAX_GM_CHARS = 1_800_000; // 超过 ~1.8MB 时自动仅存 IndexedDB
    const TORRENT_HEADER_READ_BYTES = 8192; // M-Team .torrent 内嵌 ID(comment) 位于文件前 1KB 内，仅读前 8KB 极速解析

    const STYLE_ID = 'mt-ai-blocker-style';
    const ROOT_ID = 'mt-ai-blocker-root';
    const CLASS_HIDDEN = 'mt-ai-blocker-hidden';
    const CLASS_DIMMED = 'mt-ai-blocker-dimmed';
    const ATTR_MATCHED = 'data-mt-ai-blocked-rule';

    const DEFAULT_CONFIG = {
        enabled: true,
        displayMode: 'hide',      // 'hide' | 'dim'
        keywordEnabled: true,     // 标记/关键词屏蔽开关
        matchTitle: false,        // false = 仅匹配标签/标记；true = 同时匹配标题与副标题
        dateFilterMode: 'off',    // 'off' | 'after' | 'before' | 'range'
        dateAfter: '',            // YYYY-MM-DD（某日及之后 / 区间起）
        dateBefore: '',           // YYYY-MM-DD（某日及之前 / 区间止）
        nasEnabled: true,         // 本地/NAS 已有查重屏蔽开关（有索引后生效）
        nasMatchMode: 'smart',    // 'smart' (番号 + 片名/叶文件夹) | 'code' (仅番号)
        torrentDirEnabled: true,  // 已完成 .torrent 种子目录屏蔽开关（如 Z:\Torrents\finished，有索引后生效）
        torrentMatchMode: 'smart', // 'smart' (ID + 番号/片名智能查重) | 'exact' (仅精准 ID/同名)
        hideCompleted: false,     // 屏蔽 M-Team 已下载完成（绿色 ✓）的种子
        hideIncomplete: false,    // 屏蔽 M-Team 未下载完成（灰色进度条，无绿色 ✓）的种子
        showFloatingButton: true,
        keywords: [
            'AI破解',
            'AI去码',
            'AI去碼',
            'AI解码',
            'AI解碼',
            'AI无码',
            'AI無碼',
            'AI Uncensored',
            'AI Decensored',
        ],
    };

    const VALID_DATE_MODES = new Set(['off', 'after', 'before', 'range']);
    const ISO_DATE_INPUT_RE = /^\d{4}-\d{2}-\d{2}$/;

    const VIDEO_EXT_RE =
        /\.(?:mp4|mkv|avi|wmv|mov|flv|rmvb|rm|ts|m2ts|mts|m4v|webm|mpg|mpeg|vob|iso|strm|3gp|f4v|asf|divx|ogm)$/i;
    const TORRENT_EXT_RE = /\.torrent$/i;

    // 遍历 NAS 目录时直接跳过的系统/元数据目录（兼容群晖 @eaDir/#recycle、威联通 .@__thumb 等）
    const SKIP_DIR_NAMES = new Set([
        '@eadir', '#recycle', '$recycle.bin', 'system volume information',
        '.@__thumb', '.trash', '.trashes', '.ds_store', '.git', '.svn',
        'node_modules', '__macosx', 'bdmv', 'certificate', 'stream', 'video_ts',
        'audio_ts', 'extrafanart', 'extrathumbs', 'actors', '.actors',
        'subs', 'subtitles', 'sample', 'samples', 'extras', 'trailers', 'featurettes',
    ]);

    // 避免作为非番号片名误杀的常见分类目录名
    const GENERIC_FOLDER_STOPWORDS = new Set([
        'vr', 'av', 'jav', 'movie', 'movies', 'video', 'videos', 'series', 'tv',
        'adult', 'porn', 'xxx', 'downloads', 'download', 'complete', 'completed',
        'incomplete', 'temp', 'tmp', 'new folder', 'untitled', 'uncensored', 'censored',
        'hd uncensored', 'sd uncensored', 'hd censored', 'sd censored',
        '新建文件夹', '新建資料夾', '未分类', '未分類', '待整理', '临时', '臨時',
        '电影', '電影', '视频', '視頻', '合集', '精选', '精選', '收藏', '下载', '下載',
        '中字', '无码', '無碼', '有码', '有碼', '欧美', '歐美', '国产', '國產', '日韩', '日韓',
    ]);

    // 常见技术参数/通用英文词前缀，避免把 VR200 / FISHEYE_190 / ORIGINAL_180 / Part-555 误判为番号
    const CODE_PREFIX_BLACKLIST = new Set([
        'MP', 'MKV', 'AVI', 'WMV', 'MOV', 'H', 'X', 'HEVC', 'AVC', 'AAC', 'AC',
        'DD', 'DDP', 'DTS', 'FLAC', 'VR', 'LR', 'SBS', 'TB', 'DH', 'FOV', 'FPS',
        'HDR', 'SDR', 'BIT', 'CH', 'PART', 'VOL', 'EP', 'DISC', 'CD', 'DVD',
        'BD', 'ISO', 'RAR', 'ZIP', 'WEB', 'DL', 'HD', 'SD', 'FHD', 'UHD',
        'QHD', 'HQ', 'LQ', 'LTX', 'AI', 'SLR', 'WIN', 'MAC', 'IOS', 'VER', 'REV',
        'NO', 'NUM', 'ID', 'TOP', 'BEST', 'PACK', 'SET', 'MIX', 'CLIP', 'IMG', 'PIC',
        'SUB', 'ASS', 'SRT', 'UTF', 'GB', 'MB', 'KB', 'KBPS', 'MBPS', 'HZ',
        'KHZ', 'ENC', 'RAW', 'RIP', 'CAM', 'TS', 'TC', 'PRO', 'MAX', 'PLUS',
        'X264', 'X265', 'H264', 'H265', 'MP4', 'AV1', 'VP9', 'PCM', 'AAC2',
        'FISHEYE', 'MKX', 'RF', 'ORIGINAL', 'OCULUS', 'QUEST', 'PICO', 'GEARVR', 'PSVR',
        'PASSTHROUGH', 'ALPHA', 'BETA', 'FINAL', 'FULL', 'CUT', 'FIX', 'REAL', 'PROPER',
        'REPACK', 'CUSTOM', 'EDITION', 'EPISODE', 'SEASON', 'SCENE', 'CHAPTER', 'SERIES',
        'BONUS', 'SAMPLE', 'TRAILER', 'PREVIEW', 'TEASER', 'DEMO', 'TEST', 'VIDEO', 'MOVIE',
        'YEAR', 'MONTH', 'DAY', 'DATE', 'TIME', 'SIZE', 'PAGE', 'FILE', 'COPY',
        'DUE', 'SPECIAL', 'BARGAIN', 'HBR', 'LBR', 'SBR', 'VBR', 'CBR', 'ASIAN', 'TEEN',
    ]);

    const RESOLUTION_NUMBERS = new Set([
        '480', '720', '1080', '1440', '1600', '1920', '2048', '2160', '2700',
        '2880', '2900', '3072', '3584', '3600', '3630', '3840', '4000', '4096',
        '4320', '5760', '7260', '7680', '8000', '8192',
    ]);

    const VR_STUDIO_ALIASES = [
        ['WANKZVR', /(?:^|[^a-z0-9])(?:wankz\s*vr|wvr)(?=$|[^a-z0-9])/i],
        ['BADOINKVR', /(?:^|[^a-z0-9])(?:badoink\s*vr|bdvr)(?=$|[^a-z0-9])/i],
        ['VIRTUALTABOO', /(?:^|[^a-z0-9])virtual\s*taboo(?=$|[^a-z0-9])/i],
        ['VREDGING', /(?:^|[^a-z0-9])vredging(?=$|[^a-z0-9])/i],
        ['VRHUSH', /(?:^|[^a-z0-9])vr\s*hush(?=$|[^a-z0-9])/i],
        ['WETVR', /(?:^|[^a-z0-9])wet\s*vr(?=$|[^a-z0-9])/i],
        ['SEXBABESVR', /(?:^|[^a-z0-9])sex\s*babes\s*vr(?=$|[^a-z0-9])/i],
        ['REALJAMVR', /(?:^|[^a-z0-9])real\s*jam\s*vr(?=$|[^a-z0-9])/i],
        ['DARKROOMVR', /(?:^|[^a-z0-9])dark\s*room\s*vr(?=$|[^a-z0-9])/i],
        ['PORNCORNVR', /(?:^|[^a-z0-9])porn\s*corn\s*vr(?=$|[^a-z0-9])/i],
        ['MILFVR', /(?:^|[^a-z0-9])milf\s*vr(?=$|[^a-z0-9])/i],
        ['VRSPY', /(?:^|[^a-z0-9])vr\s*spy(?=$|[^a-z0-9])/i],
        ['VRBANGERS', /(?:^|[^a-z0-9])vr\s*bangers(?=$|[^a-z0-9])/i],
        ['VRCOSPLAYX', /(?:^|[^a-z0-9])vr\s*cosplay\s*x(?=$|[^a-z0-9])/i],
        ['LETHALHARDCOREVR', /(?:^|[^a-z0-9])lethal\s*hardcore\s*vr(?=$|[^a-z0-9])/i],
        ['FUCKPASSVR', /(?:^|[^a-z0-9])fuck\s*pass\s*vr(?=$|[^a-z0-9])/i],
        ['REALHOTVR', /(?:^|[^a-z0-9])real\s*hot\s*vr(?=$|[^a-z0-9])/i],
        ['VRSOLOS', /(?:^|[^a-z0-9])vr\s*solos(?=$|[^a-z0-9])/i],
        ['DEZYRED', /(?:^|[^a-z0-9])dezyred(?=$|[^a-z0-9])/i],
        ['ARPORN', /(?:^|[^a-z0-9])ar\s*porn(?=$|[^a-z0-9])/i],
        ['VRLATINA', /(?:^|[^a-z0-9])vr\s*latina(?=$|[^a-z0-9])/i],
        ['UPCLOSEVR', /(?:^|[^a-z0-9])up\s*close\s*vr(?=$|[^a-z0-9])/i],
    ];

    const KNOWN_VR_STUDIO_PREFIX_RE =
        /^(?:slr[_\s.\-]+)?(?:vrbangers|vrcosplayx|wankzvr|badoinkvr|virtualtaboo|vrspy|realjamvr|sexbabesvr|darkroomvr|porncornvr|vredging|vrhush|wetvr|milfvr|czechvr|lethalhardcorevr|adulttime|upclosevr|fuckpassvr|dezyred|modelmediavr|jvrporn|migotovr|slroriginals|slr\s+originals|sinsvr|asiansexvr|vrlatina|realhotvr|vrsolos|arporn|tmwvrnet)[_\s.\-]+/i;

    // ==================== 存储工具 ====================

    function sanitizeDateInput(val) {
        const s = typeof val === 'string' ? val.trim() : '';
        return ISO_DATE_INPUT_RE.test(s) ? s : '';
    }

    function gmGet(key, fallback) {
        try {
            if (typeof GM_getValue === 'function') return GM_getValue(key, fallback);
            const val = localStorage.getItem(key);
            return val !== null ? val : fallback;
        } catch (_) {
            return fallback;
        }
    }

    function gmSet(key, value) {
        try {
            if (typeof GM_setValue === 'function') {
                GM_setValue(key, value);
            } else {
                localStorage.setItem(key, value);
            }
            return true;
        } catch (err) {
            console.warn('[M-Team 筛选器] 存储写入失败:', err);
            return false;
        }
    }

    function loadConfig() {
        try {
            const raw = gmGet(STORAGE_KEY, null);
            if (!raw) return { ...DEFAULT_CONFIG, keywords: [...DEFAULT_CONFIG.keywords] };
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            return {
                enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : DEFAULT_CONFIG.enabled,
                displayMode: parsed.displayMode === 'dim' ? 'dim' : 'hide',
                keywordEnabled:
                    typeof parsed.keywordEnabled === 'boolean'
                        ? parsed.keywordEnabled
                        : DEFAULT_CONFIG.keywordEnabled,
                matchTitle: Boolean(parsed.matchTitle),
                dateFilterMode: VALID_DATE_MODES.has(parsed.dateFilterMode)
                    ? parsed.dateFilterMode
                    : DEFAULT_CONFIG.dateFilterMode,
                dateAfter: sanitizeDateInput(parsed.dateAfter),
                dateBefore: sanitizeDateInput(parsed.dateBefore),
                nasEnabled:
                    typeof parsed.nasEnabled === 'boolean' ? parsed.nasEnabled : DEFAULT_CONFIG.nasEnabled,
                nasMatchMode: parsed.nasMatchMode === 'code' ? 'code' : 'smart',
                torrentDirEnabled:
                    typeof parsed.torrentDirEnabled === 'boolean'
                        ? parsed.torrentDirEnabled
                        : DEFAULT_CONFIG.torrentDirEnabled,
                torrentMatchMode: parsed.torrentMatchMode === 'exact' ? 'exact' : 'smart',
                hideCompleted: Boolean(parsed.hideCompleted),
                hideIncomplete: Boolean(parsed.hideIncomplete),
                showFloatingButton:
                    typeof parsed.showFloatingButton === 'boolean'
                        ? parsed.showFloatingButton
                        : DEFAULT_CONFIG.showFloatingButton,
                keywords: Array.isArray(parsed.keywords)
                    ? parsed.keywords.map(k => String(k).trim()).filter(Boolean)
                    : [...DEFAULT_CONFIG.keywords],
            };
        } catch (err) {
            console.warn('[M-Team 筛选器] 读取配置失败，使用默认配置:', err);
            return { ...DEFAULT_CONFIG, keywords: [...DEFAULT_CONFIG.keywords] };
        }
    }

    function saveConfig(cfg) {
        gmSet(STORAGE_KEY, JSON.stringify(cfg));
    }

    // ==================== IndexedDB（持久化文件夹句柄 & 大型 NAS 索引） ====================

    let idbPromise = null;

    function openNasDb() {
        if (idbPromise) return idbPromise;
        idbPromise = new Promise(resolve => {
            try {
                if (typeof indexedDB === 'undefined') {
                    resolve(null);
                    return;
                }
                const req = indexedDB.open(NAS_IDB_NAME, NAS_IDB_VERSION);
                req.onupgradeneeded = () => {
                    const db = req.result;
                    if (!db.objectStoreNames.contains('handles')) {
                        db.createObjectStore('handles', { keyPath: 'id' });
                    }
                    if (!db.objectStoreNames.contains('index')) {
                        db.createObjectStore('index', { keyPath: 'key' });
                    }
                };
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => resolve(null);
            } catch (_) {
                resolve(null);
            }
        });
        return idbPromise;
    }

    async function idbPut(storeName, value) {
        const db = await openNasDb();
        if (!db) return false;
        return new Promise(resolve => {
            try {
                const tx = db.transaction(storeName, 'readwrite');
                tx.objectStore(storeName).put(value);
                tx.oncomplete = () => resolve(true);
                tx.onerror = () => resolve(false);
            } catch (_) {
                resolve(false);
            }
        });
    }

    async function idbGet(storeName, key) {
        const db = await openNasDb();
        if (!db) return null;
        return new Promise(resolve => {
            try {
                const tx = db.transaction(storeName, 'readonly');
                const req = tx.objectStore(storeName).get(key);
                req.onsuccess = () => resolve(req.result || null);
                req.onerror = () => resolve(null);
            } catch (_) {
                resolve(null);
            }
        });
    }

    async function idbDelete(storeName, key) {
        const db = await openNasDb();
        if (!db) return false;
        return new Promise(resolve => {
            try {
                const tx = db.transaction(storeName, 'readwrite');
                tx.objectStore(storeName).delete(key);
                tx.oncomplete = () => resolve(true);
                tx.onerror = () => resolve(false);
            } catch (_) {
                resolve(false);
            }
        });
    }

    async function idbGetAll(storeName) {
        const db = await openNasDb();
        if (!db) return [];
        return new Promise(resolve => {
            try {
                const tx = db.transaction(storeName, 'readonly');
                const req = tx.objectStore(storeName).getAll();
                req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
                req.onerror = () => resolve([]);
            } catch (_) {
                resolve([]);
            }
        });
    }

    // ==================== 全局运行状态 ====================

    let config = loadConfig();
    let compiledRules = [];
    let blockedCount = 0;
    let blockedByTagCount = 0;
    let blockedByDateCount = 0;
    let blockedByNasCount = 0;
    let blockedByTorrentCount = 0;
    let blockedByCompletedCount = 0;
    let blockedByIncompleteCount = 0;
    let menuIds = [];
    let menuRegisteredOnce = false;
    let panelOpen = false;
    let importOpen = false;
    let isNasScanning = false;
    let nasScanMessage = '';
    let isTorrentScanning = false;
    let torrentScanMessage = '';
    let scanScheduled = false;
    let scanTimer = null;
    let lastHref = location.href;

    // NAS 索引内存结构
    // nasSources: Array<{ id, name, type: 'dir'|'webkit'|'import', scannedAt, rawCount, codes, titles, exactFolders?, ranges?, contextPairs?: [itemNorm, parentKeys[], sample][] }>
    let nasSources = [];
    let nasCodeMap = new Map();           // canonicalCode -> sampleName
    let nasSeriesIdSets = new Map();      // seriesPrefix (如 'JVR', 'SIVR') -> Set<number>
    let nasRanges = [];                   // Array<{ series, start, end, sample }>
    let nasExactFolderMap = new Map();    // compactFolderName (仅精确匹配，不参与子串匹配) -> sampleName
    let nasTitleCompactMap = new Map();   // compactTitle (无空格) -> sampleName
    let nasTitleEntries = [];             // Array<{ norm, compact, sample }>
    let nasTitleBuckets = new Map();      // gramKey -> number[] (indexes into nasTitleEntries)
    let nasContextPairs = [];             // Array<{ itemNorm, itemCompact, isAscii, parentKeys, sample }>
    let nasContextBuckets = new Map();    // anchorToken -> number[] (indexes into nasContextPairs)
    let nasResultCache = new Map();       // cacheKey -> matchReason | null

    // 已完成 .torrent 种子目录索引内存结构
    // torrentSources: Array<{ id, name, type: 'tdir'|'twebkit', scannedAt, rawCount, idCount, detailIds, codes, titles, exactNames, ranges }>
    let torrentSources = [];
    let torrentIdMap = new Map();          // mteamDetailId -> sampleTorrentFileName
    let torrentExactNameMap = new Map();   // compactName -> sampleTorrentFileName
    let torrentCodeMap = new Map();        // canonicalCode -> sampleTorrentFileName
    let torrentSeriesIdSets = new Map();   // seriesPrefix -> Set<number>
    let torrentRanges = [];                // Array<{ series, start, end, sample }>
    let torrentTitleCompactMap = new Map();// compactTitle -> sampleTorrentFileName
    let torrentTitleEntries = [];          // Array<{ norm, compact, sample }>
    let torrentTitleBuckets = new Map();   // gramKey -> number[]
    let torrentContextPairs = [];          // Array<{ itemNorm, itemCompact, isAscii, parentKeys, sample }>
    let torrentContextBuckets = new Map(); // anchorToken -> number[]
    let torrentResultCache = new Map();    // cacheKey -> matchReason | null

    // ==================== 番号与片名提取（用于本地/NAS 查重） ====================

    const FC2_RE = /(?:^|[^a-z0-9])fc2[\s\-_.]*(?:ppv[\s\-_.]*)?(\d{5,8})(?=$|[^0-9])/gi;
    const HEYZO_RE = /(?:^|[^a-z0-9])heyzo[\s\-_.]*(\d{3,5})(?=$|[^0-9])/gi;
    const CZECHVR_RE =
        /(?:^|[^a-z0-9])(?:czech[\s\-_.]*vr[\s\-_.]*0*(\d{2,4})(?!\s*[-~～到至]\s*\d)|0*(\d{3,4})[\s\-_.]*czech[\s\-_.]*vr)(?=$|[^0-9])/gi;
    const JVR_SINGLE_RE = /(?:^|[^a-z0-9])jvr(?:porn)?[\s\-_.\[\(]*(\d{5,7})(?=$|[^0-9])(?!\s*[-~～到至]\s*(?:jvr(?:porn)?[\s\-_.]*)?\d)/gi;
    const PREFIXED_RANGE_CODE_RE =
        /(?:^|[^a-z0-9])([a-z]{2,8}|[0-9]{1,3}[a-z]{2,6})[\s\-_.]*0*(\d{2,7})\s*[-~～到至]\s*(?:\1[\s\-_.]*)?0*(\d{2,7})(?=$|[^0-9])/gi;
    const NUM_RANGE_CODE_RE = /(?:^|[^0-9])(\d{4,7})\s*[-~～到至]\s*(\d{4,7})(?=$|[^0-9])/g;
    const DATE_CODE_RE = /(?:^|[^0-9])(\d{6})[\-_](\d{2,4})(?=$|[^0-9])/g;
    // 排除数字后紧跟 p/k/fps/kbps/mb/gb 等画质或单位字母（避免把 Due_2900p / Special_4000p / Bargain_4096p 误认成番号）
    const HYPHEN_CODE_RE =
        /(?:^|[^a-z0-9])([a-z]{2,8}|[0-9]{1,3}[a-z]{2,6}|[a-z][0-9]{1,2}[a-z]{0,4})[\-_]0*(\d{2,5})(?!\s*(?:p|k|fps|kbps|mbps|hz|khz|mb|gb|tb|bit|x\d)(?:$|[^a-z0-9]))(?=$|[^0-9])/gi;
    const COMPACT_CODE_RE =
        /(?:^|[^a-z0-9])([a-z]{3,8})0*(\d{3,5})(?:c|ch|uc)?(?=$|[^a-z0-9])/gi;
    const VAC_COMPACT_RE =
        /(?:^|[^a-z0-9])vac[-_](wvr|bdvr|vrb|vrc|slr)(\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])([a-z]{2,8})?(?=$|[^a-z])/gi;
    const STUDIO_FULL_DATE_RE =
        /(?:^|[^\d])(20[12]\d)[-./\s](0[1-9]|1[0-2])[-./\s](0[1-9]|[12]\d|3[01])(?=$|[^\d])/g;
    const STUDIO_SHORT_DATE_RE =
        /(?:^|[.\s_\-])(1[6-9]|2\d)\.(0[1-9]|1[0-2])\.(0[1-9]|[12]\d|3[01])(?=[.\s_\-]|$)/g;
    const INHERITED_NUM_ID_RE =
        /(?:^|[^a-z0-9])(\d{5,7})(?=$|[^a-z0-9])(?!\s*[-~～]\s*\d)/gi;
    const PRECEDED_BY_SLR_TECH_RE =
        /(?:original|hq|lq|slr|oculus|quest|fisheye|passthrough|\d{1,2}k|\d{3,4}p)[_\-\s.]+$/i;

    function detectVrStudio(rawText) {
        const s = toNfkc(String(rawText || ''));
        for (const [canon, re] of VR_STUDIO_ALIASES) {
            if (re.test(s)) return canon;
        }
        return '';
    }

    /**
     * 提取欧美 VR “厂牌 + 发布日期” 唯一标识，例如：
     * - "vac-wvr220923hkll-3600.mp4" -> "VRDATE-WANKZVR-20220923"
     * - "WankzVR.23.02.17.Octavia.Red..." / "WankzVR | 2023-02-17 | Octavia Red" -> "VRDATE-WANKZVR-20230217"
     */
    function extractStudioDateCodes(text) {
        const out = [];
        let m;

        // 1. VACCiNE 紧凑命名（如 vac-wvr220923hkll-3600.mp4）
        VAC_COMPACT_RE.lastIndex = 0;
        while ((m = VAC_COMPACT_RE.exec(text)) !== null) {
            const abbr = m[1].toLowerCase();
            const map = { wvr: 'WANKZVR', bdvr: 'BADOINKVR', vrb: 'VRBANGERS', vrc: 'VRCOSPLAYX', slr: 'SEXLIKEREAL' };
            const studio = map[abbr];
            if (studio) {
                out.push(`VRDATE-${studio}-20${m[2]}${m[3]}${m[4]}`);
            }
        }

        // 2. 文本同时包含已知 VR 厂牌与明确发布日期（YYYY-MM-DD / YYYY.MM.DD / YY.MM.DD）
        const studio = detectVrStudio(text);
        if (studio) {
            STUDIO_FULL_DATE_RE.lastIndex = 0;
            while ((m = STUDIO_FULL_DATE_RE.exec(text)) !== null) {
                out.push(`VRDATE-${studio}-${m[1]}${m[2]}${m[3]}`);
            }
            STUDIO_SHORT_DATE_RE.lastIndex = 0;
            while ((m = STUDIO_SHORT_DATE_RE.exec(text)) !== null) {
                out.push(`VRDATE-${studio}-20${m[1]}${m[2]}${m[3]}`);
            }
        }
        return out;
    }

    /**
     * 识别路径/标题所属的编号系列（用于父目录继承与合集区间覆盖判定）
     */
    function detectSeriesPrefix(rawText) {
        const s = toNfkc(String(rawText || ''));
        if (/(?:^|[^a-z0-9])jvr(?:porn)?(?=$|[^a-z0-9])/i.test(s)) return 'JVR';
        if (/(?:^|[^a-z0-9])czech[\s._-]*vr(?=$|[^a-z0-9])/i.test(s)) return 'CZECHVR';
        if (/(?:^|[^a-z0-9])fc2(?=$|[^a-z0-9])/i.test(s)) return 'FC2';
        if (/(?:^|[^a-z0-9])heyzo(?=$|[^a-z0-9])/i.test(s)) return 'HEYZO';
        return '';
    }

    /**
     * 提取文本中的所有编号区间 [{ series, start, end, rawStart, rawEnd, matchStart, matchEnd }]
     * 同时支持纯数字区间（100100-100175）与带前缀重复区间（JVR100125 - JVR100163、SIVR-001 ~ SIVR-050）
     */
    function extractNumericRanges(rawText, inheritedSeries = '') {
        const text = toNfkc(stripVideoExt(rawText));
        if (!text) return [];
        const fallbackSeries = detectSeriesPrefix(text) || inheritedSeries || '';
        const ranges = [];
        const seen = new Set();

        const tryPush = (series, rawStart, rawEnd, matchStart, matchEnd) => {
            const startNum = parseInt(rawStart, 10);
            const endNum = parseInt(rawEnd, 10);
            const isYearStart = startNum >= 1900 && startNum <= 2099;
            const isYearEnd = endNum >= 1900 && endNum <= 2099;
            if (endNum > startNum && endNum - startNum <= 2000 && !(isYearStart && isYearEnd)) {
                const key = `${series}:${startNum}-${endNum}`;
                if (!seen.has(key)) {
                    seen.add(key);
                    ranges.push({
                        series,
                        start: startNum,
                        end: endNum,
                        rawStart: String(startNum),
                        rawEnd: String(endNum),
                        matchStart,
                        matchEnd,
                    });
                }
            }
        };

        // 1. 带前缀的区间（如 JVR100125 - JVR100163、SIVR-001 ~ SIVR-050）
        PREFIXED_RANGE_CODE_RE.lastIndex = 0;
        let m;
        while ((m = PREFIXED_RANGE_CODE_RE.exec(text)) !== null) {
            const rawPrefix = m[1].toUpperCase();
            if (CODE_PREFIX_BLACKLIST.has(rawPrefix)) continue;
            if (/^\d{4,}$/.test(rawPrefix)) continue;
            const series = detectSeriesPrefix(rawPrefix) || rawPrefix;
            const leadOffset = m[0].length - m[0].replace(/^[^a-z0-9]+/i, '').length;
            tryPush(series, m[2], m[3], m.index + leadOffset, m.index + m[0].length);
        }

        // 2. 纯数字区间（如 [100100-100175]、JVRPORN 100200-100205）
        NUM_RANGE_CODE_RE.lastIndex = 0;
        while ((m = NUM_RANGE_CODE_RE.exec(text)) !== null) {
            const leadOffset = m[0].length - m[0].replace(/^[^0-9]+/, '').length;
            tryPush(fallbackSeries, m[1], m[2], m.index + leadOffset, m.index + m[0].length);
        }

        return ranges;
    }

    function maskRangeSpans(text, ranges) {
        if (!ranges || ranges.length === 0) return text;
        const chars = text.split('');
        for (const r of ranges) {
            const s = Math.max(0, r.matchStart || 0);
            const e = Math.min(chars.length, r.matchEnd || 0);
            for (let i = s; i < e; i++) chars[i] = ' ';
        }
        return chars.join('');
    }

    function toNfkc(str) {
        try {
            return String(str || '').normalize('NFKC');
        } catch (_) {
            return String(str || '');
        }
    }

    function stripTorrentFileName(name) {
        let s = String(name || '').trim();
        if (TORRENT_EXT_RE.test(s)) {
            s = s.replace(TORRENT_EXT_RE, '').trim();
            // 剥离浏览器重复下载同一 .torrent 文件产生的 " (1)" / " (2)" 后缀
            s = s.replace(/\s*\(\d{1,2}\)$/, '').trim();
        }
        return s;
    }

    function stripVideoExt(name) {
        return stripTorrentFileName(name).replace(VIDEO_EXT_RE, '');
    }

    /**
     * 提取规范化番号列表，支持父目录系列继承；
     * 先提取区间并遮蔽区间片段，防止 "JVR100125 - JVR100163" 被拆成单个 "JVR-100125" 误用单部命中整包
     */
    function extractCodes(rawText, inheritedSeries = '') {
        const rawNfkc = toNfkc(stripVideoExt(rawText));
        if (!rawNfkc) return [];
        const codes = new Set();

        // 1. 先提取合集编号区间，并从后续单部番号扫描中遮蔽这些区间片段
        const ranges = extractNumericRanges(rawNfkc, inheritedSeries);
        for (const r of ranges) {
            codes.add('RANGE-' + r.rawStart + '-' + r.rawEnd);
        }
        const text = maskRangeSpans(rawNfkc, ranges);

        let m;
        FC2_RE.lastIndex = 0;
        while ((m = FC2_RE.exec(text)) !== null) {
            codes.add('FC2-' + (m[1].replace(/^0+/, '') || m[1]));
        }

        HEYZO_RE.lastIndex = 0;
        while ((m = HEYZO_RE.exec(text)) !== null) {
            codes.add('HEYZO-' + m[1]);
        }

        CZECHVR_RE.lastIndex = 0;
        while ((m = CZECHVR_RE.exec(text)) !== null) {
            const num = m[1] || m[2];
            if (num) codes.add('CZECHVR-' + parseInt(num, 10));
        }

        // 欧美 VR “厂牌 + 发布日期” 唯一标识（如 vac-wvr220923hkll-3600.mp4 <-> WankzVR | 2022-09-23）
        for (const sdCode of extractStudioDateCodes(text)) {
            codes.add(sdCode);
        }

        // 单部 JVRPorn 编号（如 JVR 100200 / JVRPorn.100200）
        JVR_SINGLE_RE.lastIndex = 0;
        while ((m = JVR_SINGLE_RE.exec(text)) !== null) {
            codes.add('JVR-' + m[1]);
        }

        // 若当前文件/文件夹位于已知编号系列目录（如 JVRPorn.Pack-SiteRip）下，提取其独立的 5-7 位作品编号
        const effectiveSeries = detectSeriesPrefix(rawNfkc) || inheritedSeries;
        if (effectiveSeries === 'JVR') {
            INHERITED_NUM_ID_RE.lastIndex = 0;
            while ((m = INHERITED_NUM_ID_RE.exec(text)) !== null) {
                const before = text.slice(0, m.index + (m[0].length - m[1].length));
                if (PRECEDED_BY_SLR_TECH_RE.test(before)) continue;
                if (/\d\s*[-~～]\s*$/.test(before)) continue;
                codes.add('JVR-' + m[1]);
            }
        }

        DATE_CODE_RE.lastIndex = 0;
        while ((m = DATE_CODE_RE.exec(text)) !== null) {
            codes.add('DATE-' + m[1] + '-' + m[2]);
        }

        HYPHEN_CODE_RE.lastIndex = 0;
        while ((m = HYPHEN_CODE_RE.exec(text)) !== null) {
            const prefix = m[1].toUpperCase();
            if (CODE_PREFIX_BLACKLIST.has(prefix)) continue;
            // 排除纯数字开头且非典型番号如 1080p-60 / 2026-12
            if (/^\d{4,}$/.test(prefix)) continue;
            const num = String(parseInt(m[2], 10));
            if (num === '0') continue;
            codes.add(prefix + '-' + num);
        }

        COMPACT_CODE_RE.lastIndex = 0;
        while ((m = COMPACT_CODE_RE.exec(text)) !== null) {
            const prefix = m[1].toUpperCase();
            if (CODE_PREFIX_BLACKLIST.has(prefix)) continue;
            const num = String(parseInt(m[2], 10));
            if (num === '0') continue;
            codes.add(prefix + '-' + num);
        }

        return Array.from(codes);
    }

    const TRAILING_TECH_TOKEN_RE =
        /^(?:8192p|8000p|7680p|7260p|5760p|4320p|4096p|4000p|3840p|3630p|3600p|3584p|3072p|2900p|2880p|2700p|2160p|2048p|1920p|1600p|1440p|1080p|1080i|720p|480p|3630|12k|9k|8k|7k|6k|5k|4k|2k|uhd|fhd|hd|sd|hq|lq|uhq|hbr|lbr|sbr|vbr|cbr|original|passthrough|alpha|oculus|oculusgo|oculusrift|quest|quest2|quest3|pico|gearvr|psvr|psvr2|vive|60fps|50fps|30fps|120fps|hfr|lr|sbs|tb|dh|3dh|3dv|3d|np|p|files|file|unrar|rarbg|fisheye|fisheye190|fisheye200|mkx200|rf52|180x180|180|190|200|360|lr180|sbs180|vr180|vr200|vr360|fov180|hevc|avc|h264|h265|x264|x265|av1|10bit|8bit|hdr|hdr10|dv|sdr|aac|ac3|ddp|dts|flac|opus|mp4|mkv|avi|xxx|web|dl|webrip|bluray|bdrip|remux|uncensored|censored|ch|uc|t69|p2p|nbq|prt|bettercallsaul|vaccine|lusthive|gush|vrbangers|sexbabesvr|badoinkvr|wankzvr|vrspy|virtualtaboo|realjamvr|darkroomvr|vredging|vrhush|wetvr|dezyred)$/;

    const TRAILING_PACK_WORD_RE =
        /(?:\s+(?:pack|collection|siterip|vr|av|jav|合集|精选|精選|全集|打包|整理|作品))+$/i;

    const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
    const SCENE_ID_NUM_RE = /^\d{4,7}$/;
    const YEAR_NUM_RE = /^(?:19|20)\d{2}$/;

    /**
     * 规范化片名/文件夹名用于非番号内容查重
     */
    function normalizeTitleForMatch(rawText) {
        let s = toNfkc(stripVideoExt(rawText)).trim();
        // 去掉常见 PT/论坛域名水印前缀（如 www.98T.la@）
        s = s.replace(/^(?:https?:\/\/)?(?:www\.)?[a-z0-9.-]+\.[a-z]{2,6}@/i, '').trim();
        // 去掉开头的方括号/书名号站点或分类标签（如 [JVRPorn/SexLikeReal.com]、[VRSpy.com]、【VR】）
        const withoutLeadingBrackets = s.replace(/^(?:[\[【][^\]】]{1,48}[\]】]\s*)+/, '').trim();
        if (withoutLeadingBrackets) s = withoutLeadingBrackets;
        // 剥离末尾括号技术规格说明（如 "(Oculus 8K, HQ)"、"(8192x4096p / 8K / UHD / Original / High Bitrate)"、"[07.02.2025]"、"[UNRAR]"）
        let prev;
        do {
            prev = s;
            s = s.replace(/\s*(?:\([^)]{2,90}\)|\[[^\]]{2,36}\])\s*$/, '').trim();
        } while (s && s !== prev);
        if (!s) s = toNfkc(stripVideoExt(rawText)).trim();

        s = s.toLowerCase();
        // 去掉前缀粘连的 "vrx"（如 "VRxKawaii Stepsister From Another Mister"）
        s = s.replace(/^vrx(?=[a-z])/, '');
        // 统一 "&" 与 "and"、带点号的编码/音频写法与年龄缩写，防止拆成孤立数字阻断尾部参数剥离
        s = s.replace(/\s*&\s*/g, ' and ');
        s = s.replace(/\bh\.(26[45])\b/g, 'h$1');
        s = s.replace(/\baac\s*2\.0\b/g, 'aac');
        s = s.replace(/\bddp?\s*5\.1\b/g, 'ddp');
        s = s.replace(/\byears?\s+old\b/g, 'yo');
        // 去掉中间出现的短括号标签如 [98t.tv]、[4K]
        s = s.replace(/\[[^\]]{1,24}\]/g, ' ');
        // 把所有非字母、非数字、非中日韩字符替换为空格
        s = s.replace(/[^a-z0-9\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]+/g, ' ');
        const tokens = s.trim().split(/\s+/).filter(Boolean);
        // 剥离末尾纯画质/编码/VR格式参数、SLR场景ID，以及紧跟画质参数前的发布年份（如 "2025 8K H.265 AAC"）
        let poppedTech = false;
        while (tokens.length > 2) {
            const last = tokens[tokens.length - 1];
            if (TRAILING_TECH_TOKEN_RE.test(last)) {
                tokens.pop();
                poppedTech = true;
            } else if (poppedTech && (SCENE_ID_NUM_RE.test(last) || YEAR_NUM_RE.test(last))) {
                tokens.pop();
            } else {
                break;
            }
        }
        return tokens.join(' ');
    }

    function toCompactTitle(normTitle) {
        return String(normTitle || '').replace(/\s+/g, '');
    }

    /**
     * 安全无空格子串包含判断：当匹配串以数字开头或结尾时，要求目标串相邻位不能也是数字，
     * 防止 "2026年6月精品国产视频合集1" 误匹配 "2026年6月精品国产视频合集10"
     */
    function compactContainsSafe(haystack, needle) {
        if (!haystack || !needle) return false;
        const startsDigit = /^[0-9]/.test(needle);
        const endsDigit = /[0-9]$/.test(needle);
        if (!startsDigit && !endsDigit) return haystack.includes(needle);
        let pos = haystack.indexOf(needle);
        while (pos !== -1) {
            const leftBad = startsDigit && pos > 0 && /[0-9]/.test(haystack[pos - 1]);
            const rightIdx = pos + needle.length;
            const rightBad = endsDigit && rightIdx < haystack.length && /[0-9]/.test(haystack[rightIdx]);
            if (!leftBad && !rightBad) return true;
            pos = haystack.indexOf(needle, pos + 1);
        }
        return false;
    }

    /**
     * 判断一个规范化后的名称是否足够具体，适合作为“片名/文件夹名”建立查重索引
     */
    function isQualifyingNasTitle(normTitle) {
        if (!normTitle) return false;
        if (GENERIC_FOLDER_STOPWORDS.has(normTitle)) return false;

        const cjkChars = (normTitle.match(/[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/g) || []).length;
        const compactLen = normTitle.replace(/\s+/g, '').length;

        // 含中日韩字符：至少 6 个有效字符（避免 2-5 字的女优名/分类名如「瀬戸環奈」「新建文件夹」误杀）
        if (cjkChars > 0) {
            return compactLen >= 6;
        }
        // 纯英文/数字：至少 10 个有效字符且至少 2 个词，或单个长标识 >= 14 字符
        const words = normTitle.split(' ').filter(Boolean);
        return (compactLen >= 10 && words.length >= 2) || compactLen >= 14;
    }

    // 排除同厂牌通用的合集/署名/版本标语片段（如 "VR Compilation by Private Jet"、"Harem Edition"），避免跨作品误杀
    const BOILERPLATE_SEGMENT_RE =
        /^(?:(?:vr\s+)?(?:compilation|collection|best\s+of|presented|produced|directed|created|filmed|made|shot|originals?)\s+(?:by|from|of)\b|(?:by|from|featuring|feat|ft|starring)\s+|(?:special|harem|uncensored|censored|director|directors|extended|deluxe|collectors?|bonus|limited|vip|ultimate|complete)\s+(?:edition|cut|version|collection|compilation)$|.*?\b(?:compilation|presented|produced|created)\s+by\b)/i;

    /**
     * 更严格的“场景片名片段”校验（用于拆分 SLR_Studio_SceneTitle_... 或 Studio - Actress - SceneTitle）：
     * 英文要求 >= 3 个词且去空格长度 >= 12，彻底排除 2 词英文女优名（如 "Whitney Malone"、"Ren Lin"）
     * 中日韩要求 >= 7 个有效字
     */
    function isQualifyingSceneSegment(normSegment) {
        if (!normSegment) return false;
        if (GENERIC_FOLDER_STOPWORDS.has(normSegment)) return false;
        if (BOILERPLATE_SEGMENT_RE.test(normSegment)) return false;
        const cjkChars = (normSegment.match(/[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/g) || []).length;
        const compactLen = normSegment.replace(/\s+/g, '').length;
        if (cjkChars > 0) {
            return compactLen >= 7;
        }
        const words = normSegment.split(' ').filter(Boolean);
        return words.length >= 3 && compactLen >= 12;
    }

    // 匹配标准 SLR 单标题结构：SLR_<厂牌>_<唯一场景片名>_<画质/场景ID/投影参数>...
    // 当厂牌与技术参数之间恰好只有一段时，该段必然是场景片名（兼容 2 词片名如 "Loving Melody"，且不会误提取含女优段的文件名）
    const SLR_SOLE_TITLE_RE =
        /^slr_[^_]+_([^_]+?)_(?:original|hq|lq|passthrough|\d{1,2}k|\d{3,4}p|\d{4,7}|lr|sbs|tb|dh|fisheye\d*|mkx\d*|180|190|200|360)(?:[_\-.]|$)/i;

    /**
     * 提取标准 SLR 文件名中位于厂牌与技术后缀之间的唯一场景片名
     */
    function extractSlrSoleSceneTitle(rawText) {
        const cleaned = toNfkc(stripVideoExt(rawText)).trim();
        const m = cleaned.match(SLR_SOLE_TITLE_RE);
        if (!m) return null;
        const norm = normalizeTitleForMatch(m[1]);
        if (!isQualifyingNasTitle(norm) || BOILERPLATE_SEGMENT_RE.test(norm)) return null;
        return norm;
    }

    const TRAILING_PARENS_TECH_RE = /\s*\([^)]{2,80}\)\s*$/;

    /**
     * 判断一个分隔片段是否像演员名单（如 "Thea Summers, Juniper Ren" 或 1~2 词英文人名/厂牌）
     */
    function isLeadingStudioOrActressPart(part) {
        const norm = normalizeTitleForMatch(part);
        if (!norm) return true;
        if (CJK_CHAR_RE.test(norm)) return false;
        const words = norm.split(' ').filter(Boolean);
        if (words.length <= 2) return true;
        // 兼容如 "Oculus & Vive" 这类由 VR 设备/技术词构成的前导标识段
        if (words.every(w => TRAILING_TECH_TOKEN_RE.test(w) || w === 'and')) return true;
        return false;
    }

    function isTrailingCastOrTechPart(part) {
        const raw = String(part || '').trim();
        if (!raw) return true;
        // 含逗号的多人演员名单（如 "Thea Summers, Juniper Ren"）
        if (/,/.test(raw)) {
            const names = raw.split(',').map(s => normalizeTitleForMatch(s)).filter(Boolean);
            if (names.length >= 2 && names.every(n => n.split(' ').length <= 3)) return true;
        }
        const norm = normalizeTitleForMatch(raw);
        if (!norm) return true;
        if (BOILERPLATE_SEGMENT_RE.test(norm) || GENERIC_FOLDER_STOPWORDS.has(norm)) return true;
        const toks = norm.split(' ').filter(Boolean);
        if (toks.every(t => TRAILING_TECH_TOKEN_RE.test(t) || SCENE_ID_NUM_RE.test(t))) return true;
        return false;
    }

    /**
     * 从 NAS 原始文件名提取安全的核心片名变体：
     * - 剥离末尾括号里的画质/编码备注（如 "(Oculus 8K, Studio Master AV1)"）
     * - 剥离开头的厂牌/女优段（如 "SLROriginals - "、"SLR_WankzVR_Whitney Malone_"）与末尾的演员表/标语段
     * - 保留中间全部 "系列 - 分集" 片段合并为一个完整片名（如 "Naughty Dorm Party Sneaky Induction"），
     *   绝不把系列名 "Naughty Dorm Party" 单独拆出来误杀同系列其他分集
     */
    function extractNasCoreTitleVariants(rawText) {
        let cleaned = toNfkc(stripVideoExt(rawText))
            .trim()
            .replace(/^(?:[\[【][^\]】]{1,48}[\]】]\s*)+/, '')
            .trim();
        if (!cleaned) return [];

        // 剥离末尾括号技术说明（例如 "(Oculus 8K, Studio Master AV1)"）
        while (TRAILING_PARENS_TECH_RE.test(cleaned)) {
            const stripped = cleaned.replace(TRAILING_PARENS_TECH_RE, '').trim();
            if (!stripped) break;
            cleaned = stripped;
        }

        const results = [];
        const seen = new Set();
        const pushIfValid = norm => {
            if (!isQualifyingSceneSegment(norm)) return;
            const c = toCompactTitle(norm);
            if (!c || seen.has(c)) return;
            seen.add(c);
            results.push(norm);
        };

        // 1. 连字符 " - " / " | " 分隔格式（如 "SLROriginals - Naughty Dorm Party - Sneaky Induction - Thea Summers, Juniper Ren"）
        if (/\s+[-–—|｜]\s+/.test(cleaned)) {
            const parts = cleaned.split(/\s+[-–—|｜]\s+/).map(s => s.trim()).filter(Boolean);
            let start = 0;
            while (start < parts.length - 1 && isLeadingStudioOrActressPart(parts[start])) {
                start++;
            }
            let end = parts.length;
            while (end > start + 1 && isTrailingCastOrTechPart(parts[end - 1])) {
                end--;
            }
            const coreParts = parts.slice(start, end).filter(p => {
                const n = normalizeTitleForMatch(p);
                return n && !BOILERPLATE_SEGMENT_RE.test(n);
            });
            if (coreParts.length > 0) {
                pushIfValid(normalizeTitleForMatch(coreParts.join(' ')));
            }
            // 经典 3 段格式 "Studio - Title - Actress"（如 "VirtualTaboo - Vacation With Stepdaddy - Liz Ocean"）：
            // 当第 1 段是 1 词厂牌、第 3 段是 2 词女优名且中间片名足够具体（>=3 词且 >=12 字符）时，兼容网页词序调换
            if (parts.length === 3) {
                const p0Words = normalizeTitleForMatch(parts[0]).split(' ').filter(Boolean);
                const p2Words = normalizeTitleForMatch(parts[2]).split(' ').filter(Boolean);
                if (p0Words.length === 1 && p2Words.length === 2 && !/,/.test(parts[2])) {
                    pushIfValid(normalizeTitleForMatch(parts[1]));
                }
            }
            return results;
        }

        // 2. 下划线 "_" 字段分隔格式（支持 SLR_... 以及 Dezyred_Lexi Lore_Melody Marks_Teen-Talk House_Chief of Hype_... 等）
        if ((/^slr_/i.test(cleaned) || /\s/.test(cleaned)) && cleaned.includes('_')) {
            const parts = cleaned.split(/_+/).map(s => s.trim()).filter(Boolean);
            const hasSpacedPart = parts.some(p => /\s/.test(p));
            if (parts.length >= 3 && hasSpacedPart) {
                let start = /^slr$/i.test(parts[0]) ? Math.min(2, parts.length) : 0;
                while (start < parts.length - 1 && isLeadingStudioOrActressPart(parts[start])) {
                    start++;
                }
                let end = parts.length;
                while (end > start && isTrailingCastOrTechPart(parts[end - 1])) {
                    end--;
                }
                const coreParts = parts.slice(start, end).filter(p => {
                    const n = normalizeTitleForMatch(p);
                    return n && !BOILERPLATE_SEGMENT_RE.test(n);
                });
                if (coreParts.length > 0) {
                    pushIfValid(normalizeTitleForMatch(coreParts.join(' ')));
                }
            }
        }

        // 3. 已知 VR 厂牌前缀剥离（兼容全下划线命名如 "VRBANGERS_daddys_little_girl_4K_180x180_3dh.mp4" -> "daddys little girl"）
        if (KNOWN_VR_STUDIO_PREFIX_RE.test(cleaned)) {
            const withoutStudio = cleaned.replace(KNOWN_VR_STUDIO_PREFIX_RE, '').trim();
            if (withoutStudio) {
                pushIfValid(normalizeTitleForMatch(withoutStudio));
            }
        }

        return results;
    }

    /**
     * 对多段 "厂牌_女优_系列_分集_画质" 文件名（如 "Dezyred_Lexi Lore_Melody Marks_Teen-Talk House_Chief of Hype_4096p_8K_LR_180.mp4"），
     * 额外生成一个 "末段分集名 + 厂牌/女优上下文" 联合查重对，用于匹配省略系列名的网页标题（如 "Chief of Hype ... Dezyred.Lexi.Lore.Melody.Marks"）
     */
    function extractFileEpisodeContextPair(rawName) {
        const cleaned = toNfkc(stripVideoExt(rawName)).trim();
        if (!cleaned.includes('_') || !/\s/.test(cleaned)) return null;
        const parts = cleaned.split(/_+/).map(s => s.trim()).filter(Boolean);
        if (parts.length < 4) return null;

        let start = /^slr$/i.test(parts[0]) ? 1 : 0;
        let end = parts.length;
        while (end > start && isTrailingCastOrTechPart(parts[end - 1])) {
            end--;
        }
        // 至少有前缀(厂牌/女优) + 系列 + 分集
        const meaningful = parts.slice(start, end);
        if (meaningful.length < 4) return null;

        const episodeNorm = normalizeTitleForMatch(meaningful[meaningful.length - 1]);
        if (!episodeNorm || GENERIC_FOLDER_STOPWORDS.has(episodeNorm) || BOILERPLATE_SEGMENT_RE.test(episodeNorm)) {
            return null;
        }
        const epWords = episodeNorm.split(' ').filter(Boolean);
        const epCompact = toCompactTitle(episodeNorm);
        if (epWords.length < 2 || epCompact.length < 8) return null;

        const ctxKeys = new Set();
        for (const p of meaningful.slice(0, meaningful.length - 2)) {
            for (const k of extractParentContextKeys(p)) {
                if (k.length >= 5) ctxKeys.add(k);
            }
        }
        if (ctxKeys.size === 0) return null;
        return { itemNorm: episodeNorm, parentKeys: Array.from(ctxKeys) };
    }

    /**
     * 从 M-Team 网页标题提取查询变体：
     * 仅在开头存在 1~2 词厂牌/女优前缀（如 "[JVRPorn] Ren Lin - I will always be your employee" 中的 "Ren Lin - "）时，
     * 额外生成一个去掉该前缀的完整后缀查询，绝不把 "系列 - 分集" 拆成孤立系列名去反向误命中
     */
    function extractTorrentQueryVariants(titleText) {
        const cleaned = toNfkc(stripVideoExt(titleText))
            .trim()
            .replace(/^(?:[\[【][^\]】]{1,48}[\]】]\s*)+/, '')
            .trim();
        if (!cleaned) return [];

        const results = [];
        const parts = cleaned.split(/\s+[-–—|｜]\s+/).map(s => s.trim()).filter(Boolean);
        if (parts.length >= 2 && isLeadingStudioOrActressPart(parts[0])) {
            let start = 1;
            while (start < parts.length - 1 && isLeadingStudioOrActressPart(parts[start])) {
                start++;
            }
            const restNorm = normalizeTitleForMatch(parts.slice(start).join(' '));
            if (isQualifyingSceneSegment(restNorm)) {
                results.push(restNorm);
            }
        }
        return results;
    }

    /**
     * 鸽巢原理步长索引（无空格 compact 串）：
     * - 每 6 字符取一个 4-gram：保证任意长度 >= 9 的子串必完整命中至少一个索引桶
     * - 若含中日韩字符，额外每 4 字符取一个 2-gram：保证任意长度 >= 5 的子串必命中
     * 兼顾 O(1) 速度，同时完美解决 "YanLin" vs "Yan_Lin" / "SLR_..._With A..." 前后缀差异
     */
    function getIndexGramKeys(compact) {
        const keys = new Set();
        const len = compact.length;
        if (len >= 4) {
            for (let i = 0; i <= len - 4; i += 6) {
                keys.add('4:' + compact.slice(i, i + 4));
            }
            keys.add('4:' + compact.slice(len - 4));
        }
        if (CJK_CHAR_RE.test(compact) && len >= 2) {
            for (let i = 0; i <= len - 2; i += 4) {
                keys.add('2:' + compact.slice(i, i + 2));
            }
            keys.add('2:' + compact.slice(len - 2));
        }
        return Array.from(keys);
    }

    function getQueryGramKeys(compact) {
        const keys = new Set();
        const len = compact.length;
        if (len >= 4) {
            for (let i = 0; i <= len - 4; i++) {
                keys.add('4:' + compact.slice(i, i + 4));
            }
        }
        if (CJK_CHAR_RE.test(compact) && len >= 2) {
            for (let i = 0; i <= len - 2; i++) {
                keys.add('2:' + compact.slice(i, i + 2));
            }
        }
        return keys;
    }

    const SHORT_GENERIC_ITEM_RE =
        /^(?:(?:scene|part|vol|volume|ep|episode|cd|disc|disk|clip|video|movie|file|sample|bonus|trailer|extra|pack|collection|vr|av|hd|sd|uhd|fhd|8k|6k|5k|4k|2k|1080p|2160p|4096p|original|main|full|new|old|raw|rip|sub|subs|pic|pics|photo|photos|cover|poster|preview|teaser|demo|test|misc|other|others|temp|tmp)\s*\d*|\d+)$/i;

    const PARENT_NOISE_CJK_RE =
        /(?:高质量|高質量|高清|整理|合集|精选|精選|收藏|系列|全集|无码|無碼|有码|有碼|中字|作品|电影|電影|视频|視頻|资源|資源|下载|下載|打包|推荐|推薦|自购|自購|破解|步兵|骑兵|騎兵)/g;

    const PARENT_NOISE_ASCII = new Set([
        'vr', 'av', 'jav', 'hd', 'sd', 'uhd', 'fhd', '4k', '6k', '8k', '2k',
        'pack', 'siterip', 'collection', 'complete', 'movies', 'movie', 'videos', 'video',
        'uncensored', 'censored', 'adult', 'porn', 'xxx', 'downloads', 'download',
        'new', 'folder', 'misc', 'others', 'best', 'top', 'full', 'original', 'slr',
    ]);

    /**
     * 从父文件夹名中提取可用于“父目录 + 短子名”联合匹配的区分度关键词（例如从 "水川堇（水川スミレ）Sumire.Mizukawa高质量VR整理" 提取 ["sumiremizukawa", "水川堇", "水川スミレ"]）
     */
    function extractParentContextKeys(parentName) {
        const raw = toNfkc(String(parentName || '')).trim();
        if (!raw) return [];
        const normWhole = normalizeTitleForMatch(raw);
        if (!normWhole || GENERIC_FOLDER_STOPWORDS.has(normWhole)) return [];

        const keys = new Set();

        // 1. 提取连续拉丁/英文名称段（如 "Sumire.Mizukawa"、"Melody Marks"）
        const asciiRuns = raw.match(/[a-zA-Z][a-zA-Z0-9]*(?:[\s._-]+[a-zA-Z][a-zA-Z0-9]*)*/g) || [];
        for (const run of asciiRuns) {
            const words = run
                .toLowerCase()
                .split(/[\s._-]+/)
                .filter(w => w && !PARENT_NOISE_ASCII.has(w) && !TRAILING_TECH_TOKEN_RE.test(w));
            if (words.length === 0) continue;
            const compact = words.join('');
            if (compact.length >= 5 && !GENERIC_FOLDER_STOPWORDS.has(words.join(' '))) {
                keys.add(compact);
            }
        }

        // 2. 提取连续中日韩名称段（如 "水川堇"、"水川スミレ"），剥离 "高质量/整理/合集" 等通用修饰词
        const cjkRuns = raw.match(/[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]{2,}/g) || [];
        for (const run of cjkRuns) {
            const cleaned = run.replace(PARENT_NOISE_CJK_RE, '').trim();
            if (cleaned.length >= 2 && !GENERIC_FOLDER_STOPWORDS.has(cleaned)) {
                keys.add(cleaned);
            }
        }

        return Array.from(keys);
    }

    /**
     * 判断一个短文件名/短子文件夹名（如 "7 Sins 8K" -> "7 sins"）是否适合与父目录组成联合查重对
     */
    function extractShortContextItemNorm(rawName) {
        // 若是标准 SLR 文件（如 SLR_WankzVR_Hot Tub_original_...），先取其片名段
        const slrCleaned = toNfkc(stripVideoExt(rawName)).trim();
        const slrM = slrCleaned.match(SLR_SOLE_TITLE_RE);
        const candidate = slrM ? slrM[1] : rawName;

        let norm = normalizeTitleForMatch(candidate);
        if (!norm) return null;
        // 针对两词如 "7sins 8k" 也允许剥离末尾明确分辨率词
        const toks = norm.split(' ').filter(Boolean);
        if (toks.length === 2 && /^(?:8k|6k|5k|4k|2k|2160p|4096p|2048p|1080p|720p)$/.test(toks[1]) && toks[0].length >= 4) {
            norm = toks[0];
        }
        // 已足够长、会直接进入主片名表的无需重复建上下文对
        if (isQualifyingNasTitle(norm)) return null;
        if (GENERIC_FOLDER_STOPWORDS.has(norm) || BOILERPLATE_SEGMENT_RE.test(norm)) return null;
        if (SHORT_GENERIC_ITEM_RE.test(norm)) return null;

        const compact = toCompactTitle(norm);
        const hasCjk = CJK_CHAR_RE.test(compact);
        if (hasCjk) {
            return compact.length >= 2 ? norm : null;
        }
        return compact.length >= 4 ? norm : null;
    }

    function pickContextAnchor(itemNorm, itemCompact) {
        if (CJK_CHAR_RE.test(itemCompact)) {
            return 'c:' + itemCompact.slice(0, 2);
        }
        const words = itemNorm.split(' ').filter(Boolean).sort((a, b) => b.length - a.length);
        return 'w:' + (words[0] || itemCompact);
    }

    function rebuildNasLookup() {
        nasCodeMap = new Map();
        nasSeriesIdSets = new Map();
        nasRanges = [];
        nasExactFolderMap = new Map();
        nasTitleCompactMap = new Map();
        nasTitleEntries = [];
        nasTitleBuckets = new Map();
        nasContextPairs = [];
        nasContextBuckets = new Map();
        nasResultCache = new Map();

        const seenCompacts = new Set();
        const seenRanges = new Set();
        const seenContextPairs = new Set();

        const recordContextPair = (itemNorm, parentKeys, sample) => {
            if (!itemNorm || !Array.isArray(parentKeys) || parentKeys.length === 0) return;
            const itemCompact = toCompactTitle(itemNorm);
            if (!itemCompact) return;
            const dedupeKey = itemCompact + '\0' + parentKeys.join('|');
            if (seenContextPairs.has(dedupeKey)) return;
            seenContextPairs.add(dedupeKey);

            const idx = nasContextPairs.length;
            nasContextPairs.push({
                itemNorm,
                itemCompact,
                isAscii: !CJK_CHAR_RE.test(itemCompact),
                parentKeys,
                sample,
            });
            const anchor = pickContextAnchor(itemNorm, itemCompact);
            if (!nasContextBuckets.has(anchor)) nasContextBuckets.set(anchor, []);
            nasContextBuckets.get(anchor).push(idx);
        };

        const recordCode = (code, sample) => {
            if (!code) return;
            const prefix = code.split('-')[0];
            if (CODE_PREFIX_BLACKLIST.has(prefix)) return;
            // 自动清洗旧缓存里把画质后缀误当成番号的残留（如 DUE-2900 / SPECIAL-4000 / BARGAIN-4096）
            const singleM = code.match(/^([A-Z0-9]+)-(\d+)$/);
            if (singleM && singleM[1] !== 'RANGE' && singleM[1] !== 'DATE' && singleM[1] !== 'VRDATE') {
                if (
                    RESOLUTION_NUMBERS.has(singleM[2]) &&
                    sample &&
                    new RegExp(singleM[2] + '[pk](?:$|[^a-z0-9])', 'i').test(sample)
                ) {
                    return;
                }
            }
            if (!nasCodeMap.has(code)) {
                nasCodeMap.set(code, sample);
            }
            // 将 "<SERIES>-<NUM>" 收录到系列编号集合，用于区间合集覆盖率判定（如 JVR 100000..100175）
            if (singleM && singleM[1] !== 'RANGE' && singleM[1] !== 'DATE' && singleM[1] !== 'VRDATE') {
                const ser = singleM[1];
                const num = parseInt(singleM[2], 10);
                if (!Number.isNaN(num)) {
                    if (!nasSeriesIdSets.has(ser)) nasSeriesIdSets.set(ser, new Set());
                    nasSeriesIdSets.get(ser).add(num);
                }
            }
            // 将 RANGE-<start>-<end> 同步收录到区间列表
            const rangeM = code.match(/^RANGE-(\d+)-(\d+)$/);
            if (rangeM) {
                const ser = detectSeriesPrefix(sample);
                recordRange(ser, parseInt(rangeM[1], 10), parseInt(rangeM[2], 10), sample);
            }
        };

        const recordRange = (series, start, end, sample) => {
            if (!(end > start)) return;
            const key = `${series || ''}:${start}-${end}`;
            if (seenRanges.has(key)) return;
            seenRanges.add(key);
            nasRanges.push({ series: series || '', start, end, sample });
        };

        const addTitleEntry = (norm, sample) => {
            const compact = toCompactTitle(norm);
            if (!compact || seenCompacts.has(compact)) return;
            seenCompacts.add(compact);

            nasTitleCompactMap.set(compact, sample);

            const idx = nasTitleEntries.length;
            nasTitleEntries.push({ norm, compact, sample });

            for (const key of getIndexGramKeys(compact)) {
                if (!nasTitleBuckets.has(key)) nasTitleBuckets.set(key, []);
                nasTitleBuckets.get(key).push(idx);
            }
        };

        for (const src of nasSources) {
            if (Array.isArray(src.codes)) {
                for (const pair of src.codes) {
                    recordCode(pair[0], pair[1] || pair[0]);
                }
            }
            if (Array.isArray(src.ranges)) {
                for (const r of src.ranges) {
                    recordRange(r[0], Number(r[1]), Number(r[2]), r[3] || `${r[1]}-${r[2]}`);
                }
            }
            if (Array.isArray(src.contextPairs)) {
                for (const cp of src.contextPairs) {
                    recordContextPair(cp[0], cp[1], cp[2] || cp[0]);
                }
            }
            if (Array.isArray(src.exactFolders)) {
                for (const pair of src.exactFolders) {
                    const sample = pair[1] || pair[0];
                    if (sample) {
                        for (const code of extractCodes(sample)) {
                            recordCode(code, sample);
                        }
                    }
                    const norm = sample ? normalizeTitleForMatch(sample) : pair[0];
                    if (!norm || GENERIC_FOLDER_STOPWORDS.has(norm)) continue;
                    const compact = toCompactTitle(norm);
                    if (compact && compact.length >= 4 && !nasExactFolderMap.has(compact)) {
                        nasExactFolderMap.set(compact, sample);
                    }
                    // 若目录名带整理/合集/女优名等复合结构（如 "水川堇（水川スミレ）Sumire.Mizukawa高质量VR整理"），
                    // 提取其中的核心人名/厂牌键加入“仅精确整标题匹配表”，用于匹配如 "Sumire Mizukawa VR" 这类合集标题
                    if (sample && !VIDEO_EXT_RE.test(sample)) {
                        for (const key of extractParentContextKeys(sample)) {
                            const isCjk = CJK_CHAR_RE.test(key);
                            if ((isCjk ? key.length >= 3 : key.length >= 5) && !nasExactFolderMap.has(key)) {
                                nasExactFolderMap.set(key, sample);
                            }
                        }
                    }
                }
            }
            if (Array.isArray(src.titles)) {
                for (const pair of src.titles) {
                    const sample = pair[1] || pair[0];
                    if (sample) {
                        for (const code of extractCodes(sample)) {
                            recordCode(code, sample);
                        }
                    }
                    const norm = sample ? normalizeTitleForMatch(sample) : pair[0];
                    if (isQualifyingNasTitle(norm)) {
                        addTitleEntry(norm, sample);
                    }
                    if (sample) {
                        const slrSoleTitle = extractSlrSoleSceneTitle(sample);
                        if (slrSoleTitle) {
                            addTitleEntry(slrSoleTitle, sample);
                        }
                        for (const coreNorm of extractNasCoreTitleVariants(sample)) {
                            addTitleEntry(coreNorm, sample);
                        }
                        const epPair = extractFileEpisodeContextPair(sample);
                        if (epPair) {
                            recordContextPair(epPair.itemNorm, epPair.parentKeys, sample);
                        }
                    }
                }
            }
        }
    }

    async function loadNasIndex() {
        let loaded = null;
        try {
            const raw = gmGet(NAS_INDEX_STORAGE_KEY, null);
            if (raw) {
                const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
                if (Array.isArray(parsed)) loaded = parsed;
            }
        } catch (_) {
            loaded = null;
        }

        if (!loaded) {
            const rec = await idbGet('index', 'sources');
            if (rec && Array.isArray(rec.data)) {
                loaded = rec.data;
            }
        }

        nasSources = Array.isArray(loaded) ? loaded : [];
        rebuildNasLookup();
    }

    async function saveNasIndex() {
        const serialized = JSON.stringify(nasSources);
        await idbPut('index', { key: 'sources', data: nasSources });
        if (serialized.length <= NAS_MAX_GM_CHARS) {
            gmSet(NAS_INDEX_STORAGE_KEY, serialized);
        } else {
            // 索引过大时清空 GM 镜像，避免超过扩展存储上限，由 IndexedDB 承载
            gmSet(NAS_INDEX_STORAGE_KEY, '');
        }
    }

    /**
     * 将扫描到的一批 { name, allowTitleMatch, isFolder, inheritedSeries, parentName } 条目构造成去重后的索引源
     */
    function buildNasSourceFromEntries(id, sourceName, type, items) {
        const codeMap = new Map();
        const titleMap = new Map();
        const exactFolderMap = new Map();
        const rangeMap = new Map();
        const contextPairMap = new Map();

        for (const item of items) {
            const rawName = String(item.name || '').trim();
            if (!rawName) continue;
            const inheritedSeries = item.inheritedSeries || '';

            const codes = extractCodes(rawName, inheritedSeries);
            for (const c of codes) {
                if (!codeMap.has(c)) codeMap.set(c, rawName);
            }

            for (const r of extractNumericRanges(rawName, inheritedSeries)) {
                const key = `${r.series}:${r.start}-${r.end}`;
                if (!rangeMap.has(key)) {
                    rangeMap.set(key, [r.series, r.start, r.end, rawName]);
                }
            }

            // 所有非通用停用词的文件夹名都收录到“精确同名索引”（不参与子串匹配，绝不误杀女优目录）
            if (item.isFolder) {
                const normFolder = normalizeTitleForMatch(rawName);
                if (normFolder && !GENERIC_FOLDER_STOPWORDS.has(normFolder)) {
                    const compactFolder = toCompactTitle(normFolder);
                    if (compactFolder.length >= 4 && !exactFolderMap.has(compactFolder)) {
                        exactFolderMap.set(compactFolder, rawName);
                    }
                }
            }

            // 视频文件或单作品/合集文件夹建立智能片名子串索引
            if (item.allowTitleMatch) {
                const norm = normalizeTitleForMatch(rawName);
                if (isQualifyingNasTitle(norm) && !titleMap.has(norm)) {
                    titleMap.set(norm, rawName);
                }
            }

            // 短名称子文件夹/视频（如 "水川堇 Sumire.Mizukawa / 7 Sins 8K"）：结合父目录女优/系列上下文建立联合查重对
            if (item.parentName) {
                const shortItemNorm = extractShortContextItemNorm(rawName);
                if (shortItemNorm) {
                    const parentKeys = extractParentContextKeys(item.parentName);
                    if (parentKeys.length > 0) {
                        const pairKey = toCompactTitle(shortItemNorm) + '\0' + parentKeys.join('|');
                        if (!contextPairMap.has(pairKey)) {
                            contextPairMap.set(pairKey, [
                                shortItemNorm,
                                parentKeys,
                                `${item.parentName} / ${rawName}`,
                            ]);
                        }
                    }
                }
            }
        }

        return {
            id,
            name: sourceName,
            type,
            scannedAt: Date.now(),
            rawCount: items.length,
            codes: Array.from(codeMap.entries()),
            titles: Array.from(titleMap.entries()),
            exactFolders: Array.from(exactFolderMap.entries()),
            ranges: Array.from(rangeMap.values()),
            contextPairs: Array.from(contextPairMap.values()),
        };
    }

    function upsertNasSource(source) {
        const idx = nasSources.findIndex(s => s.id === source.id);
        if (idx >= 0) {
            nasSources[idx] = source;
        } else {
            nasSources.push(source);
        }
        rebuildNasLookup();
    }

    async function removeNasSource(id) {
        nasSources = nasSources.filter(s => s.id !== id);
        await idbDelete('handles', id);
        rebuildNasLookup();
        await saveNasIndex();
        renderNasSourcesList();
        refreshMenu();
        scanAndFilter();
    }

    /**
     * 判断一个文件夹是否应作为“作品/合集文件夹名”建立智能子串片名索引：
     * - 名称本身明确带合集标识（pack / collection / 合集 / 全集等）：即使里面有子目录也建立片名索引
     * - 无子目录且 0~2 个视频：单作品文件夹（或空占位文件夹/BDMV文件夹）-> 索引
     * - 无子目录且 3 个及以上视频：若文件夹名像具体长片名（>=3 个英文词或 >=8 个中日韩字），也索引；
     *   避免把 2 个英文词的女优目录（如 "Whitney Malone"）当成子串片名误杀其新作品
     */
    function shouldIndexLeafFolderTitle(folderName, subDirCount, directVideoCount) {
        const norm = normalizeTitleForMatch(folderName);
        if (!isQualifyingNasTitle(norm)) return false;
        if (/(?:pack|collection|合集|精选|精選|全集|系列)/i.test(norm)) return true;
        if (subDirCount > 0) return false;
        if (directVideoCount <= 2) return true;
        if (/(?:part|vol)/i.test(norm)) return true;
        const cjkChars = (norm.match(/[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/g) || []).length;
        if (cjkChars >= 8) return true;
        const words = norm.split(' ').filter(Boolean);
        return words.length >= 3;
    }

    async function scanDirectoryHandle(dirHandle, onProgress) {
        const items = [];
        const MAX_DEPTH = 8;
        let scannedCount = 0;
        const rootSeries = detectSeriesPrefix(dirHandle.name || '');

        async function walk(handle, depth, inheritedSeries, parentDirName) {
            if (depth > MAX_DEPTH) return { subDirCount: 0, directVideoCount: 0 };
            const childDirs = [];
            const childVideos = [];

            for await (const entry of handle.values()) {
                const name = entry.name || '';
                const lower = name.toLowerCase();
                if (!name || name.startsWith('._') || SKIP_DIR_NAMES.has(lower)) continue;

                if (entry.kind === 'directory') {
                    childDirs.push(entry);
                } else if (entry.kind === 'file' && VIDEO_EXT_RE.test(name)) {
                    childVideos.push(name);
                }
            }

            for (const videoName of childVideos) {
                items.push({
                    name: videoName,
                    allowTitleMatch: true,
                    inheritedSeries,
                    parentName: depth > 0 ? parentDirName : '',
                });
                scannedCount++;
                if (onProgress && scannedCount % 80 === 0) onProgress(scannedCount);
            }

            for (const subDir of childDirs) {
                const nextSeries = detectSeriesPrefix(subDir.name) || inheritedSeries;
                const beforeIdx = items.length;
                const subStats = await walk(subDir, depth + 1, nextSeries, subDir.name);
                const isSingleReleaseFolder = shouldIndexLeafFolderTitle(
                    subDir.name,
                    subStats.subDirCount,
                    subStats.directVideoCount
                );
                items.push({
                    name: subDir.name,
                    isFolder: true,
                    allowTitleMatch: isSingleReleaseFolder,
                    inheritedSeries: nextSeries,
                    parentName: depth > 0 ? parentDirName : '',
                });
                scannedCount++;
                if (onProgress && (scannedCount % 80 === 0 || items.length - beforeIdx > 50)) {
                    onProgress(scannedCount);
                }
            }

            return { subDirCount: childDirs.length, directVideoCount: childVideos.length };
        }

        await walk(dirHandle, 0, rootSeries, dirHandle.name || '');
        return items;
    }

    function parseWebkitFileList(fileList) {
        const files = Array.from(fileList || []);
        if (files.length === 0) return { rootName: '已选文件夹', items: [] };

        const firstRel = files[0].webkitRelativePath || '';
        const rootName = firstRel.includes('/') ? firstRel.split('/')[0] : '已选文件夹';

        const dirInfo = new Map(); // dirPath -> { name, subDirs: Set, videos: number, inheritedSeries, parentName }
        const items = [];

        const ensureDir = (path, name, inheritedSeries, parentName) => {
            if (!dirInfo.has(path)) {
                dirInfo.set(path, { name, subDirs: new Set(), videos: 0, inheritedSeries, parentName });
            }
            return dirInfo.get(path);
        };

        for (const file of files) {
            const rel = file.webkitRelativePath || file.name || '';
            const parts = rel.split('/').filter(Boolean);
            if (parts.length === 0) continue;

            if (parts.some(p => p.startsWith('._') || SKIP_DIR_NAMES.has(p.toLowerCase()))) continue;

            let inheritedSeries = '';
            for (let i = 0; i < parts.length - 1; i++) {
                inheritedSeries = detectSeriesPrefix(parts[i]) || inheritedSeries;
            }

            const fileName = parts[parts.length - 1];
            const directParent = parts.length >= 3 ? parts[parts.length - 2] : '';
            const isVideo = VIDEO_EXT_RE.test(fileName);
            if (isVideo) {
                items.push({ name: fileName, allowTitleMatch: true, inheritedSeries, parentName: directParent });
            }

            let dirSeries = detectSeriesPrefix(parts[0]) || '';
            for (let i = 1; i < parts.length - 1; i++) {
                dirSeries = detectSeriesPrefix(parts[i]) || dirSeries;
                const dirPath = parts.slice(0, i + 1).join('/');
                const dirParent = i >= 2 ? parts[i - 1] : '';
                const info = ensureDir(dirPath, parts[i], dirSeries, dirParent);
                if (i + 1 < parts.length - 1) {
                    info.subDirs.add(parts[i + 1]);
                } else if (isVideo) {
                    info.videos++;
                }
            }
        }

        for (const info of dirInfo.values()) {
            const isSingleReleaseFolder = shouldIndexLeafFolderTitle(
                info.name,
                info.subDirs.size,
                info.videos
            );
            items.push({
                name: info.name,
                isFolder: true,
                allowTitleMatch: isSingleReleaseFolder,
                inheritedSeries: info.inheritedSeries,
                parentName: info.parentName,
            });
        }

        return { rootName, items };
    }

    async function handlePickNasFolder() {
        if (isNasScanning) return;
        const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
        const picker =
            typeof window.showDirectoryPicker === 'function'
                ? window.showDirectoryPicker.bind(window)
                : typeof pageWin.showDirectoryPicker === 'function'
                  ? pageWin.showDirectoryPicker.bind(pageWin)
                  : null;

        if (picker) {
            try {
                const dirHandle = await picker({ mode: 'read' });
                if (!dirHandle) return;
                isNasScanning = true;
                nasScanMessage = `正在扫描「${dirHandle.name}」...`;
                updateNasStatusUI();

                const items = await scanDirectoryHandle(dirHandle, cnt => {
                    nasScanMessage = `正在扫描「${dirHandle.name}」：已读取 ${cnt} 项...`;
                    updateNasStatusUI();
                });

                // 若之前添加过同名同类型目录则复用 id 覆盖更新
                const existing = nasSources.find(s => s.type === 'dir' && s.name === dirHandle.name);
                const id = existing ? existing.id : 'dir_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
                const source = buildNasSourceFromEntries(id, dirHandle.name, 'dir', items);

                await idbPut('handles', { id, name: dirHandle.name, handle: dirHandle });
                upsertNasSource(source);
                await saveNasIndex();

                isNasScanning = false;
                nasScanMessage = `已扫描「${dirHandle.name}」：提取 ${source.codes.length} 个番号、${source.titles.length} 个片名`;
                renderNasSourcesList();
                refreshMenu();
                scanAndFilter();
                return;
            } catch (err) {
                isNasScanning = false;
                if (err && err.name === 'AbortError') {
                    nasScanMessage = '';
                    updateNasStatusUI();
                    return;
                }
                // 例如用户直接选了磁盘根目录 Z:\ 触发 SecurityError 时，自动尝试切换兼容选择器并给出明确提示
                console.warn('[M-Team 筛选器] showDirectoryPicker 不可用或受限，切换兼容选择器:', err);
                nasScanMessage = '浏览器限制直接读取磁盘根目录，请选择子文件夹（如 Z:\\VR）或使用「导入清单」';
                updateNasStatusUI();
            }
        }

        triggerWebkitDirPicker();
    }

    function triggerWebkitDirPicker() {
        if (!uiRefs || !uiRefs.webkitDirInput) return;
        uiRefs.webkitDirInput.value = '';
        uiRefs.webkitDirInput.click();
    }

    async function handleRescanSource(sourceId) {
        if (isNasScanning) return;
        const rec = await idbGet('handles', sourceId);
        if (!rec || !rec.handle) {
            nasScanMessage = '该来源未保存目录句柄（兼容模式或导入清单），请重新添加/导入。';
            updateNasStatusUI();
            return;
        }
        try {
            const handle = rec.handle;
            let perm = typeof handle.queryPermission === 'function'
                ? await handle.queryPermission({ mode: 'read' })
                : 'granted';
            if (perm !== 'granted' && typeof handle.requestPermission === 'function') {
                perm = await handle.requestPermission({ mode: 'read' });
            }
            if (perm !== 'granted') {
                nasScanMessage = `未获得「${handle.name}」读取权限，已取消刷新。`;
                updateNasStatusUI();
                return;
            }

            isNasScanning = true;
            nasScanMessage = `正在刷新「${handle.name}」...`;
            updateNasStatusUI();

            const items = await scanDirectoryHandle(handle, cnt => {
                nasScanMessage = `正在刷新「${handle.name}」：已读取 ${cnt} 项...`;
                updateNasStatusUI();
            });
            const source = buildNasSourceFromEntries(sourceId, handle.name, 'dir', items);
            upsertNasSource(source);
            await saveNasIndex();

            isNasScanning = false;
            nasScanMessage = `已刷新「${handle.name}」：${source.codes.length} 番号 / ${source.titles.length} 片名`;
            renderNasSourcesList();
            refreshMenu();
            scanAndFilter();
        } catch (err) {
            isNasScanning = false;
            console.warn('[M-Team 筛选器] 重新扫描失败:', err);
            nasScanMessage = `刷新失败：${err && err.message ? err.message : '请重新添加文件夹'}`;
            updateNasStatusUI();
        }
    }

    async function handleRescanAllDirs() {
        if (isNasScanning) return;
        const handles = await idbGetAll('handles');
        const dirSources = nasSources.filter(s => s.type === 'dir');
        if (dirSources.length === 0 || handles.length === 0) {
            nasScanMessage = '暂无可一键刷新的目录（请先点击「添加文件夹」）。';
            updateNasStatusUI();
            return;
        }
        for (const src of dirSources) {
            await handleRescanSource(src.id);
        }
    }

    async function handleImportLines(rawText, labelName) {
        const lines = String(rawText || '')
            .split(/\r?\n/)
            .map(s => s.trim())
            .filter(Boolean);
        if (lines.length === 0) {
            nasScanMessage = '清单为空，未导入。';
            updateNasStatusUI();
            return;
        }
        const items = lines.map(line => {
            // 兼容完整路径（如 Z:\VR\JVRPorn.Pack-SiteRip\100105.mp4）
            const parts = line.split(/[\\/]+/).filter(Boolean);
            let inheritedSeries = '';
            for (let i = 0; i < parts.length - 1; i++) {
                inheritedSeries = detectSeriesPrefix(parts[i]) || inheritedSeries;
            }
            const leaf = parts[parts.length - 1] || line;
            const parentName = parts.length >= 2 ? parts[parts.length - 2] : '';
            return { name: leaf, allowTitleMatch: true, inheritedSeries, parentName };
        });
        const name = labelName || '手动导入清单';
        const existing = nasSources.find(s => s.type === 'import' && s.name === name);
        const id = existing ? existing.id : 'imp_' + Date.now();
        const source = buildNasSourceFromEntries(id, name, 'import', items);
        upsertNasSource(source);
        await saveNasIndex();

        nasScanMessage = `已导入「${name}」：${source.codes.length} 番号 / ${source.titles.length} 片名`;
        renderNasSourcesList();
        refreshMenu();
        scanAndFilter();
    }

    function isNasFilterActive() {
        return (
            config.nasEnabled &&
            (nasCodeMap.size > 0 ||
                nasRanges.length > 0 ||
                (config.nasMatchMode === 'smart' &&
                    (nasTitleEntries.length > 0 ||
                        nasExactFolderMap.size > 0 ||
                        nasContextPairs.length > 0)))
        );
    }

    /**
     * 检查“父目录 + 短子名”联合查重（如父目录 "水川堇 Sumire.Mizukawa" + 子目录 "7 Sins 8K" 命中 "7 SINS Collection - SUMIRE MIZUKAWA"）
     */
    function checkNasContextPairs(titleText, codeSearchText) {
        if (nasContextPairs.length === 0 || !titleText) return null;
        const normTitle = normalizeTitleForMatch(titleText);
        if (!normTitle) return null;
        const compactTitle = toCompactTitle(normTitle);
        const paddedTitle = ' ' + normTitle + ' ';

        const anchors = new Set();
        for (const w of normTitle.split(' ')) {
            if (w) anchors.add('w:' + w);
        }
        if (CJK_CHAR_RE.test(compactTitle)) {
            for (let i = 0; i <= compactTitle.length - 2; i++) {
                anchors.add('c:' + compactTitle.slice(i, i + 2));
            }
        }

        let compactFull = null;
        const checked = new Set();

        for (const anchor of anchors) {
            const bucket = nasContextBuckets.get(anchor);
            if (!bucket) continue;
            for (const idx of bucket) {
                if (checked.has(idx)) continue;
                checked.add(idx);
                const pair = nasContextPairs[idx];

                const itemHit = pair.isAscii
                    ? paddedTitle.includes(' ' + pair.itemNorm + ' ') ||
                      (pair.itemCompact.length >= 6 && compactTitle.includes(pair.itemCompact))
                    : compactTitle.includes(pair.itemCompact);
                if (!itemHit) continue;

                if (compactFull === null) {
                    compactFull = toCompactTitle(normalizeTitleForMatch(codeSearchText || titleText));
                }
                if (pair.parentKeys.some(pk => compactFull.includes(pk))) {
                    return `本地NAS已有（${pair.sample}）`;
                }
            }
        }
        return null;
    }

    /**
     * 检查种子合集区间（如 JVRPorn [100100-100175] 60部）是否已被 NAS 中的更大区间或单个视频集合涵盖
     */
    function checkNasRangeCoverage(codeSearchText) {
        const torrentRanges = extractNumericRanges(codeSearchText);
        if (torrentRanges.length === 0) return null;

        // 提取标题/副标题里声明的部数（如 "60部無碼"），用于应对编号中间存在跳号的情况
        const countMatch = toNfkc(codeSearchText).match(/(?:^|[^\d])(\d{1,4})\s*(?:部|集|篇|videos?|scenes?)/i);
        const declaredCount = countMatch ? parseInt(countMatch[1], 10) : null;

        for (const tr of torrentRanges) {
            const span = tr.end - tr.start + 1;

            // A. 检查是否被 NAS 已有区间（或合并后的连续区间）完全覆盖（如 NAS 有 100000-100175 涵盖 100100-100175）
            const matchingRanges = nasRanges
                .filter(nr => !tr.series || !nr.series || nr.series === tr.series)
                .sort((a, b) => a.start - b.start);

            let curStart = null;
            let curEnd = null;
            let curSample = '';
            for (const nr of matchingRanges) {
                if (curStart === null) {
                    curStart = nr.start;
                    curEnd = nr.end;
                    curSample = nr.sample;
                } else if (nr.start <= curEnd + 1) {
                    if (nr.end > curEnd) curEnd = nr.end;
                } else {
                    if (curStart <= tr.start && curEnd >= tr.end) {
                        return `本地NAS区间已涵盖 ${tr.start}-${tr.end}（${curSample}）`;
                    }
                    curStart = nr.start;
                    curEnd = nr.end;
                    curSample = nr.sample;
                }
            }
            if (curStart !== null && curStart <= tr.start && curEnd >= tr.end) {
                return `本地NAS区间已涵盖 ${tr.start}-${tr.end}（${curSample}）`;
            }

            // B. 检查 NAS 里该系列的单个文件/文件夹编号是否已覆盖该合集区间
            if (tr.series && nasSeriesIdSets.has(tr.series)) {
                const idSet = nasSeriesIdSets.get(tr.series);
                let hitCount = 0;
                let minHit = Infinity;
                let maxHit = -Infinity;
                for (const id of idSet) {
                    if (id >= tr.start && id <= tr.end) {
                        hitCount++;
                        if (id < minHit) minHit = id;
                        if (id > maxHit) maxHit = id;
                    }
                }
                if (hitCount > 0) {
                    const ratio = hitCount / span;
                    const coveredByDeclared =
                        declaredCount &&
                        declaredCount >= 5 &&
                        declaredCount <= span &&
                        hitCount >= Math.ceil(declaredCount * 0.75);
                    const coveredSmallPack = span < 10 && hitCount >= Math.max(2, Math.ceil(span * 0.8));
                    const coveredLargePack =
                        span >= 10 &&
                        (ratio >= 0.55 ||
                            (hitCount >= 10 &&
                                ratio >= 0.45 &&
                                minHit <= tr.start + 5 &&
                                maxHit >= tr.end - 5));

                    if (coveredByDeclared || coveredSmallPack || coveredLargePack) {
                        return `本地NAS已涵盖 ${tr.series} ${tr.start}-${tr.end}（已有 ${hitCount} 部）`;
                    }
                }
            }
        }
        return null;
    }

    const TRAILING_PROMO_RE = /(?:\s+(?:free|2x\s*free|2x\s*50%|2x|50%|30%|hot|new))+$/i;

    function getCleanLinkText(anchor) {
        if (!anchor) return '';
        // 若 <a> 内嵌套了促销标签（如 50% / Free），提取纯标题文本时予以排除
        if (anchor.querySelector && anchor.querySelector('.ant-tag, .ant-badge')) {
            const strong = anchor.querySelector('strong, b');
            if (strong && !strong.querySelector('.ant-tag, .ant-badge')) {
                return (strong.textContent || '').replace(/\s+/g, ' ').trim();
            }
        }
        return (anchor.textContent || '').replace(/\s+/g, ' ').trim().replace(TRAILING_PROMO_RE, '').trim();
    }

    function extractTorrentTitle(container) {
        const links = container.querySelectorAll('a[href*="/detail/"]');
        let best = '';
        for (const a of links) {
            const t = getCleanLinkText(a);
            if (t.length > best.length) best = t;
        }
        if (best) return best;

        const heading = container.querySelector('strong, h1, h2, h3, h4, b');
        if (heading) return (heading.textContent || '').replace(/\s+/g, ' ').trim();
        return '';
    }

    function extractTorrentCodeSearchText(container, titleText) {
        if (container.tagName === 'TR') {
            const cells = Array.from(container.children).filter(el => el.tagName === 'TD');
            const titleCell = cells.find(td => td.querySelector('a[href*="/detail/"]'));
            if (titleCell) {
                return (titleCell.textContent || '').replace(/\s+/g, ' ').trim();
            }
        }
        return titleText;
    }

    function extractTorrentSubtitle(container) {
        const subEl = container.querySelector('span[class*="mt-text-secondary"]');
        if (subEl) return (subEl.textContent || '').replace(/\s+/g, ' ').trim();
        return '';
    }

    function checkNasDuplicate(container) {
        if (!isNasFilterActive()) return null;

        const titleText = extractTorrentTitle(container);
        const subtitleText = extractTorrentSubtitle(container);
        const codeSearchText = extractTorrentCodeSearchText(container, titleText);
        if (!titleText && !codeSearchText) return null;

        const cacheKey = config.nasMatchMode + '\0' + titleText + '\0' + subtitleText + '\0' + codeSearchText;
        if (nasResultCache.has(cacheKey)) {
            return nasResultCache.get(cacheKey);
        }

        let result = null;

        // 1. 番号 / 厂牌+日期精准查重（O(1)）+ 同系列区间涵盖查重
        if (codeSearchText) {
            if (nasCodeMap.size > 0 || nasRanges.length > 0) {
                const codes = extractCodes(codeSearchText);
                for (const code of codes) {
                    if (nasCodeMap.has(code)) {
                        const sample = nasCodeMap.get(code);
                        result = `本地NAS已有 ${code}（${sample}）`;
                        break;
                    }
                    // 若是单部编号（如 JVR-100203），检查是否已被 NAS 同系列合集区间（如 JVR 100200-100205）包含
                    const singleM = code.match(/^([A-Z0-9]+)-(\d+)$/);
                    if (
                        singleM &&
                        singleM[1] !== 'RANGE' &&
                        singleM[1] !== 'DATE' &&
                        singleM[1] !== 'VRDATE' &&
                        nasRanges.length > 0
                    ) {
                        const ser = singleM[1];
                        const num = parseInt(singleM[2], 10);
                        const cover = nasRanges.find(nr => nr.series === ser && num >= nr.start && num <= nr.end);
                        if (cover) {
                            result = `本地NAS合集区间已有 ${code}（${cover.sample}）`;
                            break;
                        }
                    }
                }
            }
            if (!result) {
                result = checkNasRangeCoverage(codeSearchText);
            }
        }

        // 2. 文件夹精确同名查重（覆盖所有含子目录的文件夹，绝不产生子串误杀）
        if (!result && config.nasMatchMode === 'smart' && nasExactFolderMap.size > 0 && titleText) {
            const normExact = normalizeTitleForMatch(titleText);
            const exactCompact = toCompactTitle(normExact);
            if (exactCompact && nasExactFolderMap.has(exactCompact)) {
                result = `本地NAS已有文件夹（${nasExactFolderMap.get(exactCompact)}）`;
            } else if (normExact && TRAILING_PACK_WORD_RE.test(normExact)) {
                const withoutPack = normExact.replace(TRAILING_PACK_WORD_RE, '').trim();
                const withoutPackCompact = toCompactTitle(withoutPack);
                const minLen = CJK_CHAR_RE.test(withoutPackCompact) ? 3 : 5;
                if (
                    withoutPack &&
                    !GENERIC_FOLDER_STOPWORDS.has(withoutPack) &&
                    withoutPackCompact.length >= minLen &&
                    nasExactFolderMap.has(withoutPackCompact)
                ) {
                    result = `本地NAS已有合集文件夹（${nasExactFolderMap.get(withoutPackCompact)}）`;
                }
            }
        }

        // 3. 非番号片名/叶文件夹智能查重（去空格归一化 + 安全核心片名双向匹配）
        if (!result && config.nasMatchMode === 'smart' && nasTitleEntries.length > 0 && titleText) {
            const queryNorms = [];
            const fullNorm = normalizeTitleForMatch(titleText);
            if (fullNorm) queryNorms.push({ norm: fullNorm, qualifies: isQualifyingNasTitle(fullNorm) });
            for (const qNorm of extractTorrentQueryVariants(titleText)) {
                if (qNorm !== fullNorm) {
                    queryNorms.push({ norm: qNorm, qualifies: true });
                }
            }

            queryLoop: for (const q of queryNorms) {
                const compactTorrent = toCompactTitle(q.norm);
                if (!compactTorrent) continue;

                if (nasTitleCompactMap.has(compactTorrent)) {
                    result = `本地NAS已有（${nasTitleCompactMap.get(compactTorrent)}）`;
                    break;
                }

                const qKeys = getQueryGramKeys(compactTorrent);
                const checked = new Set();

                for (const key of qKeys) {
                    const bucket = nasTitleBuckets.get(key);
                    if (!bucket) continue;
                    for (const idx of bucket) {
                        if (checked.has(idx)) continue;
                        checked.add(idx);
                        const entry = nasTitleEntries[idx];

                        if (
                            compactContainsSafe(compactTorrent, entry.compact) ||
                            (q.qualifies && compactContainsSafe(entry.compact, compactTorrent))
                        ) {
                            result = `本地NAS已有（${entry.sample}）`;
                            break queryLoop;
                        }
                    }
                }
            }
        }

        // 4. 副标题长片名查重（针对标题只写厂牌+女优、真正片名写在副标题里的种子，要求 NAS 片名 >= 18 字符防止误杀）
        if (!result && config.nasMatchMode === 'smart' && nasTitleEntries.length > 0 && subtitleText) {
            const subCompact = toCompactTitle(normalizeTitleForMatch(subtitleText));
            if (subCompact.length >= 18) {
                const qKeys = getQueryGramKeys(subCompact);
                const checked = new Set();
                subLoop: for (const key of qKeys) {
                    const bucket = nasTitleBuckets.get(key);
                    if (!bucket) continue;
                    for (const idx of bucket) {
                        if (checked.has(idx)) continue;
                        checked.add(idx);
                        const entry = nasTitleEntries[idx];
                        if (entry.compact.length >= 18 && compactContainsSafe(subCompact, entry.compact)) {
                            result = `本地NAS已有（${entry.sample}）`;
                            break subLoop;
                        }
                    }
                }
            }
        }

        // 5. 父目录/上下文 + 短子名联合查重（如 "水川堇 Sumire.Mizukawa / 7 Sins 8K"、"Dezyred_..._Chief of Hype"）
        if (!result && config.nasMatchMode === 'smart') {
            result = checkNasContextPairs(titleText, codeSearchText);
        }

        nasResultCache.set(cacheKey, result);
        return result;
    }

    // ==================== 已完成 .torrent 种子目录解析、索引与查重 ====================

    const TORRENT_COMMENT_URL_ID_RE = /(?:\/detail\/|[?&]id=)(\d{4,10})(?:[^\d]|$)/i;

    function parseMTeamDetailIdFromComment(comment) {
        const trimmed = String(comment || '').trim();
        if (!trimmed) return '';
        if (/^\d{4,10}$/.test(trimmed)) return trimmed;
        const m = trimmed.match(TORRENT_COMMENT_URL_ID_RE);
        return m ? m[1] : '';
    }

    /**
     * 仅解析 .torrent 文件头部（前 8KB）的顶层 Bencode 字典 comment 字段，
     * 零依赖、不读取庞大的 pieces 校验数据，极速提取 M-Team 内嵌种子 ID
     */
    function extractTorrentDetailIdFromBuffer(arrayBuffer) {
        if (!arrayBuffer || arrayBuffer.byteLength < 8) return '';
        const bytes = new Uint8Array(arrayBuffer);
        const len = bytes.length;
        if (bytes[0] !== 100) return ''; // Bencode 根节点必须为 'd' (dict)

        const decoder = typeof TextDecoder === 'function' ? new TextDecoder('utf-8') : null;
        const decodeUtf8 = (start, end) => {
            const slice = bytes.subarray(start, end);
            if (decoder) return decoder.decode(slice);
            let out = '';
            for (let i = 0; i < slice.length; i++) out += String.fromCharCode(slice[i]);
            return out;
        };

        const readByteString = pos => {
            if (pos >= len || bytes[pos] < 48 || bytes[pos] > 57) return null;
            let n = 0;
            let i = pos;
            while (i < len && bytes[i] >= 48 && bytes[i] <= 57) {
                n = n * 10 + (bytes[i] - 48);
                if (n > 10_000_000) return null;
                i++;
            }
            if (i >= len || bytes[i] !== 58) return null; // ':'
            const start = i + 1;
            const end = start + n;
            if (end > len) return null;
            return { start, end, next: end };
        };

        const skipValue = (pos, depth) => {
            if (pos >= len || depth > 8) return -1;
            const b = bytes[pos];
            if (b === 105) { // 'i'... 'e'
                let i = pos + 1;
                while (i < len && bytes[i] !== 101) i++;
                return i < len ? i + 1 : -1;
            }
            if (b === 108) { // 'l'... 'e'
                let i = pos + 1;
                while (i < len && bytes[i] !== 101) {
                    i = skipValue(i, depth + 1);
                    if (i < 0) return -1;
                }
                return i < len ? i + 1 : -1;
            }
            if (b === 100) { // 'd'... 'e'
                let i = pos + 1;
                while (i < len && bytes[i] !== 101) {
                    const k = readByteString(i);
                    if (!k) return -1;
                    i = skipValue(k.next, depth + 1);
                    if (i < 0) return -1;
                }
                return i < len ? i + 1 : -1;
            }
            if (b >= 48 && b <= 57) {
                const s = readByteString(pos);
                return s ? s.next : -1;
            }
            return -1;
        };

        let idx = 1;
        while (idx < len && bytes[idx] !== 101) {
            const keyTok = readByteString(idx);
            if (!keyTok) break;
            const key = decodeUtf8(keyTok.start, keyTok.end);
            if (key === 'comment') {
                const valTok = readByteString(keyTok.next);
                if (valTok) {
                    return parseMTeamDetailIdFromComment(decodeUtf8(valTok.start, valTok.end));
                }
                break;
            }
            // Bencode 字典键按字典序排列，comment 必定位于 info 之前；遇到 info 即可提前结束
            if (key === 'info') break;
            const nextIdx = skipValue(keyTok.next, 0);
            if (nextIdx < 0) break;
            idx = nextIdx;
        }
        return '';
    }

    async function readTorrentFileDetailId(fileLike) {
        if (!fileLike) return '';
        try {
            if (typeof fileLike.slice === 'function') {
                const headBlob = fileLike.slice(0, TORRENT_HEADER_READ_BYTES);
                if (headBlob && typeof headBlob.arrayBuffer === 'function') {
                    const buf = await headBlob.arrayBuffer();
                    return extractTorrentDetailIdFromBuffer(buf);
                }
            }
            if (typeof fileLike.arrayBuffer === 'function') {
                const buf = await fileLike.arrayBuffer();
                return extractTorrentDetailIdFromBuffer(buf);
            }
        } catch (_) {
            // 读文件头失败时优雅降级为仅按种子文件名匹配
        }
        return '';
    }

    function rebuildTorrentLookup() {
        torrentIdMap = new Map();
        torrentExactNameMap = new Map();
        torrentCodeMap = new Map();
        torrentSeriesIdSets = new Map();
        torrentRanges = [];
        torrentTitleCompactMap = new Map();
        torrentTitleEntries = [];
        torrentTitleBuckets = new Map();
        torrentContextPairs = [];
        torrentContextBuckets = new Map();
        torrentResultCache = new Map();

        const seenCompacts = new Set();
        const seenRanges = new Set();
        const seenContextPairs = new Set();

        const recordContextPair = (itemNorm, parentKeys, sample) => {
            if (!itemNorm || !Array.isArray(parentKeys) || parentKeys.length === 0) return;
            const itemCompact = toCompactTitle(itemNorm);
            if (!itemCompact) return;
            const dedupeKey = itemCompact + '\0' + parentKeys.join('|');
            if (seenContextPairs.has(dedupeKey)) return;
            seenContextPairs.add(dedupeKey);

            const idx = torrentContextPairs.length;
            torrentContextPairs.push({
                itemNorm,
                itemCompact,
                isAscii: !CJK_CHAR_RE.test(itemCompact),
                parentKeys,
                sample,
            });
            const anchor = pickContextAnchor(itemNorm, itemCompact);
            if (!torrentContextBuckets.has(anchor)) torrentContextBuckets.set(anchor, []);
            torrentContextBuckets.get(anchor).push(idx);
        };

        const recordRange = (series, start, end, sample) => {
            if (!(end > start)) return;
            const key = `${series || ''}:${start}-${end}`;
            if (seenRanges.has(key)) return;
            seenRanges.add(key);
            torrentRanges.push({ series: series || '', start, end, sample });
        };

        const recordCode = (code, sample) => {
            if (!code) return;
            const prefix = code.split('-')[0];
            if (CODE_PREFIX_BLACKLIST.has(prefix)) return;
            const singleM = code.match(/^([A-Z0-9]+)-(\d+)$/);
            if (singleM && singleM[1] !== 'RANGE' && singleM[1] !== 'DATE' && singleM[1] !== 'VRDATE') {
                if (
                    RESOLUTION_NUMBERS.has(singleM[2]) &&
                    sample &&
                    new RegExp(singleM[2] + '(?:[pk]|_60|_30|_180)(?:$|[^a-z0-9])', 'i').test(sample)
                ) {
                    return;
                }
            }
            if (!torrentCodeMap.has(code)) {
                torrentCodeMap.set(code, sample);
            }
            if (singleM && singleM[1] !== 'RANGE' && singleM[1] !== 'DATE' && singleM[1] !== 'VRDATE') {
                const ser = singleM[1];
                const num = parseInt(singleM[2], 10);
                if (!Number.isNaN(num)) {
                    if (!torrentSeriesIdSets.has(ser)) torrentSeriesIdSets.set(ser, new Set());
                    torrentSeriesIdSets.get(ser).add(num);
                }
            }
            const rangeM = code.match(/^RANGE-(\d+)-(\d+)$/);
            if (rangeM) {
                const ser = detectSeriesPrefix(sample);
                recordRange(ser, parseInt(rangeM[1], 10), parseInt(rangeM[2], 10), sample);
            }
        };

        const addTitleEntry = (norm, sample) => {
            const compact = toCompactTitle(norm);
            if (!compact || seenCompacts.has(compact)) return;
            seenCompacts.add(compact);
            torrentTitleCompactMap.set(compact, sample);

            const idx = torrentTitleEntries.length;
            torrentTitleEntries.push({ norm, compact, sample });
            for (const key of getIndexGramKeys(compact)) {
                if (!torrentTitleBuckets.has(key)) torrentTitleBuckets.set(key, []);
                torrentTitleBuckets.get(key).push(idx);
            }
        };

        for (const src of torrentSources) {
            if (Array.isArray(src.detailIds)) {
                for (const pair of src.detailIds) {
                    const id = String(pair[0] || '').trim();
                    const sample = pair[1] || `#${id}`;
                    if (id && !torrentIdMap.has(id)) {
                        torrentIdMap.set(id, sample);
                    }
                }
            }
            if (Array.isArray(src.exactNames)) {
                for (const pair of src.exactNames) {
                    const sample = pair[1] || pair[0];
                    const norm = sample ? normalizeTitleForMatch(sample) : pair[0];
                    if (!norm || GENERIC_FOLDER_STOPWORDS.has(norm)) continue;
                    const compact = toCompactTitle(norm);
                    const minLen = CJK_CHAR_RE.test(compact) ? 4 : 6;
                    if (compact && compact.length >= minLen && !torrentExactNameMap.has(compact)) {
                        torrentExactNameMap.set(compact, sample);
                    }
                }
            }
            if (Array.isArray(src.codes)) {
                for (const pair of src.codes) {
                    recordCode(pair[0], pair[1] || pair[0]);
                }
            }
            if (Array.isArray(src.ranges)) {
                for (const r of src.ranges) {
                    recordRange(r[0], Number(r[1]), Number(r[2]), r[3] || `${r[1]}-${r[2]}`);
                }
            }
            if (Array.isArray(src.titles)) {
                for (const pair of src.titles) {
                    const sample = pair[1] || pair[0];
                    if (sample) {
                        for (const code of extractCodes(sample)) {
                            recordCode(code, sample);
                        }
                    }
                    const norm = sample ? normalizeTitleForMatch(sample) : pair[0];
                    if (isQualifyingNasTitle(norm)) {
                        addTitleEntry(norm, sample);
                    }
                    if (sample) {
                        const slrSoleTitle = extractSlrSoleSceneTitle(sample);
                        if (slrSoleTitle) addTitleEntry(slrSoleTitle, sample);
                        for (const coreNorm of extractNasCoreTitleVariants(sample)) {
                            addTitleEntry(coreNorm, sample);
                        }
                        const epPair = extractFileEpisodeContextPair(sample);
                        if (epPair) {
                            recordContextPair(epPair.itemNorm, epPair.parentKeys, sample);
                        }
                    }
                }
            }
        }
    }

    async function loadTorrentIndex() {
        let loaded = null;
        try {
            const raw = gmGet(TORRENT_INDEX_STORAGE_KEY, null);
            if (raw) {
                const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
                if (Array.isArray(parsed)) loaded = parsed;
            }
        } catch (_) {
            loaded = null;
        }

        if (!loaded) {
            const rec = await idbGet('index', 'torrentSources');
            if (rec && Array.isArray(rec.data)) {
                loaded = rec.data;
            }
        }

        torrentSources = Array.isArray(loaded) ? loaded : [];
        rebuildTorrentLookup();
    }

    async function saveTorrentIndex() {
        const serialized = JSON.stringify(torrentSources);
        await idbPut('index', { key: 'torrentSources', data: torrentSources });
        if (serialized.length <= NAS_MAX_GM_CHARS) {
            gmSet(TORRENT_INDEX_STORAGE_KEY, serialized);
        } else {
            gmSet(TORRENT_INDEX_STORAGE_KEY, '');
        }
    }

    function buildTorrentSourceFromItems(id, sourceName, type, items) {
        const detailIdMap = new Map();
        const exactNameMap = new Map();
        const codeMap = new Map();
        const titleMap = new Map();
        const rangeMap = new Map();

        for (const item of items) {
            const rawName = String(item.name || '').trim();
            if (!rawName) continue;
            const detailId = String(item.detailId || '').trim();

            if (detailId && !detailIdMap.has(detailId)) {
                detailIdMap.set(detailId, rawName);
            }

            const codes = extractCodes(rawName);
            for (const c of codes) {
                if (!codeMap.has(c)) codeMap.set(c, rawName);
            }
            for (const r of extractNumericRanges(rawName)) {
                const key = `${r.series}:${r.start}-${r.end}`;
                if (!rangeMap.has(key)) {
                    rangeMap.set(key, [r.series, r.start, r.end, rawName]);
                }
            }

            const norm = normalizeTitleForMatch(rawName);
            const qualifies = isQualifyingNasTitle(norm);
            if (qualifies && !titleMap.has(norm)) {
                titleMap.set(norm, rawName);
            }
            // 对于已有精准 M-Team ID 的短/单厂牌种子名（如 v.torrent / BlackedRaw.torrent / HEI.torrent），
            // 仅依赖精准 ID 匹配，不写入同名表以防误伤同名合集
            if (norm && !GENERIC_FOLDER_STOPWORDS.has(norm) && (!detailId || qualifies)) {
                const compact = toCompactTitle(norm);
                const minLen = CJK_CHAR_RE.test(compact) ? 4 : 6;
                if (compact.length >= minLen && !exactNameMap.has(compact)) {
                    exactNameMap.set(compact, rawName);
                }
            }
        }

        return {
            id,
            name: sourceName,
            type,
            scannedAt: Date.now(),
            rawCount: items.length,
            idCount: detailIdMap.size,
            detailIds: Array.from(detailIdMap.entries()),
            exactNames: Array.from(exactNameMap.entries()),
            codes: Array.from(codeMap.entries()),
            titles: Array.from(titleMap.entries()),
            ranges: Array.from(rangeMap.values()),
        };
    }

    function upsertTorrentSource(source) {
        const idx = torrentSources.findIndex(s => s.id === source.id);
        if (idx >= 0) {
            torrentSources[idx] = source;
        } else {
            torrentSources.push(source);
        }
        rebuildTorrentLookup();
    }

    async function removeTorrentSource(id) {
        torrentSources = torrentSources.filter(s => s.id !== id);
        await idbDelete('handles', id);
        rebuildTorrentLookup();
        await saveTorrentIndex();
        renderTorrentSourcesList();
        refreshMenu();
        scanAndFilter();
    }

    async function scanTorrentDirectoryHandle(dirHandle, onProgress) {
        const entries = [];
        const MAX_DEPTH = 6;

        async function walk(handle, depth) {
            if (depth > MAX_DEPTH) return;
            for await (const entry of handle.values()) {
                const name = entry.name || '';
                const lower = name.toLowerCase();
                if (!name || name.startsWith('._') || SKIP_DIR_NAMES.has(lower)) continue;
                if (entry.kind === 'directory') {
                    await walk(entry, depth + 1);
                } else if (entry.kind === 'file' && TORRENT_EXT_RE.test(name)) {
                    entries.push(entry);
                }
            }
        }

        await walk(dirHandle, 0);

        const items = [];
        const total = entries.length;
        const BATCH_SIZE = 8;
        for (let i = 0; i < total; i += BATCH_SIZE) {
            const slice = entries.slice(i, i + BATCH_SIZE);
            const batchResults = await Promise.all(
                slice.map(async entry => {
                    let detailId = '';
                    try {
                        if (typeof entry.getFile === 'function') {
                            const file = await entry.getFile();
                            detailId = await readTorrentFileDetailId(file);
                        }
                    } catch (_) {
                        detailId = '';
                    }
                    return { name: entry.name, detailId };
                })
            );
            for (const item of batchResults) items.push(item);
            if (onProgress && (items.length % 24 === 0 || items.length === total)) {
                onProgress(items.length, total);
            }
        }
        return items;
    }

    async function parseWebkitTorrentFileList(fileList, onProgress) {
        const files = Array.from(fileList || []).filter(f => {
            const rel = f.webkitRelativePath || f.name || '';
            const parts = rel.split('/').filter(Boolean);
            if (parts.length === 0) return false;
            if (parts.some(p => p.startsWith('._') || SKIP_DIR_NAMES.has(p.toLowerCase()))) return false;
            return TORRENT_EXT_RE.test(parts[parts.length - 1]);
        });
        const firstRel = files[0] ? files[0].webkitRelativePath || '' : '';
        const rootName = firstRel.includes('/') ? firstRel.split('/')[0] : '种子目录';

        const items = [];
        const total = files.length;
        const BATCH_SIZE = 8;
        for (let i = 0; i < total; i += BATCH_SIZE) {
            const slice = files.slice(i, i + BATCH_SIZE);
            const batchResults = await Promise.all(
                slice.map(async file => ({
                    name: file.name || '',
                    detailId: await readTorrentFileDetailId(file),
                }))
            );
            for (const item of batchResults) items.push(item);
            if (onProgress && (items.length % 24 === 0 || items.length === total)) {
                onProgress(items.length, total);
            }
        }
        return { rootName, items };
    }

    async function handlePickTorrentFolder() {
        if (isTorrentScanning) return;
        const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
        const picker =
            typeof window.showDirectoryPicker === 'function'
                ? window.showDirectoryPicker.bind(window)
                : typeof pageWin.showDirectoryPicker === 'function'
                  ? pageWin.showDirectoryPicker.bind(pageWin)
                  : null;

        if (picker) {
            try {
                const dirHandle = await picker({ mode: 'read' });
                if (!dirHandle) return;
                isTorrentScanning = true;
                torrentScanMessage = `正在扫描种子目录「${dirHandle.name}」...`;
                updateTorrentStatusUI();

                const items = await scanTorrentDirectoryHandle(dirHandle, (done, total) => {
                    torrentScanMessage = `正在解析「${dirHandle.name}」：${done}/${total} 个 .torrent...`;
                    updateTorrentStatusUI();
                });

                const existing = torrentSources.find(s => s.type === 'tdir' && s.name === dirHandle.name);
                const id = existing
                    ? existing.id
                    : 'tdir_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
                const source = buildTorrentSourceFromItems(id, dirHandle.name, 'tdir', items);

                await idbPut('handles', { id, name: dirHandle.name, handle: dirHandle });
                upsertTorrentSource(source);
                await saveTorrentIndex();

                isTorrentScanning = false;
                torrentScanMessage = `已扫描「${dirHandle.name}」：${source.rawCount} 个种子（含 ${source.idCount} 个精准 ID）`;
                renderTorrentSourcesList();
                refreshMenu();
                scanAndFilter();
                return;
            } catch (err) {
                isTorrentScanning = false;
                if (err && err.name === 'AbortError') {
                    torrentScanMessage = '';
                    updateTorrentStatusUI();
                    return;
                }
                console.warn('[M-Team 筛选器] 种子目录 showDirectoryPicker 受限，切换兼容选择器:', err);
                torrentScanMessage = '浏览器限制直接读取磁盘根目录，请选择具体子目录（如 Z:\\Torrents\\finished）';
                updateTorrentStatusUI();
            }
        }

        if (uiRefs && uiRefs.webkitTorrentDirInput) {
            uiRefs.webkitTorrentDirInput.value = '';
            uiRefs.webkitTorrentDirInput.click();
        }
    }

    async function handleRescanTorrentSource(sourceId) {
        if (isTorrentScanning) return;
        const rec = await idbGet('handles', sourceId);
        if (!rec || !rec.handle) {
            torrentScanMessage = '该种子目录未保存目录句柄（兼容模式），请重新点击「添加种子目录」。';
            updateTorrentStatusUI();
            return;
        }
        try {
            const handle = rec.handle;
            let perm =
                typeof handle.queryPermission === 'function'
                    ? await handle.queryPermission({ mode: 'read' })
                    : 'granted';
            if (perm !== 'granted' && typeof handle.requestPermission === 'function') {
                perm = await handle.requestPermission({ mode: 'read' });
            }
            if (perm !== 'granted') {
                torrentScanMessage = `未获得「${handle.name}」读取权限，已取消刷新。`;
                updateTorrentStatusUI();
                return;
            }

            isTorrentScanning = true;
            torrentScanMessage = `正在刷新种子目录「${handle.name}」...`;
            updateTorrentStatusUI();

            const items = await scanTorrentDirectoryHandle(handle, (done, total) => {
                torrentScanMessage = `正在刷新「${handle.name}」：${done}/${total} 个 .torrent...`;
                updateTorrentStatusUI();
            });
            const source = buildTorrentSourceFromItems(sourceId, handle.name, 'tdir', items);
            upsertTorrentSource(source);
            await saveTorrentIndex();

            isTorrentScanning = false;
            torrentScanMessage = `已刷新「${handle.name}」：${source.rawCount} 个种子（含 ${source.idCount} 个精准 ID）`;
            renderTorrentSourcesList();
            refreshMenu();
            scanAndFilter();
        } catch (err) {
            isTorrentScanning = false;
            console.warn('[M-Team 筛选器] 重新扫描种子目录失败:', err);
            torrentScanMessage = `刷新失败：${err && err.message ? err.message : '请重新添加种子目录'}`;
            updateTorrentStatusUI();
        }
    }

    async function handleRescanAllTorrentDirs() {
        if (isTorrentScanning) return;
        const tdirSources = torrentSources.filter(s => s.type === 'tdir');
        if (tdirSources.length === 0) {
            torrentScanMessage = '暂无可一键刷新的种子目录（请先点击「添加种子目录」）。';
            updateTorrentStatusUI();
            return;
        }
        for (const src of tdirSources) {
            await handleRescanTorrentSource(src.id);
        }
    }

    function isTorrentDirFilterActive() {
        return (
            config.torrentDirEnabled &&
            (torrentIdMap.size > 0 ||
                torrentExactNameMap.size > 0 ||
                (config.torrentMatchMode === 'smart' &&
                    (torrentCodeMap.size > 0 ||
                        torrentRanges.length > 0 ||
                        torrentTitleEntries.length > 0 ||
                        torrentContextPairs.length > 0)))
        );
    }

    function extractTorrentDetailId(container) {
        const links = container.querySelectorAll('a[href*="/detail/"]');
        for (const a of links) {
            const id = getDetailIdFromLink(a);
            if (id) return id;
        }
        return null;
    }

    function checkTorrentContextPairs(titleText, codeSearchText) {
        if (torrentContextPairs.length === 0 || !titleText) return null;
        const normTitle = normalizeTitleForMatch(titleText);
        if (!normTitle) return null;
        const compactTitle = toCompactTitle(normTitle);
        const paddedTitle = ' ' + normTitle + ' ';

        const anchors = new Set();
        for (const w of normTitle.split(' ')) {
            if (w) anchors.add('w:' + w);
        }
        if (CJK_CHAR_RE.test(compactTitle)) {
            for (let i = 0; i <= compactTitle.length - 2; i++) {
                anchors.add('c:' + compactTitle.slice(i, i + 2));
            }
        }

        let compactFull = null;
        const checked = new Set();
        for (const anchor of anchors) {
            const bucket = torrentContextBuckets.get(anchor);
            if (!bucket) continue;
            for (const idx of bucket) {
                if (checked.has(idx)) continue;
                checked.add(idx);
                const pair = torrentContextPairs[idx];
                const itemHit = pair.isAscii
                    ? paddedTitle.includes(' ' + pair.itemNorm + ' ') ||
                      (pair.itemCompact.length >= 6 && compactContainsSafe(compactTitle, pair.itemCompact))
                    : compactContainsSafe(compactTitle, pair.itemCompact);
                if (!itemHit) continue;
                if (compactFull === null) {
                    compactFull = toCompactTitle(normalizeTitleForMatch(codeSearchText || titleText));
                }
                if (pair.parentKeys.some(pk => compactFull.includes(pk))) {
                    return `已有种子文件（${pair.sample}）`;
                }
            }
        }
        return null;
    }

    function checkTorrentDirDuplicate(container) {
        if (!isTorrentDirFilterActive()) return null;

        const detailId = extractTorrentDetailId(container) || '';
        const titleText = extractTorrentTitle(container);
        const subtitleText = extractTorrentSubtitle(container);
        const codeSearchText = extractTorrentCodeSearchText(container, titleText);
        if (!detailId && !titleText && !codeSearchText) return null;

        const cacheKey =
            config.torrentMatchMode + '\0' + detailId + '\0' + titleText + '\0' + subtitleText + '\0' + codeSearchText;
        if (torrentResultCache.has(cacheKey)) {
            return torrentResultCache.get(cacheKey);
        }

        let result = null;

        // 1. 最高优先级：.torrent 文件内嵌 M-Team 种子 ID 100% 精准匹配
        if (detailId && torrentIdMap.has(detailId)) {
            result = `已有种子文件 #${detailId}（${torrentIdMap.get(detailId)}）`;
        }

        // 2. 种子文件名精确同名匹配（兼容无内嵌 ID 的老种子）
        if (!result && torrentExactNameMap.size > 0 && titleText) {
            const exactCompact = toCompactTitle(normalizeTitleForMatch(titleText));
            if (exactCompact && torrentExactNameMap.has(exactCompact)) {
                result = `已有种子文件（${torrentExactNameMap.get(exactCompact)}）`;
            }
        }

        // 3. 以下智能匹配仅在 'smart' 模式启用（'exact' 模式严格只匹配 ID 与精确同名）
        if (!result && config.torrentMatchMode === 'smart') {
            // 3a. 番号 / 厂牌+日期精准匹配
            if (codeSearchText && (torrentCodeMap.size > 0 || torrentRanges.length > 0)) {
                const codes = extractCodes(codeSearchText);
                for (const code of codes) {
                    if (torrentCodeMap.has(code)) {
                        result = `已有种子文件 ${code}（${torrentCodeMap.get(code)}）`;
                        break;
                    }
                    const singleM = code.match(/^([A-Z0-9]+)-(\d+)$/);
                    if (
                        singleM &&
                        singleM[1] !== 'RANGE' &&
                        singleM[1] !== 'DATE' &&
                        singleM[1] !== 'VRDATE' &&
                        torrentRanges.length > 0
                    ) {
                        const ser = singleM[1];
                        const num = parseInt(singleM[2], 10);
                        const cover = torrentRanges.find(nr => nr.series === ser && num >= nr.start && num <= nr.end);
                        if (cover) {
                            result = `已有种子文件区间 ${code}（${cover.sample}）`;
                            break;
                        }
                    }
                }
            }

            // 3b. 合格长片名智能查重
            if (!result && torrentTitleEntries.length > 0 && titleText) {
                const queryNorms = [];
                const fullNorm = normalizeTitleForMatch(titleText);
                if (fullNorm) queryNorms.push({ norm: fullNorm, qualifies: isQualifyingNasTitle(fullNorm) });
                for (const qNorm of extractTorrentQueryVariants(titleText)) {
                    if (qNorm !== fullNorm) queryNorms.push({ norm: qNorm, qualifies: true });
                }

                tQueryLoop: for (const q of queryNorms) {
                    const compactTorrent = toCompactTitle(q.norm);
                    if (!compactTorrent) continue;

                    if (torrentTitleCompactMap.has(compactTorrent)) {
                        result = `已有种子文件（${torrentTitleCompactMap.get(compactTorrent)}）`;
                        break;
                    }

                    const qKeys = getQueryGramKeys(compactTorrent);
                    const checked = new Set();
                    for (const key of qKeys) {
                        const bucket = torrentTitleBuckets.get(key);
                        if (!bucket) continue;
                        for (const idx of bucket) {
                            if (checked.has(idx)) continue;
                            checked.add(idx);
                            const entry = torrentTitleEntries[idx];
                            if (
                                compactContainsSafe(compactTorrent, entry.compact) ||
                                (q.qualifies && compactContainsSafe(entry.compact, compactTorrent))
                            ) {
                                result = `已有种子文件（${entry.sample}）`;
                                break tQueryLoop;
                            }
                        }
                    }
                }
            }

            // 3c. 副标题长片名查重（>= 18 字符）
            if (!result && torrentTitleEntries.length > 0 && subtitleText) {
                const subCompact = toCompactTitle(normalizeTitleForMatch(subtitleText));
                if (subCompact.length >= 18) {
                    const qKeys = getQueryGramKeys(subCompact);
                    const checked = new Set();
                    tSubLoop: for (const key of qKeys) {
                        const bucket = torrentTitleBuckets.get(key);
                        if (!bucket) continue;
                        for (const idx of bucket) {
                            if (checked.has(idx)) continue;
                            checked.add(idx);
                            const entry = torrentTitleEntries[idx];
                            if (entry.compact.length >= 18 && compactContainsSafe(subCompact, entry.compact)) {
                                result = `已有种子文件（${entry.sample}）`;
                                break tSubLoop;
                            }
                        }
                    }
                }
            }

            // 3d. 上下文分集联合查重
            if (!result) {
                result = checkTorrentContextPairs(titleText, codeSearchText);
            }
        }

        torrentResultCache.set(cacheKey, result);
        return result;
    }

    // ==================== 关键词规则编译与匹配 ====================

    function escapeRegExp(str) {
        return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    function compileRules(keywords) {
        const rules = [];
        for (const raw of keywords) {
            const line = String(raw || '').trim();
            if (!line) continue;

            const regexMatch = line.match(/^\/(.+)\/([gimsuy]*)$/);
            if (regexMatch) {
                try {
                    const flags = regexMatch[2].replace(/[gy]/g, '');
                    rules.push({ raw: line, regex: new RegExp(regexMatch[1], flags || 'i') });
                    continue;
                } catch (err) {
                    console.warn(`[M-Team 筛选器] 无效正则已忽略: ${line}`, err);
                    continue;
                }
            }

            const parts = line.split(/\s+/).map(escapeRegExp);
            let pattern = parts.join('[\\s\\-_]*');

            if (/^[a-zA-Z0-9]/.test(line)) {
                pattern = '(?:^|[^a-zA-Z0-9])' + pattern;
            }
            if (/[a-zA-Z0-9]$/.test(line)) {
                pattern = pattern + '(?:$|[^a-zA-Z0-9])';
            }

            try {
                rules.push({ raw: line, regex: new RegExp(pattern, 'i') });
            } catch (err) {
                console.warn(`[M-Team 筛选器] 规则编译失败: ${line}`, err);
            }
        }
        return rules;
    }

    function matchRules(text) {
        if (!text) return null;
        for (const rule of compiledRules) {
            if (rule.regex.test(text)) {
                return rule.raw;
            }
        }
        return null;
    }

    // ==================== 时间解析与时间筛选 ====================

    function pad2(n) {
        return String(n).padStart(2, '0');
    }

    function formatLocalDate(date) {
        return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
    }

    function getRelativeDateString(daysOffset) {
        const d = new Date();
        d.setDate(d.getDate() + daysOffset);
        return formatLocalDate(d);
    }

    function parseDateInputBoundary(dateStr, endOfDay) {
        if (!ISO_DATE_INPUT_RE.test(dateStr)) return null;
        const [y, m, d] = dateStr.split('-').map(Number);
        const dt = endOfDay
            ? new Date(y, m - 1, d, 23, 59, 59, 999)
            : new Date(y, m - 1, d, 0, 0, 0, 0);
        const ts = dt.getTime();
        return Number.isNaN(ts) ? null : ts;
    }

    function getDateFilterBounds() {
        const mode = config.dateFilterMode;
        if (mode === 'off') {
            return { active: false, minTs: null, maxTs: null, invalidRange: false, summary: '', shortChip: '' };
        }
        if (mode === 'after') {
            if (!config.dateAfter) {
                return { active: false, minTs: null, maxTs: null, invalidRange: false, summary: '', shortChip: '' };
            }
            return {
                active: true,
                minTs: parseDateInputBoundary(config.dateAfter, false),
                maxTs: null,
                invalidRange: false,
                summary: `仅显示 ${config.dateAfter} 及之后`,
                shortChip: `≥${config.dateAfter}`,
            };
        }
        if (mode === 'before') {
            if (!config.dateBefore) {
                return { active: false, minTs: null, maxTs: null, invalidRange: false, summary: '', shortChip: '' };
            }
            return {
                active: true,
                minTs: null,
                maxTs: parseDateInputBoundary(config.dateBefore, true),
                invalidRange: false,
                summary: `仅显示 ${config.dateBefore} 及之前`,
                shortChip: `≤${config.dateBefore}`,
            };
        }
        const hasStart = Boolean(config.dateAfter);
        const hasEnd = Boolean(config.dateBefore);
        if (!hasStart && !hasEnd) {
            return { active: false, minTs: null, maxTs: null, invalidRange: false, summary: '', shortChip: '' };
        }
        const minTs = hasStart ? parseDateInputBoundary(config.dateAfter, false) : null;
        const maxTs = hasEnd ? parseDateInputBoundary(config.dateBefore, true) : null;
        if (minTs !== null && maxTs !== null && minTs > maxTs) {
            return {
                active: false,
                minTs: null,
                maxTs: null,
                invalidRange: true,
                summary: '开始日期晚于结束日期（未生效）',
                shortChip: '',
            };
        }
        if (hasStart && hasEnd) {
            return {
                active: true,
                minTs,
                maxTs,
                invalidRange: false,
                summary: `仅显示 ${config.dateAfter} 至 ${config.dateBefore}`,
                shortChip: `${config.dateAfter.slice(5)}~${config.dateBefore.slice(5)}`,
            };
        }
        if (hasStart) {
            return {
                active: true,
                minTs,
                maxTs: null,
                invalidRange: false,
                summary: `仅显示 ${config.dateAfter} 及之后`,
                shortChip: `≥${config.dateAfter}`,
            };
        }
        return {
            active: true,
            minTs: null,
            maxTs,
            invalidRange: false,
            summary: `仅显示 ${config.dateBefore} 及之前`,
            shortChip: `≤${config.dateBefore}`,
        };
    }

    const ABS_DATETIME_RE =
        /(?:^|[^\d])((?:19|20)\d{2})[-/.](0[1-9]|1[0-2]|[1-9])[-/.](0[1-9]|[12]\d|3[01]|[1-9])[T\s]*([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?(?=$|[^\d])/;
    const ABS_DATE_ONLY_RE =
        /(?:^|[^\d])((?:19|20)\d{2})[-/.](0[1-9]|1[0-2]|[1-9])[-/.](0[1-9]|[12]\d|3[01]|[1-9])(?=$|[^\d])/;
    const ISO_WITH_TZ_RE =
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

    function parseAbsoluteTimestamp(text, allowDateOnly) {
        if (!text) return null;
        const trimmed = String(text).trim();
        if (!trimmed) return null;

        if (ISO_WITH_TZ_RE.test(trimmed)) {
            const parsed = Date.parse(trimmed);
            if (!Number.isNaN(parsed)) {
                return { ts: parsed, dateText: formatLocalDate(new Date(parsed)) };
            }
        }

        const dtMatch = trimmed.match(ABS_DATETIME_RE);
        if (dtMatch) {
            const y = Number(dtMatch[1]);
            const m = Number(dtMatch[2]);
            const d = Number(dtMatch[3]);
            const hh = Number(dtMatch[4]);
            const mm = Number(dtMatch[5]);
            const ss = dtMatch[6] !== undefined ? Number(dtMatch[6]) : 0;
            const dateObj = new Date(y, m - 1, d, hh, mm, ss, 0);
            if (dateObj.getFullYear() === y && dateObj.getMonth() === m - 1 && dateObj.getDate() === d) {
                return { ts: dateObj.getTime(), dateText: `${y}-${pad2(m)}-${pad2(d)}` };
            }
        }

        if (allowDateOnly) {
            const dMatch = trimmed.match(ABS_DATE_ONLY_RE);
            if (dMatch) {
                const y = Number(dMatch[1]);
                const m = Number(dMatch[2]);
                const d = Number(dMatch[3]);
                const dateObj = new Date(y, m - 1, d, 12, 0, 0, 0);
                if (dateObj.getFullYear() === y && dateObj.getMonth() === m - 1 && dateObj.getDate() === d) {
                    return { ts: dateObj.getTime(), dateText: `${y}-${pad2(m)}-${pad2(d)}` };
                }
            }
        }

        return null;
    }

    const RELATIVE_WHOLE_RE =
        /^(?:(?:\d+\s*(?:years?|yrs?|年|months?|mos?|個月|个月|月|weeks?|wks?|週|周|星期|days?|天|日|hours?|hrs?|小時|小时|時|时|minutes?|mins?|分鐘|分钟|分|seconds?|secs?|秒)\s*)+(?:前|ago)?|刚刚|剛剛|just\s+now)$/i;
    const RELATIVE_PART_RE =
        /(\d+)\s*(years?|yrs?|年|months?|mos?|個月|个月|月|weeks?|wks?|週|周|星期|days?|天|日|hours?|hrs?|小時|小时|時|时|minutes?|mins?|分鐘|分钟|分|seconds?|secs?|秒)/gi;

    function parseRelativeTimestamp(text) {
        if (!text) return null;
        const trimmed = String(text).replace(/\s+/g, ' ').trim();
        if (!trimmed || trimmed.length > 28) return null;
        if (!RELATIVE_WHOLE_RE.test(trimmed)) return null;

        const now = Date.now();
        if (/^(?:刚刚|剛剛|just\s+now)$/i.test(trimmed)) {
            return { ts: now, dateText: formatLocalDate(new Date(now)) };
        }

        let offsetMs = 0;
        let matchedAny = false;
        RELATIVE_PART_RE.lastIndex = 0;
        let m;
        while ((m = RELATIVE_PART_RE.exec(trimmed)) !== null) {
            matchedAny = true;
            const n = Number(m[1]);
            const unit = m[2].toLowerCase();
            if (unit === '年' || unit.startsWith('y')) offsetMs += n * 365 * 24 * 3600 * 1000;
            else if (unit.includes('月') || unit.startsWith('mo')) offsetMs += n * 30 * 24 * 3600 * 1000;
            else if (unit === '週' || unit === '周' || unit === '星期' || unit.startsWith('w'))
                offsetMs += n * 7 * 24 * 3600 * 1000;
            else if (unit === '天' || unit === '日' || unit.startsWith('d')) offsetMs += n * 24 * 3600 * 1000;
            else if (unit.includes('時') || unit.includes('时') || unit.startsWith('h'))
                offsetMs += n * 3600 * 1000;
            else if (unit.includes('分') || unit.startsWith('mi')) offsetMs += n * 60 * 1000;
            else if (unit === '秒' || unit.startsWith('s')) offsetMs += n * 1000;
        }
        if (!matchedAny) return null;
        const ts = now - offsetMs;
        return { ts, dateText: formatLocalDate(new Date(ts)) };
    }

    function extractTimestampFromSubtree(rootEl, allowDateOnly) {
        const metaEls = rootEl.querySelectorAll('time[datetime], [title]');
        for (const el of metaEls) {
            const dtAttr = el.getAttribute('datetime');
            if (dtAttr) {
                const parsed = parseAbsoluteTimestamp(dtAttr, allowDateOnly);
                if (parsed) return parsed;
            }
            const titleAttr = el.getAttribute('title');
            if (titleAttr) {
                const parsed = parseAbsoluteTimestamp(titleAttr, allowDateOnly);
                if (parsed) return parsed;
            }
        }
        const text = (rootEl.textContent || '').replace(/\s+/g, ' ').trim();
        if (text.length <= 40) {
            const parsed = parseAbsoluteTimestamp(text, allowDateOnly);
            if (parsed) return parsed;
        }
        return null;
    }

    function extractTorrentTimestamp(container) {
        if (container.tagName === 'TR') {
            const cells = Array.from(container.children).filter(el => el.tagName === 'TD');
            const nonTitleCells = cells.filter(td => !td.querySelector('a[href*="/detail/"]'));

            for (const td of nonTitleCells) {
                const found = extractTimestampFromSubtree(td, false);
                if (found) return found;
            }
            for (const td of nonTitleCells) {
                const found = extractTimestampFromSubtree(td, true);
                if (found) return found;
            }
            for (const td of nonTitleCells) {
                const rel = parseRelativeTimestamp(td.textContent || '');
                if (rel) return rel;
            }
            return null;
        }

        const timeEls = container.querySelectorAll('time[datetime], [title]');
        for (const el of timeEls) {
            if (el.closest('a[href*="/detail/"]') || el.classList.contains('ant-tag')) continue;
            const parsed =
                parseAbsoluteTimestamp(el.getAttribute('datetime'), true) ||
                parseAbsoluteTimestamp(el.getAttribute('title'), true);
            if (parsed) return parsed;
        }

        const candidates = container.querySelectorAll('time, span, div, small, p');
        let dateOnlyFallback = null;
        let relativeFallback = null;
        for (const el of candidates) {
            if (el.closest('a[href*="/detail/"]') || el.classList.contains('ant-tag')) continue;
            const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
            if (!text || text.length > 32) continue;

            const withTime = parseAbsoluteTimestamp(text, false);
            if (withTime) return withTime;

            if (!dateOnlyFallback && isLeafTextElement(el)) {
                const dateOnly = parseAbsoluteTimestamp(text, true);
                if (dateOnly) dateOnlyFallback = dateOnly;
            }
            if (!relativeFallback && isLeafTextElement(el)) {
                const rel = parseRelativeTimestamp(text);
                if (rel) relativeFallback = rel;
            }
        }
        return dateOnlyFallback || relativeFallback;
    }

    function checkDateFilter(container, bounds) {
        if (!bounds || !bounds.active) return null;
        const info = extractTorrentTimestamp(container);
        if (!info) return null;

        if (bounds.minTs !== null && info.ts < bounds.minTs) {
            return `发布于 ${info.dateText}（早于 ${config.dateAfter}）`;
        }
        if (bounds.maxTs !== null && info.ts > bounds.maxTs) {
            return `发布于 ${info.dateText}（晚于 ${config.dateBefore}）`;
        }
        return null;
    }

    // ==================== DOM 识别与安全防护 ====================

    const DETAIL_ID_RE = /\/detail\/(\d+)(?:[/?#]|$)/i;
    const UNSAFE_TAGS = new Set([
        'HTML', 'BODY', 'MAIN', 'HEADER', 'NAV', 'FOOTER', 'ASIDE',
        'FORM', 'TABLE', 'TBODY', 'THEAD', 'TFOOT', 'SECTION',
    ]);

    function isDetailPage() {
        return /^\/detail(\/|$)/i.test(location.pathname);
    }

    function getDetailIdFromLink(anchor) {
        if (!anchor || anchor.tagName !== 'A') return null;
        const href = anchor.getAttribute('href') || '';
        const match = href.match(DETAIL_ID_RE);
        return match ? match[1] : null;
    }

    function getUniqueDetailIds(el) {
        const ids = new Set();
        const links = el.querySelectorAll('a[href*="/detail/"]');
        for (const a of links) {
            const id = getDetailIdFromLink(a);
            if (id) {
                ids.add(id);
                if (ids.size > 1) return ids;
            }
        }
        return ids;
    }

    function isInsideExcludedArea(el) {
        return Boolean(
            el.closest(
                'header, nav, thead, form, .ant-form, .ant-modal, .ant-drawer, .ant-popover, .ant-dropdown, #' +
                    ROOT_ID
            )
        );
    }

    function isUnsafeContainer(el) {
        if (!el || el.nodeType !== 1) return true;
        if (UNSAFE_TAGS.has(el.tagName)) return true;
        if (el.id === 'root' || el.id === 'app' || el.id === '__next' || el.id === ROOT_ID) return true;
        if (isInsideExcludedArea(el)) return true;
        if (
            el.querySelector(
                'form, .ant-pagination, .ant-menu, .ant-tabs-nav, input:not([type="checkbox"]):not([type="radio"]), textarea'
            )
        ) {
            return true;
        }
        return false;
    }

    function findTorrentContainer(link) {
        if (isInsideExcludedArea(link)) return null;

        const antRow = link.closest('tr.ant-table-row');
        if (antRow && !isUnsafeContainer(antRow) && getUniqueDetailIds(antRow).size === 1) {
            return antRow;
        }

        let tr = link.closest('tr');
        while (tr) {
            const inTbody = tr.parentElement && tr.parentElement.tagName === 'TBODY';
            const isHelperRow =
                tr.classList.contains('ant-table-measure-row') ||
                tr.classList.contains('ant-table-placeholder');
            if (inTbody && !isHelperRow && !isUnsafeContainer(tr) && getUniqueDetailIds(tr).size === 1) {
                return tr;
            }
            tr = tr.parentElement ? tr.parentElement.closest('tr') : null;
        }

        const semanticCard = link.closest(
            '.ant-list-item, .ant-card, article, [data-torrent-id], [class*="torrent-item"], [class*="torrent-card"]'
        );
        if (semanticCard && !isUnsafeContainer(semanticCard) && getUniqueDetailIds(semanticCard).size === 1) {
            const parent = semanticCard.parentElement;
            if (
                parent &&
                parent.classList &&
                (parent.classList.contains('ant-col') || /\bant-col\b/.test(parent.className)) &&
                !isUnsafeContainer(parent) &&
                getUniqueDetailIds(parent).size === 1
            ) {
                return parent;
            }
            return semanticCard;
        }

        let current = link.parentElement;
        let best = null;
        let depth = 0;
        while (current && depth < 12) {
            if (isUnsafeContainer(current)) break;
            const ids = getUniqueDetailIds(current);
            if (ids.size > 1) {
                return best;
            }
            if (ids.size === 1) {
                best = current;
            }
            current = current.parentElement;
            depth++;
        }

        return null;
    }

    function collectTorrentContainers() {
        const containers = new Set();
        const detailLinks = document.querySelectorAll('a[href*="/detail/"]');

        for (const link of detailLinks) {
            if (!getDetailIdFromLink(link)) continue;
            const container = findTorrentContainer(link);
            if (container) {
                containers.add(container);
            }
        }

        if (
            containers.size === 0 &&
            /^\/(browse|ranking|bookmarks|torrents|search)/i.test(location.pathname)
        ) {
            const rows = document.querySelectorAll(
                'tbody > tr.ant-table-row:not(.ant-table-measure-row):not(.ant-table-placeholder)'
            );
            for (const row of rows) {
                if (!isUnsafeContainer(row)) {
                    containers.add(row);
                }
            }
        }

        return containers;
    }

    function isLeafTextElement(el) {
        for (const child of el.children) {
            const tag = child.tagName.toUpperCase();
            if (tag === 'SVG' || tag === 'IMG' || tag === 'BR') continue;
            if ((child.textContent || '').trim().length > 0) {
                return false;
            }
        }
        return true;
    }

    function checkKeywordRules(container) {
        if (!config.keywordEnabled || compiledRules.length === 0) return null;

        const badgeCandidates = container.querySelectorAll(
            '.ant-tag, .ant-badge, [class*="tag"], [class*="label"], [class*="badge"], span, div, button, label, small, em, strong, b, i, a'
        );

        for (const el of badgeCandidates) {
            const isExplicitTag = el.classList.contains('ant-tag');
            if (!isExplicitTag && !isLeafTextElement(el)) continue;

            const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
            if (!text || text.length > 32) continue;

            if (!config.matchTitle) {
                if (el.matches('a[href*="/detail/"]')) continue;
                const parentDetailLink = el.closest('a[href*="/detail/"]');
                if (parentDetailLink && !isExplicitTag) {
                    const linkText = (parentDetailLink.textContent || '').replace(/\s+/g, ' ').trim();
                    if (linkText === text) continue;
                }
            }

            const matched = matchRules(text);
            if (matched) return matched;
        }

        if (config.matchTitle) {
            const fullText = (container.textContent || '').replace(/\s+/g, ' ').trim();
            const matched = matchRules(fullText);
            if (matched) return matched;
        }

        return null;
    }

    function checkCompletedTorrent(container) {
        if (!config.hideCompleted) return null;
        if (container.querySelector('.ant-progress-status-success, .ant-progress .anticon-check-circle')) {
            return 'M-Team 已下载完成';
        }
        return null;
    }

    function checkIncompleteTorrent(container) {
        if (!config.hideIncomplete) return null;
        const progressEl = container.querySelector('.ant-progress, [role="progressbar"]');
        if (!progressEl) return null;
        if (
            progressEl.classList.contains('ant-progress-status-success') ||
            progressEl.querySelector('.anticon-check-circle')
        ) {
            return null;
        }
        const rawVal = progressEl.getAttribute('aria-valuenow');
        if (rawVal !== null && rawVal !== '') {
            const numVal = parseFloat(rawVal);
            if (!Number.isNaN(numVal)) {
                if (numVal >= 100) return null;
                return `M-Team 未下载完成（${Math.round(numVal)}%）`;
            }
        }
        return 'M-Team 未下载完成（灰色进度条）';
    }

    // ==================== 应用屏蔽状态（仅修改 CSS 类，绝不删除 React 节点） ====================

    function getReasonBadgeHost(el) {
        if (el.tagName === 'TR') {
            const cells = Array.from(el.children).filter(c => c.tagName === 'TD');
            const titleCell = cells.find(td => td.querySelector('a[href*="/detail/"]'));
            return titleCell || cells[0] || el;
        }
        return el;
    }

    function clearElementState(el) {
        el.classList.remove(CLASS_HIDDEN, CLASS_DIMMED);
        if (el.hasAttribute(ATTR_MATCHED)) {
            el.removeAttribute(ATTR_MATCHED);
        }
        const host = getReasonBadgeHost(el);
        if (host && host.hasAttribute('data-mt-ai-reason')) {
            host.removeAttribute('data-mt-ai-reason');
        }
        if (el.dataset.mtAiOriginalTitle !== undefined) {
            if (el.dataset.mtAiOriginalTitle) {
                el.setAttribute('title', el.dataset.mtAiOriginalTitle);
            } else {
                el.removeAttribute('title');
            }
            delete el.dataset.mtAiOriginalTitle;
        }
    }

    function applyBlockedState(el, reasonText) {
        el.setAttribute(ATTR_MATCHED, reasonText);
        const host = getReasonBadgeHost(el);
        if (config.displayMode === 'dim') {
            el.classList.remove(CLASS_HIDDEN);
            el.classList.add(CLASS_DIMMED);
            if (host) {
                host.setAttribute('data-mt-ai-reason', `屏蔽原因：${reasonText}`);
            }
            if (el.dataset.mtAiOriginalTitle === undefined) {
                el.dataset.mtAiOriginalTitle = el.getAttribute('title') || '';
            }
            el.setAttribute('title', `已被 M-Team 筛选器隐藏：${reasonText}`);
        } else {
            el.classList.remove(CLASS_DIMMED);
            el.classList.add(CLASS_HIDDEN);
            if (host && host.hasAttribute('data-mt-ai-reason')) {
                host.removeAttribute('data-mt-ai-reason');
            }
        }
    }

    function scanAndFilter() {
        scanScheduled = false;
        if (scanTimer) {
            clearTimeout(scanTimer);
            scanTimer = null;
        }
        lastHref = location.href;

        if (!document.getElementById(ROOT_ID) && document.body) {
            uiRefs = null;
            mountUI();
        }

        const previouslyMarked = document.querySelectorAll('[' + ATTR_MATCHED + ']');
        const dateBounds = getDateFilterBounds();
        const keywordActive = config.keywordEnabled && compiledRules.length > 0;
        const nasActive = isNasFilterActive();
        const torrentActive = isTorrentDirFilterActive();
        const completedActive = Boolean(config.hideCompleted);
        const incompleteActive = Boolean(config.hideIncomplete);

        if (
            !config.enabled ||
            isDetailPage() ||
            (!keywordActive && !dateBounds.active && !nasActive && !torrentActive && !completedActive && !incompleteActive)
        ) {
            for (const el of previouslyMarked) {
                clearElementState(el);
            }
            blockedCount = 0;
            blockedByTagCount = 0;
            blockedByDateCount = 0;
            blockedByNasCount = 0;
            blockedByTorrentCount = 0;
            blockedByCompletedCount = 0;
            blockedByIncompleteCount = 0;
            updateUIStatus();
            return;
        }

        const containers = collectTorrentContainers();
        let total = 0;
        let byTag = 0;
        let byDate = 0;
        let byNas = 0;
        let byTorrent = 0;
        let byCompleted = 0;
        let byIncomplete = 0;

        for (const container of containers) {
            const matchedKeyword = keywordActive ? checkKeywordRules(container) : null;
            const matchedDate = dateBounds.active ? checkDateFilter(container, dateBounds) : null;
            const matchedNas = nasActive ? checkNasDuplicate(container) : null;
            const matchedTorrent = torrentActive ? checkTorrentDirDuplicate(container) : null;
            const matchedCompleted = completedActive ? checkCompletedTorrent(container) : null;
            const matchedIncomplete = incompleteActive ? checkIncompleteTorrent(container) : null;

            if (matchedKeyword || matchedDate || matchedNas || matchedTorrent || matchedCompleted || matchedIncomplete) {
                const reasons = [];
                if (matchedKeyword) {
                    byTag++;
                    reasons.push(`标记[${matchedKeyword}]`);
                }
                if (matchedDate) {
                    byDate++;
                    reasons.push(matchedDate);
                }
                if (matchedNas) {
                    byNas++;
                    reasons.push(matchedNas);
                }
                if (matchedTorrent) {
                    byTorrent++;
                    reasons.push(matchedTorrent);
                }
                if (matchedCompleted) {
                    byCompleted++;
                    reasons.push(matchedCompleted);
                }
                if (matchedIncomplete) {
                    byIncomplete++;
                    reasons.push(matchedIncomplete);
                }
                applyBlockedState(container, reasons.join(' + '));
                total++;
            } else if (container.hasAttribute(ATTR_MATCHED)) {
                clearElementState(container);
            }
        }

        for (const el of previouslyMarked) {
            if (!containers.has(el)) {
                clearElementState(el);
            }
        }

        blockedCount = total;
        blockedByTagCount = byTag;
        blockedByDateCount = byDate;
        blockedByNasCount = byNas;
        blockedByTorrentCount = byTorrent;
        blockedByCompletedCount = byCompleted;
        blockedByIncompleteCount = byIncomplete;
        updateUIStatus();
    }

    function scheduleScan(delayMs = 60) {
        if (scanScheduled) return;
        scanScheduled = true;
        if (scanTimer) clearTimeout(scanTimer);
        scanTimer = setTimeout(() => {
            requestAnimationFrame(scanAndFilter);
        }, delayMs);
    }

    // ==================== 样式与悬浮控制面板 ====================

    function injectStyles() {
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = `
            .${CLASS_HIDDEN} {
                display: none !important;
            }
            .${CLASS_DIMMED} {
                opacity: 0.25 !important;
                filter: grayscale(0.85) !important;
                outline: 1px dashed rgba(248, 113, 113, 0.6) !important;
                outline-offset: -1px !important;
                transition: opacity 0.18s ease, filter 0.18s ease !important;
            }
            .${CLASS_DIMMED}:hover {
                opacity: 0.85 !important;
                filter: grayscale(0.15) !important;
            }
            .${CLASS_DIMMED} [data-mt-ai-reason]::after,
            .${CLASS_DIMMED}[data-mt-ai-reason]::after {
                content: attr(data-mt-ai-reason);
                display: inline-block;
                margin-top: 4px;
                padding: 2px 8px;
                border-radius: 4px;
                background: rgba(239, 68, 68, 0.16);
                border: 1px solid rgba(248, 113, 113, 0.45);
                color: #fca5a5;
                font-size: 11px;
                line-height: 1.4;
                font-weight: 500;
                max-width: 100%;
                word-break: break-all;
            }

            #${ROOT_ID} {
                position: fixed;
                right: 18px;
                bottom: 20px;
                z-index: 2147483000;
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
                font-size: 13px;
                line-height: 1.4;
                color: #e5e7eb;
            }
            #${ROOT_ID} * {
                box-sizing: border-box;
            }
            #${ROOT_ID} .mt-pill {
                display: inline-flex;
                align-items: center;
                gap: 6px;
                padding: 7px 12px;
                border-radius: 999px;
                background: rgba(24, 24, 27, 0.92);
                border: 1px solid rgba(45, 212, 191, 0.4);
                color: #e5e7eb;
                cursor: pointer;
                box-shadow: 0 6px 20px rgba(0, 0, 0, 0.45);
                backdrop-filter: blur(8px);
                user-select: none;
                transition: border-color 0.15s ease, transform 0.15s ease, background 0.15s ease;
            }
            #${ROOT_ID} .mt-pill:hover {
                border-color: rgba(45, 212, 191, 0.85);
                background: rgba(31, 41, 55, 0.96);
                transform: translateY(-1px);
            }
            #${ROOT_ID} .mt-pill.is-paused {
                border-color: rgba(156, 163, 175, 0.4);
                color: #9ca3af;
            }
            #${ROOT_ID} .mt-pill-dot {
                width: 8px;
                height: 8px;
                border-radius: 50%;
                background: #2dd4bf;
                flex-shrink: 0;
            }
            #${ROOT_ID} .mt-pill.is-paused .mt-pill-dot {
                background: #6b7280;
            }
            #${ROOT_ID} .mt-pill-badge {
                padding: 1px 6px;
                border-radius: 999px;
                background: rgba(45, 212, 191, 0.16);
                color: #5eead4;
                font-weight: 600;
                font-size: 12px;
            }
            #${ROOT_ID} .mt-pill.is-paused .mt-pill-badge {
                background: rgba(156, 163, 175, 0.16);
                color: #9ca3af;
            }
            #${ROOT_ID} .mt-pill-date {
                padding: 1px 6px;
                border-radius: 999px;
                background: rgba(251, 191, 36, 0.16);
                color: #fcd34d;
                font-size: 11px;
                font-weight: 500;
            }
            #${ROOT_ID} .mt-pill-nas {
                padding: 1px 6px;
                border-radius: 999px;
                background: rgba(96, 165, 250, 0.16);
                color: #93c5fd;
                font-size: 11px;
                font-weight: 500;
            }
            #${ROOT_ID} .mt-pill-torrent {
                padding: 1px 6px;
                border-radius: 999px;
                background: rgba(192, 132, 252, 0.16);
                color: #d8b4fe;
                font-size: 11px;
                font-weight: 500;
            }

            #${ROOT_ID} .mt-panel {
                position: absolute;
                right: 0;
                bottom: 44px;
                width: 364px;
                max-height: calc(100vh - 80px);
                overflow-y: auto;
                background: #18181b;
                border: 1px solid #30363d;
                border-radius: 10px;
                box-shadow: 0 12px 32px rgba(0, 0, 0, 0.65);
                padding: 14px;
                display: none;
            }
            #${ROOT_ID} .mt-panel.is-open {
                display: block;
            }
            #${ROOT_ID} .mt-panel-header {
                display: flex;
                align-items: center;
                justify-content: space-between;
                margin-bottom: 10px;
                padding-bottom: 8px;
                border-bottom: 1px solid #27272a;
            }
            #${ROOT_ID} .mt-panel-title {
                font-weight: 600;
                font-size: 14px;
                color: #f3f4f6;
            }
            #${ROOT_ID} .mt-panel-close {
                background: transparent;
                border: none;
                color: #9ca3af;
                font-size: 18px;
                line-height: 1;
                cursor: pointer;
                padding: 2px 6px;
                border-radius: 4px;
            }
            #${ROOT_ID} .mt-panel-close:hover {
                background: #27272a;
                color: #f3f4f6;
            }
            #${ROOT_ID} .mt-section {
                background: rgba(39, 39, 42, 0.45);
                border: 1px solid #27272a;
                border-radius: 8px;
                padding: 10px;
                margin-top: 10px;
            }
            #${ROOT_ID} .mt-section-title {
                font-size: 12px;
                font-weight: 600;
                color: #a1a1aa;
                margin-bottom: 8px;
                display: flex;
                align-items: center;
                justify-content: space-between;
            }
            #${ROOT_ID} .mt-row {
                display: flex;
                align-items: center;
                justify-content: space-between;
                margin-bottom: 8px;
                gap: 8px;
            }
            #${ROOT_ID} .mt-row:last-child {
                margin-bottom: 0;
            }
            #${ROOT_ID} .mt-label {
                color: #d1d5db;
                font-size: 12.5px;
            }
            #${ROOT_ID} .mt-seg {
                display: inline-flex;
                background: #27272a;
                border-radius: 6px;
                padding: 2px;
                gap: 2px;
            }
            #${ROOT_ID} .mt-seg-full {
                display: grid;
                grid-template-columns: repeat(4, 1fr);
                width: 100%;
                background: #27272a;
                border-radius: 6px;
                padding: 2px;
                gap: 2px;
            }
            #${ROOT_ID} .mt-seg-2 {
                display: grid;
                grid-template-columns: repeat(2, 1fr);
                width: 100%;
                background: #27272a;
                border-radius: 6px;
                padding: 2px;
                gap: 2px;
                margin-bottom: 8px;
            }
            #${ROOT_ID} .mt-seg button,
            #${ROOT_ID} .mt-seg-full button,
            #${ROOT_ID} .mt-seg-2 button {
                border: none;
                background: transparent;
                color: #9ca3af;
                padding: 4px 8px;
                border-radius: 4px;
                font-size: 12px;
                cursor: pointer;
                white-space: nowrap;
            }
            #${ROOT_ID} .mt-seg button.is-active,
            #${ROOT_ID} .mt-seg-full button.is-active,
            #${ROOT_ID} .mt-seg-2 button.is-active {
                background: #0d9488;
                color: #ffffff;
                font-weight: 500;
            }
            #${ROOT_ID} .mt-checkbox {
                width: 16px;
                height: 16px;
                accent-color: #14b8a6;
                cursor: pointer;
            }
            #${ROOT_ID} .mt-date-controls {
                margin-top: 8px;
            }
            #${ROOT_ID} .mt-date-row {
                display: flex;
                align-items: center;
                gap: 6px;
            }
            #${ROOT_ID} .mt-date-input {
                flex: 1;
                min-width: 0;
                background: #09090b;
                border: 1px solid #3f3f46;
                border-radius: 6px;
                color: #f3f4f6;
                padding: 5px 8px;
                font-size: 12px;
                color-scheme: dark;
                outline: none;
            }
            #${ROOT_ID} .mt-date-input:focus {
                border-color: #14b8a6;
            }
            #${ROOT_ID} .mt-date-sep {
                color: #71717a;
                font-size: 12px;
                flex-shrink: 0;
            }
            #${ROOT_ID} .mt-presets {
                display: flex;
                flex-wrap: wrap;
                gap: 5px;
                margin-top: 7px;
            }
            #${ROOT_ID} .mt-preset-btn {
                border: 1px solid #3f3f46;
                background: #18181b;
                color: #d4d4d8;
                padding: 2px 7px;
                border-radius: 4px;
                font-size: 11px;
                cursor: pointer;
            }
            #${ROOT_ID} .mt-preset-btn:hover {
                border-color: #14b8a6;
                color: #5eead4;
            }
            #${ROOT_ID} .mt-date-caption,
            #${ROOT_ID} .mt-sub-hint {
                margin-top: 6px;
                font-size: 11.5px;
                color: #a1a1aa;
            }
            #${ROOT_ID} .mt-date-caption.is-warn {
                color: #fbbf24;
            }
            #${ROOT_ID} .mt-nas-btn-row {
                display: flex;
                gap: 6px;
                flex-wrap: wrap;
            }
            #${ROOT_ID} .mt-nas-list {
                margin-top: 8px;
                display: flex;
                flex-direction: column;
                gap: 5px;
            }
            #${ROOT_ID} .mt-nas-item {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 6px;
                background: #09090b;
                border: 1px solid #27272a;
                border-radius: 6px;
                padding: 5px 8px;
                font-size: 11.5px;
            }
            #${ROOT_ID} .mt-nas-item-info {
                min-width: 0;
                flex: 1;
            }
            #${ROOT_ID} .mt-nas-item-name {
                color: #e4e4e7;
                font-weight: 500;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            #${ROOT_ID} .mt-nas-item-meta {
                color: #71717a;
                font-size: 11px;
            }
            #${ROOT_ID} .mt-nas-item-ops {
                display: flex;
                gap: 4px;
                flex-shrink: 0;
            }
            #${ROOT_ID} .mt-icon-btn {
                border: 1px solid #3f3f46;
                background: #18181b;
                color: #d4d4d8;
                padding: 2px 6px;
                border-radius: 4px;
                font-size: 11px;
                cursor: pointer;
            }
            #${ROOT_ID} .mt-icon-btn:hover {
                border-color: #14b8a6;
                color: #5eead4;
            }
            #${ROOT_ID} .mt-icon-btn.is-danger:hover {
                border-color: #f87171;
                color: #fca5a5;
            }
            #${ROOT_ID} .mt-import-box {
                margin-top: 8px;
                padding-top: 8px;
                border-top: 1px dashed #3f3f46;
            }
            #${ROOT_ID} .mt-field-title {
                display: block;
                margin: 8px 0 5px;
                font-size: 11.5px;
                color: #9ca3af;
            }
            #${ROOT_ID} .mt-textarea {
                width: 100%;
                height: 82px;
                background: #09090b;
                border: 1px solid #3f3f46;
                border-radius: 6px;
                color: #f3f4f6;
                padding: 7px 8px;
                font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
                font-size: 12px;
                resize: vertical;
                outline: none;
            }
            #${ROOT_ID} .mt-textarea:focus {
                border-color: #14b8a6;
            }
            #${ROOT_ID} .mt-actions {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 6px;
                margin-top: 8px;
            }
            #${ROOT_ID} .mt-btn {
                border: 1px solid #3f3f46;
                background: #27272a;
                color: #e5e7eb;
                padding: 4px 9px;
                border-radius: 6px;
                font-size: 12px;
                cursor: pointer;
            }
            #${ROOT_ID} .mt-btn:hover {
                background: #3f3f46;
            }
            #${ROOT_ID} .mt-btn:disabled {
                opacity: 0.5;
                cursor: not-allowed;
            }
            #${ROOT_ID} .mt-btn-primary {
                background: #0d9488;
                border-color: #0d9488;
                color: #ffffff;
                font-weight: 500;
            }
            #${ROOT_ID} .mt-btn-primary:hover {
                background: #0f766e;
            }
            #${ROOT_ID} .mt-footer {
                margin-top: 10px;
                padding-top: 8px;
                border-top: 1px solid #27272a;
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 8px;
            }
            #${ROOT_ID} .mt-hint {
                font-size: 11px;
                color: #9ca3af;
            }
            #${ROOT_ID} .mt-link-btn {
                border: none;
                background: transparent;
                color: #71717a;
                font-size: 11px;
                cursor: pointer;
                padding: 2px 4px;
                flex-shrink: 0;
            }
            #${ROOT_ID} .mt-link-btn:hover {
                color: #d4d4d8;
                text-decoration: underline;
            }
        `;
        (document.head || document.documentElement).appendChild(style);
    }

    let uiRefs = null;

    function mountUI() {
        if (document.getElementById(ROOT_ID) || !document.body) return;

        const root = document.createElement('div');
        root.id = ROOT_ID;
        root.innerHTML = `
            <div class="mt-panel" role="dialog" aria-label="M-Team 筛选与屏蔽设置">
                <div class="mt-panel-header">
                    <span class="mt-panel-title">M-Team 种子筛选屏蔽器 <small style="color:#71717a;font-weight:400;">v${SCRIPT_VERSION}</small></span>
                    <button type="button" class="mt-panel-close" title="关闭">×</button>
                </div>

                <div class="mt-row">
                    <span class="mt-label">总开关（启用筛选）</span>
                    <input type="checkbox" class="mt-checkbox" data-role="enabled" />
                </div>
                <div class="mt-row">
                    <span class="mt-label">命中处理</span>
                    <div class="mt-seg">
                        <button type="button" data-mode="hide">完全隐藏</button>
                        <button type="button" data-mode="dim">半透明标记</button>
                    </div>
                </div>
                <div class="mt-row">
                    <span class="mt-label" title="屏蔽 M-Team 列表底部带绿色 ✓ 已下载完成进度条的种子">屏蔽已完成（绿色 ✓）</span>
                    <input type="checkbox" class="mt-checkbox" data-role="hideCompleted" />
                </div>
                <div class="mt-row">
                    <span class="mt-label" title="屏蔽 M-Team 列表底部带灰色未完成进度条（0%–99%，无绿色 ✓）的种子，不影响从未下载过的种子">屏蔽未下载完成（灰色进度条）</span>
                    <input type="checkbox" class="mt-checkbox" data-role="hideIncomplete" />
                </div>

                <div class="mt-section">
                    <div class="mt-section-title">
                        <span>本地 / NAS 已有查重屏蔽</span>
                        <input type="checkbox" class="mt-checkbox" data-role="nasEnabled" title="开关本地/NAS已有查重" />
                    </div>
                    <div data-role="nasBody">
                        <div class="mt-seg-2">
                            <button type="button" data-nas-mode="smart" title="同时匹配番号和片名/单作品文件夹名（自动忽略分类/女优父目录）">智能(番号+片名)</button>
                            <button type="button" data-nas-mode="code" title="仅匹配提取到的番号（如 SIVR-525、FC2-123456），最精准">仅匹配番号</button>
                        </div>
                        <div class="mt-nas-btn-row">
                            <button type="button" class="mt-btn mt-btn-primary" data-action="nas-pick">添加文件夹</button>
                            <button type="button" class="mt-btn" data-action="nas-rescan" title="重新扫描已记住的本地/NAS文件夹">刷新索引</button>
                            <button type="button" class="mt-btn" data-action="nas-import-toggle" title="大目录或未挂载SMB时，可直接粘贴/导入文件名清单">导入清单</button>
                        </div>
                        <input type="file" webkitdirectory multiple style="display:none;" data-role="webkitDirInput" />
                        <input type="file" accept=".txt,.csv,.list,.log" style="display:none;" data-role="importFileInput" />
                        <div class="mt-import-box" data-role="nasImportBox" style="display:none;">
                            <div class="mt-sub-hint" style="margin-top:0;margin-bottom:5px;">
                                粘贴文件名/文件夹名（每行一条），或直接导入 .txt 清单：
                            </div>
                            <textarea class="mt-textarea" data-role="nasImportText" style="height:68px;" spellcheck="false" placeholder="例如：&#10;SIVR-525-C.mp4&#10;ModelMediaVR YanLin The Best Bathing Experience"></textarea>
                            <div class="mt-actions">
                                <button type="button" class="mt-btn" data-action="nas-import-file">选择 .txt 文件</button>
                                <button type="button" class="mt-btn mt-btn-primary" data-action="nas-import-apply">解析并添加</button>
                            </div>
                        </div>
                        <div class="mt-nas-list" data-role="nasList"></div>
                        <div class="mt-sub-hint" data-role="nasStatus"></div>
                    </div>
                </div>

                <div class="mt-section">
                    <div class="mt-section-title">
                        <span>已完成种子文件屏蔽（.torrent）</span>
                        <input type="checkbox" class="mt-checkbox" data-role="torrentDirEnabled" title="开关已完成种子目录屏蔽（如 Z:\\Torrents\\finished）" />
                    </div>
                    <div data-role="torrentDirBody">
                        <div class="mt-seg-2">
                            <button type="button" data-torrent-mode="smart" title="优先匹配 .torrent 内嵌的 M-Team 种子 ID，并补充按种子名/番号/片名查重">ID + 智能查重</button>
                            <button type="button" data-torrent-mode="exact" title="仅按 .torrent 内嵌的 M-Team 种子 ID 或种子精确同名匹配（绝不跨版本误杀）">仅精准(ID/同名)</button>
                        </div>
                        <div class="mt-nas-btn-row">
                            <button type="button" class="mt-btn mt-btn-primary" data-action="torrent-pick">添加种子目录</button>
                            <button type="button" class="mt-btn" data-action="torrent-rescan" title="重新扫描已记住的 .torrent 种子目录">刷新种子</button>
                        </div>
                        <input type="file" webkitdirectory multiple style="display:none;" data-role="webkitTorrentDirInput" />
                        <div class="mt-nas-list" data-role="torrentList"></div>
                        <div class="mt-sub-hint" data-role="torrentStatus"></div>
                    </div>
                </div>

                <div class="mt-section">
                    <div class="mt-section-title">
                        <span>按发布时间筛选</span>
                    </div>
                    <div class="mt-seg-full">
                        <button type="button" data-date-mode="off">不限</button>
                        <button type="button" data-date-mode="after">某日后</button>
                        <button type="button" data-date-mode="before">某日前</button>
                        <button type="button" data-date-mode="range">区间</button>
                    </div>
                    <div class="mt-date-controls" data-role="dateControls" style="display:none;">
                        <div class="mt-date-row">
                            <input type="date" class="mt-date-input" data-role="dateAfter" title="开始日期（含当天）" />
                            <span class="mt-date-sep" data-role="dateSep">至</span>
                            <input type="date" class="mt-date-input" data-role="dateBefore" title="结束日期（含当天）" />
                        </div>
                        <div class="mt-presets" data-role="datePresets"></div>
                        <div class="mt-date-caption" data-role="dateCaption"></div>
                    </div>
                </div>

                <div class="mt-section">
                    <div class="mt-section-title">
                        <span>标记 / 关键词屏蔽</span>
                        <input type="checkbox" class="mt-checkbox" data-role="keywordEnabled" title="开关标记屏蔽" />
                    </div>
                    <div data-role="keywordBody">
                        <div class="mt-row">
                            <span class="mt-label" title="关闭时仅匹配 AI破解 等标签胶囊；开启后也会检查标题和副标题文字">同时匹配标题/副标题</span>
                            <input type="checkbox" class="mt-checkbox" data-role="matchTitle" />
                        </div>
                        <label class="mt-field-title" for="mt-ai-blocker-keywords">
                            屏蔽规则（每行一个，不区分大小写，支持 /正则/i）：
                        </label>
                        <textarea id="mt-ai-blocker-keywords" class="mt-textarea" spellcheck="false"></textarea>
                        <div class="mt-actions">
                            <button type="button" class="mt-btn" data-action="reset">恢复默认</button>
                            <button type="button" class="mt-btn mt-btn-primary" data-action="save">保存规则</button>
                        </div>
                    </div>
                </div>

                <div class="mt-footer">
                    <div class="mt-hint" data-role="statusHint"></div>
                    <button type="button" class="mt-link-btn" data-action="hide-pill" title="隐藏后可在油猴插件菜单中重新显示">隐藏按钮</button>
                </div>
            </div>
            <div class="mt-pill" role="button" tabindex="0" title="点击打开筛选与屏蔽设置">
                <span class="mt-pill-dot"></span>
                <span class="mt-pill-text">已屏蔽</span>
                <span class="mt-pill-badge">0</span>
                <span class="mt-pill-nas" style="display:none;"></span>
                <span class="mt-pill-torrent" style="display:none;"></span>
                <span class="mt-pill-date" style="display:none;"></span>
            </div>
        `;

        document.body.appendChild(root);

        const panel = root.querySelector('.mt-panel');
        const pill = root.querySelector('.mt-pill');
        const pillText = root.querySelector('.mt-pill-text');
        const pillBadge = root.querySelector('.mt-pill-badge');
        const pillNas = root.querySelector('.mt-pill-nas');
        const pillTorrent = root.querySelector('.mt-pill-torrent');
        const pillDate = root.querySelector('.mt-pill-date');
        const closeBtn = root.querySelector('.mt-panel-close');
        const enabledInput = root.querySelector('input[data-role="enabled"]');
        const hideCompletedInput = root.querySelector('input[data-role="hideCompleted"]');
        const hideIncompleteInput = root.querySelector('input[data-role="hideIncomplete"]');
        const modeButtons = root.querySelectorAll('button[data-mode]');

        // NAS refs
        const nasEnabledInput = root.querySelector('input[data-role="nasEnabled"]');
        const nasBody = root.querySelector('[data-role="nasBody"]');
        const nasModeButtons = root.querySelectorAll('button[data-nas-mode]');
        const nasPickBtn = root.querySelector('button[data-action="nas-pick"]');
        const nasRescanBtn = root.querySelector('button[data-action="nas-rescan"]');
        const nasImportToggleBtn = root.querySelector('button[data-action="nas-import-toggle"]');
        const webkitDirInput = root.querySelector('input[data-role="webkitDirInput"]');
        const importFileInput = root.querySelector('input[data-role="importFileInput"]');
        const nasImportBox = root.querySelector('[data-role="nasImportBox"]');
        const nasImportText = root.querySelector('textarea[data-role="nasImportText"]');
        const nasImportFileBtn = root.querySelector('button[data-action="nas-import-file"]');
        const nasImportApplyBtn = root.querySelector('button[data-action="nas-import-apply"]');
        const nasList = root.querySelector('[data-role="nasList"]');
        const nasStatus = root.querySelector('[data-role="nasStatus"]');

        // Torrent folder refs
        const torrentDirEnabledInput = root.querySelector('input[data-role="torrentDirEnabled"]');
        const torrentDirBody = root.querySelector('[data-role="torrentDirBody"]');
        const torrentModeButtons = root.querySelectorAll('button[data-torrent-mode]');
        const torrentPickBtn = root.querySelector('button[data-action="torrent-pick"]');
        const torrentRescanBtn = root.querySelector('button[data-action="torrent-rescan"]');
        const webkitTorrentDirInput = root.querySelector('input[data-role="webkitTorrentDirInput"]');
        const torrentList = root.querySelector('[data-role="torrentList"]');
        const torrentStatus = root.querySelector('[data-role="torrentStatus"]');

        // Date refs
        const dateModeButtons = root.querySelectorAll('button[data-date-mode]');
        const dateControls = root.querySelector('[data-role="dateControls"]');
        const dateAfterInput = root.querySelector('input[data-role="dateAfter"]');
        const dateBeforeInput = root.querySelector('input[data-role="dateBefore"]');
        const dateSep = root.querySelector('[data-role="dateSep"]');
        const datePresets = root.querySelector('[data-role="datePresets"]');
        const dateCaption = root.querySelector('[data-role="dateCaption"]');

        // Keyword refs
        const keywordEnabledInput = root.querySelector('input[data-role="keywordEnabled"]');
        const keywordBody = root.querySelector('[data-role="keywordBody"]');
        const matchTitleInput = root.querySelector('input[data-role="matchTitle"]');
        const textarea = root.querySelector('#mt-ai-blocker-keywords');
        const resetBtn = root.querySelector('button[data-action="reset"]');
        const saveBtn = root.querySelector('button[data-action="save"]');

        const hidePillBtn = root.querySelector('button[data-action="hide-pill"]');
        const statusHint = root.querySelector('[data-role="statusHint"]');

        uiRefs = {
            root,
            panel,
            pill,
            pillText,
            pillBadge,
            pillNas,
            pillTorrent,
            pillDate,
            enabledInput,
            hideCompletedInput,
            hideIncompleteInput,
            modeButtons,
            nasEnabledInput,
            nasBody,
            nasModeButtons,
            nasPickBtn,
            nasRescanBtn,
            webkitDirInput,
            importFileInput,
            nasImportBox,
            nasImportText,
            nasList,
            nasStatus,
            torrentDirEnabledInput,
            torrentDirBody,
            torrentModeButtons,
            torrentPickBtn,
            torrentRescanBtn,
            webkitTorrentDirInput,
            torrentList,
            torrentStatus,
            dateModeButtons,
            dateControls,
            dateAfterInput,
            dateBeforeInput,
            dateSep,
            datePresets,
            dateCaption,
            keywordEnabledInput,
            keywordBody,
            matchTitleInput,
            textarea,
            statusHint,
        };

        pill.addEventListener('click', () => setPanelOpen(!panelOpen));
        pill.addEventListener('keydown', e => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setPanelOpen(!panelOpen);
            }
        });
        closeBtn.addEventListener('click', () => setPanelOpen(false));

        enabledInput.addEventListener('change', () => {
            config.enabled = enabledInput.checked;
            saveConfig(config);
            refreshMenu();
            scanAndFilter();
        });

        hideCompletedInput.addEventListener('change', () => {
            config.hideCompleted = hideCompletedInput.checked;
            saveConfig(config);
            scanAndFilter();
        });

        if (hideIncompleteInput) {
            hideIncompleteInput.addEventListener('change', () => {
                config.hideIncomplete = hideIncompleteInput.checked;
                saveConfig(config);
                scanAndFilter();
            });
        }

        modeButtons.forEach(btn => {
            btn.addEventListener('click', () => {
                config.displayMode = btn.dataset.mode === 'dim' ? 'dim' : 'hide';
                saveConfig(config);
                refreshMenu();
                syncPanelInputs();
                scanAndFilter();
            });
        });

        // NAS 事件绑定
        nasEnabledInput.addEventListener('change', () => {
            config.nasEnabled = nasEnabledInput.checked;
            saveConfig(config);
            syncPanelInputs();
            refreshMenu();
            scanAndFilter();
        });

        nasModeButtons.forEach(btn => {
            btn.addEventListener('click', () => {
                config.nasMatchMode = btn.dataset.nasMode === 'code' ? 'code' : 'smart';
                nasResultCache.clear();
                saveConfig(config);
                syncPanelInputs();
                scanAndFilter();
            });
        });

        nasPickBtn.addEventListener('click', () => {
            handlePickNasFolder();
        });

        nasRescanBtn.addEventListener('click', () => {
            handleRescanAllDirs();
        });

        nasImportToggleBtn.addEventListener('click', () => {
            importOpen = !importOpen;
            nasImportBox.style.display = importOpen ? 'block' : 'none';
        });

        nasImportFileBtn.addEventListener('click', () => {
            importFileInput.value = '';
            importFileInput.click();
        });

        importFileInput.addEventListener('change', () => {
            const file = importFileInput.files && importFileInput.files[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = () => {
                handleImportLines(String(reader.result || ''), file.name);
            };
            reader.readAsText(file, 'utf-8');
        });

        nasImportApplyBtn.addEventListener('click', () => {
            handleImportLines(nasImportText.value, '手动导入清单');
            nasImportText.value = '';
            importOpen = false;
            nasImportBox.style.display = 'none';
        });

        webkitDirInput.addEventListener('change', async () => {
            if (!webkitDirInput.files || webkitDirInput.files.length === 0) return;
            isNasScanning = true;
            nasScanMessage = '正在解析已选目录...';
            updateNasStatusUI();

            const { rootName, items } = parseWebkitFileList(webkitDirInput.files);
            const existing = nasSources.find(s => s.type === 'webkit' && s.name === rootName);
            const id = existing ? existing.id : 'wk_' + Date.now();
            const source = buildNasSourceFromEntries(id, rootName, 'webkit', items);
            upsertNasSource(source);
            await saveNasIndex();

            isNasScanning = false;
            nasScanMessage = `已扫描「${rootName}」：${source.codes.length} 番号 / ${source.titles.length} 片名`;
            renderNasSourcesList();
            refreshMenu();
            scanAndFilter();
        });

        // 已完成 .torrent 种子目录事件绑定
        if (torrentDirEnabledInput) {
            torrentDirEnabledInput.addEventListener('change', () => {
                config.torrentDirEnabled = torrentDirEnabledInput.checked;
                saveConfig(config);
                syncPanelInputs();
                refreshMenu();
                scanAndFilter();
            });
        }

        if (torrentModeButtons && torrentModeButtons.length > 0) {
            torrentModeButtons.forEach(btn => {
                btn.addEventListener('click', () => {
                    config.torrentMatchMode = btn.dataset.torrentMode === 'exact' ? 'exact' : 'smart';
                    torrentResultCache.clear();
                    saveConfig(config);
                    syncPanelInputs();
                    scanAndFilter();
                });
            });
        }

        if (torrentPickBtn) {
            torrentPickBtn.addEventListener('click', () => {
                handlePickTorrentFolder();
            });
        }

        if (torrentRescanBtn) {
            torrentRescanBtn.addEventListener('click', () => {
                handleRescanAllTorrentDirs();
            });
        }

        if (webkitTorrentDirInput) {
            webkitTorrentDirInput.addEventListener('change', async () => {
                if (!webkitTorrentDirInput.files || webkitTorrentDirInput.files.length === 0) return;
                isTorrentScanning = true;
                torrentScanMessage = '正在解析已选种子目录...';
                updateTorrentStatusUI();

                const { rootName, items } = await parseWebkitTorrentFileList(
                    webkitTorrentDirInput.files,
                    (done, total) => {
                        torrentScanMessage = `正在解析种子目录：${done}/${total} 个 .torrent...`;
                        updateTorrentStatusUI();
                    }
                );
                const existing = torrentSources.find(s => s.type === 'twebkit' && s.name === rootName);
                const id = existing ? existing.id : 'twk_' + Date.now();
                const source = buildTorrentSourceFromItems(id, rootName, 'twebkit', items);
                upsertTorrentSource(source);
                await saveTorrentIndex();

                isTorrentScanning = false;
                torrentScanMessage = `已扫描「${rootName}」：${source.rawCount} 个种子（含 ${source.idCount} 个精准 ID）`;
                renderTorrentSourcesList();
                refreshMenu();
                scanAndFilter();
            });
        }

        // 时间筛选事件绑定
        dateModeButtons.forEach(btn => {
            btn.addEventListener('click', () => {
                const nextMode = btn.dataset.dateMode;
                if (!VALID_DATE_MODES.has(nextMode)) return;
                if (nextMode === 'before' && !config.dateBefore && config.dateAfter) {
                    config.dateBefore = config.dateAfter;
                } else if (nextMode === 'after' && !config.dateAfter && config.dateBefore) {
                    config.dateAfter = config.dateBefore;
                }
                config.dateFilterMode = nextMode;
                saveConfig(config);
                syncPanelInputs();
                refreshMenu();
                scanAndFilter();
            });
        });

        dateAfterInput.addEventListener('change', () => {
            config.dateAfter = sanitizeDateInput(dateAfterInput.value);
            saveConfig(config);
            syncDateUI();
            refreshMenu();
            scanAndFilter();
        });

        dateBeforeInput.addEventListener('change', () => {
            config.dateBefore = sanitizeDateInput(dateBeforeInput.value);
            saveConfig(config);
            syncDateUI();
            refreshMenu();
            scanAndFilter();
        });

        // 关键词屏蔽事件绑定
        keywordEnabledInput.addEventListener('change', () => {
            config.keywordEnabled = keywordEnabledInput.checked;
            saveConfig(config);
            syncPanelInputs();
            scanAndFilter();
        });

        matchTitleInput.addEventListener('change', () => {
            config.matchTitle = matchTitleInput.checked;
            saveConfig(config);
            scanAndFilter();
        });

        saveBtn.addEventListener('click', () => {
            const lines = textarea.value
                .split(/\r?\n/)
                .map(s => s.trim())
                .filter(Boolean);
            config.keywords = lines;
            compiledRules = compileRules(config.keywords);
            saveConfig(config);
            scanAndFilter();
            statusHint.textContent = `已保存 ${compiledRules.length} 条规则，当前页命中 ${blockedCount} 条`;
        });

        resetBtn.addEventListener('click', () => {
            config.keywords = [...DEFAULT_CONFIG.keywords];
            compiledRules = compileRules(config.keywords);
            saveConfig(config);
            syncPanelInputs();
            scanAndFilter();
            statusHint.textContent = '已恢复默认标记规则';
        });

        hidePillBtn.addEventListener('click', () => {
            config.showFloatingButton = false;
            saveConfig(config);
            setPanelOpen(false);
            refreshMenu();
            updateUIStatus();
        });

        syncPanelInputs();
        updateUIStatus();
    }

    function updateNasStatusUI() {
        if (!uiRefs) return;
        uiRefs.nasPickBtn.disabled = isNasScanning;
        uiRefs.nasRescanBtn.disabled = isNasScanning;
        if (nasScanMessage) {
            uiRefs.nasStatus.textContent = nasScanMessage;
        } else if (nasSources.length === 0) {
            uiRefs.nasStatus.textContent =
                '支持选本地目录或 Windows 映射的 NAS 目录（如 Z:\\VR、\\\\NAS\\共享\\子目录）';
        } else {
            uiRefs.nasStatus.textContent = `总索引：${nasCodeMap.size} 番号 · ${nasTitleEntries.length} 片名 · ${nasExactFolderMap.size} 文件夹`;
        }
    }

    function renderNasSourcesList() {
        if (!uiRefs) return;
        const container = uiRefs.nasList;
        container.textContent = '';

        for (const src of nasSources) {
            const row = document.createElement('div');
            row.className = 'mt-nas-item';

            const info = document.createElement('div');
            info.className = 'mt-nas-item-info';

            const nameEl = document.createElement('div');
            nameEl.className = 'mt-nas-item-name';
            const prefix = src.type === 'import' ? '📋 ' : '📁 ';
            nameEl.textContent = prefix + src.name;
            nameEl.title = src.name;

            const metaEl = document.createElement('div');
            metaEl.className = 'mt-nas-item-meta';
            const timeStr = src.scannedAt ? formatLocalDate(new Date(src.scannedAt)) : '';
            metaEl.textContent = `${src.codes.length} 番号 · ${src.titles.length} 片名${timeStr ? ' · ' + timeStr : ''}`;

            info.appendChild(nameEl);
            info.appendChild(metaEl);

            const ops = document.createElement('div');
            ops.className = 'mt-nas-item-ops';

            if (src.type === 'dir') {
                const refreshBtn = document.createElement('button');
                refreshBtn.type = 'button';
                refreshBtn.className = 'mt-icon-btn';
                refreshBtn.textContent = '刷新';
                refreshBtn.title = '重新扫描此文件夹';
                refreshBtn.addEventListener('click', () => handleRescanSource(src.id));
                ops.appendChild(refreshBtn);
            }

            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'mt-icon-btn is-danger';
            delBtn.textContent = '移除';
            delBtn.title = '从查重索引中移除';
            delBtn.addEventListener('click', () => removeNasSource(src.id));
            ops.appendChild(delBtn);

            row.appendChild(info);
            row.appendChild(ops);
            container.appendChild(row);
        }

        updateNasStatusUI();
    }

    function updateTorrentStatusUI() {
        if (!uiRefs || !uiRefs.torrentStatus) return;
        if (uiRefs.torrentPickBtn) uiRefs.torrentPickBtn.disabled = isTorrentScanning;
        if (uiRefs.torrentRescanBtn) uiRefs.torrentRescanBtn.disabled = isTorrentScanning;
        if (torrentScanMessage) {
            uiRefs.torrentStatus.textContent = torrentScanMessage;
        } else if (torrentSources.length === 0) {
            uiRefs.torrentStatus.textContent =
                '支持选择下载器已完成种子备份目录（如 Z:\\Torrents\\finished），自动读取 .torrent 内嵌 M-Team ID 与文件名';
        } else {
            const totalRaw = torrentSources.reduce((acc, s) => acc + (s.rawCount || 0), 0);
            uiRefs.torrentStatus.textContent = `已索引：${totalRaw} 个 .torrent（${torrentIdMap.size} 精准ID · ${torrentTitleEntries.length} 片名）`;
        }
    }

    function renderTorrentSourcesList() {
        if (!uiRefs || !uiRefs.torrentList) return;
        const container = uiRefs.torrentList;
        container.textContent = '';

        for (const src of torrentSources) {
            const row = document.createElement('div');
            row.className = 'mt-nas-item';

            const info = document.createElement('div');
            info.className = 'mt-nas-item-info';

            const nameEl = document.createElement('div');
            nameEl.className = 'mt-nas-item-name';
            nameEl.textContent = '🌱 ' + src.name;
            nameEl.title = src.name;

            const metaEl = document.createElement('div');
            metaEl.className = 'mt-nas-item-meta';
            const timeStr = src.scannedAt ? formatLocalDate(new Date(src.scannedAt)) : '';
            metaEl.textContent = `${src.rawCount || 0} 种子 · ${src.idCount || 0} 精准ID${timeStr ? ' · ' + timeStr : ''}`;

            info.appendChild(nameEl);
            info.appendChild(metaEl);

            const ops = document.createElement('div');
            ops.className = 'mt-nas-item-ops';

            if (src.type === 'tdir') {
                const refreshBtn = document.createElement('button');
                refreshBtn.type = 'button';
                refreshBtn.className = 'mt-icon-btn';
                refreshBtn.textContent = '刷新';
                refreshBtn.title = '重新扫描此种子目录';
                refreshBtn.addEventListener('click', () => handleRescanTorrentSource(src.id));
                ops.appendChild(refreshBtn);
            }

            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'mt-icon-btn is-danger';
            delBtn.textContent = '移除';
            delBtn.title = '从已完成种子目录查重中移除';
            delBtn.addEventListener('click', () => removeTorrentSource(src.id));
            ops.appendChild(delBtn);

            row.appendChild(info);
            row.appendChild(ops);
            container.appendChild(row);
        }

        updateTorrentStatusUI();
    }

    function renderDatePresets() {
        if (!uiRefs) return;
        const mode = config.dateFilterMode;
        const container = uiRefs.datePresets;
        container.textContent = '';

        const nowYear = new Date().getFullYear();
        let presets = [];

        if (mode === 'after') {
            presets = [
                { label: '近7天', apply: () => { config.dateAfter = getRelativeDateString(-7); } },
                { label: '近30天', apply: () => { config.dateAfter = getRelativeDateString(-30); } },
                { label: '近90天', apply: () => { config.dateAfter = getRelativeDateString(-90); } },
                { label: '今年以来', apply: () => { config.dateAfter = `${nowYear}-01-01`; } },
                { label: '清空', apply: () => { config.dateAfter = ''; } },
            ];
        } else if (mode === 'before') {
            presets = [
                { label: '7天前', apply: () => { config.dateBefore = getRelativeDateString(-7); } },
                { label: '30天前', apply: () => { config.dateBefore = getRelativeDateString(-30); } },
                { label: '90天前', apply: () => { config.dateBefore = getRelativeDateString(-90); } },
                { label: '去年及以前', apply: () => { config.dateBefore = `${nowYear - 1}-12-31`; } },
                { label: '清空', apply: () => { config.dateBefore = ''; } },
            ];
        } else if (mode === 'range') {
            presets = [
                {
                    label: '近30天',
                    apply: () => {
                        config.dateAfter = getRelativeDateString(-30);
                        config.dateBefore = formatLocalDate(new Date());
                    },
                },
                {
                    label: '今年',
                    apply: () => {
                        config.dateAfter = `${nowYear}-01-01`;
                        config.dateBefore = formatLocalDate(new Date());
                    },
                },
                {
                    label: '去年全年',
                    apply: () => {
                        config.dateAfter = `${nowYear - 1}-01-01`;
                        config.dateBefore = `${nowYear - 1}-12-31`;
                    },
                },
                {
                    label: '清空',
                    apply: () => {
                        config.dateAfter = '';
                        config.dateBefore = '';
                    },
                },
            ];
        }

        for (const p of presets) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'mt-preset-btn';
            btn.textContent = p.label;
            btn.addEventListener('click', () => {
                p.apply();
                saveConfig(config);
                syncDateUI();
                refreshMenu();
                scanAndFilter();
            });
            container.appendChild(btn);
        }
    }

    function syncDateUI() {
        if (!uiRefs) return;
        const mode = config.dateFilterMode;

        uiRefs.dateModeButtons.forEach(btn => {
            btn.classList.toggle('is-active', btn.dataset.dateMode === mode);
        });

        if (mode === 'off') {
            uiRefs.dateControls.style.display = 'none';
            return;
        }

        uiRefs.dateControls.style.display = 'block';
        uiRefs.dateAfterInput.value = config.dateAfter;
        uiRefs.dateBeforeInput.value = config.dateBefore;

        uiRefs.dateAfterInput.style.display = mode === 'after' || mode === 'range' ? '' : 'none';
        uiRefs.dateBeforeInput.style.display = mode === 'before' || mode === 'range' ? '' : 'none';
        uiRefs.dateSep.style.display = mode === 'range' ? '' : 'none';

        renderDatePresets();

        const bounds = getDateFilterBounds();
        uiRefs.dateCaption.classList.toggle('is-warn', bounds.invalidRange);
        if (bounds.invalidRange) {
            uiRefs.dateCaption.textContent = '⚠️ 开始日期晚于结束日期，请重新选择';
        } else if (bounds.active) {
            uiRefs.dateCaption.textContent = `${bounds.summary}（含当天）`;
        } else {
            uiRefs.dateCaption.textContent = '请选择日期或点击上方快捷按钮';
        }
    }

    function setPanelOpen(open) {
        panelOpen = Boolean(open);
        if (!uiRefs) return;
        if (panelOpen) {
            syncPanelInputs();
            uiRefs.panel.classList.add('is-open');
        } else {
            uiRefs.panel.classList.remove('is-open');
        }
        updateUIStatus();
    }

    function syncPanelInputs() {
        if (!uiRefs) return;
        uiRefs.enabledInput.checked = config.enabled;
        uiRefs.hideCompletedInput.checked = config.hideCompleted;
        if (uiRefs.hideIncompleteInput) {
            uiRefs.hideIncompleteInput.checked = config.hideIncomplete;
        }
        uiRefs.modeButtons.forEach(btn => {
            btn.classList.toggle('is-active', btn.dataset.mode === config.displayMode);
        });

        uiRefs.nasEnabledInput.checked = config.nasEnabled;
        uiRefs.nasBody.style.display = config.nasEnabled ? '' : 'none';
        uiRefs.nasModeButtons.forEach(btn => {
            btn.classList.toggle('is-active', btn.dataset.nasMode === config.nasMatchMode);
        });
        renderNasSourcesList();

        if (uiRefs.torrentDirEnabledInput) {
            uiRefs.torrentDirEnabledInput.checked = config.torrentDirEnabled;
        }
        if (uiRefs.torrentDirBody) {
            uiRefs.torrentDirBody.style.display = config.torrentDirEnabled ? '' : 'none';
        }
        if (uiRefs.torrentModeButtons) {
            uiRefs.torrentModeButtons.forEach(btn => {
                btn.classList.toggle('is-active', btn.dataset.torrentMode === config.torrentMatchMode);
            });
        }
        renderTorrentSourcesList();

        uiRefs.keywordEnabledInput.checked = config.keywordEnabled;
        uiRefs.keywordBody.style.display = config.keywordEnabled ? '' : 'none';
        uiRefs.matchTitleInput.checked = config.matchTitle;
        uiRefs.textarea.value = config.keywords.join('\n');

        syncDateUI();
    }

    function updateUIStatus() {
        if (!uiRefs) return;
        const hideWholeRoot = !config.showFloatingButton && !panelOpen;
        uiRefs.root.style.display = hideWholeRoot ? 'none' : '';
        uiRefs.pill.style.display = config.showFloatingButton ? '' : 'none';

        const dateBounds = getDateFilterBounds();
        const nasActive = isNasFilterActive();
        const torrentActive = isTorrentDirFilterActive();

        if (!config.enabled) {
            uiRefs.pill.classList.add('is-paused');
            uiRefs.pillText.textContent = '筛选已暂停';
            uiRefs.pillBadge.textContent = 'OFF';
            uiRefs.pillDate.style.display = 'none';
            uiRefs.pillNas.style.display = 'none';
            if (uiRefs.pillTorrent) uiRefs.pillTorrent.style.display = 'none';
        } else if (isDetailPage()) {
            uiRefs.pill.classList.remove('is-paused');
            uiRefs.pillText.textContent = '详情页未筛选';
            uiRefs.pillBadge.textContent = '0';
            uiRefs.pillDate.style.display = 'none';
            uiRefs.pillNas.style.display = 'none';
            if (uiRefs.pillTorrent) uiRefs.pillTorrent.style.display = 'none';
        } else {
            uiRefs.pill.classList.remove('is-paused');
            uiRefs.pillText.textContent = config.displayMode === 'dim' ? '已弱化' : '已屏蔽';
            uiRefs.pillBadge.textContent = String(blockedCount);

            if (nasActive && blockedByNasCount > 0) {
                uiRefs.pillNas.textContent = `NAS:${blockedByNasCount}`;
                uiRefs.pillNas.style.display = '';
            } else {
                uiRefs.pillNas.style.display = 'none';
            }

            if (uiRefs.pillTorrent) {
                if (torrentActive && blockedByTorrentCount > 0) {
                    uiRefs.pillTorrent.textContent = `种子:${blockedByTorrentCount}`;
                    uiRefs.pillTorrent.style.display = '';
                } else {
                    uiRefs.pillTorrent.style.display = 'none';
                }
            }

            if (dateBounds.active && dateBounds.shortChip) {
                uiRefs.pillDate.textContent = dateBounds.shortChip;
                uiRefs.pillDate.style.display = '';
            } else {
                uiRefs.pillDate.style.display = 'none';
            }
        }

        const parts = [];
        if (blockedByTagCount > 0) parts.push(`标记 ${blockedByTagCount}`);
        if (blockedByDateCount > 0) parts.push(`时间 ${blockedByDateCount}`);
        if (blockedByNasCount > 0) parts.push(`NAS ${blockedByNasCount}`);
        if (blockedByTorrentCount > 0) parts.push(`种子目录 ${blockedByTorrentCount}`);
        if (blockedByCompletedCount > 0) parts.push(`已完成 ${blockedByCompletedCount}`);
        if (blockedByIncompleteCount > 0) parts.push(`未完成 ${blockedByIncompleteCount}`);
        const detailText = parts.length > 0 ? `（${parts.join(' · ')}）` : '';

        uiRefs.pill.title = config.enabled
            ? `点击打开设置 · 当前页已屏蔽 ${blockedCount} 条${detailText}`
            : '筛选已暂停，点击打开设置';

        if (panelOpen) {
            uiRefs.statusHint.textContent = config.enabled
                ? `当前页已屏蔽 ${blockedCount} 条${detailText}`
                : '当前已暂停筛选';
        }
    }

    // ==================== 油猴菜单命令 ====================

    function refreshMenu() {
        if (typeof GM_registerMenuCommand !== 'function') return;
        const canUnregister = typeof GM_unregisterMenuCommand === 'function';
        if (!canUnregister && menuRegisteredOnce) return;

        if (canUnregister) {
            for (const id of menuIds) {
                try {
                    GM_unregisterMenuCommand(id);
                } catch (_) {
                    // ignore
                }
            }
        }
        menuIds = [];
        menuRegisteredOnce = true;

        const register = (label, fn) => {
            try {
                const id = GM_registerMenuCommand(label, fn);
                if (id !== undefined) menuIds.push(id);
            } catch (_) {
                // ignore
            }
        };

        register(config.enabled ? '✅ 筛选状态：已开启（点击暂停）' : '⏸️ 筛选状态：已暂停（点击开启）', () => {
            config.enabled = !config.enabled;
            saveConfig(config);
            syncPanelInputs();
            refreshMenu();
            scanAndFilter();
        });

        register(
            config.displayMode === 'hide'
                ? '👁️ 显示模式：完全隐藏（切换半透明）'
                : '👁️ 显示模式：半透明标记（切换完全隐藏）',
            () => {
                config.displayMode = config.displayMode === 'hide' ? 'dim' : 'hide';
                saveConfig(config);
                syncPanelInputs();
                refreshMenu();
                scanAndFilter();
            }
        );

        const dateBounds = getDateFilterBounds();
        if (dateBounds.active) {
            register(`🕒 关闭时间筛选（${dateBounds.shortChip}）`, () => {
                config.dateFilterMode = 'off';
                saveConfig(config);
                syncPanelInputs();
                refreshMenu();
                scanAndFilter();
            });
        }

        if (nasSources.some(s => s.type === 'dir')) {
            register('🔄 刷新本地/NAS文件夹索引', () => {
                mountUI();
                setPanelOpen(true);
                handleRescanAllDirs();
            });
        }

        if (torrentSources.length > 0) {
            register(
                config.torrentDirEnabled
                    ? '🌱 已完成种子目录屏蔽：已开启（点击关闭）'
                    : '🌱 已完成种子目录屏蔽：已关闭（点击开启）',
                () => {
                    config.torrentDirEnabled = !config.torrentDirEnabled;
                    saveConfig(config);
                    syncPanelInputs();
                    refreshMenu();
                    scanAndFilter();
                }
            );
        }

        if (torrentSources.some(s => s.type === 'tdir')) {
            register('🔄 刷新已完成种子目录（.torrent）', () => {
                mountUI();
                setPanelOpen(true);
                handleRescanAllTorrentDirs();
            });
        }

        register('⚙️ 打开筛选与屏蔽设置', () => {
            mountUI();
            setPanelOpen(true);
        });

        if (!config.showFloatingButton) {
            register('🔘 重新显示右下角悬浮按钮', () => {
                config.showFloatingButton = true;
                saveConfig(config);
                mountUI();
                refreshMenu();
                updateUIStatus();
            });
        }
    }

    // ==================== SPA 路由与动态 DOM 监听 ====================

    function hookNavigation() {
        window.addEventListener('popstate', () => scheduleScan(120));
        window.addEventListener('hashchange', () => scheduleScan(120));
        if (window.navigation && typeof window.navigation.addEventListener === 'function') {
            window.navigation.addEventListener('navigatesuccess', () => scheduleScan(120));
        }
    }

    function startObserver() {
        const observer = new MutationObserver(mutations => {
            if (location.href !== lastHref) {
                lastHref = location.href;
                scheduleScan(120);
                return;
            }
            for (const m of mutations) {
                const targetEl =
                    m.target && m.target.nodeType === 1 ? m.target : m.target && m.target.parentElement;
                if (targetEl && targetEl.closest && targetEl.closest('#' + ROOT_ID)) {
                    continue;
                }
                scheduleScan(60);
                break;
            }
        });

        observer.observe(document.body || document.documentElement, {
            childList: true,
            subtree: true,
            characterData: true,
        });
    }

    // ==================== 初始化 ====================

    async function init() {
        compiledRules = compileRules(config.keywords);
        injectStyles();
        mountUI();
        refreshMenu();
        hookNavigation();
        startObserver();
        scanAndFilter();

        await Promise.all([loadNasIndex(), loadTorrentIndex()]);
        renderNasSourcesList();
        renderTorrentSourcesList();
        refreshMenu();
        scanAndFilter();

        setTimeout(() => scheduleScan(0), 600);
        setTimeout(() => scheduleScan(0), 1800);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init, { once: true });
    } else {
        init();
    }
})();
