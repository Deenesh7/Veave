// The AI settings in one place: the default model, the intent fallback model, the execution-budget limits and the tuning values the AI
// services share. They come from the environment (backend/.env.<mode>, loaded by loadEnv; the real environment wins). Every value is
// checked where it is read and once at startup (validateAtStartup, from server.js), and a value that is missing where it is required, or
// is not valid, is an error that names the setting: nothing falls back to a model or a limit that nobody configured.
//
// The documented defaults below are the values the product was specified with (the Phase 2 budget limits and the existing tuning values);
// a deployment changes them in its env file, never in code.
const { AIModelConfigError } = require('../utils/errors');

// provider/model, optionally with a :variant (for example openai/gpt-6-luna or meta-llama/llama-3.1-70b-instruct:free).
const MODEL_ID = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._~-]*(?::[a-z0-9._-]+)?$/i;
const isModelId = (value) => MODEL_ID.test(String(value || ''));

const fail = (message) => { throw new AIModelConfigError(message); };

/** A model setting: null when unset (or empty); an error when it is set but is not a model id. */
function modelSetting(name, env = process.env) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') return null;
  const value = String(raw).trim();
  if (!isModelId(value)) fail(`The model setting ${name} is "${value.slice(0, 80)}", which is not a model id (expected provider/model, for example openai/gpt-6-luna).`);
  return value;
}

/** The model every AI call uses when nothing more specific is configured (AI_MODEL_DEFAULT). Required. */
function defaultModel(env = process.env) {
  return modelSetting('AI_MODEL_DEFAULT', env) || fail('AI_MODEL_DEFAULT is not set. It names the model AI calls use when no more specific model setting applies (for example AI_MODEL_DEFAULT=openai/gpt-6-luna); set it in backend/.env.development or backend/.env.production.');
}

/** The model the intent step asks when its own model fails (INTENT_FALLBACK_MODEL). Optional: null means the intent step has no fallback. */
function intentFallbackModel(env = process.env) {
  return modelSetting('INTENT_FALLBACK_MODEL', env);
}

// Whole-number tuning settings: the documented default, and the range a value must be in.
const NUMBERS = {
  AI_MODEL_MAX_FALLBACKS: { default: 1, min: 0, max: 3, about: 'fallback models tried after a failure that another model can get past' },
  AI_EDIT_LARGE_FILES: { default: 2, min: 1, about: 'an edit with more target files than this is a large edit (AI_MODEL_EDIT_LARGE)' },
  AI_EDIT_LARGE_CHARS: { default: 60000, min: 1, about: 'an edit with more characters of target source than this is a large edit' },
  AI_UNDO_CONTEXT_MAX_CHARS: { default: 60000, min: 1, about: 'the most characters of an earlier version shown to the model for "restore the earlier ..." requests' },
  AI_REQUEST_HEARTBEAT_MS: { default: 30000, min: 1000, about: 'how often a running paid AI request renews its claim' },
  AI_REQUEST_STALE_MS: { default: 180000, min: 1000, about: 'after how long without a heartbeat a paid AI request claim is released' },
  MODIFY_ESTIMATED_TOKENS: { default: 40000, min: 1, about: 'the tokens an edit is expected to use, for the credit check before it starts' },
  EDIT_SCOPE_DIFF_MAX_CHANGES: { default: 4000, min: 1, about: 'the most changed lines the edit-scope check lines up one by one in a file; a larger rewrite is treated as one change' }
};

/** A whole-number setting from NUMBERS: its documented default when unset; an error when it is not a whole number in range. */
function number(name, env = process.env) {
  const spec = NUMBERS[name];
  if (!spec) fail(`${name} is not a known AI setting.`);
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') return spec.default;
  const value = Number(String(raw).trim());
  if (!Number.isInteger(value) || value < spec.min || (spec.max !== undefined && value > spec.max)) {
    fail(`${name} is "${String(raw).slice(0, 40)}", which is not a whole number ${spec.max !== undefined ? `from ${spec.min} to ${spec.max}` : `of at least ${spec.min}`} (${spec.about}).`);
  }
  return value;
}

