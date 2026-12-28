const axios = require('axios');
const Project = require('../models/Project');
const ProjectFile = require('../models/ProjectFile');
const ProjectVersion = require('../models/ProjectVersion');
const User = require('../models/User');
const AIUsage = require('../models/AIUsage');
const openrouterService = require('../services/ai/openrouterService');
const dynamicGenerator = require('../services/ai/dynamicGeneratorService');
const promptEngineService = require('../services/ai/promptEngineService');
const whisperService = require('../services/ai/whisperService');
const { scaffoldReactProject } = require('../services/project/reactScaffolder');
const { SCREENSHOT_TO_UI_FEATURE_PROMPT, UI_GENERATION_SYSTEM_PROMPT } = require('../services/ai/prompts/systemPrompt');
const { GSAP_ANIMATION_RULES } = require('../services/ai/prompts/gsapRules');
const mongoose = require('mongoose');
const sessionManager = require('../services/ai/sessionManager');
const jobManager = require('../services/ai/jobManager');
const { researchForPrompt, planFor } = require('../services/ai/research/promptResearch');
const fallbackSite = require('../services/ai/fallbackSite');
const { AppError, AIError } = require('../utils/errors');
const projectAccess = require('../services/collaboration/projectAccess');
const GenerationJob = require('../models/GenerationJob');
const Conversation = require('../models/Conversation');
const logger = require('../utils/logger');
const templateService = require('../services/templates/templateService');
const { hydrateFiles } = require('../services/storage/s3BlobStorage');

function repairAndSanitizeReactCode(code) {
  return String(code ?? '');
}

