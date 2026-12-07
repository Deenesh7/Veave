import { create } from 'zustand';

/** The pop-up that tells the user how long a job takes when it starts, or why a job could not start. */
export const useJobNoticeStore = create((set) => ({
  notice: null,
  showStarted: (label, estimate) => set({ notice: { kind: 'started', label, estimate: estimate || null } }),
  showBlocked: (message) => set({ notice: { kind: 'blocked', message } }),
  close: () => set({ notice: null })
}));

export const JOB_LABELS = { generate: 'Creating your website', clone: 'Cloning the website', screenshot: 'Building from your screenshot', modify: 'Updating your website', template: 'Building your website from the template', 'page-regenerate': 'Rewriting the page', 'site-customize': 'Generating your whole website' };