// The execution budget of one AI job, per profile (see services/ai/executionBudget.js). AI_BUDGET_<PROFILE>_<LIMIT> changes a value.
// edit: the Phase 2 specification. template: a Template Studio page or section change (its existing pipeline, bounded). build: a whole
// website (new website, clone, a whole Template Studio site). Every limit is finite: tokens and credits included (WP3 / F-COST4: 0 no
// longer means "no limit"). maxTokens counts input + output tokens of every call; maxCredits is maxTokens in credits (TOKENS_PER_CREDIT).
// The render limits (renders, renderSeconds, screenshots, crashRecoveries) bound the browser work of one job: every page render (the
// defect checks and the visual comparison), its stabilisation and screenshots, pixel comparison time and browser crash recoveries.
// The edit defaults cover the default visual settings with room to spare: 4 routes x 3 window sizes = 12 slots; per slot a defect render
// and a capture before and after (4), one calibration render, and 2 more per correction round (2 rounds) = 9, so 108 renders; 120
// screenshots per comparison session, up to 3 sessions. When a limit is reached the visual comparison stops and reports INCOMPLETE.
const BUDGET_DEFAULTS = {
  edit: { planningCalls: 1, generationCalls: 2, repairCalls: 2, visualRepairCalls: 1, totalCalls: 6, maxSeconds: 180, maxTokens: 600000, maxCredits: 30, renders: 120, renderSeconds: 900, screenshots: 360, crashRecoveries: 4 },
  template: { planningCalls: 2, generationCalls: 6, repairCalls: 24, visualRepairCalls: 3, totalCalls: 60, maxSeconds: 1800, maxTokens: 4000000, maxCredits: 200, renders: 240, renderSeconds: 1800, screenshots: 720, crashRecoveries: 6 },
  build: { planningCalls: 2, generationCalls: 40, repairCalls: 20, visualRepairCalls: 8, totalCalls: 80, maxSeconds: 5400, maxTokens: 6000000, maxCredits: 300, renders: 480, renderSeconds: 3600, screenshots: 1440, crashRecoveries: 8 }
};
const BUDGET_ENV = {
  planningCalls: 'PLANNING_CALLS', generationCalls: 'GENERATION_CALLS', repairCalls: 'REPAIR_CALLS', visualRepairCalls: 'VISUAL_REPAIR_CALLS',
  totalCalls: 'TOTAL_CALLS', maxSeconds: 'MAX_SECONDS', maxTokens: 'MAX_TOKENS', maxCredits: 'MAX_CREDITS',
  renders: 'RENDERS', renderSeconds: 'RENDER_SECONDS', screenshots: 'SCREENSHOTS', crashRecoveries: 'CRASH_RECOVERIES'
};
// Limits that must allow at least one unit of work (a 0 would stop every job before its first call or render).
const BUDGET_MIN_ONE = new Set(['totalCalls', 'maxSeconds', 'renders', 'renderSeconds', 'maxTokens', 'maxCredits']);

/** The budget limits of a profile (edit, template or build). An unknown profile or an invalid AI_BUDGET_* value is an error. */
function budgetLimits(profile, env = process.env) {
  if (!BUDGET_DEFAULTS[profile]) fail(`"${profile}" is not an AI budget profile (expected ${Object.keys(BUDGET_DEFAULTS).join(', ')}).`);
  const limits = { ...BUDGET_DEFAULTS[profile] };
  for (const [key, suffix] of Object.entries(BUDGET_ENV)) {
    const name = `AI_BUDGET_${profile.toUpperCase()}_${suffix}`;
    const raw = env[name];
    if (raw === undefined || String(raw).trim() === '') continue;
    const value = Number(String(raw).trim());
    const min = BUDGET_MIN_ONE.has(key) ? 1 : 0;
    if (!Number.isInteger(value) || value < min) fail(`${name} is "${String(raw).slice(0, 40)}", which is not a whole number of at least ${min}.`);
    limits[key] = value;
  }
  return limits;
}