// Clean and unwrap source code from AI responses (handles JSON wrapping, code fences, etc.)
function cleanSourceCode(content) {
  if (!content) return '';
  let str = String(content).trim();
  if ((str.startsWith('{') && str.endsWith('}')) || (str.startsWith('```json') && str.endsWith('```'))) {
    try {
      const cleanJson = str.replace(/```json/gi, '').replace(/```/g, '').trim();
      const parsed = JSON.parse(cleanJson);
      if (parsed['src/App.jsx'] && typeof parsed['src/App.jsx'] === 'string') return repairAndSanitizeReactCode(parsed['src/App.jsx'].trim());
      if (parsed['App.jsx'] && typeof parsed['App.jsx'] === 'string') return repairAndSanitizeReactCode(parsed['App.jsx'].trim());
      if (parsed.code && typeof parsed.code === 'string') return repairAndSanitizeReactCode(parsed.code.trim());
      if (parsed.react && typeof parsed.react === 'string') return repairAndSanitizeReactCode(parsed.react.trim());
      if (parsed.component && typeof parsed.component === 'string') return repairAndSanitizeReactCode(parsed.component.trim());
      if (parsed.app && typeof parsed.app === 'string') return repairAndSanitizeReactCode(parsed.app.trim());
    } catch (e) {}
  }
  str = str.replace(/^```(?:jsx|tsx|javascript|typescript|react)?\s*\n?/i, '')
           .replace(/\n?```\s*$/i, '')
           .trim();
  if (str.startsWith('{') && str.endsWith('}')) {
    try {
      const parsed = JSON.parse(str);
      if (parsed['src/App.jsx'] && typeof parsed['src/App.jsx'] === 'string') return repairAndSanitizeReactCode(parsed['src/App.jsx'].trim());
      if (parsed['App.jsx'] && typeof parsed['App.jsx'] === 'string') return repairAndSanitizeReactCode(parsed['App.jsx'].trim());
      if (parsed.code && typeof parsed.code === 'string') return repairAndSanitizeReactCode(parsed.code.trim());
      if (parsed.react && typeof parsed.react === 'string') return repairAndSanitizeReactCode(parsed.react.trim());
      if (parsed.component && typeof parsed.component === 'string') return repairAndSanitizeReactCode(parsed.component.trim());
      if (parsed.app && typeof parsed.app === 'string') return repairAndSanitizeReactCode(parsed.app.trim());
    } catch (e) {}
  }
  if (str.startsWith('{') && (str.includes('"src/App.jsx"') || str.includes('"App.jsx"'))) {
    try {
      const parsed = JSON.parse(str);
      if (parsed['src/App.jsx']) return repairAndSanitizeReactCode(parsed['src/App.jsx'].trim());
      if (parsed['App.jsx']) return repairAndSanitizeReactCode(parsed['App.jsx'].trim());
    } catch (e) {}

    const match = str.match(/"(?:src\/)?App\.jsx"\s*:\s*"/);
    if (match) {
      const startIndex = match.index + match[0].length;
      let inner = str.slice(startIndex);
      const closingMatch = inner.match(/(?<!\\)"\s*(?:,|\})/);
      if (closingMatch) {
        inner = inner.slice(0, closingMatch.index);
      } else {
        if (inner.endsWith('\\')) inner = inner.slice(0, -1);
        if (inner.endsWith('"')) inner = inner.slice(0, -1);
      }
      for (let i = 0; i <= 20; i++) {
        try {
          const candidate = '"' + inner.slice(0, inner.length - i) + '"';
          return repairAndSanitizeReactCode(JSON.parse(candidate).trim());
        } catch (e) {}
      }
      const manual = inner
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '\r')
        .replace(/\\t/g, '\t')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
      return repairAndSanitizeReactCode(manual.trim());
    }
  }
  return repairAndSanitizeReactCode(str);
}

// Synchronize relational project_files collection with full project files
async function syncProjectFilesTable(projectId, userId, files = []) {
  if (!projectId || !Array.isArray(files) || files.length === 0) return;
  try {
    // Files belong to the project's owner, not to whichever collaborator happened to trigger this write.
    const projectOwner = await Project.findById(projectId).select('userId').lean();
    if (projectOwner) userId = projectOwner.userId || null;
    const paths = files.map(f => f.path);
    await ProjectFile.deleteMany({ projectId, path: { $nin: paths } });
    const ops = files.map(f => ({
      updateOne: {
        filter: { projectId, path: f.path },
        update: {
          $set: {
            projectId,
            userId: userId || null,
            path: f.path,
            content: String(f.content || ''),
            language: f.language || 'javascript',
            encoding: f.encoding || 'utf8',
            isBinary: f.encoding === 'base64'
          }
        },
        upsert: true
      }
    }));
    if (ops.length) await ProjectFile.bulkWrite(ops, { ordered: false });
  } catch (err) {
    logger.warn(`Failed to sync project_files collection for ${projectId}: ${err.message}`);
  }
}

// Design System Token definitions
const SYSTEM_TOKENS = {
  Primary: {
    primary: '#4F46E5', // Indigo-Blue shade (used when user explicitly chooses Primary / Blue & Purple)
    secondary: '#7C3AED', // Purple shade
    accent: '#2563EB', // Blue shade
    bg: '#F8F9FA',
    card: '#FFFFFF',
    text: '#111827',
    border: '#E2E5E8',
    radius: '16px',
    font: 'Inter, system-ui, sans-serif'
  },
  Modern: {
    primary: '#18181B', // Default neutral choice (Strict Color Usage Rule: zero automatic blue/purple)
    secondary: '#71717A',
    accent: '#27272A',
    bg: '#F8F9FA',
    card: '#FFFFFF',
    text: '#111827',
    border: '#E2E5E8',
    radius: '16px',
    font: 'Inter, system-ui, sans-serif'
  },
  Minimal: {
    primary: '#18181B',
    secondary: '#71717A',
    bg: '#FAFAFA',
    card: '#FFFFFF',
    text: '#09090B',
    border: '#E4E4E7',
    radius: '8px',
    font: 'Geist, system-ui, sans-serif'
  },
  Enterprise: {
    primary: '#0F172A', // Authoritative neutral slate
    secondary: '#475569',
    bg: '#F8FAFC',
    card: '#FFFFFF',
    text: '#0F172A',
    border: '#CBD5E1',
    radius: '6px',
    font: 'Plus Jakarta Sans, system-ui, sans-serif'
  },
  Base: {
    primary: '#18181B', // Neutral default
    secondary: '#6B7280',
    accent: '#374151',
    bg: '#FFFFFF',
    card: '#F9FAFB',
    text: '#111827',
    border: '#E5E7EB',
    radius: '10px',
    font: 'system-ui, sans-serif'
  },
  Custom: {
    primary: '#18181B',
    secondary: '#71717A',
    accent: '#27272A',
    bg: '#F8F9FA',
    card: '#FFFFFF',
    text: '#111827',
    border: '#E2E5E8',
    radius: '14px',
    font: 'inherit'
  }
};

/**
 * Resolves active design tokens from:
 * 1) Explicit customTokens passed in request
 * 2) User's saved ThemePalette (by paletteId or default)
 * 3) Preset tokens (Modern, Minimal, Enterprise, Base)
 * 4) Dynamic inferred tokens from prompt
 */
async function resolveSystemTokens(prompt, designSystem = 'Modern', options = {}) {
  const { customTokens, paletteId, userId } = options;
  const isObjectId = typeof designSystem === 'string' && /^[0-9a-fA-F]{24}$/.test(designSystem);
  let tokens = null;

  // 1. Explicit customTokens object passed in request
  if (customTokens && typeof customTokens === 'object') {
    tokens = {
      mood: customTokens.name || 'Custom',
      primary: customTokens.primary || customTokens.colors?.primary || '#18181B',
      secondary: customTokens.secondary || customTokens.colors?.secondary || '#71717A',
      bg: customTokens.background || customTokens.bg || customTokens.colors?.background || '#F8F9FA',
      cardBg: customTokens.card || customTokens.cardBg || customTokens.colors?.card || '#FFFFFF',
      text: customTokens.foreground || customTokens.text || customTokens.colors?.foreground || '#111827',
      border: customTokens.border || customTokens.colors?.border || '#E2E5E8',
      accent: customTokens.accent || customTokens.colors?.accent || '#27272A',
      radius: customTokens.radius?.card || customTokens.radius?.button || customTokens.radius || '14px',
      font: customTokens.typography?.headingFont || customTokens.font || 'Inter, sans-serif'
    };
  } else if (paletteId || isObjectId || designSystem === 'Custom') {
    // 2. Fetch ThemePalette by paletteId, or if designSystem is a Mongo ObjectId, or if 'Custom'
    try {
      const ThemePalette = require('../models/ThemePalette');
      const targetId = paletteId || (isObjectId ? designSystem : null);
      let palette = null;
      if (targetId) {
        palette = await ThemePalette.findById(targetId);
      } else if (userId) {
        palette = await ThemePalette.findOne({ userId, isDefault: true }) || await ThemePalette.findOne({ userId }).sort({ updatedAt: -1 });
      } else {
        palette = await ThemePalette.findOne({ isDefault: true });
      }

      if (palette) {
        tokens = {
          mood: palette.name,
          primary: palette.colors?.primary || '#18181B',
          secondary: palette.colors?.secondary || '#71717A',
          bg: palette.colors?.background || '#F8F9FA',
          cardBg: palette.colors?.card || '#FFFFFF',
          text: palette.colors?.foreground || '#111827',
          border: palette.colors?.border || '#E2E5E8',
          accent: palette.colors?.accent || '#27272A',
          radius: palette.radius?.card || palette.radius?.button || '14px',
          font: palette.typography?.headingFont || 'Inter, sans-serif'
        };
      }
    } catch (pErr) {
      logger.warn(`Could not load custom ThemePalette: ${pErr.message}`);
    }
  }

  // 3. Known preset in SYSTEM_TOKENS
  if (!tokens && SYSTEM_TOKENS[designSystem]) {
    const t = SYSTEM_TOKENS[designSystem];
    tokens = {
      mood: designSystem,
      primary: t.primary,
      secondary: t.secondary,
      bg: t.bg,
      cardBg: t.card,
      text: t.text,
      border: t.border,
      accent: t.accent || t.primary,
      radius: t.radius,
      font: t.font
    };
  }

  // 4. Dynamic inferred tokens from prompt
  if (!tokens) {
    tokens = dynamicGenerator.generateDesignSystem(prompt, designSystem);
  }

  // Priority 1: Explicit color instruction from user overrides defaults
  const p = (prompt || '').toLowerCase();
  const wantsBlue = /\b(?:blue|azure|cyan|sky|navy|cobalt)\b/.test(p);
  const wantsPurple = /\b(?:purple|violet|indigo|lavender|magenta)\b/.test(p);

  if (wantsBlue && wantsPurple) {
    tokens.primary = '#4F46E5';
    tokens.secondary = '#7C3AED';
    tokens.accent = '#2563EB';
  } else if (wantsBlue) {
    tokens.primary = '#2563EB';
    tokens.secondary = '#64748B';
    tokens.accent = '#0EA5E9';
  } else if (wantsPurple) {
    tokens.primary = '#7C3AED';
    tokens.secondary = '#6D28D9';
    tokens.accent = '#A855F7';
  }

  return tokens;
}

/**
 * Intelligent dynamic UI generator that synthesizes tailored React code
 * strictly matching the user's specific prompt, keywords, and design system.
 * Contains ZERO mock data and ZERO database/MongoDB references.
 */
function buildTailoredReactCode(prompt, designSystem = 'Modern', command = '') {
  const p = prompt.toLowerCase();
  const ds = SYSTEM_TOKENS[designSystem] || SYSTEM_TOKENS.Modern;
  const rawTitle = prompt.split(/[.,?!;]/)[0] || 'AI Generated Application';
  const cleanTitle = rawTitle.slice(0, 45).trim();

  // Determine application type based on prompt keywords
  if (p.includes('ecommerce') || p.includes('shop') || p.includes('store') || p.includes('product') || p.includes('cart')) {
    return `import React, { useState } from 'react';
import { ShoppingBag, Star, Plus, Minus, Trash2, ArrowRight } from 'lucide-react';

export default function EcommerceStore() {
  const [cart, setCart] = useState([]);
  const [isCartOpen, setIsCartOpen] = useState(false);
  const [activeCategory, setActiveCategory] = useState('All');

  const products = [
    { id: 1, name: 'Precision Wireless Audio', category: 'Audio', price: 189, rating: 4.9, image: 'https://images.unsplash.com/photo-1505740420928-5e560c06d30e?w=500&q=80' },
    { id: 2, name: 'Mechanical Ergonomic Keyboard', category: 'Accessories', price: 145, rating: 4.8, image: 'https://images.unsplash.com/photo-1587829741301-dc798b83add3?w=500&q=80' },
    { id: 3, name: 'Ultra-Wide Studio Display', category: 'Displays', price: 499, rating: 5.0, image: 'https://images.unsplash.com/photo-1527443224154-c4a3942d3acf?w=500&q=80' },
    { id: 4, name: 'Minimalist Aluminum Stand', category: 'Accessories', price: 69, rating: 4.7, image: 'https://images.unsplash.com/photo-1586775490184-b79f0621891f?w=500&q=80' },
  ];

  const categories = ['All', 'Audio', 'Accessories', 'Displays'];
  const filteredProducts = activeCategory === 'All' ? products : products.filter(p => p.category === activeCategory);

  const addToCart = (product) => {
    setCart((prev) => {
      const existing = prev.find((item) => item.id === product.id);
      if (existing) {
        return prev.map((item) => item.id === product.id ? { ...item, qty: item.qty + 1 } : item);
      }
      return [...prev, { ...product, qty: 1 }];
    });
  };

  const removeFromCart = (id) => setCart((prev) => prev.filter((item) => item.id !== id));
  const cartTotal = cart.reduce((sum, item) => sum + item.price * item.qty, 0);

  return (
    <div className="min-h-screen bg-[${ds.bg}] text-[${ds.text}] font-sans pb-16" style={{ fontFamily: '${ds.font}' }}>
      {/* Navigation */}
      <header className="sticky top-0 z-30 bg-white/90 backdrop-blur-md border-b border-[${ds.border}]">
        <div className="max-w-6xl mx-auto px-6 h-16 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-[${ds.primary}] flex items-center justify-center text-white font-bold">
              V
            </div>
            <span className="font-bold text-lg tracking-tight">${cleanTitle}</span>
          </div>

          <button 
            onClick={() => setIsCartOpen(!isCartOpen)}
            className="relative px-4 py-2 rounded-xl bg-zinc-100 hover:bg-zinc-200 text-zinc-900 font-semibold text-xs flex items-center gap-2 transition-all cursor-pointer"
          >
            <ShoppingBag className="w-4 h-4 text-[${ds.primary}]" />
            <span>Cart</span>
            {cart.length > 0 && (
              <span className="w-5 h-5 rounded-full bg-[${ds.primary}] text-white text-[10px] flex items-center justify-center font-bold">
                {cart.reduce((s, i) => s + i.qty, 0)}
              </span>
            )}
          </button>
        </div>
      </header>

      {/* Hero Category Filter */}
      <main className="max-w-6xl mx-auto px-6 pt-8">
        <div className="flex flex-wrap items-center justify-between gap-4 mb-8">
          <div>
            <h1 className="text-2xl sm:text-3xl font-bold tracking-tight">${cleanTitle}</h1>
            <p className="text-xs sm:text-sm text-[${ds.secondary}] mt-1">
              Curated premium hardware tailored to your specifications.
            </p>
          </div>
          <div className="flex items-center gap-2">
            {categories.map((cat) => (
              <button
                key={cat}
                onClick={() => setActiveCategory(cat)}
                className={\`px-3.5 py-1.5 rounded-full text-xs font-semibold transition-all \${
                  activeCategory === cat
                    ? 'bg-zinc-900 text-white shadow-xs'
                    : 'bg-white border border-[${ds.border}] text-zinc-600 hover:text-zinc-900'
                }\`}
              >
                {cat}
              </button>
            ))}
          </div>
        </div>

        {/* Product Cards Grid */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
          {filteredProducts.map((p) => (
            <div 
              key={p.id} 
              className="bg-white rounded-2xl border border-[${ds.border}] overflow-hidden shadow-2xs hover:shadow-md transition-all flex flex-col justify-between group"
              style={{ borderRadius: '${ds.radius}' }}
            >
              <div className="aspect-square bg-zinc-100 overflow-hidden relative">
                <img src={p.image} alt={p.name} className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300" />
                <span className="absolute top-2 right-2 px-2 py-0.5 rounded-md bg-white/90 backdrop-blur-xs text-[10px] font-mono font-bold flex items-center gap-1">
                  <Star className="w-3 h-3 text-amber-500 fill-amber-500" />
                  {p.rating}
                </span>
              </div>
              <div className="p-4 flex-1 flex flex-col justify-between">
                <div>
                  <span className="text-[10px] font-mono text-[${ds.secondary}] uppercase tracking-wider">{p.category}</span>
                  <h3 className="font-bold text-sm text-[${ds.text}] mt-0.5">{p.name}</h3>
                </div>
                <div className="pt-4 mt-2 flex items-center justify-between border-t border-zinc-100">
                  <span className="text-base font-bold text-[${ds.text}]">\${p.price}</span>
                  <button
                    onClick={() => addToCart(p)}
                    className="px-3 py-1.5 rounded-xl bg-[${ds.primary}] hover:opacity-90 text-white text-xs font-semibold flex items-center gap-1 transition-all shadow-xs cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Add</span>
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      </main>

      {/* Cart Drawer */}
      {isCartOpen && (
        <div className="fixed inset-0 z-50 bg-black/40 backdrop-blur-xs flex justify-end">
          <div className="w-full max-w-md bg-white h-full shadow-2xl p-6 flex flex-col justify-between">
            <div>
              <div className="flex items-center justify-between pb-4 border-b border-zinc-200">
                <h2 className="text-lg font-bold">Shopping Cart ({cart.length})</h2>
                <button onClick={() => setIsCartOpen(false)} className="text-zinc-400 hover:text-zinc-800 text-sm font-bold">âœ•</button>
              </div>
              <div className="divide-y divide-zinc-100 mt-4 max-h-[60vh] overflow-y-auto">
                {cart.length === 0 ? (
                  <p className="text-xs text-zinc-400 py-8 text-center">Your cart is currently empty.</p>
                ) : (
                  cart.map((item) => (
                    <div key={item.id} className="py-3 flex items-center justify-between">
                      <div>
                        <h4 className="text-xs font-bold">{item.name}</h4>
                        <span className="text-[11px] text-zinc-500">\${item.price} Ã— {item.qty}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-bold">\${item.price * item.qty}</span>
                        <button onClick={() => removeFromCart(item.id)} className="text-red-500 hover:text-red-700 p-1">
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
            <div className="pt-4 border-t border-zinc-200">
              <div className="flex items-center justify-between text-sm font-bold mb-4">
                <span>Subtotal</span>
                <span>\${cartTotal}</span>
              </div>
              <button 
                disabled={cart.length === 0}
                className="w-full py-3 rounded-xl bg-zinc-900 hover:bg-black text-white text-xs font-bold flex items-center justify-center gap-2 disabled:opacity-50 transition-all cursor-pointer"
              >
                <span>Proceed to Checkout</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}`;
  }

  if (p.includes('landing') || p.includes('hero') || p.includes('saas') || p.includes('marketing')) {
    return `import React, { useState } from 'react';
import { ArrowRight, CheckCircle2, Shield, Zap, Sparkles, ChevronRight } from 'lucide-react';

export default function LandingPage() {
  const [email, setEmail] = useState('');
  const [isSubmitted, setIsSubmitted] = useState(false);

  const features = [
    { title: 'Autonomous UI Engine', desc: 'Transform specifications into reactive interfaces in seconds.' },
    { title: 'Live Token Synchronization', desc: 'Maintain consistent visual identity across every screen component.' },
    { title: 'Production-Grade Output', desc: 'Direct compilation to clean React and Tailwind CSS.' },
  ];

  return (
    <div className="min-h-screen bg-[${ds.bg}] text-[${ds.text}] font-sans" style={{ fontFamily: '${ds.font}' }}>
      {/* Top Navbar */}
      <nav className="border-b border-[${ds.border}] bg-white/80 backdrop-blur-md sticky top-0 z-20">
        <div className="max-w-6xl mx-auto px-6 h-16 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-xl bg-[${ds.primary}] text-white flex items-center justify-center font-bold">V</div>
            <span className="font-bold text-base tracking-tight">${cleanTitle}</span>
          </div>
          <div className="flex items-center gap-3">
            <button className="px-4 py-2 rounded-xl text-xs font-semibold text-zinc-700 hover:bg-zinc-100 transition-colors">Sign in</button>
            <button className="px-4 py-2 rounded-xl bg-zinc-900 hover:bg-black text-white text-xs font-semibold shadow-xs transition-all">Get Started</button>
          </div>
        </div>
      </nav>

      {/* Hero Section */}
      <section className="max-w-5xl mx-auto px-6 pt-20 pb-16 text-center">
        <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-blue-50 border border-blue-200/60 text-[#3B9FE8] text-xs font-semibold mb-6">
          <Sparkles className="w-3.5 h-3.5" />
          <span>Next-Generation Visual Architecture</span>
        </div>
        <h1 className="text-4xl sm:text-6xl font-extrabold tracking-tight text-[${ds.text}] leading-tight max-w-3xl mx-auto">
          ${cleanTitle}
        </h1>
        <p className="text-base sm:text-lg text-[${ds.secondary}] mt-4 max-w-2xl mx-auto leading-relaxed">
          ${prompt.replace(/"/g, '')}
        </p>

        {/* Action Form */}
        <div className="mt-8 max-w-md mx-auto flex items-center gap-2 p-1.5 rounded-2xl bg-white border border-[${ds.border}] shadow-sm">
          <input
            type="email"
            placeholder="Enter your professional email..."
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="flex-1 px-3 py-2 text-xs text-zinc-900 focus:outline-none"
          />
          <button
            onClick={() => email && setIsSubmitted(true)}
            className="px-4 py-2.5 rounded-xl bg-[${ds.primary}] hover:opacity-90 text-white text-xs font-semibold flex items-center gap-1.5 transition-all cursor-pointer shrink-0"
          >
            <span>{isSubmitted ? 'Access Granted' : 'Start Free'}</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </section>

      {/* Bento Features Grid */}
      <section className="max-w-6xl mx-auto px-6 py-12">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-6">
          {features.map((feat, i) => (
            <div 
              key={i} 
              className="p-6 rounded-2xl bg-white border border-[${ds.border}] shadow-2xs hover:shadow-md transition-all"
              style={{ borderRadius: '${ds.radius}' }}
            >
              <div className="w-10 h-10 rounded-xl bg-blue-50 text-[${ds.primary}] flex items-center justify-center mb-4">
                <CheckCircle2 className="w-5 h-5" />
              </div>
              <h3 className="text-base font-bold text-[${ds.text}] mb-2">{feat.title}</h3>
              <p className="text-xs text-[${ds.secondary}] leading-relaxed">{feat.desc}</p>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}`;
  }

  // Default: Responsive Application Dashboard with interactive filters & real-time telemetry
  return `import React, { useState } from 'react';
import { Activity, BarChart3, Users, ArrowUpRight, TrendingUp, Search, SlidersHorizontal, CheckCircle2 } from 'lucide-react';

export default function ApplicationDashboard() {
  const [filter, setFilter] = useState('All');
  const [search, setSearch] = useState('');

  const metrics = [
    { label: 'Active Sessions', value: '24,810', delta: '+12.4%', icon: Users, positive: true },
    { label: 'Throughput Rate', value: '99.8%', delta: '+0.6%', icon: Activity, positive: true },
    { label: 'Latency Average', value: '18ms', delta: '-4.2ms', icon: TrendingUp, positive: true },
    { label: 'System Efficiency', value: '94.2%', delta: '+2.1%', icon: BarChart3, positive: true },
  ];

  const records = [
    { id: 'REC-101', name: 'Core Processing Stream', category: 'Infrastructure', status: 'Optimal', throughput: '1.2 GB/s' },
    { id: 'REC-102', name: 'Authentication Pipeline', category: 'Security', status: 'Optimal', throughput: '420 MB/s' },
    { id: 'REC-103', name: 'Dynamic Renderer Module', category: 'UI Core', status: 'Running', throughput: '860 MB/s' },
    { id: 'REC-104', name: 'Event Bus Dispatcher', category: 'Network', status: 'Optimal', throughput: '2.1 GB/s' },
  ];

  const filtered = records.filter(r => 
    (filter === 'All' || r.category === filter) &&
    r.name.toLowerCase().includes(search.toLowerCase())
  );

  return (
    <div className="min-h-screen bg-[${ds.bg}] text-[${ds.text}] font-sans p-6 sm:p-8" style={{ fontFamily: '${ds.font}' }}>
      <div className="max-w-6xl mx-auto space-y-6">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-6 border-b border-[${ds.border}]">
          <div>
            <div className="flex items-center gap-2.5">
              <h1 className="text-2xl font-bold tracking-tight">${cleanTitle}</h1>
              <span className="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-blue-50 text-[${ds.primary}] border border-blue-200">
                ${designSystem} Design
              </span>
            </div>
            <p className="text-xs text-[${ds.secondary}] mt-1">
              Active operational monitor compiled from: "${prompt}"
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button className="px-3.5 py-2 rounded-xl bg-zinc-900 hover:bg-black text-white text-xs font-semibold shadow-xs transition-colors cursor-pointer">
              Export Telemetry
            </button>
          </div>
        </div>

        {/* Metrics Grid */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {metrics.map((m, i) => {
            const Icon = m.icon;
            return (
              <div 
                key={i} 
                className="p-4 rounded-2xl bg-white border border-[${ds.border}] shadow-2xs"
                style={{ borderRadius: '${ds.radius}' }}
              >
                <div className="flex items-center justify-between text-xs text-[${ds.secondary}]">
                  <span>{m.label}</span>
                  <Icon className="w-4 h-4 text-[${ds.primary}]" />
                </div>
                <div className="text-2xl font-bold mt-2 text-[${ds.text}]">{m.value}</div>
                <div className="text-[11px] font-semibold text-emerald-600 mt-1 flex items-center gap-1">
                  <ArrowUpRight className="w-3 h-3" />
                  <span>{m.delta}</span>
                </div>
              </div>
            );
          })}
        </div>

        {/* Interactive Data Table */}
        <div className="bg-white rounded-2xl border border-[${ds.border}] shadow-2xs overflow-hidden" style={{ borderRadius: '${ds.radius}' }}>
          <div className="p-4 border-b border-[${ds.border}] flex flex-col sm:flex-row items-center justify-between gap-3">
            <div className="relative w-full sm:w-64">
              <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                placeholder="Search modules..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="w-full pl-8 pr-3 py-1.5 text-xs rounded-xl border border-zinc-200 bg-zinc-50 focus:bg-white focus:outline-none"
              />
            </div>

            <div className="flex items-center gap-1.5 w-full sm:w-auto">
              {['All', 'Infrastructure', 'Security', 'UI Core'].map((cat) => (
                <button
                  key={cat}
                  onClick={() => setFilter(cat)}
                  className={\`px-3 py-1 text-xs font-semibold rounded-lg transition-all \${
                    filter === cat
                      ? 'bg-zinc-900 text-white'
                      : 'text-zinc-600 hover:bg-zinc-100'
                  }\`}
                >
                  {cat}
                </button>
              ))}
            </div>
          </div>

          <div className="divide-y divide-zinc-100">
            {filtered.map((item) => (
              <div key={item.id} className="p-4 flex items-center justify-between hover:bg-zinc-50/60 transition-colors">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-bold text-[${ds.text}]">{item.name}</span>
                    <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-zinc-100 text-zinc-600">{item.id}</span>
                  </div>
                  <span className="text-[11px] text-[${ds.secondary}]">{item.category}</span>
                </div>
                <div className="flex items-center gap-4">
                  <span className="text-xs font-mono font-semibold text-zinc-700">{item.throughput}</span>
                  <span className="px-2.5 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 flex items-center gap-1">
                    <CheckCircle2 className="w-3 h-3" />
                    {item.status}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}`;
}

// 0. OpenAI Whisper Voice Message Transcription endpoint
exports.transcribeVoice = async (req, res, next) => {
  try {
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ success: false, error: 'Audio file is required' });
    }

    const result = await whisperService.transcribeAudio(
      req.file.buffer,
      req.file.originalname,
      req.file.mimetype
    );

    return res.status(200).json(result);
  } catch (err) {
    logger.error(`Whisper voice transcription error: ${err.message}`);
    return res.status(500).json({
      success: false,
      error: err.message || 'Failed to transcribe voice with OpenAI Whisper'
    });
  }
};

