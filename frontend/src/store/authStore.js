import { create } from 'zustand';
import { authService } from '../services/authService';
import { hasSession, markSignedIn, markSignedOut } from '../services/session';

// The session itself is in HttpOnly cookies, out of reach of page scripts. `token` is kept only as a "signed in" flag for older
// components that test it; it never holds a credential.
export const useAuthStore = create((set, get) => ({
  user: null,
  token: hasSession() ? 'cookie-session' : null,
  isAuthenticated: hasSession(),
  isLoading: false,
  error: null,

  login: async (email, password) => {
    set({ isLoading: true, error: null });
    try {
      const res = await authService.login(email, password);
      const { user } = res.data.data || res.data;
      markSignedIn();
      set({ user, token: 'cookie-session', isAuthenticated: true, isLoading: false });
      return user;
    } catch (err) {
      const message = err.response?.data?.error?.message || err.message || 'Login failed';
      set({ error: message, isLoading: false });
      throw err;
    }
  },

  register: async (name, email, password) => {
    set({ isLoading: true, error: null });
    try {
      const res = await authService.register(name, email, password);
      const { user } = res.data.data || res.data;
      markSignedIn();
      set({ user, token: 'cookie-session', isAuthenticated: true, isLoading: false });
      return user;
    } catch (err) {
      const message = err.response?.data?.error?.message || err.message || 'Registration failed';
      set({ error: message, isLoading: false });
      throw err;
    }
  },

  logout: () => {
    markSignedOut();
    authService.logout().catch(() => {});
    set({ user: null, token: null, isAuthenticated: false, error: null });
  },

  /** Finishes a Google/Apple redirect: exchanges the one-time code for a session (or, when connecting, for the updated account). */
  completeOAuth: async (code) => {
    set({ isLoading: true, error: null });
    try {
      const res = await authService.completeOAuth(code);
      const data = res.data.data || res.data;
      if (data.linked) {
        set({ user: data.user, isLoading: false });
        return { user: data.user, linked: data.linked };
      }
      markSignedIn();
      set({ user: data.user, token: 'cookie-session', isAuthenticated: true, isLoading: false });
      return { user: data.user, linked: null };
    } catch (err) {
      const message = err.response?.data?.error?.message || err.message || 'Sign-in failed';
      set({ error: message, isLoading: false });
      throw err;
    }
  },

  fetchProfile: async () => {
    try {
      const res = await authService.getProfile();
      const user = res.data.data || res.data;
      // Only touch the store when something changed, so a background refresh does not re-render the whole app every time.
      if (user && JSON.stringify(user) !== JSON.stringify(get().user)) {
        set({ user });
      }
      return user;
    } catch (e) {
      console.warn('Failed to fetch profile from db:', e);
      return null;
    }
  },

  checkAuth: async () => {
    set({ isLoading: true });
    try {
      const res = await authService.getProfile();
      const user = res.data.data || res.data;
      if (user) {
        markSignedIn();
        set({ user, token: 'cookie-session', isAuthenticated: true, isLoading: false });
      } else {
        set({ isLoading: false });
      }
    } catch (err) {
      const status = err?.response?.status;
      const code = err?.response?.data?.error?.code;
      // Signed out only when the server says so: the session is over (401 after any renewal) or the account was suspended. An expired
      // access token whose renewal could not be done right now (still 401 TOKEN_EXPIRED) keeps the session, like an unreachable server.
      if ((status === 401 && code !== 'TOKEN_EXPIRED') || (status === 403 && code === 'ACCOUNT_SUSPENDED')) {
        markSignedOut();
        set({ user: null, token: null, isAuthenticated: false, isLoading: false });
      } else {
        // Backend unreachable (e.g. mid-deploy): keep the saved session instead of signing the user out.
        set({ isLoading: false, isAuthenticated: hasSession() });
      }
    }
  },

  clearError: () => set({ error: null }),
  setUser: (user) => set({ user }),
}));

// Credits (and the plan) can change on the server at any time: an admin adjusts them, a payment is delivered, a generation is charged.
// The signed-in user is re-read when the tab gets focus and every 30 seconds while it is visible, so the header always shows the real balance.
if (typeof window !== 'undefined') {
  let lastProfileSync = 0;
  const syncProfile = () => {
    const { isAuthenticated, fetchProfile } = useAuthStore.getState();
    if (!isAuthenticated || document.hidden || Date.now() - lastProfileSync < 10000) return;
    lastProfileSync = Date.now();
    fetchProfile();
  };
  window.addEventListener('focus', syncProfile);
  document.addEventListener('visibilitychange', syncProfile);
  setInterval(syncProfile, 30000);
}

if (typeof window !== 'undefined') {
  window.addEventListener('veave:unauthorized', () => {
    if (useAuthStore.getState().isAuthenticated) useAuthStore.setState({ token: null, isAuthenticated: false });
  });
}