// ---- Visual validation and the preview browser ------------------------------------------------------------------------------------
// The settings of the rendered checks that run after an edit (services/ai/incrementalValidation.js, services/visual/*) and of the one
// shared preview browser (services/ai/targetRenderVerifier.js). Each has a type, its documented default and the range a value must be in;
// a value outside it is an error that names the setting (nothing is clamped or replaced). Device sizes are WIDTHxHEIGHT in CSS pixels.
const VISUAL = {
  // On/off switches. Off is reported as "not run", never as passed.
  INCREMENTAL_VISUAL_VALIDATION: { type: 'bool', default: true, about: 'render and compare the pages an edit affects before it is saved' },
  INCREMENTAL_VISUAL_ENFORCE: { type: 'bool', default: true, about: 'refuse an edit whose visual validation failed (off: record the failure only)' },
  // How much is rendered.
  INCREMENTAL_VISUAL_MAX_REPAIRS: { type: 'int', default: 2, min: 0, max: 5, about: 'visual correction rounds after an edit' },
  INCREMENTAL_VISUAL_MAX_ROUTES: { type: 'int', default: 4, min: 1, max: 30, about: 'routes rendered before and after an edit' },
  INCREMENTAL_THEME_MAX_ROUTES: { type: 'int', default: 12, min: 1, max: 60, about: 'routes whose painted colours a theme request is checked on' },
  VISUAL_DEVICES: { type: 'list', default: ['desktop', 'tablet', 'mobile'], of: ['desktop', 'tablet', 'mobile'], about: 'the device sizes every affected route is rendered at, in order (the first is the primary one)' },
  VISUAL_DEVICE_DESKTOP: { type: 'size', default: { width: 1440, height: 900 }, min: 320, max: 3840, about: 'the desktop window size' },
  VISUAL_DEVICE_TABLET: { type: 'size', default: { width: 820, height: 1180 }, min: 320, max: 3840, about: 'the tablet window size' },
  VISUAL_DEVICE_MOBILE: { type: 'size', default: { width: 390, height: 844 }, min: 320, max: 3840, about: 'the phone window size' },
  // Legacy: a list of widths that replaces VISUAL_DEVICES (each width keeps the height of the configured device nearest to it in width).
  INCREMENTAL_VISUAL_VIEWPORTS: { type: 'widths', default: null, min: 320, max: 3840, about: 'window widths to render at instead of VISUAL_DEVICES' },
  // The shared preview browser.
  PREVIEW_BROWSER_CONTEXTS: { type: 'int', default: 4, min: 1, max: 64, about: 'pages the shared preview browser renders at the same time (every caller waits in one queue)' },
  PREVIEW_BROWSER_IDLE_MS: { type: 'int', default: 600, min: 0, max: 3600000, about: 'how long the shared preview browser stays open with nothing to render and no job holding it' },
  PREVIEW_BROWSER_CRASH_RETRIES: { type: 'int', default: 2, min: 0, max: 3, about: 'times a render is repeated on a fresh browser after the browser crashed or was closed under it' },
  PLAYWRIGHT_LAUNCH_TIMEOUT_MS: { type: 'int', default: 90000, min: 30000, max: 600000, about: 'how long a browser may take to start' },
  PREVIEW_RENDER_TIMEOUT_MS: { type: 'int', default: 90000, min: 1000, max: 600000, about: 'how long a page may take to load and report that it rendered' },
  // How a page is loaded and settled before it is measured (targetRenderVerifier.inspectRenderedPreview).
  PREVIEW_SCROLL_STEP_RATIO: { type: 'fraction', default: 0.8, about: 'each scroll step that loads lazy content, as a share of the window height' },
  PREVIEW_SCROLL_MIN_STEP_PX: { type: 'int', default: 400, min: 1, max: 10000, about: 'the smallest scroll step that loads lazy content' },
  PREVIEW_SCROLL_PAUSE_MS: { type: 'int', default: 40, min: 0, max: 5000, about: 'the pause after each scroll step, for lazy content to start loading' },
  PREVIEW_SCROLL_MAX_PX: { type: 'int', default: 60000, min: 1000, max: 1000000, about: 'how far down a page is scrolled to load lazy content' },
  PREVIEW_SETTLE_MS: { type: 'int', default: 250, min: 0, max: 10000, about: 'the pause after scrolling, before a page is measured' },
  // Capture for the visual comparison of an edit (services/visual/capture.js): stabilising the page, then measuring and photographing it.
  VISUAL_SETTLE_TIMEOUT_MS: { type: 'int', default: 10000, min: 0, max: 120000, about: 'the longest wait for fonts, images and network requests to finish before a capture; a page still busy then is an incomplete capture' },
  VISUAL_NETWORK_QUIET_MS: { type: 'int', default: 500, min: 0, max: 10000, about: 'how long no request may start or finish before the network counts as settled' },
  VISUAL_MAX_ELEMENTS: { type: 'int', default: 4000, min: 100, max: 50000, about: 'elements measured per page; a page with more is an incomplete capture' },
  VISUAL_MAX_SCREENSHOT_HEIGHT: { type: 'int', default: 8000, min: 500, max: 32000, about: 'the tallest full-page or section picture; a taller page is photographed down to this height and reported as cut' },
  VISUAL_MAX_SECTION_SHOTS: { type: 'int', default: 12, min: 0, max: 200, about: 'section pictures taken per page and window size' },
  VISUAL_MAX_SCREENSHOTS: { type: 'int', default: 120, min: 0, max: 5000, about: 'pictures taken for the visual comparison of one edit, before and after together' },
  // What counts as a difference (services/visual/diff.js). Measured noise (a second "before" render, taken only when a comparison is
  // ambiguous) raises the geometry tolerance of the elements that moved on their own.
  VISUAL_GEOMETRY_TOLERANCE_PX: { type: 'int', default: 1, min: 0, max: 50, about: 'a position or size difference up to this many pixels is no change (sub-pixel layout rounding)' },
  VISUAL_NOISE_MARGIN_PX: { type: 'int', default: 2, min: 0, max: 50, about: 'added to the movement measured between two identical renders, for an element that moves on its own' },
  VISUAL_REGION_CHANGED_PIXELS: { type: 'fraction', default: 0.01, about: 'share of changed pixels above which a matched section looks different (secondary evidence)' },
  VISUAL_OVERLAP_MIN_SHARE: { type: 'fraction', default: 0.25, about: 'two content boxes overlap when they cover at least this share of the smaller one' },
  // Which unexpected changes are severe regressions (services/visual/scope.js); every other unexpected change is a potential regression.
  // "moved-section" is a whole section that moved further than the requested change explains.
  VISUAL_SEVERE_KINDS: {
    type: 'list',
    default: ['removed', 'image', 'image-broken', 'link', 'handler', 'hidden', 'clipped', 'overlap', 'overflow', 'moved-section'],
    of: ['removed', 'inserted', 'moved', 'moved-section', 'resized', 'text', 'image', 'image-broken', 'link', 'handler', 'typography', 'color', 'spacing', 'alignment', 'layout', 'hidden', 'shown', 'clipped', 'overlap', 'overflow', 'appearance'],
    about: 'the kinds of unexpected change that are severe regressions'
  },
  // Scoring (services/visual/score.js). The confidence is the weighted mean of five factors, each from 0 to 1: coverage (compared
  // route/window pairs out of those planned), identity (elements matched by their Veave identity rather than by page structure),
  // stability (pairs whose renders settled and agreed with a calibration render), severity (1 - the weighted unexpected findings over
  // VISUAL_SEVERITY_SCALE) and scope (findings that are expected or harmless out of all findings).
  VISUAL_SCOPE_VALIDATION: { type: 'bool', default: true, about: 'compare before/after element by element and classify every change against the request' },
  VISUAL_CONFIDENCE_WEIGHTS: { type: 'weights', keys: ['coverage', 'identity', 'stability', 'severity', 'scope'], default: { coverage: 0.3, identity: 0.15, stability: 0.2, severity: 0.2, scope: 0.15 }, about: 'the weight of each confidence factor' },
  VISUAL_SEVERITY_WEIGHTS: { type: 'weights', keys: ['severe', 'potential'], default: { severe: 1, potential: 0.35 }, about: 'the weight of an unexpected finding of each class in the severity factor' },
  VISUAL_SEVERITY_SCALE: { type: 'int', default: 3, min: 1, max: 100, about: 'the weighted unexpected findings at which the severity factor reaches 0' },
  VISUAL_PASS_CONFIDENCE: { type: 'fraction', default: 0.8, about: 'the confidence a comparison with no unexpected change needs to pass without review' },
  VISUAL_MIN_COVERAGE: { type: 'fraction', default: 1, about: 'the share of planned route/window pairs that must be compared; less is INCOMPLETE' },
  VISUAL_NOISE_CALIBRATION: { type: 'bool', default: true, about: 'render the page again before the edit when a pair shows unexpected changes, to tell render noise from regressions' },
  // Review of an edit that could not pass automatically (held, unsaved, until the owner approves or discards it).
  VISUAL_REVIEW_RETENTION_HOURS: { type: 'int', default: 168, min: 1, max: 2160, about: 'how long a held edit and its screenshots are kept for review' },
  VISUAL_REVIEW_MAX_SHOTS: { type: 'int', default: 24, min: 0, max: 200, about: 'before/after screenshot pairs kept for one review' },
  VISUAL_REVIEW_SHOT_WIDTH: { type: 'int', default: 720, min: 160, max: 2560, about: 'the width review screenshots are stored at (CSS pixels)' },
  VISUAL_REVIEW_SHOT_QUALITY: { type: 'int', default: 72, min: 30, max: 100, about: 'the JPEG quality review screenshots are stored at' },
  // Pixel comparison (services/visual/pixels.js, the one implementation every consumer uses).
  VISUAL_PIXEL_CHANNEL_THRESHOLD: { type: 'int', default: 16, min: 0, max: 255, about: 'a pixel counts as changed when one colour channel differs by more than this' },
  LAYOUT_GAP_MAX_CHANGED_PIXELS: { type: 'fraction', default: 0.02, about: 'share of pixels above a corrected gap that may change (empty-space repair)' },
  CLONE_SECTION_WEAK_SIMILARITY: { type: 'fraction', default: 0.78, about: 'a cloned section whose picture is less alike than this to its source is reported as different' }
};
// Unified project history (services/history): one transaction log per project for every write, with undo and redo over it.
const HISTORY = {
  HISTORY_TRANSACTIONS: { type: 'bool', default: true, about: 'record every project write as a history transaction (off: writes keep the revision check, but nothing is recorded and undo/redo is unavailable)' },
  HISTORY_MODE: { type: 'choice', default: 'unified', of: ['unified', 'dual'], about: 'unified: the transaction log is the only history written for new writes; dual: the legacy automatic version snapshots are also written, for a migration period' },
  HISTORY_RETENTION_DAYS: { type: 'int', default: 0, min: 0, max: 36500, about: 'days a committed transaction is kept (0: kept for ever)' },
  HISTORY_MAX_TRANSACTIONS: { type: 'int', default: 0, min: 0, max: 1000000, about: 'transactions kept per project, the oldest removed first (0: no limit)' },
  HISTORY_RECOVERY_AGE_MS: { type: 'int', default: 120000, min: 1000, max: 86400000, about: 'how old an unfinished (pending) transaction must be before recovery decides it, so a write still in flight is never judged' },
  HISTORY_RECOVERY_INTERVAL_MS: { type: 'int', default: 300000, min: 0, max: 86400000, about: 'how often unfinished transactions are recovered after startup (0: at startup only)' },
  HISTORY_LIST_LIMIT: { type: 'int', default: 50, min: 1, max: 1000, about: 'transactions returned per page of a project history listing' }
};
// Persisted website captures for deterministic cloning (services/clone/capture). Off by default: nothing is collected or stored until
// CLONE_CAPTURE_PERSISTENCE is set. Sizes accept a byte count or a number with B, KB, MB or GB (1 KB = 1024 bytes).
const MB = 1024 * 1024;
const CLONE_CAPTURE = {
  CLONE_CAPTURE_PERSISTENCE: { type: 'choice', default: 'off', of: ['off', 'best-effort', 'required'], about: 'store each clone capture: off; best-effort (a storage failure is recorded and the clone continues); required (a storage failure stops the clone before generation)' },
  CLONE_CAPTURE_DETAIL: { type: 'bool', default: false, about: 'collect the extra capture data for deterministic reconstruction (page.deterministic / capture.deterministic)' },
  CLONE_CAPTURE_STORAGE: { type: 'choice', default: 'auto', of: ['auto', 's3', 'gridfs'], about: 'where captures are stored: auto (S3 when S3_BUCKET is set, else MongoDB GridFS), s3 or gridfs' },
  CLONE_CAPTURE_RETENTION_DAYS: { type: 'int', default: 7, min: 1, max: 3650, about: 'days a capture that no project references is kept before cleanup' },
  CLONE_CAPTURE_MAX_BYTES: { type: 'bytes', default: 100 * MB, min: MB, max: 10 * 1024 * MB, about: 'the largest total uncompressed size of one capture (all its parts together); a larger capture is refused whole, nothing is left out to fit' },
  CLONE_CAPTURE_MAX_PART_BYTES: { type: 'bytes', default: 64 * MB, min: 64 * 1024, max: 5 * 1024 * MB, about: 'the largest uncompressed size of one stored part of a capture (a page document, a stylesheet, one asset); a capture with a larger part is refused whole' },
  CLONE_CAPTURE_UPLOAD_ATTEMPTS: { type: 'int', default: 3, min: 1, max: 10, about: 'attempts to store each part of a capture before storing it fails' },
  CLONE_CAPTURE_WRITE_LEASE_SECONDS: { type: 'int', default: 900, min: 30, max: 86400, about: 'how long an upload holds a capture it is writing without renewing; after that a retry may take the capture over' },
  CLONE_CAPTURE_CSS_MAX_BYTES: { type: 'bytes', default: 24 * MB, min: MB, max: 1024 * MB, about: 'detail capture: the most distinct stylesheet text (browser and fetched source) kept for one site; sheets past it are listed as dropped, never left out silently' },
  CLONE_CAPTURE_CSS_MAX_SHEETS: { type: 'int', default: 200, min: 1, max: 5000, about: 'detail capture: the most stylesheets (imports and adopted sheets included) recorded for one page; the rest are listed as dropped' },
  CLONE_CAPTURE_CSS_IMPORT_DEPTH: { type: 'int', default: 6, min: 1, max: 32, about: 'detail capture: how deep nested @import rules are followed; deeper imports are listed as skipped' },
  CLONE_CAPTURE_HTML_MAX_BYTES: { type: 'bytes', default: 8 * MB, min: 64 * 1024, max: 256 * MB, about: 'detail capture: the largest raw or pre-interaction HTML document kept for one page; a larger one is recorded as dropped with its size and hash' },
  CLONE_CAPTURE_STATE_MAX_ELEMENTS: { type: 'int', default: 300, min: 1, max: 5000, about: 'detail capture: the most interactive elements (toggles, tabs, details, load-more buttons) whose state is recorded per page; the rest are counted as dropped' },
  CLONE_CAPTURE_ASSET_MAX_REFERENCES: { type: 'int', default: 2000, min: 1, max: 50000, about: 'detail capture: the most extra asset references (hidden images, posters, audio, video, SVG sprites, preloads) recorded per page; the rest are counted as dropped' },
  CLONE_CAPTURE_ASSET_MAX_RESPONSES: { type: 'int', default: 5000, min: 1, max: 100000, about: 'detail capture: the most image, font and media responses whose requesting pages are recorded for one site; the rest are counted as dropped' },
  CLONE_CAPTURE_EXTRA_ASSET_MAX_FILE_BYTES: { type: 'bytes', default: 16 * MB, min: 64 * 1024, max: 1024 * MB, about: 'detail capture: the largest single extra asset downloaded; a larger one is listed as unavailable with the reason' },
  CLONE_CAPTURE_EXTRA_ASSET_MAX_BYTES: { type: 'bytes', default: 32 * MB, min: MB, max: 10 * 1024 * MB, about: 'detail capture: the most bytes of extra assets kept for one site (separate from the legacy asset budget); assets past it are listed as unavailable with the reason' },
  CLONE_CAPTURE_EXTRA_ASSET_FETCH_MS: { type: 'int', default: 60000, min: 1000, max: 600000, about: 'detail capture: how long extra assets may be downloaded for one site; assets not reached in time are listed as unavailable with the reason' }
};
const BYTE_UNITS = { b: 1, kb: 1024, mb: MB, gb: 1024 * MB };
const BOOL_TRUE = /^(?:1|on|true|yes)$/i;
const BOOL_FALSE = /^(?:0|off|false|no)$/i;
const sizeText = (size) => `${size.width}x${size.height}`;