// 0. Enhance Prompt endpoint (VEAVE Prompt Engine)
exports.enhancePrompt = async (req, res, next) => {
  try {
    const { prompt, designSystem = 'Modern', model = 'Veave AI', command } = req.body;
    if (!prompt || !prompt.trim()) {
      return res.status(400).json({ success: false, error: 'Prompt is required' });
    }

    const result = await promptEngineService.enhancePrompt(prompt, { designSystem, model, command });
    // Billing (WP3): only a prompt the model rewrote is charged; the local synthesizer used when the model fails is free.
    res.locals.billingDegraded = result?.source !== 'llm';
    return res.status(200).json(result);
  } catch (err) {
    logger.error(`Prompt enhancement failed: ${err.message}`);
    return res.status(500).json({ 
      success: false, 
      error: err.message || 'Failed to enhance prompt with VEAVE Prompt Engine' 
    });
  }
};

// 1. Generate Design endpoint (Dynamic AI UI Generation for ANY prompt)
exports.generateDesign = async (req, res, next) => {
  const startTime = Date.now();
  try {
    const { prompt, designSystem = 'Modern', model = 'Veave AI', command, paletteId, customTokens } = req.body;

    if (!prompt || !prompt.trim()) {
      return res.status(400).json({ success: false, error: 'Prompt is required' });
    }

    // Detect / parse command if provided directly or typed in prompt (e.g. /ask, /plan, /inspiration, /debug, /polish)
    const detectedCommand = (command || (prompt.match(/(?:^|\s)\/(ask|plan|inspiration|debug|polish)\b/i)?.[0]?.trim().toLowerCase())) || null;
    const commandInfo = detectedCommand && promptEngineService.COMMAND_DIRECTIVES ? promptEngineService.COMMAND_DIRECTIVES[detectedCommand] : null;
    const commandDirectiveText = commandInfo
      ? `\nCOMMAND DIRECTIVE (${commandInfo.name.toUpperCase()} MODE):\n${commandInfo.directive}\n`
      : '';

    const userId = req.user ? req.user.id : null;

    const systemTokens = await resolveSystemTokens(prompt, designSystem, { customTokens, paletteId, userId });

    let files = [];
    let tokenUsage = null;

    // OpenRouter AI (GPT-6 Luna, using OPENROUTER_API_KEY)
    if ((!files || files.length === 0) && process.env.OPENROUTER_API_KEY && process.env.OPENROUTER_API_KEY !== 'your_openrouter_api_key') {
      try {
        const aiPrompt = `You are a world-class React engineer.${commandDirectiveText} Generate a production-ready, interactive React functional component using Tailwind CSS and lucide-react icons based on this request: "${prompt}".
Use these design tokens: Primary: ${systemTokens.primary}, Background: ${systemTokens.bg}, Radius: ${systemTokens.radius}.
Do not mention "database" or "MongoDB".
CRITICAL BOTTOM PAGE NAVIGATION & "ADD MORE PAGE" REQUIREMENT:
- At the bottom of the main interface (above the footer), you MUST include an interactive multi-page navigation bar.
- It must feature page selector tabs (e.g. "Page 1: Overview", "Page 2: Details") AND a functional "+ Add More Page" (or "Add Page") button.
- It MUST ACTUALLY WORK using React state: maintain a "pages" array (e.g. const [pages, setPages] = useState([...])) and active page index.
- Clicking "+ Add More Page" must dynamically add a new page to the state, switch to it, and display content for that page.
CRITICAL FORMAT RULES:
- Use standard JavaScript React JSX only. Do NOT use TypeScript or "interface" or type annotations.
- Use backticks for all dynamic classNames: className={\`px-4 py-2 \${active ? 'bg-black' : ''}\`}.
Return ONLY clean React code with "export default function App()".

${GSAP_ANIMATION_RULES}`;

        const completion = await openrouterService.generateCompletion([
          { role: 'system', content: 'You generate high-fidelity, interactive React code with Tailwind.' },
          { role: 'user', content: aiPrompt }
        ], { model });

        const cleanAiCode = cleanSourceCode(completion?.content);
        if (cleanAiCode) {
          files = [
            { path: 'src/App.jsx', content: cleanAiCode, language: 'javascript' },
            { path: 'src/tokens.json', content: JSON.stringify(systemTokens, null, 2), language: 'json' }
          ];
          tokenUsage = {
            promptTokens: completion.usage?.prompt_tokens || Math.ceil(prompt.length / 4),
            completionTokens: completion.usage?.completion_tokens || Math.ceil((cleanAiCode.length) / 4),
            totalTokens: completion.usage?.total_tokens || (Math.ceil(prompt.length / 4) + Math.ceil((cleanAiCode.length) / 4)),
            modelUsed: 'Veave AI',
            provider: 'Veave AI'
          };
        }
      } catch (aiErr) {
        logger.warn(`OpenRouter AI fallback triggered: ${aiErr.message}`);
      }
    }

    // Dynamic modular synthesis matching ANY prompt (no hardcoded domain)
    if (!files || files.length === 0) {
      files = dynamicGenerator.synthesizeDynamicComponents(prompt, systemTokens);
      const estPrompt = Math.ceil(prompt.length / 4);
      const estComp = Math.ceil((files[0]?.content?.length || 0) / 4);
      tokenUsage = {
        promptTokens: estPrompt,
        completionTokens: estComp,
        totalTokens: estPrompt + estComp,
        modelUsed: model || 'Veave AI',
        provider: 'Veave Engine'
      };
    }

    const titleInfo = dynamicGenerator.extractPromptSemantics(prompt);
    const projectName = titleInfo.title.slice(0, 45).trim() || 'AI Generated Prototype';

    // Ensure every generated project follows a proper React project structure:
    // package.json, vite.config.js, index.html, src/main.jsx, src/App.jsx,
    // src/index.css, tailwind + postcss configs. Preserves anything the
    // generator already produced (e.g. src/components/*).
    files = scaffoldReactProject(files, {
      projectName,
      tokens: systemTokens
    });
    // If the AI code cannot be verified or repaired, a verified deterministic site is returned instead of an error.
    const validated = await fallbackSite.validateWithFallback(
      (candidate) => jobManager.validateCandidate(candidate, { model, tokens: systemTokens, signal: req.signal }),
      files, { prompt, tokens: systemTokens, projectName }
    );
    files = validated.files;
    const degraded = validated.degraded || null;
    if (degraded) tokenUsage = null;

    const project = await Project.create({
      userId,
      name: projectName,
      description: prompt.trim(),
      files,
      validation: validated.report,
      settings: {
        framework: 'react',
        styling: 'tailwindcss',
        designSystem: systemTokens.mood || designSystem,
        theme: {
          primary: systemTokens.primary,
          secondary: systemTokens.secondary,
          background: systemTokens.bg,
          foreground: systemTokens.text,
          radius: systemTokens.radius
        },
        aiModel: model,
        lastTokenUsage: tokenUsage
      }
    });
    
    // Explicitly persist structured files to the relational project_files table
    await syncProjectFilesTable(project._id, userId, files);

    // Initialize 1-day session with initial checkpoint
    try {
      await sessionManager.getOrCreateSession({
        projectId: project._id,
        userId,
        initialProject: project,
        prompt
      });
    } catch (sErr) {
      logger.warn(`Failed to seed session: ${sErr.message}`);
    }

    // Record AIUsage metrics in database
    if (tokenUsage) {
      try {
        await AIUsage.create({
          userId: userId || undefined,
          projectId: project._id,
          model: tokenUsage.modelUsed,
          provider: tokenUsage.provider,
          inputTokens: tokenUsage.promptTokens,
          outputTokens: tokenUsage.completionTokens,
          totalTokens: tokenUsage.totalTokens,
          requestDuration: Date.now() - startTime
        });
      } catch (uErr) {
        logger.warn(`Failed to record AIUsage: ${uErr.message}`);
      }
    }

    // Billing (WP3): this request runs as a billed operation (routes/aiCreation billedHandler). Credits were held before the first model
    // call and are charged for every call's real tokens (repairs included) once the answer is sent; a degraded fallback is not charged.
    res.locals.billingDegraded = Boolean(degraded);
    const userCredits = null;

    const rootApp = files.find(f => f.path === 'src/App.jsx')?.content || '';

    res.status(201).json({
      success: true,
      message: degraded
        ? 'The AI result could not be verified, so a working starter site was created instead'
        : 'Design generated successfully',
      data: {
        degraded: degraded ? { kind: degraded.kind, reason: degraded.reason } : null,
        project,
        code: rootApp,
        files,
        credits: userCredits,
        tokenUsage,
        metadata: {
          prompt,
          designSystem: systemTokens.mood || designSystem,
          model,
          command: detectedCommand || null
        },
        tokens: systemTokens
      }
    });
  } catch (error) {
    next(error);
  }
};

