import api from './api';

export const authService = {
  login: (email, password) => api.post('/auth/login', { email, password }),
  register: (name, email, password) => api.post('/auth/register', { name, email, password }),
  logout: () => api.post('/auth/logout'),
  logoutEverywhere: () => api.post('/auth/logout-all'),
  getProfile: () => api.get('/auth/profile'),
  // Finishes a Google/Apple sign-in: the one-time code from the redirect (only this browser can use it) becomes a cookie session.
  completeOAuth: (code) => api.post('/auth/oauth/exchange', { code }),
};