/** One VISUAL setting: its documented default when unset; an error naming it when the value is not valid. */
function visualSetting(name, env = process.env) {
  const spec = VISUAL[name];
  if (!spec) fail(`${name} is not a known visual validation setting.`);
  return readSetting(name, spec, env);
}

/** One HISTORY setting, read and checked the same way as the visual settings. */
function historySetting(name, env = process.env) {
  const spec = HISTORY[name];
  if (!spec) fail(`${name} is not a known history setting.`);
  return readSetting(name, spec, env);
}

/** The history settings together: { enabled, mode, retentionDays, maxTransactions, recoveryAgeMs, recoveryIntervalMs, listLimit }. */
function historySettings(env = process.env) {
  const value = (name) => historySetting(name, env);
  return {
    enabled: value('HISTORY_TRANSACTIONS'),
    mode: value('HISTORY_MODE'),
    retentionDays: value('HISTORY_RETENTION_DAYS'),
    maxTransactions: value('HISTORY_MAX_TRANSACTIONS'),
    recoveryAgeMs: value('HISTORY_RECOVERY_AGE_MS'),
    recoveryIntervalMs: value('HISTORY_RECOVERY_INTERVAL_MS'),
    listLimit: value('HISTORY_LIST_LIMIT')
  };
}

/** One CLONE_CAPTURE setting, read and checked the same way as the visual settings. */
function cloneCaptureSetting(name, env = process.env) {
  const spec = CLONE_CAPTURE[name];
  if (!spec) fail(`${name} is not a known clone capture setting.`);
  return readSetting(name, spec, env);
}