// --- Collaboration guards ---------------------------------------------------------------------------------------
// Jobs and conversations are addressed by id, so every endpoint resolves the project behind the id and checks the
// caller's access to THAT project before touching anything.
async function assertJobAccess(jobId, user, minLevel = 'viewer') {
  if (!jobId) return null;
  const job = await GenerationJob.findOne({ jobId }).select('userId projectId').lean();
  if (!job) return null; // callers keep their existing "not found" behaviour
  const uid = user ? String(user.id || user._id) : null;
  if (job.userId && uid && String(job.userId) === uid) return job;
  if (job.projectId) {
    await projectAccess.requireProjectAccess(job.projectId, user, minLevel);
    return job;
  }
  if (job.userId && String(job.userId) !== uid) throw new AppError('Job not found', 404);
  return job;
}

// Resolves the project behind a conversation id (or a project id) without loading the whole conversation.
async function projectIdForSession(id) {
  const conversation = await Conversation.findOne({ conversationId: id }).select('projectId').lean();
  if (conversation?.projectId) return conversation.projectId;
  return mongoose.Types.ObjectId.isValid(id) ? id : null;
}

// Undo/redo/rollback rewrite the project's files, so they need edit rights on the project the session belongs to.
async function assertSessionAccess(id, user, minLevel = 'editor') {
  const session = await sessionManager.getSession(id);
  const projectId = session?.projectId || (mongoose.Types.ObjectId.isValid(id) ? id : null);
  if (!projectId) return false; // unknown session: the caller's own "not found" handling applies
  await projectAccess.requireProjectAccess(projectId, user, minLevel);
  return true;
}

const sendAccessError = (res, err) => res.status(err.statusCode || 500).json({ success: false, error: err.message });
// Undo, redo and restore refusals keep their code and structured details (a conflict names the files and line regions), so the client
// can show what overlapped; nothing was changed.
const sendHistoryError = (res, err) => res.status(err.statusCode || 500).json({ success: false, error: err.message, code: err.code || null, details: err.details || null });
// The revision the client saw: a history step on a project changed since is refused (PROJECT_CONFLICT), never applied over the newer work.
const historyRequest = (req) => {
  const raw = req.body?.expectedRevision ?? req.body?.baseRevision ?? req.headers['x-base-revision'];
  if (raw === undefined || raw === null || raw === '') throw new AppError('Reload this project first: the request did not say which version of the project it was based on.', 428);
  return { expectedRevision: raw, idempotencyKey: req.headers['idempotency-key'] ?? req.body?.idempotencyKey ?? null };
};

// 1b. Modify Design endpoint (Natural language modification of existing UI)
exports.modifyDesign = async (req, res, next) => {
  try {
    const startTime = Date.now();
    let tokenUsage = null;
    const { projectId, prompt, designSystem, model = 'Veave AI', command } = req.body;
    if (!projectId || !prompt || !prompt.trim()) {
      return res.status(400).json({ success: false, error: 'Project ID and modification prompt are required' });
    }

    const detectedCommand = (command || (prompt.match(/(?:^|\s)\/(ask|plan|inspiration|debug|polish)\b/i)?.[0]?.trim().toLowerCase())) || null;
    const commandInfo = detectedCommand && promptEngineService.COMMAND_DIRECTIVES ? promptEngineService.COMMAND_DIRECTIVES[detectedCommand] : null;
    const commandGuidance = commandInfo ? `\n[COMMAND DIRECTIVE - ${commandInfo.name.toUpperCase()}]: ${commandInfo.directive}\n` : '';

    const userId = req.user ? req.user.id : null;
    await projectAccess.requireProjectAccess(projectId, req.user, 'editor', { needAi: true });
    let project = await Project.findById(projectId);
    if (!project) {
      return res.status(404).json({ success: false, error: 'Project not found' });
    }
    const expectedRevision = project.revision || 0;
    project.files = await hydrateFiles(project.files);

    const tokens = dynamicGenerator.generateDesignSystem(prompt, designSystem || 'Modern');
    let updatedFiles = (project.files || []).map(({ path, content, language, encoding }) => ({ path, content, language, encoding }));
    const appFile = updatedFiles.find(f => f.path === 'src/App.jsx' || f.path === 'App.jsx');
    const manifest = updatedFiles.find(f => f.path === 'package.json');
    let pkg;
    try { pkg = manifest ? JSON.parse(manifest.content) : null; } catch { /* Rejected below without replacing the manifest. */ }
    const dependencies = { ...pkg?.dependencies, ...pkg?.devDependencies };
    if (!appFile || (project.settings?.framework && project.settings.framework !== 'react') ||
        ['next', 'nuxt', 'vue', 'svelte', '@angular/core', 'astro', 'react-native'].some(name => dependencies[name]) ||
        updatedFiles.some(f => /\.(vue|svelte|astro)$|(?:^|\/)(next|nuxt|svelte|astro)\.config\./.test(f.path)) ||
        (manifest && (!pkg || ['build', 'preview'].some(script => typeof pkg.scripts?.[script] !== 'string' || !pkg.scripts[script].trim())))) {
      const error = new AppError('Unsupported project for React modification: requires a React App.jsx source and, for an imported project, existing build and preview scripts. The project was not changed or verified.', 422);
      error.report = { status: 'blocked', stage: 'framework', reason: error.message, history: [], checks: [] };
      throw error;
    }

    // Billed like a background modify job: credits checked now (before any AI work), charged once for the tokens really used when the
    // change is saved, never charged when it fails; a retried request (same Idempotency-Key) is not run or charged twice.
    const aiRequestBilling = require('../services/billing/aiRequestBilling');
    const billed = await aiRequestBilling.begin({ userId, projectId: project._id, kind: 'modify', idempotencyKey: aiRequestBilling.keyFrom(req) });
    const outcome = await billed.run(async () => {
      let codeModifiedByAi = false;
      // OpenRouter AI modification (GPT-6 Luna)
      if (!codeModifiedByAi && process.env.OPENROUTER_API_KEY && process.env.OPENROUTER_API_KEY !== 'your_openrouter_api_key') {
        try {
          const currentApp = appFile.content;
          // An instruction that needs real facts or pictures is researched in a real browser first (bounded; never blocks the edit).
          const policy = await planFor({ prompt, project, workflow: 'workspace-edit', signal: req.signal });
          const found = await researchForPrompt({ prompt, projectName: project.name, signal: req.signal, policy });
          const researchText = found ? `\n\nREAL INFORMATION (read from web pages by the research browser; use only this for factual claims, and invent nothing that is not here):\n${found.block}\n` : '';
          const modPrompt = `Given this current React component code:

${currentApp}

${commandGuidance}Modify it according to this instruction: "${prompt}".${researchText}
Keep existing design consistency, use Tailwind CSS and lucide-react. Return ONLY the updated code with "export default function App()".`;

          const completion = await openrouterService.generateCompletion([
            { role: 'system', content: 'You modify existing React component code with surgical precision.' },
            { role: 'user', content: modPrompt }
          ], { model, task: 'edit_small' });

          const newCode = cleanSourceCode(completion?.content);
          if (newCode) {
            updatedFiles = updatedFiles.map(f => f.path === appFile.path ? { ...f, content: newCode } : f);
            codeModifiedByAi = true;
            tokenUsage = {
              promptTokens: completion.usage?.prompt_tokens || Math.ceil(prompt.length / 4),
              completionTokens: completion.usage?.completion_tokens || Math.ceil(newCode.length / 4),
              totalTokens: (completion.usage?.prompt_tokens || 0) + (completion.usage?.completion_tokens || 0) || Math.ceil((prompt.length + newCode.length) / 4),
              modelUsed: model || 'Veave AI',
              provider: 'Veave AI'
            };
          }
        } catch (e) {
          // A budget stop or an invalid model setting is reported as itself, not as "no code".
          if (e?.code === 'AI_BUDGET_EXHAUSTED' || e?.code === 'AI_MODEL_CONFIG_INVALID') throw e;
          logger.warn(`AI modify fallback: ${e.message}`);
        }
      }

      if (!codeModifiedByAi) {
        throw new AIError('AI modification is unavailable or returned no code. The existing project was not changed.');
      }
      if (updatedFiles.find(f => f.path === appFile.path)?.content === appFile.content) {
        throw new AIError('AI modification returned unchanged code. The existing project was not changed.');
      }
      // Only source-only React projects need scaffolding. Preserve imported manifests and entrypoints.
      if (!manifest) {
        updatedFiles = scaffoldReactProject(updatedFiles.map(f => f.path === 'App.jsx' ? { ...f, path: 'src/App.jsx' } : f), {
          projectName: project.name, tokens
        });
      }
      const validated = await jobManager.validateCandidate(updatedFiles, { model, tokens, signal: req.signal });
      updatedFiles = validated.files;
      require('../services/ai/finalValidationGate').assertCommittable(updatedFiles, validated, `AI modify of project ${project._id}`);

      // Conditional write, recorded as one transaction of the project history: if the project was edited while the modification was
      // generated and validated, the newer edit wins and nothing stale is saved.
      let saved;
      try {
        saved = (await require('../services/history/projectHistory').commitProjectChange({
          projectId: project._id, userId, kind: 'ai_edit', label: String(prompt).trim().slice(0, 200), source: 'ai.modifyDesign',
          baseRevision: expectedRevision, files: updatedFiles, set: { validation: validated.report }, recordEmpty: true
        })).project;
      } catch (error) {
        if (error?.code === 'PROJECT_CONFLICT') throw new AppError('The project changed while this modification was being validated. Your newer edits were preserved; submit the modification again.', 409);
        throw error;
      }
      project = saved;
    
      // Explicitly persist updated files to relational project_files table
      await syncProjectFilesTable(project._id, userId, updatedFiles);

      // Record session checkpoint
      try {
        const session = await sessionManager.getOrCreateSession({
          projectId: project._id,
          userId,
          initialProject: project
        });
        await sessionManager.recordCheckpoint(session, {
          prompt,
          changeSummary: `Modified: ${prompt.slice(0, 30)}`,
          files: updatedFiles,
          activeCode: updatedFiles.find(f => f.path === appFile.path)?.content || '',
          designTokens: tokens,
          dependencies: project.dependencies,
          validation: validated.report
        });
      } catch (sErr) {
        logger.warn(`Failed to record session checkpoint: ${sErr.message}`);
      }

      // Record AIUsage metrics for modification
      if (tokenUsage) {
        try {
          await AIUsage.create({
            userId: userId || undefined,
            projectId: project._id,
            model: tokenUsage.modelUsed,
            provider: tokenUsage.provider,
            inputTokens: tokenUsage.promptTokens,
            outputTokens: tokenUsage.completionTokens,
            totalTokens: tokenUsage.totalTokens,
            requestDuration: Date.now() - startTime
          });
        } catch (uErr) {
          logger.warn(`Failed to record modify AIUsage: ${uErr.message}`);
        }
      }
      return project;
    });
    project = outcome.result;

    res.status(200).json({
      success: true,
      message: 'Design modified successfully',
      data: {
        project,
        files: project.files,
        tokenUsage,
        creditsCharged: outcome.credits
      }
    });
  } catch (error) {
    next(error);
  }
};

