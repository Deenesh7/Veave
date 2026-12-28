import axios from 'axios';
import { API_URL } from '../config';
import { csrfHeaders, refreshSession, markSignedOut, REFRESH } from './session';
import { getKnownRevision, noteRevisionsFromResponseBody, projectIdForRevisionedWrite } from '../utils/projectRevisions';

const api = axios.create({
  baseURL: API_URL,
  timeout: 120000,
  headers: { 'Content-Type': 'application/json' },
});

api.interceptors.request.use((config) => {
  // The session is in HttpOnly cookies (same origin); a request that changes something proves it comes from this app (CSRF header).
  Object.assign(config.headers, csrfHeaders(config.method));
  // Saves to a project say which revision they were based on (the server enforces it on shared projects).
  const projectId = projectIdForRevisionedWrite(config.method, config.url);
  if (projectId && config.data && typeof config.data === 'object' && config.data.baseRevision === undefined) {
    const known = getKnownRevision(projectId);
    if (known !== null) config.data = { ...config.data, baseRevision: known };
  }
  return config;
});

api.interceptors.response.use(
  (response) => {
    noteRevisionsFromResponseBody(response.data);
    return response;
  },
  async (error) => {
    const failure = error.response?.data?.error;
    // An expired access token: renew it once with the refresh cookie and repeat the request. The user is signed out below only when the
    // server says the session is over; a renewal that failed for a passing reason (offline, restart, rate limit) leaves the session alone.
    const original = error.config;
    let sessionEnded = error.response?.status === 401 && failure?.code !== 'TOKEN_EXPIRED';
    if (error.response?.status === 401 && failure?.code === 'TOKEN_EXPIRED' && original && !String(original.url || '').includes('/auth/refresh')) {
      if (!original._sessionRetried) {
        original._sessionRetried = true;
        const outcome = await refreshSession();
        if (outcome === REFRESH.RENEWED) return api(original);
        sessionEnded = outcome === REFRESH.ENDED;
      }
      // Already renewed once and still expired: a cookie update still on its way. The next request renews again; nothing is ended here.
    }
    const code = typeof failure === 'object' ? failure?.code : null;
    const limitCode = error.response?.data?.code || code;
    if (limitCode === 'PLAN_LIMIT_REACHED') {
      // Over a plan limit (projects, storage, credits or monthly tokens): offer an upgrade instead of a bare error.
      const message = (typeof failure === 'object' ? failure?.message : failure) || 'You have reached your plan limit.';
      window.dispatchEvent(new CustomEvent('veave:plan-limit', { detail: { message } }));
    } else if (code === 'PROJECT_CONFLICT' || error.response?.status === 428) {
      window.dispatchEvent(new CustomEvent('veave:project-conflict', { detail: { message: failure?.message, currentRevision: failure?.details?.currentRevision } }));
    } else if (code === 'INSUFFICIENT_PROJECT_ACCESS') {
      window.dispatchEvent(new CustomEvent('veave:project-readonly', { detail: { message: failure?.message } }));
    }
    if (code === 'ACCOUNT_SUSPENDED') {
      // An administrator suspended this account: end the session right away.
      markSignedOut();
      window.dispatchEvent(new Event('veave:unauthorized'));
      if (window.location.pathname !== '/login') window.location.href = '/login?suspended=1';
    }
    if (sessionEnded) {
      markSignedOut();
      // Let the auth store drop its stale "logged in" state so screens stop retrying with a dead token.
      window.dispatchEvent(new Event('veave:unauthorized'));
      // Do not interrupt user browsing on workspace, dashboard, editor, or design studio pages
      const publicPaths = ['/', '/dashboard', '/shared', '/files', '/recent', '/design-systems', '/documentation'];
      const isPublicPath = 
        publicPaths.includes(window.location.pathname) || 
        window.location.pathname.startsWith('/editor');
      // Browsing public pages as a guest is fine, but an action that creates or changes data (creating a project,
      // saving) must not silently continue without an account: send the user to log in.
      const isWrite = String(error.config?.method || 'get').toLowerCase() !== 'get';
      const onAuthPage = window.location.pathname === '/login' || window.location.pathname === '/register';
      if ((!isPublicPath || isWrite) && !onAuthPage) {
        const next = encodeURIComponent(window.location.pathname + window.location.search);
        window.location.href = `/login?redirect=${next}&expired=1`;
      }
    }
    return Promise.reject(error);
  }
);

export default api;