/**
 * The clone capture settings together: { persistence, detail, storage, provider, retentionDays, maxBytes, maxPartBytes, uploadAttempts, writeLeaseSeconds, css: { maxBytes, maxSheets, importDepth }, html: { maxBytes, maxStateElements }, assets: { maxReferences, maxResponses, maxFileBytes, maxBytes, fetchMs } }. `provider`
 * is where captures would be stored (s3 or gridfs; null while persistence is off). Storage that cannot be used is an error naming the
 * setting: CLONE_CAPTURE_STORAGE=s3 with persistence on needs S3_BUCKET (the setting services/storage/s3BlobStorage.js stores to).
 */
function cloneCaptureSettings(env = process.env) {
  const value = (name) => cloneCaptureSetting(name, env);
  const persistence = value('CLONE_CAPTURE_PERSISTENCE');
  const storage = value('CLONE_CAPTURE_STORAGE');
  const s3Configured = Boolean(String(env.S3_BUCKET || '').trim());
  if (persistence !== 'off' && storage === 's3' && !s3Configured) {
    fail(`CLONE_CAPTURE_STORAGE is "s3" with CLONE_CAPTURE_PERSISTENCE "${persistence}", but S3_BUCKET is not set; set S3_BUCKET, or use CLONE_CAPTURE_STORAGE=auto or gridfs.`);
  }
  const maxBytes = value('CLONE_CAPTURE_MAX_BYTES');
  const maxPartBytes = value('CLONE_CAPTURE_MAX_PART_BYTES');
  if (maxPartBytes > maxBytes) fail(`CLONE_CAPTURE_MAX_PART_BYTES (${maxPartBytes} bytes) is larger than CLONE_CAPTURE_MAX_BYTES (${maxBytes} bytes); one part cannot be larger than the whole capture.`);
  const provider = persistence === 'off' ? null : (storage === 'gridfs' ? 'gridfs' : (storage === 's3' || s3Configured ? 's3' : 'gridfs'));
  return {
    persistence,
    detail: value('CLONE_CAPTURE_DETAIL'),
    storage,
    provider,
    retentionDays: value('CLONE_CAPTURE_RETENTION_DAYS'),
    maxBytes,
    maxPartBytes,
    uploadAttempts: value('CLONE_CAPTURE_UPLOAD_ATTEMPTS'),
    writeLeaseSeconds: value('CLONE_CAPTURE_WRITE_LEASE_SECONDS'),
    css: { maxBytes: value('CLONE_CAPTURE_CSS_MAX_BYTES'), maxSheets: value('CLONE_CAPTURE_CSS_MAX_SHEETS'), importDepth: value('CLONE_CAPTURE_CSS_IMPORT_DEPTH') },
    html: { maxBytes: value('CLONE_CAPTURE_HTML_MAX_BYTES'), maxStateElements: value('CLONE_CAPTURE_STATE_MAX_ELEMENTS') },
    assets: (() => {
      const maxFileBytes = value('CLONE_CAPTURE_EXTRA_ASSET_MAX_FILE_BYTES');
      const extraBytes = value('CLONE_CAPTURE_EXTRA_ASSET_MAX_BYTES');
      if (maxFileBytes > extraBytes) fail(`CLONE_CAPTURE_EXTRA_ASSET_MAX_FILE_BYTES (${maxFileBytes} bytes) is larger than CLONE_CAPTURE_EXTRA_ASSET_MAX_BYTES (${extraBytes} bytes); one asset cannot be larger than the whole extra-asset budget.`);
      return { maxReferences: value('CLONE_CAPTURE_ASSET_MAX_REFERENCES'), maxResponses: value('CLONE_CAPTURE_ASSET_MAX_RESPONSES'), maxFileBytes, maxBytes: extraBytes, fetchMs: value('CLONE_CAPTURE_EXTRA_ASSET_FETCH_MS') };
    })()
  };
}