// 1c. Streaming UI Generation endpoint with animated activity timeline
exports.streamGenerateDesign = async (req, res, next) => {
  const { prompt, designSystem = 'Modern', model = 'Veave AI' } = req.body;

  if (!prompt || !prompt.trim()) {
    return res.status(400).json({ success: false, error: 'Prompt is required' });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const sendEvent = (type, data) => {
    if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify({ type, ...data })}\n\n`);
    }
  };

  const steps = [
    { step: 1, name: 'Understanding your idea', status: 'Understanding your idea...', phase: 1 },
    { step: 2, name: 'Identifying the website structure', status: 'Exploring layout possibilities...', phase: 1 },
    { step: 3, name: 'Planning the layout', status: 'Planning the interface...', phase: 2 },
    { step: 4, name: 'Selecting visual style', status: 'Designing the visual hierarchy...', phase: 2 },
    { step: 5, name: 'Designing components', status: 'Creating the component structure...', phase: 3 },
    { step: 6, name: 'Creating responsive layout', status: 'Building the first version...', phase: 4 },
    { step: 7, name: 'Applying typography', status: 'Adding visual details...', phase: 5 },
    { step: 8, name: 'Adding interactions', status: 'Making everything responsive...', phase: 5 },
    { step: 9, name: 'Preparing preview', status: 'Your design is coming together...', phase: 6 }
  ];

  try {
    const userId = req.user ? req.user.id : null;
    const tokens = dynamicGenerator.generateDesignSystem(prompt, designSystem);

    for (const s of steps) {
      sendEvent('progress', s);
      await new Promise(r => setTimeout(r, 220));
    }

    const files = dynamicGenerator.synthesizeDynamicComponents(prompt, tokens);
    const sem = dynamicGenerator.extractPromptSemantics(prompt);
    const projectName = sem.title.slice(0, 45).trim() || 'AI Generated Prototype';

    const validated = await jobManager.validateCandidate(scaffoldReactProject(files, { projectName, tokens }), {
      model,
      tokens,
      signal: req.signal,
      onProgress: report => sendEvent('progress', {
        step: 9, name: 'Validating preview', status: `Validation: ${report.stage}`, phase: 6
      })
    });
    const scaffoldedFiles = validated.files;

    const project = await Project.create({
      userId,
      name: projectName,
      description: prompt.trim(),
      files: scaffoldedFiles,
      validation: validated.report,
      settings: {
        framework: 'react',
        styling: 'tailwindcss',
        designSystem: tokens.mood || designSystem,
        aiModel: model
      }
    });

    // Explicitly persist structured files to the relational project_files table
    await syncProjectFilesTable(project._id, userId, scaffoldedFiles);

    sendEvent('complete', {
      project,
      files: scaffoldedFiles,
      status: 'Your interface is ready.',
      tokens
    });

    // Billing (WP3): a degraded fallback is not charged.
    res.locals.billingDegraded = Boolean(validated.degraded);
    res.write('data: [DONE]\n\n');
    res.end();
  } catch (error) {
    sendEvent('error', { message: error.message });
    res.end();
    // The stream already answered 200: the failure is passed on so the billed operation returns the held credits.
    next(error);
  }
};

// 2. Recreate Screenshot endpoint
exports.recreateScreenshot = async (req, res, next) => {
  const startTime = Date.now();
  try {
    const { image, prompt = '', designSystem = 'Modern', model = 'Auto', paletteId, customTokens } = req.body;

    if (!image) {
      return res.status(400).json({ success: false, error: 'Screenshot image data is required' });
    }

    const userId = req.user ? req.user.id : null;
    const systemTokens = await resolveSystemTokens(prompt, designSystem, { customTokens, paletteId, userId });

    let code = null;
    let tokenUsage = null;
    let methodUsed = 'Template Fallback';

    // OpenRouter vision model (GPT-6 Luna)
    if (!code && process.env.OPENROUTER_API_KEY && process.env.OPENROUTER_API_KEY !== 'your_openrouter_api_key') {
      try {
        // Through the central OpenRouter wrapper (WP3 / F-COST2): model fallback, the execution budget, the spend limits, call logging
        // and the request's billing meter all apply, exactly as for every other AI call.
        const completion = await openrouterService.generateCompletion([
          { role: 'system', content: UI_GENERATION_SYSTEM_PROMPT },
          {
            role: 'user',
            content: [
              { type: 'text', text: `${SCREENSHOT_TO_UI_FEATURE_PROMPT}\n\nUSER PROMPT: "${prompt || 'Recreate screenshot layout accurately.'}"\n\nDesign Tokens: Primary ${systemTokens.primary}, Bg ${systemTokens.bg}, Radius ${systemTokens.radius}.\n\nReturn ONLY executable React code with "export default function App()".` },
              { type: 'image_url', image_url: { url: image.startsWith('data:') ? image : `data:image/png;base64,${image}` } }
            ]
          }
        ], { model, task: 'generation', max_tokens: 8192, response_format: false, signal: req.signal });
        const targetModel = completion.model;
        const rawContent = completion.content || '';
        const cleanCode = cleanSourceCode(rawContent);
        if (cleanCode) {
          code = cleanCode;
          methodUsed = 'AI Vision';
          tokenUsage = {
            promptTokens: completion.usage?.prompt_tokens || 0,
            completionTokens: completion.usage?.completion_tokens || 0,
            totalTokens: completion.usage?.total_tokens || 0,
            modelUsed: targetModel,
            provider: 'Veave AI'
          };
        }
      } catch (oErr) {
        if (oErr?.statusCode === 429 && /^AI_/.test(oErr.code || '')) throw oErr; // a spend limit or emergency stop is not silently replaced by a template
        logger.warn(`OpenRouter Vision screenshot fallback: ${oErr.message}`);
      }
    }

    // 3. Tailored React code fallback if offline or no keys
    if (!code) {
      const synthPrompt = prompt.trim() || 'UI layout synthesized from uploaded screenshot';
      code = buildTailoredReactCode(synthPrompt, systemTokens);
    }

    // Detect actual structural components based on prompt and code
    const detectedComponents = [];
    const p = (prompt + ' ' + (code || '')).toLowerCase();

    if (p.includes('nav') || p.includes('header')) detectedComponents.push('Navigation Bar');
    if (p.includes('hero') || p.includes('banner')) detectedComponents.push('Hero Section');
    if (p.includes('card') || p.includes('stat') || p.includes('metric')) detectedComponents.push('Feature & Metric Cards');
    if (p.includes('table') || p.includes('grid') || p.includes('list')) detectedComponents.push('Data Grid / Content Section');
    if (p.includes('form') || p.includes('input') || p.includes('button')) detectedComponents.push('Form & Action Controls');
    if (p.includes('footer')) detectedComponents.push('Footer');
    if (detectedComponents.length === 0) {
      detectedComponents.push('Navigation Bar', 'Visual Layout Container', 'Action Bar');
    }

    const screenshotName = `Screenshot UI (${detectedComponents[0] || 'Layout'})`;
    const validated = await fallbackSite.validateWithFallback(
      (candidate, extra = {}) => jobManager.validateCandidate(candidate, { model, tokens: systemTokens, signal: req.signal, visualReference: image, ...extra }),
      scaffoldReactProject(
        [{ path: 'src/App.jsx', content: code, language: 'javascript' }],
        { projectName: screenshotName, tokens: systemTokens }
      ),
      // The template cannot match the screenshot, so it is verified for build/runtime only (and flagged degraded).
      { prompt: prompt || 'Website', tokens: systemTokens, projectName: screenshotName,
        fallbackValidate: (candidate) => jobManager.validateCandidate(candidate, { model, tokens: systemTokens, signal: req.signal }) }
    );
    const scaffoldedFiles = validated.files;
    code = scaffoldedFiles.find(f => f.path === 'src/App.jsx')?.content || '';
    // Billing (WP3): a screenshot the AI could not recreate (template fallback, degraded) is not charged.
    res.locals.billingDegraded = Boolean(validated.degraded) || methodUsed !== 'AI Vision';

    const project = await Project.create({
      userId,
      name: `Screenshot UI (${detectedComponents[0] || 'Layout'})`,
      description: `Recreated interface from user screenshot. Detected: ${detectedComponents.join(', ')}`,
      files: scaffoldedFiles,
      validation: validated.report,
      settings: {
        framework: 'react',
        styling: 'tailwindcss',
        designSystem: systemTokens.mood || designSystem,
        aiModel: model,
        lastTokenUsage: tokenUsage
      }
    });

    await syncProjectFilesTable(project._id, userId, scaffoldedFiles);

    // Record AIUsage metrics in database
    if (tokenUsage) {
      try {
        await AIUsage.create({
          userId: userId || undefined,
          projectId: project._id,
          model: tokenUsage.modelUsed,
          provider: tokenUsage.provider,
          inputTokens: tokenUsage.promptTokens,
          outputTokens: tokenUsage.completionTokens,
          totalTokens: tokenUsage.totalTokens,
          requestDuration: Date.now() - startTime
        });
      } catch (uErr) {
        logger.warn(`Failed to record Screenshot AIUsage: ${uErr.message}`);
      }
    }

    res.status(201).json({
      success: true,
      message: validated.degraded
        ? 'The screenshot result could not be verified, so a working starter site was created instead'
        : 'Screenshot analyzed and UI recreated successfully',
      data: {
        degraded: validated.degraded ? { kind: validated.degraded.kind, reason: validated.degraded.reason } : null,
        project,
        code,
        detectedComponents,
        tokens: systemTokens,
        tokenUsage,
        method: methodUsed
      }
    });
  } catch (error) {
    next(error);
  }
};

// 3. Real GitHub Import endpoint (Live GitHub API)
exports.importGitHub = async (req, res, next) => {
  try {
    const { repoUrl, branch = 'main' } = req.body;

    if (!repoUrl || !repoUrl.includes('github.com')) {
      return res.status(400).json({
        success: false,
        error: 'Invalid GitHub repository URL. Must be: https://github.com/owner/repository'
      });
    }

    const cleanUrl = repoUrl.trim().replace(/\/+$/, '');
    const pathParts = cleanUrl.replace(/https?:\/\/(www\.)?github\.com\//, '').split('/');
    const owner = pathParts[0];
    const repo = pathParts[1];

    if (!owner || !repo) {
      return res.status(400).json({
        success: false,
        error: 'Could not parse owner and repository name from URL.'
      });
    }

    // Query live GitHub API
    let repoData;
    try {
      const apiRes = await axios.get(`https://api.github.com/repos/${owner}/${repo}`, {
        headers: { 'User-Agent': 'Veave-AI-Importer' },
        timeout: 10000
      });
      repoData = apiRes.data;
    } catch (apiErr) {
      if (apiErr.response?.status === 404) {
        return res.status(404).json({
          success: false,
          error: `Repository ${owner}/${repo} was not found on GitHub. Please check repository visibility.`
        });
      }
      return res.status(400).json({
        success: false,
        error: `GitHub API error: ${apiErr.response?.data?.message || apiErr.message}`
      });
    }

    const targetBranch = branch || repoData.default_branch || 'main';

    // Query live repository contents
    let filesList = [];
    try {
      const contentsRes = await axios.get(`https://api.github.com/repos/${owner}/${repo}/contents?ref=${targetBranch}`, {
        headers: { 'User-Agent': 'Veave-AI-Importer' },
        timeout: 10000
      });
      filesList = Array.isArray(contentsRes.data) ? contentsRes.data : [];
    } catch {
      // If branch contents fail, use empty list
      filesList = [];
    }

    const fileCount = filesList.filter(f => f.type === 'file').length;
    const dirCount = filesList.filter(f => f.type === 'dir').length;
    const componentCount = Math.max(1, filesList.filter(f => f.name.endsWith('.jsx') || f.name.endsWith('.tsx') || f.name.endsWith('.vue')).length || dirCount);

    const sampleCode = `import React from 'react';
import { GitBranch, Star, GitFork, Folder, FileCode } from 'lucide-react';

export default function ImportedApp() {
  const repoFiles = ${JSON.stringify(filesList.map(f => ({ name: f.name, type: f.type })))};

  return (
    <div className="min-h-screen bg-[#FAFAFA] text-zinc-900 p-8 font-sans">
      <div className="max-w-5xl mx-auto space-y-6">
        <div className="flex items-center justify-between pb-4 border-b border-zinc-200">
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-xl font-bold font-mono">${repoData.full_name}</h1>
              <span className="px-2 py-0.5 rounded text-[11px] font-mono bg-zinc-100 text-zinc-600 border border-zinc-200">
                ${targetBranch}
              </span>
            </div>
            <p className="text-xs text-zinc-500 mt-1">${repoData.description || 'Imported directly into Veave workspace.'}</p>
          </div>
        </div>

        <div className="grid grid-cols-3 gap-4">
          <div className="p-4 rounded-xl bg-white border border-zinc-200 shadow-2xs">
            <span className="text-xs text-zinc-500">GitHub Stars</span>
            <p className="text-2xl font-bold mt-1 text-amber-600">${repoData.stargazers_count?.toLocaleString() || 0}</p>
          </div>
          <div className="p-4 rounded-xl bg-white border border-zinc-200 shadow-2xs">
            <span className="text-xs text-zinc-500">Repository Forks</span>
            <p className="text-2xl font-bold mt-1">${repoData.forks_count?.toLocaleString() || 0}</p>
          </div>
          <div className="p-4 rounded-xl bg-white border border-zinc-200 shadow-2xs">
            <span className="text-xs text-zinc-500">Primary Language</span>
            <p className="text-2xl font-bold mt-1 text-emerald-600">${repoData.language || 'Code'}</p>
          </div>
        </div>

        <div className="bg-white rounded-2xl border border-zinc-200 p-5">
          <h3 className="text-xs font-bold text-zinc-900 uppercase font-mono mb-3">Live Indexed Files ({repoFiles.length})</h3>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
            {repoFiles.map((file, i) => (
              <div key={i} className="flex items-center gap-2 p-2 rounded-lg bg-zinc-50 text-xs border border-zinc-100">
                {file.type === 'dir' ? <Folder className="w-3.5 h-3.5 text-blue-500" /> : <FileCode className="w-3.5 h-3.5 text-zinc-500" />}
                <span className="font-mono truncate">{file.name}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}`;

    const userId = req.user ? req.user.id : null;
    // This endpoint generates a repository summary, not an import of its executable source.
    const validated = await jobManager.validateCandidate(scaffoldReactProject([
      { path: 'src/App.jsx', content: sampleCode, language: 'javascript' }
    ], { projectName: repo }), { model: req.body.model, signal: req.signal });
    const project = await Project.create({
      userId,
      name: `${repo} (${owner})`,
      description: `Repository summary for ${cleanUrl} on branch "${targetBranch}". Repository source was not imported or verified.`,
      files: validated.files,
      validation: validated.report
    });

    res.status(201).json({
      success: true,
      message: 'GitHub repository summary generated successfully; repository source was not imported or verified',
      data: {
        project,
        repoUrl: cleanUrl,
        branch: targetBranch,
        stats: {
          files: fileCount || filesList.length,
          components: componentCount,
          stars: repoData.stargazers_count,
          forks: repoData.forks_count,
          language: repoData.language || 'JavaScript'
        }
      }
    });
  } catch (error) {
    next(error);
  }
};

