import { create } from 'zustand';
import { billingService } from '../services/billingService';
import { useAuthStore } from './authStore';
import { hasSession } from '../services/session';
import { loadRazorpayScript } from '../utils/razorpay';

// The customer has already paid when verification runs, so a dropped connection or a server hiccup must not look like a failed payment:
// retry a few times, and if it still cannot be confirmed say plainly that the purchase will activate by itself (the server also learns of
// the payment from Razorpay and delivers it).
const isTransient = (error) => !error.response || error.response.status >= 500 || error.response.status === 429;
const PENDING_MESSAGE = 'Your payment went through, but we could not confirm it just yet. Your purchase will activate automatically within a few minutes. Please do not pay again.';
async function verifyWithRetry(call) {
  let lastError;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try { return await call(); } catch (error) {
      lastError = error;
      if (!isTransient(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
    }
  }
  lastError.userMessage = PENDING_MESSAGE;
  throw lastError;
}

export const useBillingStore = create((set, get) => ({
  overview: null,
  invoices: [],
  isLoading: false,
  isChangingPlan: false,
  isProcessingPayment: false,
  paymentSuccess: null,
  error: null,

  fetchOverview: async () => {
    set({ isLoading: true, error: null });
    try {
      const res = await billingService.getOverview();
      const data = res.data?.data || null;
      set({ overview: data, isLoading: false, lastUpdated: Date.now() });
      return data;
    } catch (err) {
      const message = err.response?.data?.error?.message || err.message || 'Failed to fetch billing overview';
      set({ error: message, isLoading: false });
      return null;
    }
  },

  // Silent re-read of live usage (no spinner, no error banner). Used for polling and after anything that changes
  // usage, so Projects / Storage / Credits / Tokens follow the real data instead of a snapshot.
  lastUpdated: null,
  refreshOverview: async () => {
    if (!hasSession()) return null;
    try {
      const res = await billingService.getOverview();
      const data = res.data?.data || null;
      if (data) set({ overview: data, lastUpdated: Date.now() });
      return data;
    } catch {
      return null;
    }
  },

  changePlan: async (planName) => {
    set({ isChangingPlan: true, error: null });
    try {
      const res = await billingService.changePlan(planName);
      const data = res.data?.data;

      // Update auth store with the new user data
      if (data?.user) {
        useAuthStore.getState().setUser(data.user);
      }

      // Refetch overview to get updated billing data
      const overviewRes = await billingService.getOverview();
      set({
        overview: overviewRes.data?.data || null,
        isChangingPlan: false,
      });

      return data;
    } catch (err) {
      const message = err.response?.data?.error?.message || err.message || 'Failed to change plan';
      set({ error: message, isChangingPlan: false });
      throw err;
    }
  },

  /**
   * Secure checkout flow
   */
  startCheckout: async (planName, billingCycle = 'monthly') => {
    set({ isProcessingPayment: true, error: null, paymentSuccess: null });
    try {
      // 1. Create order on the backend
      const orderRes = await billingService.createOrder(planName, billingCycle);
      const orderData = orderRes.data?.data;

      if (!orderData) {
        throw new Error('Failed to create payment order');
      }

      const currentUser = useAuthStore.getState().user;

      const isScriptLoaded = await loadRazorpayScript();
      if (!isScriptLoaded || !window.Razorpay) {
        throw new Error('Could not load the payment checkout. Check your connection and try again.');
      }

      {
        // Open the payment checkout popup
        return new Promise((resolve, reject) => {
          const options = {
            key: orderData.keyId,
            amount: orderData.amount,
            currency: orderData.currency || 'INR',
            name: 'Veave AI',
            description: `${planName} ${billingCycle === 'yearly' ? 'Yearly' : 'Monthly'} Subscription`,
            order_id: orderData.orderId,
            prefill: {
              name: currentUser?.name || '',
              email: currentUser?.email || '',
            },
            theme: {
              color: '#18181b',
            },
            modal: {
              ondismiss: () => {
                set({ isProcessingPayment: false });
                resolve(null);
              },
            },
            handler: async (response) => {
              try {
                // Verify payment on backend
                const verifyRes = await verifyWithRetry(() => billingService.verifyPayment({
                  razorpay_order_id: response.razorpay_order_id,
                  razorpay_payment_id: response.razorpay_payment_id,
                  razorpay_signature: response.razorpay_signature,
                  plan: planName,
                }));

                const verifiedData = verifyRes.data?.data;
                if (verifiedData?.user) {
                  useAuthStore.getState().setUser(verifiedData.user);
                }

                await get().fetchOverview();
                await get().fetchInvoices();

                set({
                  isProcessingPayment: false,
                  paymentSuccess: {
                    plan: planName,
                    invoice: verifiedData?.payment,
                  },
                });

                resolve(verifiedData);
              } catch (verifyErr) {
                const msg = verifyErr.userMessage || verifyErr.response?.data?.error?.message || 'Payment verification failed';
                set({ error: msg, isProcessingPayment: false });
                reject(verifyErr);
              }
            },
          };

          const rzp = new window.Razorpay(options);
          rzp.on('payment.failed', (failResp) => {
            set({
              error: failResp.error?.description || 'Payment was unsuccessful',
              isProcessingPayment: false,
            });
            reject(new Error(failResp.error?.description));
          });
          rzp.open();
        });
      }
    } catch (err) {
      const message = err.response?.data?.error?.message || err.message || 'Payment initiation failed';
      set({ error: message, isProcessingPayment: false });
      throw err;
    }
  },

  /** Buy extra credits (flat price per credit) through the same secure checkout. */
  buyCredits: async (credits) => {
    set({ isProcessingPayment: true, error: null, paymentSuccess: null });
    try {
      const orderRes = await billingService.createCreditOrder(credits);
      const orderData = orderRes.data?.data;
      if (!orderData) throw new Error('Failed to create payment order');

      const currentUser = useAuthStore.getState().user;
      const isScriptLoaded = await loadRazorpayScript();
      if (!isScriptLoaded || !window.Razorpay) {
        throw new Error('Could not load the payment checkout. Check your connection and try again.');
      }

      return await new Promise((resolve, reject) => {
        const rzp = new window.Razorpay({
          key: orderData.keyId,
          amount: orderData.amount,
          currency: orderData.currency || 'INR',
          name: 'Veave AI',
          description: `${credits} extra credits`,
          order_id: orderData.orderId,
          prefill: { name: currentUser?.name || '', email: currentUser?.email || '' },
          theme: { color: '#18181b' },
          modal: {
            ondismiss: () => {
              set({ isProcessingPayment: false });
              resolve(null);
            },
          },
          handler: async (response) => {
            try {
              const verifyRes = await verifyWithRetry(() => billingService.verifyCreditPayment({
                razorpay_order_id: response.razorpay_order_id,
                razorpay_payment_id: response.razorpay_payment_id,
                razorpay_signature: response.razorpay_signature,
              }));
              const verified = verifyRes.data?.data;
              if (verified?.user) useAuthStore.getState().setUser(verified.user);
              await get().fetchOverview();
              await get().fetchInvoices();
              set({
                isProcessingPayment: false,
                paymentSuccess: { plan: `${credits} extra credits`, credits, invoice: verified?.payment },
              });
              resolve(verified);
            } catch (verifyErr) {
              const msg = verifyErr.userMessage || verifyErr.response?.data?.error?.message || 'Payment verification failed';
              set({ error: msg, isProcessingPayment: false });
              reject(verifyErr);
            }
          },
        });
        rzp.on('payment.failed', (failResp) => {
          set({ error: failResp.error?.description || 'Payment was unsuccessful', isProcessingPayment: false });
          reject(new Error(failResp.error?.description));
        });
        rzp.open();
      });
    } catch (err) {
      const message = err.response?.data?.error?.message || err.message || 'Payment initiation failed';
      set({ error: message, isProcessingPayment: false });
      throw err;
    }
  },

  fetchInvoices: async () => {
    try {
      const res = await billingService.getInvoices();
      set({ invoices: res.data?.data || [] });
    } catch (err) {
      console.warn('Failed to fetch invoices:', err);
    }
  },

  clearPaymentSuccess: () => set({ paymentSuccess: null }),
  clearError: () => set({ error: null }),
}));