function readSetting(name, spec, env) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') return Array.isArray(spec.default) ? [...spec.default] : (spec.default && typeof spec.default === 'object' ? { ...spec.default } : spec.default);
  const text = String(raw).trim();
  const bad = (expected) => fail(`${name} is "${text.slice(0, 60)}", which is not ${expected} (${spec.about}).`);
  const whole = (value) => Number.isInteger(value) && value >= spec.min && value <= spec.max;
  switch (spec.type) {
    case 'choice':
      return spec.of.includes(text.toLowerCase()) ? text.toLowerCase() : bad(`one of ${spec.of.join(', ')}`);
    case 'bool':
      if (BOOL_TRUE.test(text)) return true;
      if (BOOL_FALSE.test(text)) return false;
      return bad('on or off');
    case 'int': {
      const value = Number(text);
      return whole(value) ? value : bad(`a whole number from ${spec.min} to ${spec.max}`);
    }
    case 'fraction': {
      const value = Number(text);
      return Number.isFinite(value) && value >= 0 && value <= 1 ? value : bad('a number from 0 to 1');
    }
    case 'size': {
      const match = text.match(/^(\d+)\s*x\s*(\d+)$/i);
      const size = match && { width: Number(match[1]), height: Number(match[2]) };
      return size && whole(size.width) && whole(size.height) ? size : bad(`a size WIDTHxHEIGHT with both from ${spec.min} to ${spec.max} (for example ${sizeText(spec.default)})`);
    }
    case 'list': {
      const items = text.split(',').map((item) => item.trim().toLowerCase());
      if (!items.length || items.some((item) => !spec.of.includes(item)) || new Set(items).size !== items.length) return bad(`a comma-separated list of different names from ${spec.of.join(', ')}`);
      return items;
    }
    case 'weights': {
      // name=number pairs, every name once from the setting's keys, every number from 0 to 100, at least one above 0.
      const pairs = text.split(',').map((item) => item.split('=').map((part) => part.trim()));
      const out = {};
      for (const [key, raw] of pairs) {
        const number = Number(raw);
        if (!spec.keys.includes(key) || key in out || raw === undefined || raw === '' || !Number.isFinite(number) || number < 0 || number > 100) return bad(`a list of name=number pairs with names from ${spec.keys.join(', ')}, each once, numbers from 0 to 100`);
        out[key] = number;
      }
      if (spec.keys.some((key) => !(key in out)) || !Object.values(out).some((number) => number > 0)) return bad(`a weight for each of ${spec.keys.join(', ')}, at least one above 0`);
      return out;
    }
    case 'widths': {
      const items = text.split(',').map((item) => Number(item.trim()));
      if (!items.length || items.some((value) => !whole(value))) return bad(`a comma-separated list of widths from ${spec.min} to ${spec.max}`);
      return items;
    }
    case 'bytes': {
      const match = text.match(/^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/i);
      const value = match ? Math.round(Number(match[1]) * BYTE_UNITS[(match[2] || 'b').toLowerCase()]) : NaN;
      return whole(value) ? value : bad(`a size in bytes (or with B, KB, MB, GB) from ${spec.min} to ${spec.max} bytes`);
    }
    default:
      return fail(`${name} has an unknown setting type.`);
  }
}