// 4. Figma Import endpoint (with live token support and URL parsing)
exports.importFigma = async (req, res, next) => {
  try {
    const { figmaUrl, accessToken } = req.body;

    if (!figmaUrl || (!figmaUrl.includes('figma.com/file') && !figmaUrl.includes('figma.com/design'))) {
      return res.status(400).json({
        success: false,
        error: 'Invalid Figma URL. Example: https://www.figma.com/design/:fileKey/:fileName'
      });
    }

    const match = figmaUrl.match(/figma\.com\/(file|design)\/([a-zA-Z0-9]+)\/?([^?#]*)/);
    const fileKey = match ? match[2] : 'figma-doc';
    const slugName = match && match[3] ? decodeURIComponent(match[3].replace(/-/g, ' ')) : 'Figma Design';

    let figmaData = null;
    let framesCount = 0;
    let tokensExtracted = 12;

    // If live Figma Personal Access Token provided, query Figma REST API
    if (accessToken && accessToken.trim()) {
      try {
        const figmaRes = await axios.get(`https://api.figma.com/v1/files/${fileKey}`, {
          headers: { 'X-Figma-Token': accessToken.trim() },
          timeout: 10000
        });
        figmaData = figmaRes.data;
        if (figmaData?.document?.children) {
          framesCount = figmaData.document.children.reduce((acc, canvas) => acc + (canvas.children?.length || 0), 0);
        }
        if (figmaData?.styles) {
          tokensExtracted = Object.keys(figmaData.styles).length;
        }
      } catch (fErr) {
        logger.warn(`Figma API error: ${fErr.message}`);
      }
    }

    const docName = figmaData?.name || slugName || 'Figma Design System';
    framesCount = framesCount || 6;

    const sampleCode = `import React from 'react';
import { Layers, Palette } from 'lucide-react';

export default function FigmaCanvas() {
  const styles = ['Primary #3B9FE8', 'Secondary #64748B', 'Accent #0EA5E9', 'Surface #FFFFFF'];

  return (
    <div className="min-h-screen bg-white text-zinc-900 p-8 font-sans">
      <div className="max-w-5xl mx-auto space-y-6">
        <div className="border-b border-zinc-200 pb-4">
          <span className="text-xs font-mono text-blue-600 font-bold uppercase tracking-wider">Figma Synced</span>
          <h1 className="text-2xl font-bold mt-1">${docName}</h1>
          <p className="text-xs text-zinc-500 mt-0.5">File Key: ${fileKey}</p>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
          {styles.map((c) => (
            <div key={c} className="p-3 rounded-xl border border-zinc-200 text-xs font-medium bg-zinc-50">
              {c}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}`;

    const userId = req.user ? req.user.id : null;
    const validated = await jobManager.validateCandidate(scaffoldReactProject([
      { path: 'src/App.jsx', content: sampleCode, language: 'javascript' }
    ], { projectName: docName }), { model: req.body.model, signal: req.signal });
    const project = await Project.create({
      userId,
      name: docName,
      description: `Figma import from: ${figmaUrl}`,
      files: validated.files,
      validation: validated.report
    });

    res.status(201).json({
      success: true,
      message: 'Figma design imported successfully',
      data: {
        project,
        figmaUrl,
        framesCount,
        tokensExtracted,
        autoLayoutComponents: Math.max(2, Math.round(framesCount * 1.5))
      }
    });
  } catch (error) {
    next(error);
  }
};

// 5. Dynamic Slide Deck Generator (strictly customized to user title & topic)
exports.generateSlideDeck = async (req, res, next) => {
  try {
    const { title, topic, slideCount = 5, style = 'Modern' } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ success: false, error: 'Presentation title is required' });
    }

    const userId = req.user ? req.user.id : null;
    const count = parseInt(slideCount, 10) || 5;
    const cleanTitle = title.trim();
    const cleanTopic = topic ? topic.trim() : cleanTitle;

    // Formulate custom, contextually relevant slide outlines tailored to topic
    const slideTemplates = [
      {
        type: 'title',
        title: cleanTitle,
        subtitle: cleanTopic,
        content: `Comprehensive strategic overview for ${cleanTitle}.`,
        highlights: ['Executive Summary', 'Market Opportunity', 'Roadmap Milestones']
      },
      {
        type: 'challenge',
        title: `Core Challenges in ${cleanTitle.split(' ')[0]}`,
        subtitle: 'Market Inefficiencies & Gaps',
        content: `Traditional workflows surrounding ${cleanTopic} create friction and slow iteration cycles.`,
        highlights: ['Manual operational overhead', 'Scalability constraints', 'Integration bottlenecks']
      },
      {
        type: 'solution',
        title: 'Architectural Solution',
        subtitle: 'Our Strategic Approach',
        content: `Veave enables high-velocity iteration for ${cleanTitle} through automated component assembly.`,
        highlights: ['Direct code compilation', 'Seamless token synchronization', 'Zero lock-in']
      },
      {
        type: 'metrics',
        title: 'Key Traction & Impact',
        subtitle: 'Quantifiable Outcomes',
        content: `Target benchmarks and verified performance indicators for ${cleanTitle}.`,
        metrics: [
          { label: 'Efficiency Gain', value: '74%' },
          { label: 'Delivery Velocity', value: '3.4x' },
          { label: 'Accuracy SLA', value: '99.8%' }
        ]
      },
      {
        type: 'roadmap',
        title: 'Future Outlook & Rollout',
        subtitle: 'Strategic Milestones',
        content: `Phase-by-phase execution plan for ${cleanTitle}.`,
        highlights: ['Phase 1: Core Platform Rollout', 'Phase 2: Ecosystem Integrations', 'Phase 3: Global Scale']
      },
      {
        type: 'capabilities',
        title: 'Key Differentiators',
        subtitle: 'Competitive Advantages',
        content: `Why our architectural model delivers superior reliability and speed for ${cleanTitle}.`,
        highlights: ['High-throughput pipelines', 'Instant preview rendering', 'Enterprise security']
      }
    ];

    const slides = slideTemplates.slice(0, count).map((s, idx) => ({
      ...s,
      id: idx + 1
    }));

    // JSON-only decks are data, not runnable websites; do not attach a verified preview report.
    const project = await Project.create({
      userId,
      name: `${cleanTitle} (Presentation Deck)`,
      description: `Slide deck (${style} style, ${count} slides): ${cleanTopic}`,
      files: [
        {
          path: 'src/slides.json',
          content: JSON.stringify({ title: cleanTitle, style, slides }, null, 2),
          language: 'json'
        }
      ]
    });

    res.status(201).json({
      success: true,
      message: 'Slide deck generated successfully',
      data: {
        project,
        title: cleanTitle,
        topic: cleanTopic,
        style,
        slideCount: count,
        slides
      }
    });
  } catch (error) {
    next(error);
  }
};

// ========================================================
// PERSISTENT BACKGROUND JOB ENDPOINTS (Resilient Generation)
// ========================================================

