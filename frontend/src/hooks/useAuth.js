import { useEffect } from 'react';
import { useAuthStore } from '../store/authStore';
import { hasSession, migrateLegacyToken } from '../services/session';

export function useAuth() {
  const store = useAuthStore();

  useEffect(() => {
    // A browser from an older build first trades its stored token for a cookie session; then the account is loaded once if signed in.
    migrateLegacyToken().then(() => {
      const state = useAuthStore.getState();
      if (hasSession() && !state.user && !state.isLoading) state.checkAuth();
    });
  }, []);

  return store;
}