/**
 * The visual validation settings, read and checked together: { enabled, enforce, maxRepairs, maxRoutes, themeMaxRoutes, devices (the
 * configured sizes by name), viewports ([{ name, width, height }] in render order), browser { contexts, idleMs, crashRetries,
 * launchTimeoutMs, renderTimeoutMs }, pixels { channelThreshold, gapMaxChangedPixels, cloneWeakSimilarity } }.
 */
function visualSettings(env = process.env) {
  const value = (name) => visualSetting(name, env);
  const devices = { desktop: value('VISUAL_DEVICE_DESKTOP'), tablet: value('VISUAL_DEVICE_TABLET'), mobile: value('VISUAL_DEVICE_MOBILE') };
  const widths = value('INCREMENTAL_VISUAL_VIEWPORTS');
  const viewports = widths
    ? widths.map((width) => {
      const [name, nearest] = Object.entries(devices).sort((a, b) => Math.abs(a[1].width - width) - Math.abs(b[1].width - width))[0];
      return { name, width, height: nearest.height };
    })
    : value('VISUAL_DEVICES').map((name) => ({ name, ...devices[name] }));
  return {
    enabled: value('INCREMENTAL_VISUAL_VALIDATION'),
    enforce: value('INCREMENTAL_VISUAL_ENFORCE'),
    maxRepairs: value('INCREMENTAL_VISUAL_MAX_REPAIRS'),
    maxRoutes: value('INCREMENTAL_VISUAL_MAX_ROUTES'),
    themeMaxRoutes: value('INCREMENTAL_THEME_MAX_ROUTES'),
    devices,
    viewports,
    browser: {
      contexts: value('PREVIEW_BROWSER_CONTEXTS'),
      idleMs: value('PREVIEW_BROWSER_IDLE_MS'),
      crashRetries: value('PREVIEW_BROWSER_CRASH_RETRIES'),
      launchTimeoutMs: value('PLAYWRIGHT_LAUNCH_TIMEOUT_MS'),
      renderTimeoutMs: value('PREVIEW_RENDER_TIMEOUT_MS')
    },
    load: {
      scrollStepRatio: value('PREVIEW_SCROLL_STEP_RATIO'),
      scrollMinStepPx: value('PREVIEW_SCROLL_MIN_STEP_PX'),
      scrollPauseMs: value('PREVIEW_SCROLL_PAUSE_MS'),
      scrollMaxPx: value('PREVIEW_SCROLL_MAX_PX'),
      settleMs: value('PREVIEW_SETTLE_MS')
    },
    capture: {
      settleTimeoutMs: value('VISUAL_SETTLE_TIMEOUT_MS'),
      networkQuietMs: value('VISUAL_NETWORK_QUIET_MS'),
      maxElements: value('VISUAL_MAX_ELEMENTS'),
      maxScreenshotHeight: value('VISUAL_MAX_SCREENSHOT_HEIGHT'),
      maxSectionShots: value('VISUAL_MAX_SECTION_SHOTS'),
      maxScreenshots: value('VISUAL_MAX_SCREENSHOTS')
    },
    diff: {
      geometryTolerancePx: value('VISUAL_GEOMETRY_TOLERANCE_PX'),
      noiseMarginPx: value('VISUAL_NOISE_MARGIN_PX'),
      regionChangedPixels: value('VISUAL_REGION_CHANGED_PIXELS'),
      overlapMinShare: value('VISUAL_OVERLAP_MIN_SHARE'),
      severeKinds: value('VISUAL_SEVERE_KINDS')
    },
    score: {
      enabled: value('VISUAL_SCOPE_VALIDATION'),
      weights: value('VISUAL_CONFIDENCE_WEIGHTS'),
      severityWeights: value('VISUAL_SEVERITY_WEIGHTS'),
      severityScale: value('VISUAL_SEVERITY_SCALE'),
      passConfidence: value('VISUAL_PASS_CONFIDENCE'),
      minCoverage: value('VISUAL_MIN_COVERAGE'),
      calibrate: value('VISUAL_NOISE_CALIBRATION')
    },
    review: {
      retentionHours: value('VISUAL_REVIEW_RETENTION_HOURS'),
      maxShots: value('VISUAL_REVIEW_MAX_SHOTS'),
      shotWidth: value('VISUAL_REVIEW_SHOT_WIDTH'),
      shotQuality: value('VISUAL_REVIEW_SHOT_QUALITY')
    },
    pixels: {
      channelThreshold: value('VISUAL_PIXEL_CHANNEL_THRESHOLD'),
      gapMaxChangedPixels: value('LAYOUT_GAP_MAX_CHANGED_PIXELS'),
      cloneWeakSimilarity: value('CLONE_SECTION_WEAK_SIMILARITY')
    }
  };
}