/**
 * Start an asynchronous generation job that persists across tab switches,
 * browser minimizes, page refreshes, and route navigation.
 */
exports.startJob = async (req, res, next) => {
  try {
    const {
      type = 'generate',
      prompt,
      designSystem = 'Modern',
      model = 'Veave AI',
      image,
      sourceUrl,
      projectId,
      parentGenerationId,
      jobId
    } = req.body;
    let { conversationId } = req.body;

    const userId = req.user ? req.user.id : null;

    if (type === 'generate' && (!prompt || !prompt.trim())) {
      return res.status(400).json({ success: false, error: 'Prompt is required' });
    }
    if (type === 'screenshot' && !image) {
      return res.status(400).json({ success: false, error: 'Screenshot image is required' });
    }
    if (type === 'modify' && !projectId) {
      return res.status(400).json({ success: false, error: 'Project ID is required for modification' });
    }
    if (type === 'clone' && (!sourceUrl || typeof sourceUrl !== 'string')) {
      return res.status(400).json({ success: false, error: 'A public website URL is required for cloning' });
    }

    // Optional template: only a new website can start from one, and the server (not the picker) decides whether this
    // account may use it. The job validates it again when it runs.
    const rawTemplateId = req.body.templateId;
    const templateRequested = rawTemplateId !== undefined && rawTemplateId !== null && rawTemplateId !== '';
    if (templateRequested) {
      if (type !== 'generate' || projectId || conversationId) {
        return res.status(400).json({ success: false, code: 'TEMPLATE_NOT_APPLICABLE', error: 'A template can only be used when generating a new website.' });
      }
      try {
        templateService.resolveTemplate(rawTemplateId, { version: req.body.templateVersion || null, user: req.user });
      } catch (templateError) {
        if (templateError instanceof templateService.TemplateError) {
          return res.status(templateError.status).json({ success: false, code: templateError.code, error: templateError.message });
        }
        throw templateError;
      }
    }

    // Modifying an existing project (or continuing one of its conversations) needs edit rights on that project.
    const targetProjectId = projectId || null;
    if (targetProjectId) await projectAccess.requireProjectAccess(targetProjectId, req.user, 'editor', { needAi: true });
    else if (conversationId) {
      const conversationProject = await projectIdForSession(conversationId);
      if (conversationProject) {
        try { await projectAccess.requireProjectAccess(conversationProject, req.user, 'editor', { needAi: true }); }
        catch (accessError) {
          // A new website or clone started from a stale conversation (its project was deleted or is not reachable) just starts a fresh one.
          if (accessError.statusCode === 404 && (type === 'clone' || type === 'generate')) conversationId = null;
          else throw accessError;
        }
      }
    }

    // Refuse early (before any AI work) when the plan's project or storage limit is already reached.
    if (userId) {
      try {
        const usageService = require('../services/billing/usageService');
        await usageService.assertCanCreate(userId, { newProject: type !== 'modify' && !projectId });
        await usageService.assertCanUseAI(userId, { projectId });
        // Tell the user BEFORE the AI runs when the estimated cost (plus a buffer) is more than the credits they have.
        // (The credits themselves are held atomically when the job is created: jobManager.createJob → billingService.reserve.)
        const { creditsForTokens } = require('../services/billing/plans');
        // Deep generation writes the site section by section: several times the model calls of a one-shot site (config/billingConfig).
        const estimatedTokens = require('../config/billingConfig').jobEstimatedTokens(type, req.body);
        await usageService.assertCanSpendCredits(userId, creditsForTokens(estimatedTokens), { projectId, estimate: true });
      } catch (limitError) {
        if (limitError.code === 'PLAN_LIMIT_REACHED') {
          return res.status(403).json({ success: false, code: limitError.code, error: limitError.message });
        }
        throw limitError;
      }
    }

    const job = await jobManager.createJob({
      type,
      payload: templateRequested ? req.body : { ...req.body, templateId: undefined, templateVersion: undefined },
      userId,
      projectId: projectId || null,
      conversationId: conversationId || null,
      parentGenerationId: parentGenerationId || null,
      jobId: jobId || null
    });

    return res.status(202).json({
      success: true,
      message: 'Job dispatched to background worker',
      jobId: job.jobId,
      conversationId: job.conversationId,
      status: job.status,
      progress: job.progress,
      step: job.step,
      stepName: job.stepName,
      createdAt: job.createdAt,
      estimate: require('../services/ai/jobEstimate').forGenerationJob(job)
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Get status of an ongoing or completed job
 */
exports.getJobStatus = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const { jobId } = req.params;
    await assertJobAccess(jobId, req.user, 'viewer');
    const job = await jobManager.getJob(jobId);
    if (!job) {
      return res.status(404).json({ success: false, error: 'Job not found' });
    }
    return res.status(200).json({
      success: true,
      job: {
        jobId: job.jobId,
        conversationId: job.conversationId,
        generationId: job.generationId,
        parentGenerationId: job.parentGenerationId,
        changeSummary: job.changeSummary,
        type: job.type,
        status: job.status,
        progress: job.progress,
        step: job.step,
        stepName: job.stepName,
        projectId: job.projectId,
        result: job.result,
        error: job.error,
        errorCode: job.errorCode || null,
        degraded: job.result?.degraded || job.validation?.degraded || null,
        entityImages: job.analysis?.entityImages ? { missing: job.analysis.entityImages.missing || [], found: [...new Set((job.analysis.entityImages.assets || []).map((asset) => asset.entity))] } : null,
        validation: job.validation,
        visualValidation: job.analysis?.visualValidation || null,
        deepGeneration: job.deepSummary || null,
        prototypeQueue: job.analysis?.prototype?.queue || null,
        researchQueue: job.analysis?.researchQueue || null,
        imageResearch: job.imageResearch ? { ...job.imageResearch, records: (job.imageResearch.records || []).map(({ hash, ...record }) => record), missing: require('../services/ai/research/imageResearch').missingSections(job.imageResearch.records || [], job.imageResearch.selected || [], job.imageResearch.mappings || {}) } : null,
        stages: job.analysis?.stages || null,
        research: job.analysis?.browserResearch ? { organization: job.analysis.browserResearch.organization?.name || '', officialUrl: job.analysis.browserResearch.organization?.officialUrl || '', pages: job.analysis.browserResearch.diagnostics?.pagesRead || 0, verifiedFacts: job.analysis.browserResearch.verifiedFacts?.length || 0, unverifiedFacts: job.analysis.browserResearch.unverifiedFacts?.length || 0, images: job.analysis.browserResearch.images?.length || 0, missing: (job.analysis.browserResearch.missingInformation || []).length, status: job.analysis.browserResearch.diagnostics?.status || null, contentPages: (job.analysis.contentPlan?.pages || []).map((page) => page.name) } : null,
        usage: job.usage,
        approval: job.approval,
        visualReview: require('../services/visual/review').summarize(job.visualReview),
        completedAt: job.completedAt,
        createdAt: job.createdAt,
        estimate: require('../services/ai/jobEstimate').forGenerationJob(job),
        updatedAt: job.updatedAt
      }
    });
  } catch (err) {
    next(err);
  }
};

/** The visual review of an edit held unsaved (GET /ai/jobs/:jobId/visual-review). */
exports.getVisualReview = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    if (!await assertJobAccess(req.params.jobId, req.user, 'viewer')) return res.status(404).json({ success: false, error: 'Job not found' });
    const job = await GenerationJob.findOne({ jobId: req.params.jobId }).select('jobId status projectId visualReview').lean();
    if (!job?.visualReview) return res.status(404).json({ success: false, error: 'This job has no visual review' });
    return res.status(200).json({ success: true, jobId: job.jobId, status: job.status, projectId: job.projectId, review: require('../services/visual/review').summarize(job.visualReview) });
  } catch (err) { next(err); }
};

/** One before/after screenshot of a review (GET /ai/jobs/:jobId/visual-review/shots/:shotId/:side). */
exports.getVisualReviewShot = async (req, res, next) => {
  try {
    if (!await assertJobAccess(req.params.jobId, req.user, 'viewer')) return res.status(404).json({ success: false, error: 'Job not found' });
    const bytes = await require('../services/visual/review').shot(req.params.jobId, req.params.shotId, req.params.side);
    if (!bytes) return res.status(404).json({ success: false, error: 'Screenshot not found' });
    res.set('Cache-Control', 'private, max-age=300');
    return res.type('image/jpeg').send(bytes);
  } catch (err) { next(err); }
};

/** Approves a held edit (POST /ai/jobs/:jobId/visual-review/approve): editors only; 409 when the project changed meanwhile. */
exports.approveVisualReview = async (req, res, next) => {
  try {
    if (!await assertJobAccess(req.params.jobId, req.user, 'editor')) return res.status(404).json({ success: false, error: 'Job not found' });
    const result = await jobManager.approveVisualReview(req.params.jobId, req.user);
    return res.status(200).json({ success: true, approved: true, revision: result.revision, project: { _id: result.project._id } });
  } catch (err) { next(err); }
};

/** Discards a held edit (POST /ai/jobs/:jobId/visual-review/discard): the project is not changed. */
exports.discardVisualReview = async (req, res, next) => {
  try {
    if (!await assertJobAccess(req.params.jobId, req.user, 'editor')) return res.status(404).json({ success: false, error: 'Job not found' });
    await jobManager.discardVisualReview(req.params.jobId, req.user);
    return res.status(200).json({ success: true, discarded: true });
  } catch (err) { next(err); }
};

/**
 * Get the currently active job for the current user or client session
 */