/**
 * Checks every AI setting once, at startup: the default model must be set, and every model, number and budget setting must be valid.
 * Throws the first problem (an AIModelConfigError that names the setting). Returns the effective settings, for one log line.
 */
function validateAtStartup(env = process.env) {
  const settings = {
    defaultModel: defaultModel(env),
    intentFallbackModel: intentFallbackModel(env),
    numbers: Object.fromEntries(Object.keys(NUMBERS).map((name) => [name, number(name, env)])),
    budgets: Object.fromEntries(Object.keys(BUDGET_DEFAULTS).map((profile) => [profile, budgetLimits(profile, env)])),
    visual: visualSettings(env),
    history: historySettings(env),
    cloneCapture: cloneCaptureSettings(env)
  };
  // The per-task model settings (AI_MODEL_<TASK>, their fallbacks and the callers' model settings): routing every task reads each of them,
  // and a setting that is not a model id is an error naming it.
  const routing = require('../services/ai/modelRouting');
  settings.tasks = Object.fromEntries(routing.TASKS.map((task) => {
    const { model } = routing.primaryFor(task, env);
    return [task, [model, ...routing.fallbacksFor(task, model, env)]];
  }));
  return settings;
}

module.exports = { defaultModel, intentFallbackModel, modelSetting, number, budgetLimits, visualSetting, visualSettings, historySetting, historySettings, cloneCaptureSetting, cloneCaptureSettings, validateAtStartup, isModelId, NUMBERS, BUDGET_DEFAULTS, BUDGET_ENV, VISUAL, HISTORY, CLONE_CAPTURE };