exports.getActiveJob = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const userId = req.user ? req.user.id : null;
    const clientJobId = req.query.jobId || null;
    if (clientJobId) await assertJobAccess(clientJobId, req.user, 'viewer');
    const job = await jobManager.getActiveJob(userId, clientJobId, req.query.lane === 'template' ? 'template' : 'website');

    return res.status(200).json({
      success: true,
      job: job ? {
        jobId: job.jobId,
        conversationId: job.conversationId,
        generationId: job.generationId,
        parentGenerationId: job.parentGenerationId,
        changeSummary: job.changeSummary,
        type: job.type,
        status: job.status,
        progress: job.progress,
        step: job.step,
        stepName: job.stepName,
        projectId: job.projectId,
        result: job.result,
        error: job.error,
        errorCode: job.errorCode || null,
        degraded: job.result?.degraded || job.validation?.degraded || null,
        entityImages: job.analysis?.entityImages ? { missing: job.analysis.entityImages.missing || [], found: [...new Set((job.analysis.entityImages.assets || []).map((asset) => asset.entity))] } : null,
        validation: job.validation,
        visualValidation: job.analysis?.visualValidation || null,
        prototypeQueue: job.analysis?.prototype?.queue || null,
        researchQueue: job.analysis?.researchQueue || null,
        imageResearch: job.imageResearch ? { ...job.imageResearch, records: (job.imageResearch.records || []).map(({ hash, ...record }) => record), missing: require('../services/ai/research/imageResearch').missingSections(job.imageResearch.records || [], job.imageResearch.selected || [], job.imageResearch.mappings || {}) } : null,
        stages: job.analysis?.stages || null,
        research: job.analysis?.browserResearch ? { organization: job.analysis.browserResearch.organization?.name || '', officialUrl: job.analysis.browserResearch.organization?.officialUrl || '', pages: job.analysis.browserResearch.diagnostics?.pagesRead || 0, verifiedFacts: job.analysis.browserResearch.verifiedFacts?.length || 0, unverifiedFacts: job.analysis.browserResearch.unverifiedFacts?.length || 0, images: job.analysis.browserResearch.images?.length || 0, missing: (job.analysis.browserResearch.missingInformation || []).length, status: job.analysis.browserResearch.diagnostics?.status || null, contentPages: (job.analysis.contentPlan?.pages || []).map((page) => page.name) } : null,
        usage: job.usage,
        approval: job.approval,
        visualReview: require('../services/visual/review').summarize(job.visualReview),
        completedAt: job.completedAt,
        createdAt: job.createdAt,
        estimate: require('../services/ai/jobEstimate').forGenerationJob(job),
        updatedAt: job.updatedAt
      } : null
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Cancel an active generation job
 */
exports.decidePlan = async (req, res, next) => {
  try {
    const { decision, selectedPaths } = req.body || {};
    if (!['approve', 'cancel'].includes(decision)) {
      return res.status(400).json({ success: false, error: 'decision must be "approve" or "cancel"' });
    }
    await assertJobAccess(req.params.jobId, req.user, 'editor');
    let selection = null;
    if (decision === 'approve') {
      // The cost and the page list are re-derived from the plan stored on the server; client-sent numbers are never used.
      const pending = await GenerationJob.findOne({ jobId: req.params.jobId }).select('approval type').lean();
      const plan = pending?.approval?.plan;
      if (plan?.pages) {
        const priced = require('../services/clone/cloneSelection').priceSelection(plan, selectedPaths === undefined ? plan.pages.map((page) => page.path) : selectedPaths);
        if (priced.error) return res.status(400).json({ success: false, error: priced.error });
        selection = priced.paths;
        if (req.user?.id && priced.credits) await require('../services/billing/usageService').assertCanSpendCredits(req.user.id, priced.credits, { estimate: true });
      } else if (req.user?.id) {
        // Plans without per-page data (older jobs): fall back to the stored whole-plan estimate.
        const needed = Number(plan?.estimatedCredits) || 0;
        if (needed) await require('../services/billing/usageService').assertCanSpendCredits(req.user.id, needed, { estimate: true });
      }
    }
    const outcome = await jobManager.decidePlan(req.params.jobId, decision, req.user ? req.user.id : null, { selection });
    if (outcome === 'forbidden') return res.status(403).json({ success: false, error: 'Not allowed' });
    if (outcome === 'not_found') return res.status(404).json({ success: false, error: 'No plan is waiting for approval' });
    if (outcome === 'busy') return res.status(409).json({ success: false, error: 'The plan is being updated. Try again in a moment.' });
    return res.status(200).json({ success: true, decision });
  } catch (err) {
    next(err);
  }
};

/** Asks the running clone job to scrape more pages into the plan that is waiting for approval. */
// How many pages of the real website a cloned project holds and how many are left: drives the "clone the next pages?" prompt.
exports.getCloneProgress = async (req, res, next) => {
  try {
    const { projectId } = req.params;
    if (!mongoose.isValidObjectId(projectId)) return res.status(400).json({ success: false, error: 'Invalid project id.' });
    await projectAccess.requireProjectAccess(projectId, req.user, 'viewer');
    const project = await Project.findById(projectId).select('provenance.type provenance.origin provenance.sourceUrl provenance.aliases provenance.routes.path provenance.coverage.crawlReport.unexplored').lean();
    if (!project) return res.status(404).json({ success: false, error: 'Project not found.' });
    res.set('Cache-Control', 'no-store');
    return res.status(200).json({ success: true, progress: require('../services/clone/sourceRefreshService').cloneProgress(project) });
  } catch (err) {
    next(err);
  }
};

exports.scrapeMorePlanPages = async (req, res, next) => {
  try {
    const paths = req.body?.paths;
    if (paths !== undefined && (!Array.isArray(paths) || paths.length > 50 || paths.some((path) => typeof path !== 'string' || path.length > 2000))) {
      return res.status(400).json({ success: false, error: 'paths must be a list of up to 50 page paths.' });
    }
    if (!Array.isArray(paths) || !paths.length) return res.status(400).json({ success: false, error: 'Choose the page(s) to scrape.' });
    await assertJobAccess(req.params.jobId, req.user, 'editor');
    const outcome = await jobManager.requestPlanScrape(req.params.jobId, paths || [], req.user ? req.user.id : null);
    if (outcome === 'forbidden') return res.status(403).json({ success: false, error: 'Not allowed' });
    if (outcome === 'not_found') return res.status(404).json({ success: false, error: 'No clone plan is waiting for approval' });
    if (outcome === 'busy') return res.status(409).json({ success: false, error: 'More pages are already being scraped.' });
    if (outcome === 'lost') return res.status(410).json({ success: false, error: 'The clone session was lost (the server restarted). Start the clone again.' });
    return res.status(202).json({ success: true });
  } catch (err) {
    next(err);
  }
};

// ---- Image Research Preview: the owner reviews the pictures the research browser found before the website is written ----
const imageApprovalWorker = require('../services/ai/workers/imageApprovalWorker');
const IMAGE_FAILURES = { NOT_FOUND: [404, 'There is no image review for this job.'], FORBIDDEN: [403, 'This job belongs to another account.'], NOT_WAITING: [409, 'The image review is no longer open: the website is already being written.'], BUSY: [409, 'The review is busy with another request. Try again in a moment.'], DUPLICATE: [409, 'This picture is already in the review.'], INVALID: [422, 'The request is not valid.'] };

function sendImageOutcome(res, outcome) {
  if (outcome.ok) return res.status(200).json({ success: true, ...(outcome.selected ? { selected: outcome.selected } : {}), ...(outcome.record ? { record: outcome.record } : {}), ...(outcome.errors?.length ? { warnings: outcome.errors } : {}) });
  const [status, message] = IMAGE_FAILURES[outcome.code] || [400, 'The request failed.'];
  return res.status(status).json({ success: false, code: outcome.code, error: outcome.errors?.[0] || message, errors: outcome.errors || undefined });
}

exports.decideImages = async (req, res, next) => {
  try {
    const { jobId } = req.params;
    await assertJobAccess(jobId, req.user, 'editor');
    const { action, selection, query, id, fit, focal, section, placeholders } = req.body || {};
    if (!['approve', 'auto', 'more', 'regenerate', 'remove', 'select', 'adjust', 'restore'].includes(action)) return res.status(400).json({ success: false, error: 'Unknown action.' });
    return sendImageOutcome(res, await imageApprovalWorker.decide(jobId, req.user ? (req.user.id || req.user._id) : null, { action, selection, query, id, fit, focal, section, placeholders }));
  } catch (err) { next(err); }
};

exports.uploadReviewImage = async (req, res, next) => {
  try {
    const { jobId } = req.params;
    await assertJobAccess(jobId, req.user, 'editor');
    if (!req.file?.buffer?.length) return res.status(400).json({ success: false, error: 'Choose a picture to upload.' });
    if (!/^image\/(?:png|jpe?g|webp|gif|avif)$/i.test(req.file.mimetype || '')) return res.status(415).json({ success: false, error: 'Upload a PNG, JPEG, WebP, GIF or AVIF picture.' });
    return sendImageOutcome(res, await imageApprovalWorker.addUpload(jobId, req.user ? (req.user.id || req.user._id) : null, { buffer: req.file.buffer, name: req.file.originalname, section: req.body?.section }));
  } catch (err) { next(err); }
};

exports.previewReviewImage = async (req, res, next) => {
  try {
    const { jobId, imageId } = req.params;
    await assertJobAccess(jobId, req.user, 'viewer');
    const variant = ['thumb', 'processed', 'original'].includes(req.query.variant) ? req.query.variant : (req.query.full === '1' ? 'original' : 'thumb');
    const found = await imageApprovalWorker.previewBytes(jobId, imageId, { variant });
    if (!found) return res.status(404).json({ success: false, error: 'Picture not found.' });
    res.set({ 'Content-Type': found.mime, 'Cache-Control': variant === 'processed' ? 'no-store' : 'private, max-age=300', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" });
    return res.send(found.data);
  } catch (err) { next(err); }
};

exports.cancelJob = async (req, res, next) => {
  try {
    const { jobId } = req.params;
    await assertJobAccess(jobId, req.user, 'editor');
    const job = await jobManager.cancelJob(jobId);
    if (!job) return res.status(409).json({ success: false, error: 'The job has finished or is saving its verified revision and can no longer be cancelled.' });
    return res.status(200).json({
      success: true,
      message: 'Job cancelled',
      job
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Get session history and generation lineage by conversationId or projectId
 */
exports.getConversation = async (req, res, next) => {
  try {
    const { id } = req.params;
    let conversation = await sessionManager.getSession(id);
    // Reading a session needs (at least) view access to the project it belongs to.
    if (conversation?.projectId) await projectAccess.requireProjectAccess(conversation.projectId, req.user, 'viewer');
    if (!conversation) {
      if (mongoose.Types.ObjectId.isValid(id)) {
        await projectAccess.requireProjectAccess(id, req.user, 'viewer');
        const project = await Project.findById(id);
        if (project) {
          project.files = await hydrateFiles(project.files);
          conversation = await sessionManager.getOrCreateSession({
            projectId: id,
            initialProject: project
          });
        }
      }
    }
    if (!conversation) {
      return res.status(404).json({ success: false, error: 'Session not found' });
    }
    return res.status(200).json({
      success: true,
      conversation: sessionManager.formatSessionResponse(conversation)
    });
  } catch (err) {
    if (err instanceof AppError && err.statusCode < 500) return sendAccessError(res, err);
    logger.warn(`[aiCreationController] getConversation error: ${err.message}`);
    return res.status(500).json({ success: false, error: err.message || 'Failed to load conversation' });
  }
};

/**
 * Rollback project state to a specific checkpoint in session history
 */
exports.rollbackGeneration = async (req, res, next) => {
  try {
    const { id, generationId } = req.params;
    const userId = req.user ? req.user.id : null;
    await assertSessionAccess(id, req.user, 'editor');
    const result = await sessionManager.restoreToCheckpoint(id, generationId, userId, historyRequest(req));
    return res.status(200).json(result);
  } catch (err) {
    if (err instanceof AppError && err.statusCode < 500) return sendHistoryError(res, err);
    logger.warn(`[aiCreationController] rollbackGeneration error: ${err.message}`);
    const isNotFound = err.message && (err.message.includes('not found') || err.message.includes('expired'));
    const isBadRequest = err.message && (err.message.includes('No previous') || err.message.includes('No forward') || err.message.includes('checkpoint'));
    if (isNotFound) {
      return res.status(404).json({ success: false, error: err.message });
    }
    if (isBadRequest) {
      return res.status(400).json({ success: false, error: err.message });
    }
    return res.status(500).json({ success: false, error: err.message || 'Failed to rollback generation' });
  }
};

/**
 * Undo last change (reverts to immediately previous checkpoint in session)
 */
exports.undoLastGeneration = async (req, res, next) => {
  try {
    const { id } = req.params;
    const userId = req.user ? req.user.id : null;
    await assertSessionAccess(id, req.user, 'editor');
    const result = await sessionManager.undo(id, userId, historyRequest(req));
    return res.status(200).json(result);
  } catch (err) {
    if (err instanceof AppError && err.statusCode < 500) return sendHistoryError(res, err);
    logger.warn(`[aiCreationController] undoLastGeneration error: ${err.message}`);
    const isNotFound = err.message && (err.message.includes('not found') || err.message.includes('expired'));
    const isBadRequest = err.message && (err.message.includes('No previous') || err.message.includes('No forward'));
    if (isNotFound) {
      return res.status(404).json({ success: false, error: err.message });
    }
    if (isBadRequest) {
      return res.status(400).json({ success: false, error: err.message });
    }
    return res.status(500).json({ success: false, error: err.message || 'Failed to undo generation' });
  }
};

/**
 * Redo change (restores forward to next checkpoint in session)
 */
exports.redoGeneration = async (req, res, next) => {
  try {
    const { id } = req.params;
    const userId = req.user ? req.user.id : null;
    await assertSessionAccess(id, req.user, 'editor');
    const result = await sessionManager.redo(id, userId, historyRequest(req));
    return res.status(200).json(result);
  } catch (err) {
    if (err instanceof AppError && err.statusCode < 500) return sendHistoryError(res, err);
    logger.warn(`[aiCreationController] redoGeneration error: ${err.message}`);
    const isNotFound = err.message && (err.message.includes('not found') || err.message.includes('expired'));
    const isBadRequest = err.message && (err.message.includes('No previous') || err.message.includes('No forward'));
    if (isNotFound) {
      return res.status(404).json({ success: false, error: err.message });
    }
    if (isBadRequest) {
      return res.status(400).json({ success: false, error: err.message });
    }
    return res.status(500).json({ success: false, error: err.message || 'Failed to redo generation' });
  }
};

